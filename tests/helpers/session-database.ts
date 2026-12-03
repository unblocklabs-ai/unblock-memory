import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";

/** The schema-23 storage transition: preserve logical events, move their UTF-8 JSON into Zstd. */
export function compressAgentTranscripts(db: DatabaseSync): void {
  // Real pre-23 stores require the same nullable-TEXT table rebuild as the host
  // migration. Preserve their event rows; this only operates on test fixtures.
  if (db.prepare("PRAGMA table_info(transcript_events)").all().some(c => c.name === "event_json" && c.notnull === 1)) {
    const schema = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='transcript_events'").get()!.sql);
    const nullable = schema.replace(/\bevent_json TEXT NOT NULL\b/i, "event_json TEXT")
      .replace(/\btranscript_events\b/, "transcript_events_compressed");
    const foreignKeys = db.prepare("PRAGMA foreign_keys").get()!.foreign_keys;
    db.exec("PRAGMA foreign_keys=OFF; BEGIN");
    try {
      db.exec(nullable);
      db.exec(`INSERT INTO transcript_events_compressed SELECT * FROM transcript_events;
        DROP TABLE transcript_events;
        ALTER TABLE transcript_events_compressed RENAME TO transcript_events;
        COMMIT;`);
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    finally { db.exec(`PRAGMA foreign_keys=${Number(foreignKeys)}`); }
  }
  db.exec(`PRAGMA user_version=24; UPDATE schema_meta SET schema_version=24;
    ALTER TABLE transcript_events ADD COLUMN event_zstd BLOB;
    ALTER TABLE transcript_events ADD COLUMN event_utf8_bytes INTEGER;
    CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY);`);
  const update = db.prepare("UPDATE transcript_events SET event_json=NULL,event_zstd=?,event_utf8_bytes=? WHERE session_id=? AND seq=?");
  for (const row of db.prepare("SELECT session_id,seq,event_json FROM transcript_events").all()) {
    const bytes = Buffer.from(String(row.event_json));
    update.run(zstdCompressSync(bytes), bytes.byteLength, row.session_id!, row.seq!);
  }
}

export function createAgentDatabase(
  path: string,
  agentId = "main",
  appVersion = "2026.8.1-beta.3",
  schemaVersion = 17,
  encoding: "UTF-8" | "UTF-16le" = "UTF-8",
): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA encoding = '${encoding}';
    PRAGMA user_version = ${schemaVersion};
    CREATE TABLE schema_meta (
      meta_key TEXT PRIMARY KEY, role TEXT, schema_version INTEGER,
      agent_id TEXT, app_version TEXT
    );
    INSERT INTO schema_meta VALUES ('primary', 'agent', ${schemaVersion}, '${agentId}', '${appVersion}');
    CREATE TABLE session_windows (
      session_id TEXT PRIMARY KEY, session_key TEXT, chat_type TEXT, channel TEXT,
      account_id TEXT, primary_conversation_id TEXT, created_at INTEGER,
      started_at INTEGER, ended_at INTEGER
    );
    CREATE TABLE conversations (
      conversation_id TEXT PRIMARY KEY, channel TEXT, account_id TEXT, kind TEXT,
      peer_id TEXT, thread_id TEXT, native_channel_id TEXT,
      native_direct_user_id TEXT, label TEXT
    );
    CREATE TABLE transcript_events (
      session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER,
      PRIMARY KEY (session_id, seq)
    );
    CREATE TABLE session_transcript_active_events (
      session_id TEXT, active_position INTEGER, event_seq INTEGER,
      message_position INTEGER, PRIMARY KEY (session_id, active_position)
    );
    CREATE TABLE transcript_rewrite_watermarks (
      session_id TEXT PRIMARY KEY, generation TEXT
    );
  `);
  return db;
}

export function insertSession(db: DatabaseSync, params: {
  sessionId: string;
  chatType: "channel" | "group" | "direct";
  message?: unknown;
}): void {
  const conversationId = `conversation-${params.sessionId}`;
  db.prepare("INSERT INTO conversations VALUES (?, 'slack', 'workspace', ?, ?, NULL, ?, NULL, ?)")
    .run(conversationId, params.chatType, `peer-${params.sessionId}`, `native-${params.sessionId}`, `label-${params.sessionId}`);
  db.prepare("INSERT INTO session_windows (session_id,session_key,chat_type,channel,account_id,primary_conversation_id,"
    + "created_at,started_at,ended_at) VALUES (?, ?, ?, 'slack', 'workspace', ?, 1000, 2000, NULL)")
    .run(params.sessionId, `agent:main:${params.sessionId}`, params.chatType, conversationId);
  if (params.message === undefined) return;
  db.prepare("INSERT INTO transcript_rewrite_watermarks VALUES (?, ?)").run(params.sessionId, `generation-${params.sessionId}`);
  db.prepare("INSERT INTO transcript_events VALUES (?, 1, ?, 3000)")
    .run(params.sessionId, JSON.stringify(params.message));
  db.prepare("INSERT INTO session_transcript_active_events VALUES (?, 0, 1, 0)")
    .run(params.sessionId);
}

/** Host projection columns; both durable sequences and zero-based active positions are represented. */
export function createEventsDatabase(path: string, agentId = "main"): DatabaseSync {
  const db = createAgentDatabase(path, agentId, "2026.11.5", 38);
  db.exec("ALTER TABLE session_windows ADD COLUMN display_name TEXT;"
    + "ALTER TABLE session_windows ADD COLUMN updated_at INTEGER;"
    + "ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER;"
    + "ALTER TABLE session_windows ADD COLUMN hook_external_content_source TEXT;"
    + "ALTER TABLE session_windows ADD COLUMN parent_session_key TEXT;"
    + "ALTER TABLE session_windows ADD COLUMN spawned_by TEXT;"
    + "CREATE TABLE session_nodes(session_key TEXT PRIMARY KEY,entry_json TEXT,created_via TEXT,parent_session_key TEXT,spawned_by TEXT);"
    + "ALTER TABLE transcript_events ADD COLUMN event_zstd BLOB;"
    + "ALTER TABLE transcript_events ADD COLUMN event_utf8_bytes INTEGER;"
    + "ALTER TABLE transcript_events ADD COLUMN navigation_json TEXT;"
    + "ALTER TABLE transcript_events ADD COLUMN message_role TEXT;"
    + "ALTER TABLE session_transcript_active_events ADD COLUMN context_eligible INTEGER;"
    + "CREATE INDEX active_messages ON session_transcript_active_events(session_id,message_position);"
    + "CREATE INDEX active_sequences ON session_transcript_active_events(session_id,event_seq);"
    + "CREATE TABLE transcript_event_identities(session_id TEXT,event_id TEXT,seq INTEGER,PRIMARY KEY(session_id,event_id));"
    + "CREATE INDEX event_identity_seq ON transcript_event_identities(session_id,seq);"
    + "CREATE TABLE session_transcript_index_state(session_id TEXT PRIMARY KEY,indexed_seq INTEGER,needs_rebuild INTEGER);"
    + "CREATE TABLE session_transcript_cold_archives(session_id TEXT PRIMARY KEY,generation TEXT,last_seq INTEGER);"
    + "CREATE VIRTUAL TABLE session_transcript_fts USING fts5("
    + "text,session_id UNINDEXED,message_id UNINDEXED,role UNINDEXED,timestamp UNINDEXED,tokenize='unicode61 remove_diacritics 2');"
    + "CREATE TABLE session_transcript_fts_rows(id INTEGER PRIMARY KEY,session_id TEXT NOT NULL,message_id TEXT);"
    + "CREATE INDEX idx_session_transcript_fts_rows_session_message ON session_transcript_fts_rows(session_id,message_id);");
  return db;
}

type EventFixtureRow = {
  seq: number; id: string; message?: Record<string, unknown>; fts?: string;
  compressed?: boolean; inactive?: boolean; at?: number; timestamp?: string | number | null;
  ftsTimestamp?: string | number; legacyIdentity?: boolean; legacyNavigation?: boolean;
};

// OpenClaw's extractTranscriptIndexEntry projects raw user/assistant content,
// including analysis and raw drafts that have an openclawDisplayContent override.
function rawProjection(message: EventFixtureRow["message"]) {
  if (message?.role !== "assistant" && message?.role !== "user") return;
  if (typeof message.content === "string") return message.content.trim() || undefined;
  if (typeof message.text === "string") return message.text.trim() || undefined;
  if (!Array.isArray(message.content)) return;
  return message.content.flatMap(block => block && ["text", "input_text", "output_text"].includes(block.type)
    && typeof block.text === "string" && block.text.trim() ? [block.text] : []).join("\n") || undefined;
}

export function insertEventSession(
  db: DatabaseSync,
  { id, key = "agent:main:slack:channel:" + id, type = "channel", kind = type, display = id, at = 2_000,
    hook = null, rows = [], dirty = false }:
    { id: string; key?: string; type?: string | null; kind?: string | null; display?: string; at?: number;
      hook?: string | null; rows?: EventFixtureRow[]; dirty?: boolean },
): void {
  insertSession(db, { sessionId: id, chatType: "channel" });
  db.prepare("UPDATE session_windows SET session_key=?,chat_type=?,display_name=?,updated_at=?,transcript_updated_at=?,"
    + "hook_external_content_source=? WHERE session_id=?").run(key, type, display, at - 1, at, hook, id);
  db.prepare("UPDATE conversations SET kind=? WHERE conversation_id=?").run(kind, "conversation-" + id);
  db.prepare("INSERT OR IGNORE INTO session_nodes(session_key) VALUES (?)").run(key);
  const event = db.prepare("INSERT INTO transcript_events VALUES (?,?,?,?,?,?,?,?)");
  const active = db.prepare("INSERT INTO session_transcript_active_events VALUES (?,?,?,?,1)");
  const identity = db.prepare("INSERT INTO transcript_event_identities VALUES (?,?,?)");
  const fts = db.prepare("INSERT INTO session_transcript_fts VALUES (?,?,?,?,?)");
  const map = db.prepare("INSERT INTO session_transcript_fts_rows VALUES (?,?,?)");
  let activePosition = 0, messagePosition = 0, latest = -1;
  for (const row of rows) {
    const timestamp = row.at ?? at;
    const eventTimestamp = row.timestamp === undefined ? timestamp : row.timestamp;
    const json = JSON.stringify({ type: row.message ? "message" : "custom", id: row.id, timestamp: eventTimestamp, message: row.message });
    const bytes = Buffer.from(json);
    event.run(id, row.seq, row.compressed ? null : json, timestamp,
      row.compressed ? zstdCompressSync(bytes) : null, row.compressed ? bytes.length : null,
      row.compressed && !row.legacyNavigation ? JSON.stringify({ navigation: { id: row.id } }) : null,
      typeof row.message?.role === "string" ? row.message.role : null);
    if (!row.legacyIdentity) identity.run(id, row.id, row.seq);
    latest = Math.max(latest, row.seq);
    if (!row.inactive) {
      active.run(id, activePosition++, row.seq, row.message ? messagePosition++ : null);
    }
    const raw = row.fts ?? (!row.inactive ? rawProjection(row.message) : undefined);
    if (raw !== undefined) {
      const projected = typeof eventTimestamp === "string" ? Date.parse(eventTimestamp) : eventTimestamp;
      const result = fts.run(raw, id, row.id, String(row.message?.role),
        row.ftsTimestamp ?? (projected != null && Number.isFinite(projected) ? projected : timestamp));
      map.run(result.lastInsertRowid, id, row.id);
    }
  }
  db.prepare("INSERT INTO session_transcript_index_state VALUES (?,?,?)").run(id, latest, Number(dirty));
}
