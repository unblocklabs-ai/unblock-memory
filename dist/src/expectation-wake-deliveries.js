import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DEFAULTS } from "./defaults.js";
import { hasMemoryTable, immediateTransaction, openMemoryDatabase, tableExists } from "./memory-database.js";
const TABLE = "expectation_wake_deliveries";
const MAX_SESSIONS = DEFAULTS.memoryWhisperer.maxTrackedSessions || Number.POSITIVE_INFINITY;
/**
 * Which expectations a session's persisted wake context already shows, kept in `unblock-memory.sqlite` so a restart does
 * not repeat them. Storage is best-effort: on failure the in-memory copy still deduplicates and the store is retried.
 */
export class ExpectationWakeDeliveries {
    #dbs = new Map();
    #sessions = new Map();
    #dbPathForAgent;
    #busyTimeoutMs;
    #warn;
    #warned = false;
    constructor(dbPathForAgent, busyTimeoutMs, warn) {
        this.#dbPathForAgent = dbPathForAgent;
        this.#busyTimeoutMs = busyTimeoutMs;
        this.#warn = warn;
    }
    /** `audience` separates principals: another sender in the same session never inherits this one's deliveries. */
    session(agentId, sessionId, audience) {
        const session = this.#session(agentId, sessionId);
        // Hashed: the audience names the sender, whose identity must not outlive a person erasure here.
        const scope = createHash("sha256").update(audience).digest("hex");
        const key = (id) => JSON.stringify([scope, id]);
        this.#attempt(() => this.#sync(session));
        return {
            sent: (id) => session.sent.get(key(id)),
            record: (items) => {
                const changed = items.filter(([id, state]) => session.sent.get(key(id)) !== state);
                if (!changed.length)
                    return;
                for (const [id, state] of changed)
                    session.sent.set(key(id), state);
                this.#attempt(() => {
                    // A reset still owed would otherwise delete these rows later.
                    this.#sync(session);
                    const db = this.#open(agentId);
                    if (!db)
                        return;
                    const write = db.prepare(`INSERT INTO ${TABLE} (session_id, audience_hash, expectation_id, state) VALUES (?, ?, ?, ?)
            ON CONFLICT (session_id, audience_hash, expectation_id) DO UPDATE SET state = excluded.state`);
                    immediateTransaction(db, () => { for (const [id, state] of changed)
                        write.run(sessionId, scope, id, state); });
                });
            },
        };
    }
    /** Forget everything delivered to a session, for every audience. */
    reset(agentId, sessionId) {
        const key = JSON.stringify([agentId, sessionId]);
        const session = this.#sessions.get(key) ?? { agentId, sessionId, sent: new Map(), hydrated: false, resetOwed: true };
        session.sent.clear();
        session.resetOwed = true;
        this.#attempt(() => this.#sync(session));
        if (session.resetOwed)
            this.#sessions.set(key, session);
        else
            this.#sessions.delete(key);
    }
    close() {
        for (const db of this.#dbs.values())
            db.close();
        this.#dbs.clear();
        this.#sessions.clear();
    }
    #session(agentId, sessionId) {
        const key = JSON.stringify([agentId, sessionId]);
        const session = this.#sessions.get(key) ?? { agentId, sessionId, sent: new Map(), hydrated: false, resetOwed: false };
        this.#sessions.delete(key);
        this.#sessions.set(key, session);
        if (this.#sessions.size > MAX_SESSIONS) {
            // Evicted sessions hydrate again from the store; an owed reset exists only here.
            for (const [oldest, candidate] of this.#sessions) {
                if (candidate === session || candidate.resetOwed)
                    continue;
                this.#sessions.delete(oldest);
                break;
            }
        }
        return session;
    }
    #sync(session) {
        if (session.resetOwed) {
            // Hosts that never persist wake context also end sessions: do not create the table just to clear it.
            const path = this.#dbPathForAgent(session.agentId);
            if (this.#dbs.has(path) || hasMemoryTable(path, TABLE)) {
                this.#open(session.agentId)?.prepare(`DELETE FROM ${TABLE} WHERE session_id = ?`).run(session.sessionId);
            }
            session.resetOwed = false;
            session.hydrated = true;
        }
        if (session.hydrated)
            return;
        const rows = this.#open(session.agentId)?.prepare(`SELECT audience_hash, expectation_id, state FROM ${TABLE} WHERE session_id = ?`)
            .all(session.sessionId) ?? [];
        for (const row of rows) {
            const key = JSON.stringify([row.audience_hash, row.expectation_id]);
            if (!session.sent.has(key))
                session.sent.set(key, String(row.state));
        }
        session.hydrated = true;
    }
    #attempt(work) {
        try {
            work();
        }
        catch {
            if (this.#warned)
                return;
            this.#warned = true;
            this.#warn("unblock-memory could not persist delivered expectations; tracking them in memory only");
        }
    }
    /** Never creates the database: without one there are no expectations to deliver. */
    #open(agentId) {
        const path = this.#dbPathForAgent(agentId);
        const existing = this.#dbs.get(path);
        if (existing)
            return existing;
        if (!existsSync(path))
            return undefined;
        const db = openMemoryDatabase(path, { busyTimeoutMs: this.#busyTimeoutMs });
        try {
            if (!tableExists(db, TABLE))
                db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
        session_id TEXT NOT NULL,
        audience_hash TEXT NOT NULL,
        expectation_id TEXT NOT NULL,
        state TEXT NOT NULL,
        PRIMARY KEY (session_id, audience_hash, expectation_id)
      ) STRICT, WITHOUT ROWID`);
            // Only open expectations are ever whispered, so rows for the rest are dead weight.
            if (tableExists(db, "expectations")) {
                db.exec(`DELETE FROM ${TABLE} WHERE expectation_id NOT IN (SELECT id FROM expectations WHERE status = 'open')`);
            }
        }
        catch (error) {
            db.close();
            throw error;
        }
        this.#dbs.set(path, db);
        return db;
    }
}
