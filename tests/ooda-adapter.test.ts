import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { CanonicalEvent, ConversationRecord, OodaPluginApi, OodaService, OodaTool, OodaTranscriptReader,
  Principal, SessionRecord, ToolCallContext, TranscriptCommitEvent, WakeContributor } from "@unblocklabs/ooda-sdk";
import { createStore, type QMDStore } from "@unblocklabs/qmd";
import { conversationAudienceKey, directAudienceKey } from "../src/expectations-store.js";
import { upsertCrystal } from "../src/memory-crystals.js";
import { MEMORY_DATABASE, openMemoryDatabase } from "../src/memory-database.js";
import oodaPlugin from "../src/ooda-plugin.js";
import { OodaTranscriptAdapter } from "../src/ooda-transcript-adapter.js";
import { PeopleStore, peopleStoreOptions } from "../src/people-database.js";

const TIME = 1_765_000_000_000;
const qmdRequire = createRequire(import.meta.resolve("@unblocklabs/qmd"));
const { prototype: driver } = qmdRequire("better-sqlite3") as { prototype: QMDStore["internal"]["db"] };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("compiled OODA entry registers with both host SDKs blocked", () => {
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { createRequire, registerHooks } from "node:module";
    const require = createRequire(import.meta.url);
    assert.equal(require.resolve("@unblocklabs/unblock-memory/defaults.json"), require.resolve("./defaults.json"));
    assert.equal(require.resolve("@unblocklabs/unblock-memory/ooda"), require.resolve("./dist/src/ooda-plugin.js"));

    registerHooks({ resolve(specifier, context, nextResolve) {
      if (/^(openclaw|@unblocklabs\\/ooda-sdk)(\\/|$)/u.test(specifier)) {
        throw new Error("Blocked host SDK: " + specifier);
      }
      return nextResolve(specifier, context);
    } });
    await assert.rejects(import("openclaw/plugin-sdk/routing"), /Blocked host SDK/);
    const { default: plugin } = await import("./dist/src/ooda-plugin.js");
    const { default: entry } = await import("@unblocklabs/unblock-memory/ooda");
    const { default: manifest } = await import("@unblocklabs/unblock-memory/ooda.plugin.json", { with: { type: "json" } });
    assert.equal(plugin, entry);
    assert.deepEqual(plugin.manifest, manifest);
    const tools = new Set(), services = new Set(), contributors = new Set();
    await plugin.register({
      host: { pluginConfig: {}, agentId: "cold", stateDir: ".", workspace: "." },
      registerTool: tool => tools.add(tool.name),
      registerService: service => services.add(service.id),
      registerWakeContributor: contributor => contributors.add(contributor.id),
    });
    assert.ok(tools.has("memory_search") && tools.has("memory_get"));
    assert.ok(services.has("unblock-memory-sync"));
    assert.ok(contributors.has("unblock-memory-whisperers"));
  `], { cwd: new URL("..", import.meta.url), timeout: 15_000 });
});

function fixture(t: TestContext) {
  const root = mkdtempSync(fileURLToPath(new URL("../.ooda-memory-fixture-", import.meta.url)));
  t.after(() => rmSync(root, { recursive: true }));
  const timestamps = { createdAt: TIME, updatedAt: TIME };
  const conversations = new Map<string, ConversationRecord>([
    ["conv", { conversationId: "conv", medium: "slack", accountId: "default", chatType: "direct",
      nativeChannelId: "D123", nativePeerId: "U123", threadId: "1735000000.01", label: null, ...timestamps }],
    ["jobs", { conversationId: "jobs", medium: "cron", accountId: null, chatType: "internal",
      nativeChannelId: null, nativePeerId: null, threadId: null, label: null, ...timestamps }],
  ]);
  const defaults = { parentSessionId: null, rewriteGeneration: "1", title: null, ...timestamps };
  const sessions = new Map<string, SessionRecord>([
    ["session", { sessionId: "session", sessionKey: "slack:direct:U123", conversationId: "conv",
      lane: "user", status: "active", activeLeafEventId: "active", ...defaults }],
    ["empty", { sessionId: "empty", sessionKey: "cron:nightly", conversationId: "jobs",
      lane: "cron", status: "idle", activeLeafEventId: null, ...defaults }],
    ["unchanged", { sessionId: "unchanged", sessionKey: "cron:other", conversationId: "jobs",
      lane: "cron", status: "idle", activeLeafEventId: "other", ...defaults }],
  ]);
  const events = new Map<string, CanonicalEvent>();
  function event(eventId: string, seq: number, parentEventId: string | null, role: "user" | "assistant" | "system",
    text: string, visibility: CanonicalEvent["visibility"] = {}, sessionId = "session", kind: CanonicalEvent["kind"] = role) {
    events.set(eventId, { eventId, sessionId, seq, parentEventId, runId: null, kind, role,
      senderId: role === "user" ? "U123" : null, senderName: role === "user" ? "Sam" : null,
      trustTier: "internal", visibility, payload: { text }, occurredAt: TIME + seq, observedAt: TIME + seq + 10,
      idempotencyKey: null });
  }
  event("first", 1, null, "user", "The lantern color is cobalt 🦋.");
  event("abandoned", 2, "first", "assistant", "The abandoned calendula protocol.");
  event("hidden", 3, "first", "user", "Unpublished magenta scratchpad", { isHidden: true });
  event("active", 4, "hidden", "assistant", "The lantern runs on cerulean batteries.");
  event("other", 1, null, "assistant", "The saffron job finished.", {}, "unchanged");

  const branchReads: string[] = [], fullBranchReads: string[] = [];
  const listeners = new Set<Parameters<OodaTranscriptReader["onCommitted"]>[0]>();
  let lists = 0;
  const reader: OodaTranscriptReader = {
    agentId: "main",
    listSessions: () => { lists++; return [...sessions.values()].map(session => ({ ...session })); },
    getSession: id => sessions.get(id) ?? null,
    getSessionByKey: key => [...sessions.values()].find(session => session.sessionKey === key) ?? null,
    getConversation: id => conversations.get(id) ?? null,
    readActiveBranch(id, options) {
      branchReads.push(id);
      if (!options) fullBranchReads.push(id);
      const session = sessions.get(id);
      if (!session) return null;
      const branch: CanonicalEvent[] = [];
      const seen = new Set<string>();
      for (let cursor = session.activeLeafEventId; cursor !== null;) {
        const next = events.get(cursor);
        if (!next || next.sessionId !== id || seen.has(cursor)) throw new Error("Invalid fixture branch");
        seen.add(cursor);
        branch.unshift(next);
        cursor = next.parentEventId;
      }
      return { session: { ...session }, conversation: conversations.get(session.conversationId)!,
        rewriteGeneration: session.rewriteGeneration, maxSeq: branch.at(-1)?.seq ?? 0,
        events: branch.filter(entry => entry.seq >= (options?.fromSeq ?? 0)).slice(0, options?.limit) };
    },
    readVisibleDelta({ sessionId, cursor, maxBytes = 256_000, maxMessages = 100 }) {
      const empty = { events: [], cursor: null, hasMore: false };
      const branch = reader.readActiveBranch(sessionId, {});
      if (!branch) return { ...empty, status: "missing" };
      const { rewriteGeneration, maxSeq } = branch;
      const token = (seq: number) => `${rewriteGeneration}:${seq}`;
      const prior = cursor == null ? 0 : [0, ...branch.events.map(e => e.seq)].find(seq => token(seq) === cursor);
      if (prior === undefined) return { ...empty, status: "reset", rewriteGeneration };
      const page: CanonicalEvent[] = [];
      let bytes = 0;
      for (const entry of branch.events) {
        if (entry.seq <= prior || entry.visibility.isHidden || !["user", "assistant"].includes(entry.kind)) continue;
        const size = Buffer.byteLength(String(entry.payload.text));
        if (page.length >= maxMessages || bytes + size > maxBytes) {
          return { status: page.length ? "ok" : "unavailable", rewriteGeneration, events: page,
            cursor: token(page.at(-1)?.seq ?? prior), hasMore: true };
        }
        page.push(entry);
        bytes += size;
      }
      return { status: "ok", rewriteGeneration, events: page, cursor: token(maxSeq), hasMore: false };
    },
    onCommitted(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return { root, reader, adapter: new OodaTranscriptAdapter(reader), conversations, event, events, sessions, listeners,
    branchReads, fullBranchReads, get lists() { return lists; } };
}

test("SDK reader supplies canonical ordering and fences visible deltas on rewrite", t => {
  const { adapter, sessions, events, event, reader } = fixture(t);
  const session = adapter.readActiveBranch("session")!.session;
  assert.equal(session.sessionKey, "slack:direct:U123");
  assert.equal(session.nativePeerId, "U123");
  assert.equal(session.threadId, "1735000000.01");
  assert.deepEqual(adapter.readActiveBranch("session")?.entries.map(e => e.eventId), ["first", "hidden", "active"]);
  events.get("first")!.payload.displayText = "Cobalt 🦋 (display text may differ from the stored payload).";
  const first = adapter.readVisibleDelta({ sessionId: "session", maxBytes: Buffer.byteLength("The lantern color is cobalt 🦋.") });
  assert.equal(first.status, "ok", "the reader, not the adapter, owns the byte budget");
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.entries, [{
    eventId: "first", seq: 1, kind: "user", role: "user", text: "Cobalt 🦋 (display text may differ from the stored payload).",
    senderId: "U123", senderName: "Sam", occurredAt: TIME + 1, observedAt: TIME + 11, visibility: {},
  }]);
  const second = adapter.readVisibleDelta({ sessionId: "session", cursor: first.cursor, maxMessages: 1 });
  assert.equal(second.entries[0]?.seq, 4);
  assert.equal(second.hasMore, false);
  assert.equal(adapter.readVisibleDelta({ sessionId: "session", maxBytes: 1 }).status, "unavailable");
  assert.equal(adapter.readVisibleDelta({ sessionId: "missing" }).status, "missing");
  assert.deepEqual(adapter.readVisibleDelta({ sessionId: "empty" }).entries, []);
  assert.equal(adapter.readVisibleDelta({ sessionId: "empty" }).status, "ok");

  Object.assign(sessions.get("session")!, { activeLeafEventId: "abandoned", rewriteGeneration: "2" });
  assert.deepEqual(adapter.readVisibleDelta({ sessionId: "session", cursor: second.cursor }), {
    status: "reset", rewriteGeneration: "2", cursor: null, hasMore: false, entries: [],
  });
  assert.deepEqual(adapter.readVisibleDelta({ sessionId: "session" }).entries.map(e => e.seq), [1, 2]);

  event("detached", 1, null, "user", "Not on an active branch.", {}, "empty");
  assert.deepEqual(adapter.readVisibleDelta({ sessionId: "empty" }).entries, []);
  t.mock.method(reader, "readVisibleDelta", () => { throw new Error("Host reader unavailable"); });
  assert.equal(adapter.readVisibleDelta({ sessionId: "session" }).status, "unavailable");
});

test("SDK freshness keeps forward appends but rejects rewritten, truncated, archived and missing sessions", t => {
  const { adapter, sessions, event } = fixture(t);
  const snapshot = adapter.readActiveBranch("session")!.session;
  const session = sessions.get("session")!;
  event("next", 5, "active", "user", "A new turn.");
  session.activeLeafEventId = "next";
  assert.equal(adapter.isCurrent(snapshot), true, "the appended turn must not hide the indexed prefix");

  session.rewriteGeneration = "2";
  assert.equal(adapter.isCurrent(snapshot), false, "a generation change invalidates even a higher sequence");
  Object.assign(session, { rewriteGeneration: "1", activeLeafEventId: "first" });
  assert.equal(adapter.isCurrent(snapshot), false, "the active branch no longer covers the indexed sequence");
  Object.assign(session, { activeLeafEventId: "next", status: "archived" });
  assert.equal(adapter.isCurrent(snapshot), false);
  sessions.delete("session");
  assert.equal(adapter.isCurrent(snapshot), false);
});

async function registerMemory(t: TestContext, { root, reader }: ReturnType<typeof fixture>, pluginConfig: Record<string, unknown> = {}) {
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const tools = new Map<string, OodaTool>();
  let service: OodaService | undefined;
  let wake: WakeContributor | undefined;
  const principal: Principal = { medium: "slack", accountId: "default", chatType: "direct", userId: "U123",
    userName: "Sam", threadId: "1735000000.01", trustTier: "external_untrusted", isBot: false };
  const unexpected = () => assert.fail("Unexpected host call");

  const api: OodaPluginApi = {
    host: {
      sdkApiVersion: 1, sdkMinorVersion: 0, agentId: reader.agentId, agentName: "Main", workspace, stateDir: root, timezone: "UTC",
      defaults: { thinkingLevel: "off", autoApproveRunnerPrompts: false, claudeIdleTimeoutSec: 60 },
      pluginConfig: { embeddings: false, decisionModel: { enabled: false }, ...pluginConfig },
      logger: { debug() {}, info() {}, warn(message) { t.diagnostic(message); }, error: unexpected },
      children: { onEvent: unexpected, setCardMessageId: unexpected },
      commitIngress: unexpected, dispatchTurn: unexpected, isSessionRunning: unexpected, steerSession: unexpected,
      abortSession: unexpected, executeTool: unexpected, listTools: unexpected, recordOutboundIntent: unexpected,
      transcripts: reader,
    },
    registerMedium: unexpected, registerRunner: unexpected, registerObservationSink: unexpected,
    registerTool: tool => { tools.set(tool.name, tool); },
    registerService: registered => { service = registered; },
    registerWakeContributor: contributor => { wake = contributor; },
  };
  await oodaPlugin.register(api);
  assert.ok(service);
  assert.ok(wake);
  const contributor = wake;
  const ctx: ToolCallContext = { agentId: reader.agentId, sessionId: "session", sessionKey: "slack:direct:U123", conversationId: "conv",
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
  const recall = (prompt: string, context = ctx, deadlineMs = 2_500) => contributor.contribute({
    ...context, prompt, recentEvents: [], deadlineMs, contextStrategy: "situated",
  });
  return { workspace, service, wake, ctx, cron, call, search, recall };
}

test("OODA service reconciles real QMD, indexes only dirty sessions on commits, and fences recall", async t => {
  const source = fixture(t);
  const { root, reader, sessions, event, fullBranchReads, listeners } = source;
  const session = sessions.get("session")!;
  const { service, wake, workspace, ctx, cron, call, search, recall } = await registerMemory(t, source, { people: { enabled: true } });
  assert.equal(service.id, "unblock-memory-sync");
  assert.equal(wake.id, "unblock-memory-whisperers");
  assert.deepEqual(wake.lanes, ["user", "cron", "heartbeat"]);
  mkdirSync(join(workspace, "memory", "nested"), { recursive: true });
  mkdirSync(join(workspace, "knowledge"), { recursive: true });
  writeFileSync(join(workspace, "MEMORY.md"), "# Dispatch\n\nThe topaz checklist is ready.");
  writeFileSync(join(workspace, "memory", "nested", "notes.md"), "# Notes\n\nThe vermilion receipt is archived.");
  writeFileSync(join(workspace, "knowledge", "rules.md"), "# Rules\n\nThe carnelian rule is weekly.");
  const { principal } = ctx;
  async function commit(event: Omit<TranscriptCommitEvent, "sessionId" | "conversationId">) {
    assert.equal(listeners.size, 1);
    for (const listener of listeners) await listener({ sessionId: "session", conversationId: "conv", ...event });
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
    assert.equal(existsSync(join(root, "unblock-memory", "qmd.sqlite")), false, "start returns before opening the index");
    assert.equal(source.lists, 0, "start returns before session enumeration");
    assert.equal((await call("memory_sync_sessions")).status, "ok");
    assert.ok((await call("memory_diagnostics")).index);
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
    assert.equal((await call("memory_get", { path: hit!.path }, cron)).status, "ok");
    assert.equal((await search("cerulean", cron))[0]?.citation, "session:4");
    assert.deepEqual(await search("calendula"), []);
    assert.deepEqual(await search("scratchpad"), []);
    assert.match((await recall("cerulean"))?.contextBlocks?.[0] ?? "", /<memory_recall>[\s\S]*cerulean batteries.*\(session:4\)/u);
    assert.equal(await recall("cerulean", { ...ctx, lane: "subagent" }), null);
    assert.equal((await search("saffron", cron))[0]?.citation, "unchanged:1");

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
    session.activeLeafEventId = "next";
    assert.match((await recall("cerulean"))?.contextBlocks?.[0] ?? "", /cerulean batteries.*\(session:4\)/u);
    assert.deepEqual(await search("malachite"), [], "the new turn isn't indexed yet");
    await commit({ kind: "user", role: "user", eventId: "next", seq: 5, rewriteGeneration: "1", principal });
    assert.deepEqual((await call("memory_people_inspect")).people, [], "the committed callback does not write PeopleSQL before ack");
    await waitForIndexed("malachite", "session:5");

    const people = new PeopleStore(join(root, "unblock-memory", MEMORY_DATABASE), peopleStoreOptions());
    try {
      const identity = people.findIdentity("slack", "default", "U123");
      assert.ok(identity);
      assert.equal(identity.isBot, false);
      const dossier = { schemaVersion: 1, blurb: "Sam maintains the field guide.", sections: [] };
      people.replaceDossier(identity.personId, "Draft", dossier);
      const wakeText = async () => (await recall("cerulean"))?.contextBlocks?.join("\n") ?? "";
      assert.doesNotMatch(await wakeText(), /<people>/u);
      people.recordDossierVerification(identity.personId, people.getDossierRevision(identity.personId), "Verified with Sam");
      assert.match(await wakeText(), /<people>Sam maintains the field guide\.<\/people>/u);
      people.replaceDossier(identity.personId, "Unverified change", { ...dossier, blurb: "Sam writes a new manual." });
      assert.doesNotMatch(await wakeText(), /<people>/u);
    } finally { people.close(); }

    event("tail", 6, "next", "assistant", "The fluorite handoff is complete.");
    event("tail2", 7, "tail", "assistant", "The peridot inventory is ready.");
    session.activeLeafEventId = "tail2";
    const beforeBurst = fullBranchReads.length;
    const beforeLists = source.lists;
    writeFileSync(join(workspace, "knowledge", "new.md"), "# New\n\nOlivine workspace update.");
    await commit({ kind: "assistant", role: "assistant", eventId: "tail", seq: 6, rewriteGeneration: "1", principal: {
      ...principal, userId: "U999", userName: "Not an inbound user",
    } });
    await commit({ kind: "assistant", role: "assistant", eventId: "tail2", seq: 7, rewriteGeneration: "1" });
    await waitForIndexed("peridot", "session:7");
    await waitForIndexed("fluorite", "session:6");
    assert.deepEqual(fullBranchReads.slice(beforeBurst), ["session"], "a commit burst only reads its dirty session once");
    assert.equal(source.lists, beforeLists, "incremental sync does not list the corpus");
    assert.deepEqual(await search("olivine"), [], "commit sync does not rescan workspace");
    assert.equal((await search("saffron", cron))[0]?.citation, "unchanged:1");
    assert.equal((await call("memory_sync_sessions")).mode, "full");
    assert.equal(source.lists, beforeLists + 1);
    assert.deepEqual(fullBranchReads.slice(beforeBurst), ["session"], "full reconciliation reuses unchanged projections");
    assert.equal((await search("olivine"))[0]?.citation, "knowledge/new.md");

    event("compaction", 8, "abandoned", "system", "Replaced the active transcript branch.", {}, "session", "compaction");
    Object.assign(session, { activeLeafEventId: "compaction", rewriteGeneration: "2" });
    assert.deepEqual(await search("cerulean"), []);
    assert.equal((await call("memory_get", { path: hit!.path })).status, "missing");
    await commit({ kind: "compaction", role: "system", eventId: "compaction", seq: 8, rewriteGeneration: "2" });
    await waitForIndexed("calendula", "session:2");
    assert.deepEqual(await search("fluorite"), []);

    event("bot", 9, "compaction", "user", "Bot notification.", { isBot: true });
    session.activeLeafEventId = "bot";
    await commit({ kind: "user", role: "user", eventId: "bot", seq: 9, rewriteGeneration: "2", principal: {
      ...principal, userId: "U456", userName: "Bot", isBot: true,
    } });
    await commit({ kind: "user", role: "user", eventId: "bot", seq: 9, rewriteGeneration: "2", principal: {
      ...principal, userId: "U457", userName: "Unknown bot status", isBot: undefined,
    } });
    await call("memory_sync_sessions");
    const listed = (await call("memory_people_inspect")).people as Array<{ id: string; displayName: string }>;
    assert.deepEqual(listed.map(person => person.displayName), ["Sam"]);
    const updated = await call("memory_people_update", { personId: listed[0]!.id, enabled: false });
    assert.equal((updated.person as { injectionEnabled: boolean }).injectionEnabled, false);
  } finally {
    await service.stop();
  }
  assert.equal(listeners.size, 0);
  assert.equal(reader.readActiveBranch("session")?.rewriteGeneration, "2", "SDK reader is borrowed, not closed");
});

test("workspace get bypasses transcripts and open search only checks the session hits", async t => {
  const source = fixture(t);
  const { service, workspace, call, search } = await registerMemory(t, source);
  writeFileSync(join(workspace, "MEMORY.md"), "# Dispatch\n\nThe topaz checklist is ready.");
  await service.start();
  try {
    await call("memory_sync_sessions");
    source.branchReads.length = 0;
    assert.match(String((await call("memory_get", { path: "MEMORY.md" })).text), /topaz checklist/u);
    assert.deepEqual(source.branchReads, []);

    const exec = driver.exec;
    const tempScopes = t.mock.method(driver, "exec", function (this: typeof driver, sql: string) {
      return exec.call(this, sql);
    });
    assert.equal((await search("cerulean"))[0]?.citation, "session:4");
    assert.deepEqual(source.branchReads, ["session"]);
    assert.ok(!tempScopes.mock.calls.some(({ arguments: [sql] }) => sql.includes("qmd_allowed_paths")));
  } finally { await service.stop(); }
});

test("periodic reconciliation writes only missing or changed session documents", async t => {
  const source = fixture(t);
  const { service, call, search } = await registerMemory(t, source);
  await service.start();
  try {
    await call("memory_sync_sessions");
    const prepare = driver.prepare;
    const queries = t.mock.method(driver, "prepare", function (this: typeof driver, sql: string) {
      return prepare.call(this, sql);
    });
    const projectedDocLookups = () => queries.mock.calls.filter(({ arguments: [sql] }) =>
      sql.includes("SELECT id, hash, title, active, created_at, modified_at FROM documents")).length;
    await call("memory_sync_sessions");
    assert.equal(projectedDocLookups(), 0, "an unchanged corpus is not replayed into projected writes");
    source.event("append", 5, "active", "user", "The malachite checklist.");
    source.sessions.get("session")!.activeLeafEventId = "append";
    await call("memory_sync_sessions");
    assert.equal(projectedDocLookups(), 1, "reconciliation finds an unnotified append without replaying its prefix");
    assert.equal((await search("malachite"))[0]?.citation, "session:5");
    assert.equal((await search("saffron"))[0]?.citation, "unchanged:1");
    source.sessions.delete("unchanged");
    assert.equal((await call("memory_sync_sessions")).mode, "full");
    assert.deepEqual(await search("saffron"), []);
  } finally { await service.stop(); }
});

test("transient startup failures recover without a service restart", async t => {
  await t.test("first sync retries manually", async sub => {
    const source = fixture(sub);
    const list = source.reader.listSessions;
    const attempts = sub.mock.method(source.reader, "listSessions", list);
    attempts.mock.mockImplementationOnce(() => { throw new Error("transcript reader temporarily unavailable"); });
    const { service, call, search } = await registerMemory(sub, source);
    await service.start();
    try {
      await assert.rejects(call("memory_diagnostics"), /transcript reader temporarily unavailable/u);
      assert.equal(source.listeners.size, 1);
      assert.equal((await call("memory_sync_sessions")).status, "ok");
      assert.equal((await search("cerulean"))[0]?.citation, "session:4");
    } finally { await service.stop(); }
  });
  await t.test("first open retries on the timer", async sub => {
    const source = fixture(sub);
    const state = join(source.root, "unblock-memory");
    writeFileSync(state, "temporarily unavailable");
    const { service, call, search } = await registerMemory(sub, source, { syncIntervalMs: 1_000 });
    await service.start();
    try {
      await assert.rejects(call("memory_diagnostics"), /EEXIST/u);
      renameSync(state, join(source.root, "startup-obstruction"));
      for (let i = 0; i < 40; i++) {
        if ((await call("memory_sync_status")).lastSync && source.lists) break;
        await delay(50);
      }
      assert.equal((await search("cerulean"))[0]?.citation, "session:4");
    } finally { await service.stop(); }
  });
});

test("People tools await their own cold start without waiting for the transcript rebuild", async t => {
  const source = fixture(t);
  const { service, call } = await registerMemory(t, source, { people: { enabled: true } });
  await service.start();
  try {
    const [inspect, update] = await Promise.all([call("memory_people_inspect"),
      call("memory_people_update", { personId: "missing", enabled: true })]);
    assert.deepEqual(inspect.people, []);
    assert.equal(update.status, "missing");
    assert.equal(source.lists, 0);
  } finally { await service.stop(); }
});

test("distinct daemon agents cannot reconcile the same OODA index", async t => {
  const source = fixture(t);
  const owner = await registerMemory(t, source);
  const other = await registerMemory(t, { ...source, reader: { ...source.reader, agentId: "other", listSessions: () => [] } });
  await owner.service.start();
  try { assert.equal((await owner.search("cerulean"))[0]?.citation, "session:4"); }
  finally { await owner.service.stop(); }
  await other.service.start();
  try { await assert.rejects(other.call("memory_sync_sessions"), /belongs to agent "main", not "other".*indexFile/u); }
  finally { await other.service.stop(); }
  await owner.service.start();
  try { assert.equal((await owner.search("cerulean"))[0]?.citation, "session:4"); }
  finally { await owner.service.stop(); }
});

test("stopping a newly started OODA service drains startup and leaves no subscription", async t => {
  const source = fixture(t);
  const { service, call } = await registerMemory(t, source);
  await service.start();
  await service.stop();
  assert.equal(source.listeners.size, 0);
  assert.equal(source.lists, 0);
  assert.equal((await call("memory_sync_status")).running, false);
  await service.start();
  try {
    await call("memory_diagnostics");
    assert.equal(source.lists, 1);
    assert.equal(source.listeners.size, 1);
  } finally { await service.stop(); }
});

test("OODA bounds stop without closing SQLite or disposing models under a stalled background embed", async t => {
  const source = fixture(t);
  const { service } = await registerMemory(t, source, { embeddings: true });
  const probe = await createStore({ dbPath: ":memory:" });
  const embeddingStarted = deferred(), embedding = deferred(), indexClosed = deferred();
  assert.ok(probe.internal.llm);
  const llm: NonNullable<QMDStore["internal"]["llm"]> = Object.getPrototypeOf(probe.internal.llm);
  await probe.close();
  t.mock.method(llm, "withEmbeddingPool", async () => {
    embeddingStarted.resolve();
    await embedding.promise;
    throw new Error("embedding backend failed after stop");
  });
  const dispose = llm.dispose;
  const disposeModel = t.mock.method(llm, "dispose", dispose);
  const close = driver.close;
  const closeDb = t.mock.method(driver, "close", function (this: typeof driver) {
    close.call(this);
    if ("name" in this && this.name === join(source.root, "unblock-memory", "qmd.sqlite")) indexClosed.resolve();
    return this;
  });

  const deadline = new AbortController();
  try {
    await service.start();
    assert.equal(await Promise.race([embeddingStarted.promise.then(() => true), delay(1_000, false, { signal: deadline.signal })]),
      true, "initial sync must reach the embedding backend");
    assert.equal(await Promise.race([Promise.resolve(service.stop()).then(() => true), delay(1_950, false, { signal: deadline.signal })]),
      true, "stop does not exceed its budget");
    assert.equal(closeDb.mock.callCount(), 0, "SQLite remains open until raw embedding settles");
    assert.equal(disposeModel.mock.callCount(), 0, "models are still owned by the embed");
    embedding.resolve();
    assert.equal(await Promise.race([indexClosed.promise.then(() => true), delay(1_000, false, { signal: deadline.signal })]), true);
    assert.equal(disposeModel.mock.callCount(), 1);
  } finally {
    deadline.abort();
    embedding.resolve();
    await service.stop();
    if (closeDb.mock.callCount()) await indexClosed.promise;
  }
});

test("wake falls back to lexical on a vector deadline and stop drains the raw vector query", async t => {
  const source = fixture(t);
  const { service, call, recall, ctx } = await registerMemory(t, source, { embeddings: true });
  const state = join(source.root, "unblock-memory");
  mkdirSync(state);
  const indexPath = join(state, "qmd.sqlite");
  const probe = await createStore({ dbPath: indexPath });
  assert.ok(probe.internal.llm);
  const llm: NonNullable<QMDStore["internal"]["llm"]> = Object.getPrototypeOf(probe.internal.llm);
  probe.internal.ensureVecTable(3);
  await probe.close();

  const started = deferred(), vector = deferred();
  t.mock.method(llm, "withEmbeddingPool", async () => { throw new Error("background embedding disabled by fixture"); });
  t.mock.method(llm, "embed", async () => {
    started.resolve();
    await vector.promise;
    return { embedding: [1, 0, 0], model: "fixture" };
  });
  const dispose = t.mock.method(llm, "dispose", llm.dispose);
  const close = t.mock.method(driver, "close", driver.close);
  const timer = new AbortController();
  try {
    await service.start();
    await call("memory_sync_sessions");
    const wake = recall("cerulean", ctx, 600);
    assert.equal(await Promise.race([started.promise.then(() => true), delay(1_000, false, { signal: timer.signal })]), true);
    const recalled = await wake;
    assert.match(recalled?.contextBlocks?.[0] ?? "", /cerulean batteries.*\(session:4\)/u);

    const stopping = Promise.resolve(service.stop());
    assert.equal(await Promise.race([stopping.then(() => "stopped"), delay(50, "pending")]), "pending");
    assert.equal(dispose.mock.callCount(), 0);
    assert.equal(close.mock.callCount(), 0);
    vector.resolve();
    assert.equal(await Promise.race([stopping.then(() => true), delay(1_000, false, { signal: timer.signal })]), true);
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(close.mock.callCount(), 1);
  } finally {
    timer.abort();
    vector.resolve();
    await service.stop();
  }
});

test("OODA adds only missing QMD collections and leaves existing catalog metadata intact", async t => {
  const source = fixture(t);
  const { service, workspace, search } = await registerMemory(t, source);
  const state = join(source.root, "unblock-memory");
  mkdirSync(state);
  const dbPath = join(state, "qmd.sqlite");
  const seed = await createStore({ dbPath });
  try {
    await seed.addCollection("workspace", { path: workspace, pattern: "MEMORY.md,memory/**/*.md,knowledge/**/*.md",
      includeByDefault: false, context: { "/": "Existing workspace context" } });
    await seed.addCollection("custom", { projected: true, includeByDefault: false, context: { "/": "Custom context" } });
    await seed.upsertDocument("custom", "dispatch.md", "The lapis dispatch is ready.");
    await seed.setGlobalContext("Existing global context");
  } finally { await seed.close(); }

  await service.start();
  try { assert.equal((await search("lapis"))[0]?.path, "qmd://custom/dispatch.md"); }
  finally { await service.stop(); }
  const verified = await createStore({ dbPath });
  try {
    assert.equal(await verified.getGlobalContext(), "Existing global context");
    assert.deepEqual((await verified.listContexts()).filter(context => context.collection !== "*")
      .sort((a, b) => a.collection.localeCompare(b.collection)), [
      { collection: "custom", path: "/", context: "Custom context" },
      { collection: "workspace", path: "/", context: "Existing workspace context" },
    ]);
    const collections = new Map((await verified.listCollections()).map(collection => [collection.name, collection]));
    assert.deepEqual([...collections.keys()].sort(), ["custom", "ooda-sessions", "workspace"]);
    assert.equal(collections.get("workspace")?.includeByDefault, false);
    assert.equal(collections.get("custom")?.includeByDefault, false);
    assert.equal(collections.get("ooda-sessions")?.includeByDefault, false);
    assert.equal(collections.get("ooda-sessions")?.projected, true);
  } finally { await verified.close(); }
});

test("legacy import snapshots only approved collections once and never writes the legacy index", async t => {
  const source = fixture(t);
  const state = join(source.root, "unblock-memory");
  mkdirSync(state);
  const indexPath = join(state, "index.sqlite");
  const legacy = await createStore({ dbPath: indexPath });
  try {
    for (const name of ["notes", "private", "empty"]) await legacy.addCollection(name, { projected: true });
    await legacy.upsertDocument("notes", "alpha.md", "Legacy azurite note.");
    await legacy.upsertDocument("private", "secret.md", "Legacy zinnia transcript.");
  } finally { await legacy.close(); }
  const original = readFileSync(indexPath);
  const legacyFiles = () => readdirSync(state).filter(name => name.startsWith("index.sqlite"));
  const originalFiles = legacyFiles();

  const cfg = { legacyImport: { indexPath, collections: ["notes", "empty"] },
    sessionRecall: { scope: "audience", scopeByChatType: { internal: "all" } } };
  const { service, search, call, recall, cron } = await registerMemory(t, source, cfg);
  await service.start();
  try {
    const [hit] = await search("azurite", cron);
    assert.equal(hit?.path, "qmd://legacy-notes/alpha.md");
    assert.match(String((await call("memory_get", { path: hit!.path }, cron)).text), /Legacy azurite note/u);
    assert.equal((await call("memory_get", { path: hit!.path })).status, "missing");
    assert.deepEqual(await search("azurite"), []);
    assert.equal(await recall("azurite"), null);
    assert.deepEqual(await search("zinnia", cron), []);
  } finally { await service.stop(); }

  assert.deepEqual(readFileSync(indexPath), original);
  assert.deepEqual(legacyFiles(), originalFiles, "reading the checkpointed source creates no sidecars");
  const sourceOffline = join(state, "legacy-offline.sqlite");
  renameSync(indexPath, sourceOffline);
  await service.start();
  try { assert.equal((await search("azurite", cron))[0]?.path, "qmd://legacy-notes/alpha.md"); }
  finally { await service.stop(); }

  const dbPath = join(state, "qmd.sqlite");
  const verified = await createStore({ dbPath });
  try {
    const imports = (await verified.listCollections()).filter(collection => collection.name.startsWith("legacy-"));
    assert.deepEqual(imports.map(({ name, projected, includeByDefault, active_count }) =>
      ({ name, projected, includeByDefault, active_count })), [
      { name: "legacy-notes", projected: true, includeByDefault: false, active_count: 1 },
    ]);
  } finally { await verified.close(); }

  const unconfigured = await registerMemory(t, source, { sessionRecall: { scope: "all" } });
  await unconfigured.service.start();
  try { assert.deepEqual(await unconfigured.search("azurite"), []); }
  finally { await unconfigured.service.stop(); }

  linkSync(sourceOffline, join(state, "alias.sqlite"));
  const aliased = await registerMemory(t, source, { ...cfg, legacyImport: { ...cfg.legacyImport, indexPath: sourceOffline },
    indexFile: "alias.sqlite" });
  await aliased.service.start();
  try {
    await assert.rejects(aliased.call("memory_diagnostics"), /legacy import source.*destination/iu);
  } finally { await aliased.service.stop(); }
  assert.deepEqual(readFileSync(sourceOffline), original);
});

test("session recall scopes canonical conversations across search, get, wake and OpenClaw crystals", async t => {
  const source = fixture(t);
  const { conversations, sessions, event, root } = source;
  const state = join(root, "unblock-memory");
  const cases: Array<{ name: string; config: Record<string, unknown>; dm: string[]; channel: string[];
    heartbeat: string[]; crystals: boolean }> = [
    { name: "audience", config: { scope: "audience" }, dm: ["session:4"], channel: ["channel-old:1"], heartbeat: [], crystals: true },
    { name: "open by default", config: {}, dm: ["channel-old:1", "session:4"], channel: ["channel-old:1", "session:4"],
      heartbeat: ["channel-old:1", "session:4"], crystals: true },
    { name: "Bill", config: { scopeByChatType: { direct: "all", internal: "all", channel: "audience" } },
      dm: ["channel-old:1", "session:4"], channel: ["channel-old:1"], heartbeat: ["channel-old:1", "session:4"], crystals: true },
    { name: "thread", config: { scope: "thread" }, dm: [], channel: [], heartbeat: [], crystals: false },
    { name: "filtered all", config: { scope: "all", chatTypes: ["channel"] },
      dm: ["channel-old:1"], channel: ["channel-old:1"], heartbeat: ["channel-old:1"], crystals: true },
  ];
  const alice = conversations.get("conv")!;
  alice.threadId = "thread-1";
  conversations.set("dm-new", { ...alice, conversationId: "dm-new", threadId: "thread-2" });
  conversations.set("bob", { ...alice, conversationId: "bob", nativePeerId: "U456", nativeChannelId: "D456" });
  for (const [id, nativeChannelId] of [["channel-old", "C123:thread:thread-1"], ["channel-new", "c123"], ["channel-bob", "C456"]] as const) {
    conversations.set(id, { ...alice, conversationId: id, chatType: "channel", nativeChannelId, nativePeerId: null });
  }
  sessions.set("channel-old", { ...sessions.get("session")!, sessionId: "channel-old", sessionKey: "channel-old",
    conversationId: "channel-old", activeLeafEventId: "channel-message" });
  event("channel-message", 1, null, "user", "Shared cerulean batteries project update.", {}, "channel-old");

  for (const variant of cases) {
    await t.test(variant.name, async sub => {
      const { service, ctx, cron, call, search, recall } = await registerMemory(sub, source, { sessionRecall: variant.config });
      // Keep the same untrusted principal on every request: only the canonical conversation can grant access.
      const dm = { ...ctx, conversationId: "dm-new" };
      const channel = { ...ctx, conversationId: "channel-new" };
      const heartbeat = { ...cron, lane: "heartbeat" as const, principal: ctx.principal };
      await service.start();
      try {
        await call("memory_sync_sessions");
        const citations = async (context: ToolCallContext) => (await search("cerulean", context)).map(hit => hit.citation).sort();
        assert.deepEqual(await citations(dm), variant.dm);
        assert.deepEqual(await citations(channel), variant.channel);
        assert.deepEqual(await citations(heartbeat), variant.heartbeat);
        assert.equal((await call("memory_get", { path: "session:4" }, dm)).status,
          variant.dm.includes("session:4") ? "ok" : "missing");
        if (variant.name === "thread") assert.deepEqual(await citations(ctx), ["session:4"]);
        if (variant.name === "audience") {
          assert.equal((await call("memory_get", { path: "session:4" }, ctx)).status, "ok");
          for (const conversationId of ["bob", "channel-bob"]) {
            const other = { ...ctx, conversationId };
            assert.deepEqual(await citations(other), []);
            assert.equal((await call("memory_get", { path: "session:4" }, other)).status, "missing");
            assert.equal(await recall("cerulean", other), null);
          }
        }

        if (variant.name === "audience") {
          const index = new DatabaseSync(join(state, "qmd.sqlite"), { readOnly: true });
          const db = openMemoryDatabase(join(state, MEMORY_DATABASE));
          try {
            const evidence = [
              { context: ctx, citation: "session:4", key: directAudienceKey("slack", "default", "U123"), summary: "Private crystal." },
              { context: channel, citation: "channel-old:1", key: conversationAudienceKey("channel", "slack", "default", "C123"), summary: "Channel crystal." },
            ];
            for (const { context, citation, key, summary } of evidence) {
              assert.ok(key);
              const found = await call("memory_get", { path: citation }, context);
              assert.equal(found.status, "ok");
              const path = String(found.path).slice("qmd://ooda-sessions/".length);
              const hash = index.prepare("SELECT hash FROM documents WHERE collection = 'ooda-sessions' AND path = ?").get(path)?.hash;
              assert.equal(typeof hash, "string");
              upsertCrystal(db, { id: citation, agentId: "main", audienceKey: key, corpora: ["ooda-sessions"],
                title: "Cerulean batteries reminder", summary, inputDigest: citation,
                members: [{ corpus: "ooda-sessions", sourcePath: path, docHash: String(hash), chunkPos: 0,
                  chunkLen: 1, quoteSha256: createHash("sha256").update("#").digest("hex") }],
              });
            }
          } finally { index.close(); db.close(); }
        }
        for (const [context, expected] of [[dm, variant.dm], [channel, variant.channel], [heartbeat, variant.heartbeat]] as const) {
          const block = (await recall("cerulean batteries", context))?.contextBlocks?.join("\n") ?? "";
          assert.equal(block.includes("Private crystal."), variant.crystals && expected.includes("session:4"));
          assert.equal(block.includes("Channel crystal."), variant.crystals && expected.includes("channel-old:1"));
          assert.equal(block.includes("The lantern runs on cerulean batteries"), expected.includes("session:4"));
        }
      } finally { await service.stop(); }
    });
  }
});
