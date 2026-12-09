import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createSessionSyncWorkerTracker, syncSessionProjections, unchangedSessionSync } from "../src/session-sync.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { SessionSyncState } from "../src/session-sync-state.js";
import { QmdMemoryRuntime } from "../src/runtime.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { fakeSessionIndex, sqliteSessionState } from "./helpers/session-index.js";
import { tempDir } from "./helpers/temp-dir.js";

async function fixture(t: test.TestContext) {
  const root = await tempDir(t, "session-change-check-");
  const state = join(root, "agents", "main", "unblock-memory");
  await mkdir(state, { recursive: true });
  const indexPath = join(state, "index.sqlite");
  const sqlite = sqliteSessionState(join(state, MEMORY_DATABASE), "main", state);
  t.after(sqlite.close);
  const fake = fakeSessionIndex({ path: indexPath });
  const params = {
    databasePath: join(root, "openclaw-agent.sqlite"), state: sqlite.store,
    agentId: "main", agentName: "main", timezone: "UTC", chatTypes: ["channel", "group"] as const,
  };
  const db = createAgentDatabase(params.databasePath);
  insertSession(db, { sessionId: "conversation", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Keep this decision." } } });
  insertSession(db, { sessionId: "empty", chatType: "group" });
  db.close();
  const run = (overrides: Partial<Parameters<typeof syncSessionProjections>[0]> = {}) =>
    syncSessionProjections({ ...params, index: fake.index, ...overrides });
  const append = (role: string, content: string, chat = "conversation") => {
    const db = new DatabaseSync(params.databasePath);
    try {
      const row = db.prepare("SELECT MAX(seq) AS seq FROM transcript_events WHERE session_id = ?").get(chat);
      const seq = Number(row?.seq ?? 0) + 1;
      db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, 4000)")
        .run(chat, seq, JSON.stringify({ type: "message", message: { role, content } }));
      db.prepare("INSERT INTO session_transcript_active_events VALUES (?, ?, ?, ?)").run(chat, seq - 1, seq, seq - 1);
    } finally { db.close(); }
  };
  return { root, indexPath, params, sqlite, fake, run, append, calls: () => fake.stats.embeds };
}

test("quiet checks avoid manager initialization, persist empty sessions, and respect force", async (t) => {
  const f = await fixture(t);
  const first = await f.run();
  assert.ok(first.manifest.ignoredSessions?.empty);
  const quiet = await unchangedSessionSync(f.params, f.indexPath);
  assert.equal(quiet?.skipReason, "no_changes");
  assert.equal(quiet?.lastIndexedAt, first.result.lastIndexedAt);
  assert.equal((await f.run()).result.embedded, 0);
  assert.equal(f.calls(), 1);
  const cfg = { agents: { defaults: { userTimezone: "UTC" }, entries: { main: { agentDir: f.root, workspace: f.root } } } };
  const runtime = new QmdMemoryRuntime([{ name: "sessions", kind: "sessions", chatTypes: ["channel", "group"],
    maxExpandedTokens: 500, syncIntervalMinutes: 60 }], { stateRoot: f.root });
  t.after(() => runtime.close());
  let managerCalls = 0;
  Object.defineProperty(runtime, "getMemorySearchManager", { value: async () => {
    managerCalls++;
    return { manager: { syncSessions: () => f.run({ force: true }).then(r => r.result) } };
  } });
  const wait = async () => {
    for (let i = 0; i < 200; i++) {
      const status = await runtime.sessionSyncStatus("main");
      if (status.status === "completed" || status.status === "failed") return status;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error("sync did not finish");
  };
  const reads = t.mock.method(SessionSyncState.prototype, "readManifest");
  await runtime.startSessionSync({ cfg, agentId: "main" });
  const status = await wait();
  assert.equal(status.status, "completed");
  if (status.status === "completed") assert.equal(status.skipReason, "no_changes");
  assert.equal(managerCalls, 0);
  assert.equal(reads.mock.callCount(), 0, "neither the quiet check nor routine cleanup loads the manifest");
  reads.mock.restore();
  await runtime.startSessionSync({ cfg, agentId: "main" }, true);
  assert.equal((await wait()).status, "completed");
  assert.equal(managerCalls, 1);
});

test("QMD session retention honors automation opt-in, last activity and elapsed age without modifying host history", async t => {
  const f = await fixture(t);
  const day = 86_400_000, now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  using db = new DatabaseSync(f.params.databasePath);
  db.exec(`ALTER TABLE session_windows ADD COLUMN updated_at INTEGER;
    ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER;
    ALTER TABLE session_windows ADD COLUMN spawned_by TEXT;
    CREATE TABLE session_nodes(session_key TEXT PRIMARY KEY,current_session_id TEXT,created_via TEXT,entry_json TEXT)`);
  const message = (text: string) => ({ type: "message", message: { role: "user", content: text } });
  for (const [id, key] of [
    ["cron", "agent:main:cron:job:run:1"], ["subagent", "agent:main:subagent:child"],
    ["heartbeat", "agent:main:custom-heartbeat"], ["spawned", "agent:main:custom-child"], ["ordinary", "agent:main:slack:channel:cron"],
  ]) {
    insertSession(db, { sessionId: id!, chatType: "channel", message: message(`Session ${id}`) });
    db.prepare("UPDATE session_windows SET session_key=?,updated_at=? WHERE session_id=?").run(key!, now, id!);
  }
  db.prepare("INSERT INTO session_nodes VALUES ('agent:main:custom-heartbeat','heartbeat','internal',?)")
    .run(JSON.stringify({ heartbeatIsolatedBaseSessionKey: "agent:main:main" }));
  db.exec("UPDATE session_windows SET spawned_by='agent:main:main' WHERE session_id='spawned'");
  db.prepare("UPDATE session_windows SET transcript_updated_at=? WHERE session_id='ordinary'").run(now - 1000);
  const writeModes: string[] = [];
  const index = { ...f.fake.index, mutateBatch: (mode: "removed" | "superseded", mutate: () => Promise<number | undefined>) => {
    writeModes.push(mode); return mutate();
  } };
  const run = (settings: { includeAutomation?: boolean; maxAgeDays?: number } = {}) => f.run({ index, ...settings });
  const defaults = await run();
  assert.deepEqual(Object.keys(defaults.manifest.sessions).sort(), ["conversation", "ordinary"], "default omits only standalone automation");
  assert.equal(await unchangedSessionSync({ ...f.params, includeAutomation: true }, f.indexPath), undefined);
  const all = await run({ includeAutomation: true, maxAgeDays: 0 });
  assert.deepEqual(Object.keys(all.manifest.sessions).sort(), ["conversation", "cron", "heartbeat", "ordinary", "spawned", "subagent"]);
  const removedAutomation = await run();
  assert.equal(removedAutomation.result.removed, 4);
  assert.equal(writeModes.at(-1), "removed");
  assert.equal(f.fake.documents.size, 2);
  assert.equal(await unchangedSessionSync({ ...f.params, maxAgeDays: 1 }, f.indexPath), undefined);
  const retained = await run({ maxAgeDays: 1 });
  assert.equal(retained.result.removed, 1);
  assert.deepEqual(Object.keys(retained.manifest.sessions), ["ordinary"], "old creation time doesn't hide recent activity");
  assert.equal(writeModes.at(-1), "removed");
  assert.equal((await unchangedSessionSync({ ...f.params, maxAgeDays: 1 }, f.indexPath))?.skipReason, "no_changes");
  t.mock.timers.setTime(now + day + 1);
  assert.equal(await unchangedSessionSync({ ...f.params, maxAgeDays: 1 }, f.indexPath), undefined, "aging alone invalidates the quiet check");
  assert.equal((await run({ maxAgeDays: 1 })).result.removed, 1);
  assert.equal(f.fake.documents.size, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM transcript_events").get()?.n, 6, "the lossless source is untouched");
  assert.deepEqual(Object.keys((await run({ maxAgeDays: 0 })).manifest.sessions).sort(), ["conversation", "ordinary"]);
});

test("retention preserves human heartbeat keys and reads recent clocks only from the matching window", async t => {
  const f = await fixture(t);
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  using db = new DatabaseSync(f.params.databasePath);
  db.exec(`ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER;
    CREATE TABLE session_nodes(session_key TEXT,current_session_id TEXT,created_via TEXT,entry_json TEXT,last_activity_at INTEGER,last_interaction_at INTEGER)`);
  for (const [id, key] of [["human", "heartbeat"], ["current", "inbox"], ["prior", "inbox"],
    ["duplicate", "dup"], ["old-human", "shared-key"], ["new-cron", "shared-key"]]) {
    insertSession(db, { sessionId: id!, chatType: "channel", message: { type: "message", message: { role: "user", content: `Human ${id}` } } });
    db.prepare("UPDATE session_windows SET session_key=?,transcript_updated_at=1 WHERE session_id=?").run(`agent:main:${key}`, id!);
  }
  db.prepare("UPDATE transcript_events SET created_at=? WHERE session_id IN ('human','duplicate')").run(now - 1000);
  const node = db.prepare("INSERT INTO session_nodes VALUES (?,?,?,'{}',?,?)");
  node.run("agent:main:heartbeat", "human", "channel", null, null);
  node.run("agent:main:inbox", "current", "channel", now - 2000, null);
  node.run("agent:main:dup", "duplicate", "channel", null, null);
  node.run("agent:main:dup", "duplicate", "channel", null, null);
  node.run("agent:main:shared-key", "new-cron", "cron", null, now - 2000);

  const all = await f.run({ maxAgeDays: 0 });
  assert.deepEqual(Object.keys(all.manifest.sessions).sort(), ["conversation", "current", "duplicate", "human", "old-human", "prior"]);
  const retained = await f.run({ maxAgeDays: 1 });
  assert.deepEqual(Object.keys(retained.manifest.sessions).sort(), ["current", "duplicate", "human"]);
  const duplicate = retained.manifest.sessions.duplicate!;
  assert.equal(JSON.parse(duplicate.sourceFingerprint!).activeEventCount, 1);
});

test("a channel-only projection withdraws a window whose primary conversation is direct", async t => {
  const f = await fixture(t);
  const run = () => f.run({ chatTypes: ["channel"] });
  assert.ok((await run()).manifest.sessions.conversation);
  using db = new DatabaseSync(f.params.databasePath);
  db.exec("UPDATE conversations SET kind='direct' WHERE conversation_id='conversation-conversation'");
  assert.equal((await run()).result.removed, 1);
  assert.equal(f.fake.documents.size, 0);
});

test("rotating a custom isolated heartbeat does not make its historical window projectable", async t => {
  const f = await fixture(t);
  using db = new DatabaseSync(f.params.databasePath);
  db.exec(`CREATE TABLE session_nodes(session_key TEXT PRIMARY KEY,current_session_id TEXT,created_via TEXT,entry_json TEXT);
    INSERT INTO session_nodes VALUES ('agent:main:custom-pulse','conversation','internal','{"heartbeatIsolatedBaseSessionKey":"agent:main:main"}');
    UPDATE session_windows SET session_key='agent:main:custom-pulse' WHERE session_id='conversation'`);
  assert.deepEqual(Object.keys((await f.run()).manifest.sessions), []);
  insertSession(db, { sessionId: "rotated-heartbeat", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "New isolated heartbeat window." } } });
  db.exec(`UPDATE session_windows SET session_key='agent:main:custom-pulse' WHERE session_id='rotated-heartbeat';
    UPDATE session_nodes SET current_session_id='rotated-heartbeat'`);
  assert.deepEqual(Object.keys((await f.run()).manifest.sessions), []);
  assert.equal(f.fake.documents.size, 0);
});

test("assistant-only additions index; filtered events only advance the source checkpoint", async (t) => {
  const f = await fixture(t);
  const first = await f.run();
  f.append("toolResult", "tool output must not be indexed");
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  const filtered = await f.run();
  assert.equal(filtered.result.skipReason, "no_indexable_changes");
  assert.equal(filtered.result.lastIndexedAt, first.result.lastIndexedAt);
  assert.equal(f.calls(), 1);
  assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");
  f.append("assistant", "The final answer arrived after the human message.");
  const answer = await f.run();
  assert.equal(answer.result.updated, 1);
  assert.equal(f.calls(), 2);
  assert.match(f.fake.content(answer.manifest.sessions.conversation!.documentPath)!, /final answer/);
});

test("rewrites, removals, config changes and missing projections invalidate skipping", async (t) => {
  const f = await fixture(t);
  const first = await f.run();
  assert.equal(await unchangedSessionSync({ ...f.params, timezone: "America/New_York" }, f.indexPath), undefined);
  // A projected document vanishing from QMD bumps the collection generation and rewrites the index file.
  f.fake.documents.clear();
  f.fake.externalChange();
  await writeFile(f.indexPath, "external index mutation");
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  const replacesBefore = f.fake.stats.replaces;
  await f.run();
  assert.equal(f.fake.stats.replaces, replacesBefore + 1, "a generation mismatch reconciles");
  assert.match(f.fake.content(first.manifest.sessions.conversation!.documentPath)!, /Keep this decision/);
  const db = new DatabaseSync(f.params.databasePath);
  db.prepare("UPDATE transcript_rewrite_watermarks SET generation = 'rewritten' WHERE session_id = 'conversation'").run();
  db.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'conversation'")
    .run(JSON.stringify({ type: "message", message: { role: "user", content: "Corrected decision." } }));
  db.close();
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  assert.equal((await f.run()).result.updated, 1);
  const removed = new DatabaseSync(f.params.databasePath);
  removed.prepare("DELETE FROM session_windows WHERE session_id = 'conversation'").run();
  removed.close();
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  assert.equal((await f.run()).result.removed, 1);
  await unlink(f.indexPath);
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  assert.equal((await f.run()).result.embedded, 1);
});

test("failed/incomplete indexing cannot certify a skip; arrivals during indexing remain pending", async (t) => {
  const f = await fixture(t);
  await f.run();
  f.append("user", "New question");
  const before = f.sqlite.state.readManifest();
  f.fake.hooks.embed = () => { throw Error("embedding failed"); };
  await assert.rejects(f.run(), /embedding failed/);
  delete f.fake.hooks.embed;
  const incomplete = f.sqlite.state.readManifest();
  assert.equal(incomplete.sessions.conversation?.maxSeq, 2, "metadata follows the already-committed QMD document");
  assert.equal(incomplete.lastSuccessfulSyncAt, before.lastSuccessfulSyncAt, "failed embedding cannot acknowledge a successful sync");
  assert.equal(incomplete.indexSignature, undefined, "a readable manifest is not a quiet-check receipt");
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  f.fake.hooks.ready = () => false;
  await f.run();
  delete f.fake.hooks.ready;
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  f.fake.hooks.embed = () => { f.append("assistant", "Concurrent answer"); return 1; };
  await f.run();
  delete f.fake.hooks.embed;
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  await f.run();
  assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");
  await writeFile(`${f.indexPath}-wal`, "external index mutation");
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  f.fake.hooks.ready = async () => {
    await writeFile(`${f.indexPath}-wal`, "mutation during readiness validation");
    return true;
  };
  await f.run();
  delete f.fake.hooks.ready;
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  await f.run();
  assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");
});

test("excluded DMs do not trigger work and first eligible conversations do", async (t) => {
  const f = await fixture(t);
  await f.run();
  const db = new DatabaseSync(f.params.databasePath);
  insertSession(db, { sessionId: "private", chatType: "direct",
    message: { type: "message", message: { role: "user", content: "Private" } } });
  db.close();
  assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");
  const next = new DatabaseSync(f.params.databasePath);
  insertSession(next, { sessionId: "new", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "New conversation" } } });
  next.close();
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  assert.equal((await f.run()).result.updated, 1);
});

test("a legacy manifest never certifies the quiet check before the projected pipeline reconciles", async (t) => {
  const f = await fixture(t);
  const synced = await f.run();
  const legacy = structuredClone(synced.manifest);
  delete legacy.generation;
  f.sqlite.state.writeManifest(legacy);
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
  await f.run();
  assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");
});

test("initial sync with failures records failedSessions, leaves lastSuccessfulSyncAt unset, never certifies skip, and clears once healthy", async (t) => {
  const f = await fixture(t);
  const db = new DatabaseSync(f.params.databasePath);
  db.prepare("UPDATE transcript_events SET event_json = '{broken' WHERE session_id = 'conversation'").run();
  db.close();

  const failedFirst = await f.run();
  assert.equal(failedFirst.result.failed, 1);
  assert.equal(failedFirst.result.lastSuccessfulSyncAt, undefined);
  assert.equal(failedFirst.manifest.lastSuccessfulSyncAt, undefined);
  assert.equal(failedFirst.manifest.indexSignature, undefined);
  assert.equal(failedFirst.manifest.sessions.conversation, undefined);
  assert.equal(typeof failedFirst.manifest.failedSessions?.conversation, "string");
  assert.deepEqual(f.sqlite.state.readManifest().failedSessions, failedFirst.manifest.failedSessions);
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);

  const repairedDb = new DatabaseSync(f.params.databasePath);
  repairedDb.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'conversation'")
    .run(JSON.stringify({ type: "message", message: { role: "user", content: "Repaired decision." } }));
  repairedDb.close();

  const repaired = await f.run();
  assert.equal(repaired.result.failed, 0);
  assert.equal(repaired.result.updated, 1);
  assert.equal(repaired.manifest.failedSessions, undefined);
  assert.equal(f.sqlite.state.readManifest().failedSessions, undefined);
  assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");

  // Even with a valid indexSignature and lastSuccessfulSyncAt, non-empty failedSessions must invalidate skip.
  const tampered = structuredClone(repaired.manifest);
  tampered.failedSessions = { conversation: "stale-failed-fingerprint" };
  f.sqlite.state.writeManifest(tampered);
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined);
});

test("an incremental pass whose collection changed while its worker projected reconciles instead of certifying a stale plan",
  async (t) => {
    const f = await fixture(t);
    const db = new DatabaseSync(f.params.databasePath);
    insertSession(db, { sessionId: "other", chatType: "channel",
      message: { type: "message", message: { role: "user", content: "Second thread." } } });
    db.close();
    const first = await f.run();
    const unchangedA = first.manifest.sessions.conversation!.documentPath;
    f.append("user", "A new decision for B.", "other");
    // Another writer deletes unchanged document A right after the pass captured the generation, while its worker
    // projects changed B: the incremental plan ("A is unchanged, skip it") is now stale.
    const live = f.fake.index.generation;
    let calls = 0;
    f.fake.index.generation = async () => {
      const generation = await live();
      if (++calls === 1) { f.fake.documents.delete(unchangedA); f.fake.externalChange(); }
      return generation;
    };
    const replacesBefore = f.fake.stats.replaces;
    const synced = await f.run();
    assert.equal(f.fake.stats.replaces, replacesBefore + 1, "the stale incremental plan re-ran as a full reconcile");
    assert.match(f.fake.content(unchangedA)!, /Keep this decision/u, "A is recovered, not certified as present while missing");
    assert.match(f.fake.content(synced.manifest.sessions.other!.documentPath)!, /new decision for B/u);
    assert.equal(synced.manifest.generation, await live());
    // The certified manifest now matches the collection, so the quiet check's `no_changes` is truthful.
    assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");
  });

test("the quiet check re-proves the index signature after its worker returns, never certifying a mid-check mutation",
  async (t) => {
    const f = await fixture(t);
    await f.run();
    assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");
    const workers = createSessionSyncWorkerTracker();
    let liveWorkers!: (count: number) => void;
    const mutated = new Promise<number>(resolve => { liveWorkers = resolve; });
    const state = { read: () => {
      // Runs inside the slot-held builder: the signature pre-check follows synchronously, then the worker spawns.
      // Mutate only once the builder returned, so the pre-check passed and the quiet worker is already reading.
      queueMicrotask(() => {
        writeFileSync(f.indexPath, "external index mutation during the quiet worker");
        liveWorkers(workers.size);
      });
      return f.sqlite.store.read();
    } };
    const pending = unchangedSessionSync({ ...f.params, state, workers }, f.indexPath);
    assert.equal(await mutated, 1, "the index changed only after the pre-check passed and the quiet worker spawned");
    assert.equal(await pending, undefined, "a changed signature refuses `no_changes` so a real sync runs");
  });

test("a document retracted by another writer during embed() is never certified: no quiet no_changes, and the next sync restores it", async (t) => {
  const f = await fixture(t);
  const db = new DatabaseSync(f.params.databasePath);
  for (let i = 0; i < 23; i++) {
    insertSession(db, { sessionId: `s${i}`, chatType: "channel",
      message: { type: "message", message: { role: "user", content: `Decision ${i}` } } });
  }
  db.close();
  const first = await f.run();
  assert.equal(f.fake.documents.size, 24);
  const victim = first.manifest.sessions.s7!.documentPath;
  // An incremental run upserts one changed session; while it embeds, another writer retracts an unchanged one.
  f.append("user", "One more turn.");
  f.fake.hooks.embed = async () => {
    delete f.fake.hooks.embed;
    assert.ok(await f.fake.index.retract(victim));
    return 1;
  };
  const raced = await f.run();
  assert.equal(raced.result.updated, 1);
  assert.equal(f.fake.documents.size, 23, "the foreign retraction landed during embed()");
  assert.equal(Object.keys(raced.manifest.sessions).length, 24);
  assert.notEqual(raced.manifest.generation, await f.fake.index.generation(), "the foreign generation is not adopted");
  assert.equal(raced.manifest.indexSignature, undefined, "the foreign-mutated index file is not certified");
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined, "the quiet check cannot hide the gap");
  const repaired = await f.run();
  assert.equal(f.fake.documents.size, 24, "the next sync reconciles QMD back to every session");
  assert.ok(f.fake.content(victim)?.includes("Decision 7"));
  assert.equal(repaired.manifest.generation, await f.fake.index.generation());
  assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");
});

/** 24 certified sessions (`conversation` plus s0..s22) in QMD and the manifest. */
async function twentyFourSessions(t: test.TestContext) {
  const f = await fixture(t);
  const db = new DatabaseSync(f.params.databasePath);
  for (let i = 0; i < 23; i++) {
    insertSession(db, { sessionId: `s${i}`, chatType: "channel",
      message: { type: "message", message: { role: "user", content: `Decision ${i}` } } });
  }
  db.close();
  const first = await f.run();
  assert.equal(f.fake.documents.size, 24);
  return { f, victim: first.manifest.sessions.s7!.documentPath };
}

async function assertRaceNotCertified(f: Awaited<ReturnType<typeof fixture>>, victim: string,
  raced: Awaited<ReturnType<typeof syncSessionProjections>>) {
  assert.equal(f.fake.documents.size, 23, "the foreign retraction landed");
  assert.equal(Object.keys(raced.manifest.sessions).length, 24);
  assert.notEqual(raced.manifest.generation, await f.fake.index.generation(), "the foreign generation is not adopted");
  assert.equal(await unchangedSessionSync(f.params, f.indexPath), undefined, "the quiet check cannot hide the gap");
  const repaired = await f.run();
  assert.equal(f.fake.documents.size, 24, "the next sync reconciles QMD back to every session");
  assert.ok(f.fake.content(victim)?.includes("Decision 7"));
  assert.equal(repaired.manifest.generation, await f.fake.index.generation());
  assert.equal((await unchangedSessionSync(f.params, f.indexPath))?.skipReason, "no_changes");
}

test("a document retracted by another writer between this run's own upserts is never adopted as its own write",
  async (t) => {
    const { f, victim } = await twentyFourSessions(t);
    // Two changed sessions: another writer retracts unchanged s7 after the first upsert, before the second.
    f.append("user", "One more turn.");
    f.append("user", "Another turn.", "s0");
    const upsert = f.fake.index.upsert;
    let upserts = 0;
    f.fake.index.upsert = async document => {
      const changed = await upsert(document);
      if (++upserts === 1) assert.ok(await f.fake.index.retract(victim));
      return changed;
    };
    const raced = await f.run();
    f.fake.index.upsert = upsert;
    assert.equal(raced.result.updated, 2);
    assert.equal(raced.manifest.indexSignature, undefined, "the foreign-mutated index file is not certified");
    await assertRaceNotCertified(f, victim, raced);
  });

test("a document retracted by another writer after the post-embed generation read is never certified", async (t) => {
  const { f, victim } = await twentyFourSessions(t);
  f.append("user", "One more turn.");
  // Another writer retracts unchanged s7 right after the first generation read that follows embed() returns, i.e.
  // before the index file signature is captured (or, once the check moved past the capture, right after it).
  let embedded = false;
  f.fake.hooks.embed = () => { embedded = true; return 1; };
  const live = f.fake.index.generation;
  f.fake.index.generation = async () => {
    const generation = await live();
    if (embedded) { embedded = false; void f.fake.index.retract(victim); }
    return generation;
  };
  const raced = await f.run();
  delete f.fake.hooks.embed;
  f.fake.index.generation = live;
  assert.equal(raced.result.updated, 1);
  await assertRaceNotCertified(f, victim, raced);
});
