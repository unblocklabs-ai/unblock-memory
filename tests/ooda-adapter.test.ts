import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { CanonicalEvent, OodaPluginApi, OodaService, OodaTool, Principal, SessionRecord, ToolCallContext,
  TranscriptCommitEvent, WakeContributor } from "@unblocklabs/ooda-sdk";
import type { QMDStore } from "@unblocklabs/qmd";
import { upsertCrystal } from "../src/memory-crystals.js";
import { MEMORY_DATABASE, openMemoryDatabase } from "../src/memory-database.js";
import oodaPlugin from "../src/ooda-plugin.js";
import { OodaSqliteTranscriptAdapter, type OodaSession, type OodaTranscriptEntry } from "../src/ooda-transcript-adapter.js";

const TIME = 1_765_000_000_000;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "unblock-memory-ooda-"));
  const path = join(root, "ooda.db");
  const db = new DatabaseSync(path);
  const adapter = new OodaSqliteTranscriptAdapter(path);
  t.after(() => {
    adapter.close();
    db.close();
    rmSync(root, { recursive: true });
  });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversations (
      conversation_id TEXT PRIMARY KEY, medium TEXT NOT NULL, account_id TEXT, chat_type TEXT NOT NULL,
      native_channel_id TEXT, native_peer_id TEXT, thread_id TEXT, label TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, session_key TEXT UNIQUE NOT NULL, conversation_id TEXT NOT NULL,
      lane TEXT NOT NULL, parent_session_id TEXT, active_leaf_event_id TEXT, rewrite_generation INTEGER NOT NULL,
      status TEXT NOT NULL, title TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE events (
      event_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, parent_event_id TEXT,
      run_id TEXT, kind TEXT NOT NULL, role TEXT NOT NULL, sender_id TEXT, sender_name TEXT, trust_tier TEXT NOT NULL,
      visibility_json TEXT NOT NULL, payload_json TEXT NOT NULL, occurred_at INTEGER NOT NULL,
      observed_at INTEGER NOT NULL, idempotency_key TEXT, UNIQUE(session_id, seq)
    ) STRICT;
    INSERT INTO conversations VALUES
      ('conv', 'slack', 'default', 'direct', 'D123', 'U123', '1735000000.01', NULL, ${TIME}, ${TIME}),
      ('jobs', 'cron', NULL, 'internal', NULL, NULL, NULL, NULL, ${TIME}, ${TIME});
    INSERT INTO sessions VALUES
      ('session', 'slack:direct:U123', 'conv', 'user', NULL, 'active', 1, 'active', NULL, ${TIME}, ${TIME}),
      ('empty', 'cron:nightly', 'jobs', 'cron', NULL, NULL, 1, 'idle', NULL, ${TIME}, ${TIME});
  `);
  function event(id: string, seq: number, parent: string | null, role: "user" | "assistant" | "system", text: string,
    visibility: Record<string, unknown> = {}, sessionId = "session", kind: CanonicalEvent["kind"] = role) {
    db.prepare(`INSERT INTO events VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 'internal', ?, ?, ?, ?, NULL)`)
      .run(id, sessionId, seq, parent, kind, role, role === "user" ? "U123" : null, role === "user" ? "Sam" : null,
        JSON.stringify(visibility), JSON.stringify({ text }), TIME + seq, TIME + seq + 10);
  }
  event("first", 1, null, "user", "The lantern color is cobalt 🦋.");
  event("abandoned", 2, "first", "assistant", "The abandoned calendula protocol.");
  event("hidden", 3, "first", "user", "Unpublished magenta scratchpad", { isHidden: true });
  event("active", 4, "hidden", "assistant", "The lantern runs on cerulean batteries.");
  return { root, path, db, adapter, event };
}

test("read-only SQLite adapter follows parent order and fences visible deltas on rewrite", t => {
  const { adapter, db, event } = fixture(t);
  const session = adapter.listSessions().find(s => s.sessionId === "session")!;
  assert.equal(session.sessionKey, "slack:direct:U123");
  assert.equal(session.nativePeerId, "U123");
  assert.equal(session.threadId, "1735000000.01");
  assert.deepEqual(adapter.readActiveBranch("session")?.entries.map(e => e.eventId), ["first", "hidden", "active"]);
  const first = adapter.readVisibleDelta({ sessionId: "session", maxBytes: Buffer.byteLength("The lantern color is cobalt 🦋.") });
  assert.equal(first.status, "ok");
  assert.equal(first.hasMore, true);
  assert.equal(first.entries.length, 1);
  assert.deepEqual(first.entries[0], {
    eventId: "first", seq: 1, kind: "user", role: "user", text: "The lantern color is cobalt 🦋.",
    senderId: "U123", senderName: "Sam", occurredAt: TIME + 1, observedAt: TIME + 11, visibility: {},
  });
  const second = adapter.readVisibleDelta({ sessionId: "session", cursor: first.cursor, maxMessages: 1 });
  assert.equal(second.entries[0]?.seq, 4);
  assert.equal(second.hasMore, false);
  assert.equal(adapter.readVisibleDelta({ sessionId: "session", maxBytes: 1 }).status, "unavailable");
  assert.equal(adapter.readVisibleDelta({ sessionId: "missing" }).status, "missing");
  assert.deepEqual(adapter.readVisibleDelta({ sessionId: "empty" }).entries, []);
  assert.equal(adapter.readVisibleDelta({ sessionId: "empty" }).status, "ok");

  db.prepare("UPDATE sessions SET active_leaf_event_id = ?, rewrite_generation = ? WHERE session_id = ?")
    .run("abandoned", 2, "session");
  assert.deepEqual(adapter.readVisibleDelta({ sessionId: "session", cursor: second.cursor }), {
    status: "reset", rewriteGeneration: "2", cursor: null, hasMore: false, entries: [],
  });
  assert.deepEqual(adapter.readVisibleDelta({ sessionId: "session" }).entries.map(e => e.seq), [1, 2]);

  event("detached", 1, null, "user", "Not on an active branch.", {}, "empty");
  assert.deepEqual(adapter.readVisibleDelta({ sessionId: "empty" }).entries, []);
  db.prepare("UPDATE events SET parent_event_id = 'abandoned' WHERE event_id = 'first'").run();
  assert.equal(adapter.readVisibleDelta({ sessionId: "session" }).status, "unavailable");
});

test("SQLite freshness keeps forward appends but rejects rewritten, truncated, archived and missing sessions", t => {
  const { adapter, db, event } = fixture(t);
  const snapshot = adapter.readActiveBranch("session")!.session;
  event("next", 5, "active", "user", "A new turn.");
  db.exec(`UPDATE sessions SET active_leaf_event_id = 'next', updated_at = ${TIME + 5} WHERE session_id = 'session'`);
  assert.equal(adapter.isCurrent(snapshot), true, "the appended turn must not hide the indexed prefix");

  db.exec("UPDATE sessions SET rewrite_generation = 2 WHERE session_id = 'session'");
  assert.equal(adapter.isCurrent(snapshot), false, "a generation change invalidates even a higher sequence");
  db.exec("UPDATE sessions SET rewrite_generation = 1, active_leaf_event_id = 'first' WHERE session_id = 'session'");
  assert.equal(adapter.isCurrent(snapshot), false, "the active branch no longer covers the indexed sequence");
  db.exec("UPDATE sessions SET active_leaf_event_id = 'next', status = 'archived' WHERE session_id = 'session'");
  assert.equal(adapter.isCurrent(snapshot), false);
  db.exec("DELETE FROM sessions WHERE session_id = 'session'");
  assert.equal(adapter.isCurrent(snapshot), false);
});

test("OODA service syncs SQLite and workspace to real QMD, grounds wakes, and withholds stale or foreign branches", async t => {
  const { root, db, adapter, event } = fixture(t);
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, "memory", "nested"), { recursive: true });
  mkdirSync(join(workspace, "knowledge"), { recursive: true });
  writeFileSync(join(workspace, "MEMORY.md"), "# Dispatch\n\nThe topaz checklist is ready.");
  writeFileSync(join(workspace, "memory", "nested", "notes.md"), "# Notes\n\nThe vermilion receipt is archived.");
  writeFileSync(join(workspace, "knowledge", "rules.md"), "# Rules\n\nThe carnelian rule is weekly.");
  const tools = new Map<string, OodaTool>();
  let service: OodaService | undefined;
  let wake: WakeContributor | undefined;
  let onCommit: ((ev: TranscriptCommitEvent) => void | Promise<void>) | undefined;
  let syncs = 0;
  const principal: Principal = { medium: "slack", accountId: "default", chatType: "direct", userId: "U123",
    userName: "Sam", threadId: "1735000000.01", trustTier: "trusted_operator" };
  const unexpected = () => assert.fail("Unexpected host call");

  // The mock only bridges the host API. Source rows, branch selection, projection, QMD and tools are real.
  const rawSession = (s: OodaSession): SessionRecord => ({
    ...s, lane: s.medium === "cron" ? "cron" : "user", parentSessionId: null, status: "active", title: null,
  });
  const rawConversation = (s: OodaSession) => ({ ...s, label: null });
  const rawEvent = (id: string, { text, ...entry }: OodaTranscriptEntry, parentEventId: string | null): CanonicalEvent =>
    ({ ...entry, sessionId: id, parentEventId, runId: null, idempotencyKey: null, trustTier: "internal", payload: { text } });
  const api: OodaPluginApi = {
    host: {
      sdkApiVersion: 1, sdkMinorVersion: 0, agentId: "main", agentName: "Main", workspace, stateDir: root, timezone: "UTC",
      defaults: { thinkingLevel: "off", autoApproveRunnerPrompts: false, claudeIdleTimeoutSec: 60 },
      pluginConfig: { embeddings: false, decisionModel: { enabled: false }, people: { enabled: true } },
      logger: { debug() {}, info() {}, warn(message) { t.diagnostic(message); }, error: unexpected },
      children: { onEvent: unexpected, setCardMessageId: unexpected },
      commitIngress: unexpected, dispatchTurn: unexpected, isSessionRunning: unexpected, steerSession: unexpected,
      abortSession: unexpected, executeTool: unexpected, listTools: unexpected, recordOutboundIntent: unexpected,
      transcripts: {
        agentId: "main",
        listSessions: () => { syncs++; return adapter.listSessions().map(rawSession); },
        getSession: id => {
          const found = adapter.listSessions().find(s => s.sessionId === id);
          return found ? rawSession(found) : null;
        },
        getSessionByKey: unexpected,
        getConversation: id => {
          const found = adapter.listSessions().find(s => s.conversationId === id);
          return found ? rawConversation(found) : null;
        },
        readActiveBranch: (id, options) => {
          const branch = adapter.readActiveBranch(id);
          if (!branch) return null;
          return { session: rawSession(branch.session), conversation: rawConversation(branch.session),
            rewriteGeneration: branch.session.rewriteGeneration, maxSeq: branch.session.maxSeq,
            events: branch.entries.map((entry, index) => rawEvent(id, entry, branch.entries[index - 1]?.eventId ?? null))
              .filter(event => event.seq >= (options?.fromSeq ?? 0)).slice(0, options?.limit),
          };
        },
        readVisibleDelta: options => {
          const { entries, ...page } = adapter.readVisibleDelta(options);
          return { ...page, events: entries.map(entry => rawEvent(options.sessionId, entry, null)) };
        },
        onCommitted(listener) { onCommit = listener; return () => { onCommit = undefined; }; },
      },
    },
    registerMedium: unexpected, registerRunner: unexpected, registerObservationSink: unexpected,
    registerTool: tool => { tools.set(tool.name, tool); },
    registerService: registered => { service = registered; },
    registerWakeContributor: contributor => { wake = contributor; },
  };
  await oodaPlugin.register(api);
  assert.equal(service?.id, "unblock-memory-sync");
  assert.equal(wake?.id, "unblock-memory-whisperers");
  assert.deepEqual(wake?.lanes, ["user", "cron", "heartbeat", "subagent"]);
  const ctx: ToolCallContext = { agentId: "main", sessionId: "session", sessionKey: "slack:direct:U123", conversationId: "conv",
    lane: "user", runId: "run", workspace, principal };
  const cron: ToolCallContext = { ...ctx, sessionId: "empty", sessionKey: "cron:nightly", conversationId: "jobs", lane: "cron",
    principal: { medium: "cron", chatType: "internal" } };
  async function call(name: string, params: Record<string, unknown> = {}, context = ctx) {
    const tool = tools.get(name);
    assert.ok(tool, name);
    assert.equal(JSON.parse(JSON.stringify(tool.parameters)).type, "object");
    const result = await tool.execute(params, context);
    assert.equal(result.isError, undefined, result.content.find(item => item.type === "text")?.text);
    assert.ok(result.details);
    return result.details;
  }
  const search = async (query: string, context = ctx) =>
    (await call("memory_search", { query }, context)).results as Array<{ citation: string; path: string; snippet: string }>;
  const recall = (prompt: string, context = ctx) => wake!.contribute({
    ...context, prompt, recentEvents: [], deadlineMs: 2_500, contextStrategy: "situated",
  });
  async function commit(event: Omit<TranscriptCommitEvent, "sessionId" | "conversationId">) {
    assert.ok(onCommit);
    await onCommit({ sessionId: "session", conversationId: "conv", ...event });
  }
  async function waitForIndexed(query: string, citation: string) {
    for (let i = 0; i < 40; i++) {
      if ((await search(query))[0]?.citation === citation) return;
      await delay(50);
    }
    assert.fail(`No indexed result for ${citation}`);
  }

  await service.start();
  try {
    assert.equal((await call("memory_sync_status")).running, false);
    assert.ok((await call("memory_diagnostics")).index);
    assert.equal((await call("memory_sync_sessions")).status, "ok");
    const [note] = await search("topaz");
    assert.equal(note?.citation, "MEMORY.md");
    assert.match(String((await call("memory_get", { path: note!.path })).text), /The topaz checklist is ready\./u);
    assert.equal((await search("vermilion"))[0]?.citation, "memory/nested/notes.md");
    assert.equal((await search("carnelian"))[0]?.citation, "knowledge/rules.md");
    const [hit] = await search("cerulean");
    assert.equal(hit?.citation, "session:4");
    assert.match(hit!.snippet, /The lantern runs on cerulean batteries\./u);
    const visible = await call("memory_get", { path: "session:4" });
    assert.equal(visible.path, hit!.path);
    assert.equal(visible.occurredAt, new Date(TIME + 4).toISOString());
    assert.equal(visible.observedAt, new Date(TIME + 14).toISOString());
    assert.match(String(visible.text), /The lantern runs on cerulean batteries\./u);
    assert.equal((await call("memory_get", { path: hit!.path }, cron)).status, "missing");
    assert.deepEqual(await search("cerulean", cron), []);
    assert.deepEqual(await search("calendula"), []);
    assert.deepEqual(await search("scratchpad"), []);
    assert.match((await recall("cerulean"))?.contextBlocks?.[0] ?? "", /<memory_recall>[\s\S]*cerulean batteries.*\(session:4\)/u);

    const quote = "The topaz checklist is ready.";
    const indexDb = new DatabaseSync(join(root, "unblock-memory", "qmd.sqlite"), { readOnly: true });
    const indexedHash = indexDb.prepare("SELECT hash FROM documents WHERE collection = 'workspace' AND path = 'MEMORY.md'").get()?.hash;
    indexDb.close();
    assert.equal(typeof indexedHash, "string");
    const crystalsDb = openMemoryDatabase(join(root, "unblock-memory", MEMORY_DATABASE));
    try {
      upsertCrystal(crystalsDb, { id: "dispatch", agentId: "main", audienceKey: "workspace", corpora: ["workspace"],
        title: "Topaz checklist", summary: "Dispatch is cleared for the topaz checklist.", inputDigest: "dispatch-v1",
        members: [{ corpus: "workspace", sourcePath: "MEMORY.md", docHash: String(indexedHash), chunkPos: 12,
          chunkLen: quote.length, quoteSha256: createHash("sha256").update(quote).digest("hex") }],
      });
    } finally { crystalsDb.close(); }
    const cronRecall = (await recall("topaz checklist", cron))?.contextBlocks?.[0] ?? "";
    assert.match(cronRecall, /<memory_recall>[\s\S]*topaz checklist.*\(MEMORY\.md\)/u);
    assert.match(cronRecall, /Dispatch is cleared for the topaz checklist\. \(qmd:\/\/workspace\/MEMORY\.md\)/u);

    const qmdRequire = createRequire(import.meta.resolve("@unblocklabs/qmd"));
    const { prototype: driver } = qmdRequire("better-sqlite3") as { prototype: QMDStore["internal"]["db"] };
    const prepare = driver.prepare;
    let groundingFailed = false;
    const crystalLookup = t.mock.method(driver, "prepare", function (this: typeof driver, sql: string) {
      if (/LENGTH\(content\.doc\) as body_length/u.test(sql)) {
        groundingFailed = true;
        throw new Error("Crystal evidence lookup failed");
      }
      return prepare.call(this, sql);
    });
    try {
      const degraded = (await recall("topaz checklist", cron))?.contextBlocks?.[0] ?? "";
      assert.equal(groundingFailed, true);
      assert.match(degraded, /The topaz checklist is ready.*\(MEMORY\.md\)/u);
      assert.doesNotMatch(degraded, /Dispatch is cleared/u);
    } finally { crystalLookup.mock.restore(); }

    const peopleDb = openMemoryDatabase(join(root, "unblock-memory", MEMORY_DATABASE));
    try {
      peopleDb.exec("ALTER TABLE person_identities RENAME TO unavailable_identities");
      assert.match((await recall("cerulean"))?.contextBlocks?.[0] ?? "", /cerulean batteries.*\(session:4\)/u);
    } finally {
      peopleDb.exec("ALTER TABLE unavailable_identities RENAME TO person_identities");
      peopleDb.close();
    }

    event("next", 5, "active", "user", "What about the malachite follow-up?");
    db.exec(`UPDATE sessions SET active_leaf_event_id = 'next', updated_at = ${TIME + 5} WHERE session_id = 'session'`);
    assert.match((await recall("cerulean"))?.contextBlocks?.[0] ?? "", /cerulean batteries.*\(session:4\)/u);
    assert.deepEqual(await search("malachite"), [], "the new turn isn't indexed yet");
    await commit({ kind: "user", role: "user", eventId: "next", seq: 5, rewriteGeneration: "1", principal });
    await waitForIndexed("malachite", "session:5");

    event("tail", 6, "next", "assistant", "The fluorite handoff is complete.");
    event("tail2", 7, "tail", "assistant", "The peridot inventory is ready.");
    db.exec(`UPDATE sessions SET active_leaf_event_id = 'tail2', updated_at = ${TIME + 7} WHERE session_id = 'session'`);
    const beforeBurst = syncs;
    await commit({ kind: "assistant", role: "assistant", eventId: "tail", seq: 6, rewriteGeneration: "1", principal: {
      ...principal, userId: "U999", userName: "Not an inbound user",
    } });
    await commit({ kind: "assistant", role: "assistant", eventId: "tail2", seq: 7, rewriteGeneration: "1" });
    await waitForIndexed("peridot", "session:7");
    await waitForIndexed("fluorite", "session:6");
    assert.equal(syncs - beforeBurst, 1, "a burst of commits should reconcile the index once");

    event("compaction", 8, "abandoned", "system", "Replaced the active transcript branch.", {}, "session", "compaction");
    db.prepare("UPDATE sessions SET active_leaf_event_id = ?, rewrite_generation = ? WHERE session_id = 'session'")
      .run("compaction", 2);
    assert.deepEqual(await search("cerulean"), []);
    assert.equal((await call("memory_get", { path: hit!.path })).status, "missing");
    await commit({ kind: "compaction", role: "system", eventId: "compaction", seq: 8, rewriteGeneration: "2" });
    await waitForIndexed("calendula", "session:2");
    assert.deepEqual(await search("fluorite"), []);

    event("bot", 9, "compaction", "user", "Bot notification.", { isBot: true });
    db.exec("UPDATE sessions SET active_leaf_event_id = 'bot' WHERE session_id = 'session'");
    await commit({ kind: "user", role: "user", eventId: "bot", seq: 9, rewriteGeneration: "2", principal: {
      ...principal, userId: "U456", userName: "Bot", isBot: true,
    } });
    const people = (await call("memory_people_inspect")).people as Array<{ id: string; displayName: string }>;
    assert.deepEqual(people.map(person => person.displayName), ["Sam"]);
    const updated = await call("memory_people_update", { personId: people[0]!.id, enabled: false });
    assert.equal((updated.person as { injectionEnabled: boolean }).injectionEnabled, false);
  } finally {
    await service.stop();
  }
  assert.equal(onCommit, undefined);
  assert.equal(adapter.readActiveBranch("session")?.session.rewriteGeneration, "2", "SDK reader is borrowed, not closed");
});
