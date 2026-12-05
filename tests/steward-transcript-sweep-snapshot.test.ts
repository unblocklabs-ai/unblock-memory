import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { activeTranscriptWorkers, drainTranscriptWorkers, verifySweepSnapshotUnchanged } from "../src/steward-transcript.js";
import { createAgentDatabase, insertSession } from "../tests/helpers/session-database.js";
import { tempDirSync } from "../tests/helpers/temp-dir.js";

function fixture(t: TestContext) {
  const databasePath = join(tempDirSync(t, "sweep-snapshot-"), "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  t.after(() => db.close());
  const input = { databasePath, from: 1000, to: 4000, automation: /automation/u,
    consumed: { work: 1 }, generations: new Map([["work", "generation-work"]]) };
  insertSession(db, { sessionId: "work", chatType: "channel", message: "seen" });
  return { databasePath, db, input };
}

test("the worker scans the full change set; the main thread only observes the revision", async t => {
  const { db, input } = fixture(t);
  db.exec("PRAGMA journal_mode=WAL");
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    if (this !== db) assert.match(sql, /^PRAGMA data_version$/iu, "no session queries on the gateway connection");
    return prepare.call(this, sql);
  });
  const pending = verifySweepSnapshotUnchanged(input);
  assert.equal(activeTranscriptWorkers(), 1);
  const snapshot = await pending;
  assert.ok(snapshot);
  try {
    assert.deepEqual(snapshot.changed, new Set());
    assert.equal(snapshot.stillCurrent(), true);
    db.exec("UPDATE transcript_rewrite_watermarks SET generation='rewritten'");
    assert.equal(snapshot.stillCurrent(), false, "a WAL commit after the scan invalidates the pinned observer");
  } finally { snapshot.close(); }
  insertSession(db, { sessionId: "new", chatType: "channel", message: "owed" });
  insertSession(db, { sessionId: "removed", chatType: "channel", message: "was seen" });
  input.generations.set("removed", "generation-removed");
  db.exec("DELETE FROM session_windows WHERE session_id='removed'");
  const changed = await verifySweepSnapshotUnchanged(input);
  assert.ok(changed);
  try {
    assert.deepEqual(changed.changed, new Set(["new", "work", "removed"]));
    assert.equal(changed.stillCurrent(), true);
  } finally { changed.close(); }
});

test("a commit during worker dispatch, a busy source, and a replaced file cannot certify publication", async t => {
  const { databasePath, db, input } = fixture(t);
  const pending = verifySweepSnapshotUnchanged(input);
  db.exec("UPDATE transcript_rewrite_watermarks SET generation='during-scan'");
  const raced = await pending;
  assert.ok(raced);
  try { assert.equal(raced.stillCurrent(), false); } finally { raced.close(); }

  const workerBlocked = verifySweepSnapshotUnchanged(input);
  db.exec("BEGIN EXCLUSIVE");
  try {
    assert.equal(await workerBlocked, undefined, "worker SQLITE_BUSY holds the sweep");
    assert.equal(await verifySweepSnapshotUnchanged(input), undefined, "observer SQLITE_BUSY also holds the sweep");
  } finally { db.exec("ROLLBACK"); }
  const snapshot = await verifySweepSnapshotUnchanged(input);
  assert.ok(snapshot);
  try {
    const replacement = databasePath + ".next";
    createAgentDatabase(replacement).close();
    renameSync(replacement, databasePath);
    assert.equal(snapshot.stillCurrent(), false, "a new inode is stale even at the same initial data_version");
  } finally { snapshot.close(); }
});

test("abort releases the observer and draining waits for the sweep worker to exit", async t => {
  const { input } = fixture(t);
  await drainTranscriptWorkers();
  const controller = new AbortController();
  const close = t.mock.method(DatabaseSync.prototype, "close");
  const pending = verifySweepSnapshotUnchanged(input, controller.signal);
  assert.equal(activeTranscriptWorkers(), 1);
  const reason = new Error("shutdown");
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(close.mock.callCount(), 1);
  await drainTranscriptWorkers();
  assert.equal(activeTranscriptWorkers(), 0);
  await assert.rejects(verifySweepSnapshotUnchanged(input, controller.signal), error => error === reason);
  assert.equal(activeTranscriptWorkers(), 0);
});

test("closing a sweep snapshot twice is idempotent and stillCurrent returns false after close", async t => {
  const { input } = fixture(t);
  const snapshot = await verifySweepSnapshotUnchanged(input);
  assert.ok(snapshot);
  assert.equal(snapshot.stillCurrent(), true);
  snapshot.close();
  assert.doesNotThrow(() => snapshot.close());
  assert.equal(snapshot.stillCurrent(), false);
});
