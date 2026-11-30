import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { AgentTranscriptReader } from "../src/agent-transcript.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";

const MiB = 1024 * 1024;

/** A schema-24 (compressed, cold-capable) agent database with one empty channel session per id. */
function compressedDatabase(t: TestContext, ...sessionIds: string[]): DatabaseSync {
  const root = mkdtempSync(join(tmpdir(), "agent-transcript-"));
  const db = createAgentDatabase(join(root, "agent.sqlite"), "main", "2026.9.2", 19);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec(`PRAGMA user_version=24; UPDATE schema_meta SET schema_version=24;
    ALTER TABLE transcript_events ADD COLUMN event_zstd BLOB;
    ALTER TABLE transcript_events ADD COLUMN event_utf8_bytes INTEGER;
    CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY);`);
  for (const sessionId of sessionIds) insertSession(db, { sessionId, chatType: "channel" });
  return db;
}

function insertEvents(db: DatabaseSync, sessionId: string, events: readonly string[], compress: boolean): void {
  const event = db.prepare("INSERT INTO transcript_events VALUES (?,?,?,?,?,?)");
  const active = db.prepare("INSERT INTO session_transcript_active_events VALUES (?,?,?,?)");
  db.exec("BEGIN");
  events.forEach((json, i) => {
    const bytes = Buffer.from(json);
    if (compress) event.run(sessionId, i + 1, null, 1000 + i, zstdCompressSync(bytes), bytes.byteLength);
    else event.run(sessionId, i + 1, json, 1000 + i, null, null);
    active.run(sessionId, i, i + 1, i);
  });
  db.exec("COMMIT");
}

const message = (text: string) => JSON.stringify({ type: "message", message: { role: "user", content: text } });

function snapshot<T>(db: DatabaseSync, read: () => T): T {
  db.exec("BEGIN");
  try { return read(); } finally { db.exec("COMMIT"); }
}

test("a 92 MB session of >4 MiB compressed events reads whole by default, and limits are opt-in", t => {
  const db = compressedDatabase(t, "huge");
  // 20 events of ~4.6 MiB each (~92 MB decoded): each exceeds the former 4 MiB per-event and 64 MiB session caps.
  const text = "lorem ipsum dolor sit amet 🦉 ".repeat(Math.ceil(4.6 * MiB / 31));
  insertEvents(db, "huge", Array.from({ length: 20 }, (_, i) => message(`${i}:${text}`)), true);
  const reader = new AgentTranscriptReader(db, "main");

  let events = 0, bytes = 0;
  const streamed = snapshot(db, () => reader.forEachActiveEvent("huge", row => { events++; bytes += Buffer.byteLength(row.eventJson); }));
  assert.deepEqual(streamed, { kind: "ready" });
  assert.equal(events, 20);
  assert.ok(bytes > 92_000_000, `decoded ${bytes} bytes`);

  const read = snapshot(db, () => reader.read("huge"));
  assert.equal(read.kind, "ready");
  assert.equal(read.kind === "ready" && JSON.parse(read.rows[19]!.eventJson).message.content.startsWith("19:"), true);
  // 0 and Infinity are unlimited too; finite limits still fail fast as `oversized`.
  assert.equal(snapshot(db, () => reader.read("huge", { maxEvents: 0, maxBytes: Infinity, maxCompressedEventBytes: 0 })).kind, "ready");
  assert.equal(snapshot(db, () => reader.read("huge", { maxBytes: 64 * MiB })).kind, "oversized");
  assert.equal(snapshot(db, () => reader.read("huge", { maxEvents: 19 })).kind, "oversized");
  assert.equal(snapshot(db, () => reader.read("huge", { maxCompressedEventBytes: 4 * MiB })).kind, "oversized");
  // An early stop is still a consistent ready snapshot of the visited prefix.
  let visited = 0;
  assert.deepEqual(snapshot(db, () => reader.forEachActiveEvent("huge", () => ++visited < 3)), { kind: "ready" });
  assert.equal(visited, 3);
});

test("more than 50,000 events read whole; integrity failures stay unreadable and index lag is stale", t => {
  const db = compressedDatabase(t, "long", "corrupt", "lagging");
  insertEvents(db, "long", Array.from({ length: 50_123 }, (_, i) => message(`m${i}`)), false);
  const reader = new AgentTranscriptReader(db, "main");
  const read = snapshot(db, () => reader.read("long"));
  assert.equal(read.kind === "ready" && read.rows.length, 50_123);
  assert.equal(read.kind === "ready" && read.rows.at(-1)!.seq, 50_123);

  // The exact declared decoded length and fatal UTF-8 decoding are still enforced.
  insertEvents(db, "corrupt", [message("ok")], true);
  db.prepare("UPDATE transcript_events SET event_utf8_bytes=event_utf8_bytes+1 WHERE session_id='corrupt'").run();
  assert.equal(snapshot(db, () => reader.read("corrupt")).kind, "unreadable");
  db.prepare("UPDATE transcript_events SET event_utf8_bytes=2,event_zstd=? WHERE session_id='corrupt'")
    .run(zstdCompressSync(Buffer.from([0xc3, 0x28])));
  assert.equal(snapshot(db, () => reader.read("corrupt")).kind, "unreadable");

  insertEvents(db, "lagging", [message("indexed"), message("not yet")], false);
  db.exec(`CREATE TABLE session_transcript_index_state (session_id TEXT PRIMARY KEY, indexed_seq INTEGER, needs_rebuild INTEGER);
    INSERT INTO session_transcript_index_state VALUES ('lagging', 1, 0), ('long', 50123, 0);`);
  const indexed = new AgentTranscriptReader(db, "main");
  assert.equal(snapshot(db, () => indexed.read("lagging")).kind, "stale");
  assert.equal(snapshot(db, () => indexed.read("long")).kind, "ready");
  db.exec("PRAGMA user_version=25");
  assert.equal(snapshot(db, () => indexed.read("long")).kind, "stale", "a host migration under a live reader is stale, not corrupt");
  db.exec("PRAGMA user_version=24; INSERT INTO session_transcript_cold_archives VALUES ('long')");
  assert.equal(snapshot(db, () => indexed.read("long")).kind, "cold");
});
