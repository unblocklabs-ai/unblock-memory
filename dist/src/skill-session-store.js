import { immediateTransaction, openMemoryDatabase, readTableColumns } from "./memory-database.js";
import { DEFAULTS } from "./defaults.js";
export class SkillSessionStore {
    #db;
    constructor(dbPath) {
        // This handle also serves prompt hooks; don't block the gateway on a background writer.
        this.#db = openMemoryDatabase(dbPath, { busyTimeoutMs: DEFAULTS.sqlite.skillSessionBusyTimeoutMs });
        try {
            this.#db.exec(`CREATE TABLE IF NOT EXISTS skill_whisper_sessions (
        session_scope TEXT NOT NULL,
        canonical_path TEXT NOT NULL,
        skill_name TEXT NOT NULL,
        skill_description TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('whisperer', 'read')),
        score REAL,
        added_turn INTEGER NOT NULL,
        added_at_ms INTEGER NOT NULL,
        last_used_at_ms INTEGER NOT NULL,
        opened_at_ms INTEGER,
        rendered INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_scope, canonical_path)
      );
      CREATE INDEX IF NOT EXISTS idx_skill_whisper_sessions_scope
        ON skill_whisper_sessions(session_scope, added_at_ms ASC);`);
            const added = { opened_at_ms: "INTEGER", rendered: "INTEGER NOT NULL DEFAULT 0" };
            const missing = () => {
                const columns = readTableColumns(this.#db, "skill_whisper_sessions");
                return Object.entries(added).filter(([name]) => !columns.has(name));
            };
            if (missing().length)
                immediateTransaction(this.#db, () => {
                    for (const [name, type] of missing())
                        this.#db.exec(`ALTER TABLE skill_whisper_sessions ADD COLUMN ${name} ${type}`);
                });
        }
        catch (error) {
            this.#db.close();
            throw error;
        }
    }
    list(scope) {
        return this.#db.prepare(`SELECT canonical_path, skill_name, skill_description, source, score,
        added_turn, added_at_ms, last_used_at_ms, opened_at_ms, rendered
      FROM skill_whisper_sessions WHERE session_scope = ?
      ORDER BY added_at_ms ASC, canonical_path ASC`).all(scope).map(row => ({
            canonicalPath: String(row.canonical_path),
            name: String(row.skill_name),
            description: String(row.skill_description),
            source: row.source,
            score: row.score === null ? undefined : Number(row.score),
            addedTurn: Number(row.added_turn),
            addedAtMs: Number(row.added_at_ms),
            lastUsedAtMs: Number(row.last_used_at_ms),
            openedAtMs: row.opened_at_ms === null ? undefined : Number(row.opened_at_ms),
            rendered: row.rendered === 1,
        }));
    }
    upsert(scope, entries) {
        if (!entries.length)
            return;
        immediateTransaction(this.#db, () => this.#write(scope, entries));
    }
    touch(scope, paths, now) {
        if (!paths.length)
            return;
        this.#db.prepare(`UPDATE skill_whisper_sessions SET last_used_at_ms = MAX(last_used_at_ms, ?)
      WHERE session_scope = ? AND canonical_path IN (SELECT value FROM json_each(?))`)
            .run(now, scope, JSON.stringify(paths));
    }
    /** The session's persisted wake context is gone: every pinned skill must be rendered again. */
    resetRendered(scope) {
        this.#db.prepare("UPDATE skill_whisper_sessions SET rendered = 0 WHERE session_scope = ? AND rendered <> 0").run(scope);
    }
    #write(scope, entries) {
        const statement = this.#db.prepare(`INSERT INTO skill_whisper_sessions (
      session_scope, canonical_path, skill_name, skill_description, source, score,
      added_turn, added_at_ms, last_used_at_ms, opened_at_ms, rendered
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_scope, canonical_path) DO UPDATE SET
      skill_name = excluded.skill_name,
      skill_description = excluded.skill_description,
      last_used_at_ms = MAX(skill_whisper_sessions.last_used_at_ms, excluded.last_used_at_ms),
      opened_at_ms = CASE WHEN excluded.opened_at_ms IS NULL THEN skill_whisper_sessions.opened_at_ms
        ELSE MAX(coalesce(skill_whisper_sessions.opened_at_ms, 0), excluded.opened_at_ms) END,
      score = coalesce(excluded.score, skill_whisper_sessions.score),
      rendered = excluded.rendered`);
        for (const entry of entries) {
            statement.run(scope, entry.canonicalPath, entry.name, entry.description, entry.source, entry.score ?? null, entry.addedTurn, entry.addedAtMs, entry.lastUsedAtMs, entry.openedAtMs ?? null, entry.rendered ? 1 : 0);
        }
    }
    rebindSession(scopes, successor, entries) {
        immediateTransaction(this.#db, () => {
            this.deleteSession(successor);
            this.#write(successor, entries);
            for (const scope of scopes)
                this.deleteSession(scope);
        });
    }
    pruneMissing(scope, validCanonicalPaths) {
        this.#db.prepare(`DELETE FROM skill_whisper_sessions WHERE session_scope = ?
      AND canonical_path NOT IN (SELECT value FROM json_each(?))`)
            .run(scope, JSON.stringify([...validCanonicalPaths]));
    }
    deleteSession(scope) {
        this.#db.prepare("DELETE FROM skill_whisper_sessions WHERE session_scope = ?").run(scope);
    }
    pruneExpired(cutoffMs) {
        this.#db.prepare("DELETE FROM skill_whisper_sessions WHERE last_used_at_ms < ?").run(cutoffMs);
    }
    close() {
        this.#db.close();
    }
}
