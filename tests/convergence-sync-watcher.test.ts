import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { CanonicalEvent } from "@unblocklabs/ooda-sdk";
import { resolveConfig } from "../src/config.js";
import { DEFAULTS } from "../src/defaults.js";
import { oodaExtractionSessions, readOodaExtractionPage } from "../src/extraction-source.js";
import { NativeMarkdownWatcher } from "../src/markdown-watcher.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { OodaTranscriptSource, visibleOodaEvent } from "../src/ooda-transcript-reader.js";
import { createOodaPeopleWhisperer } from "../src/people-hooks.js";
import { PeopleStores } from "../src/people-store.js";
import { QmdMemoryRuntime } from "../src/runtime.js";
import { syncSessionProjections, unchangedSessionSync, type SessionSyncResult } from "../src/session-sync.js";
import { registerSkillWhisperer, type SkillWhispererConfig } from "../src/skill-whisperer.js";
import { SkillSessionStore } from "../src/skill-session-store.js";
import { createWhispererPrompt } from "../src/whisperer-prompt.js";
import { eventually, oodaMemory } from "./fixtures/ooda-memory.js";
import { compressAgentTranscripts, createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { fakeSessionIndex, sqliteSessionState } from "./helpers/session-index.js";
import { tempDir } from "./helpers/temp-dir.js";

function emptySyncResult(overrides: Partial<SessionSyncResult> = {}): SessionSyncResult {
  return { scanned: 1, unchanged: 0, updated: 0, removed: 0, skipped: 0, failed: 0, embedded: 0, ...overrides };
}

test("H7: malformed session quarantines after bounded failures on unchanged fingerprint, converges, and un-quarantines on change", async t => {
  const root = await tempDir(t, "unblock-memory-h7-quarantine-");
  const indexPath = join(root, "index.sqlite");
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE), "main");
  t.after(sqlite.close);
  const fake = fakeSessionIndex({ path: indexPath });
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  t.after(() => db.close());

  insertSession(db, {
    sessionId: "healthy",
    chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Healthy sibling transcript" } },
  });
  insertSession(db, {
    sessionId: "malformed",
    chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Valid placeholder" } },
  });
  // Corrupt the JSON payload of `malformed` so transcript reading fails deterministically on this fingerprint.
  db.prepare("UPDATE transcript_events SET event_json = '{not valid json' WHERE session_id = 'malformed'").run();

  const params = {
    databasePath,
    state: sqlite.store,
    index: fake.index,
    agentId: "main",
    agentName: "Bill",
    timezone: "UTC",
    chatTypes: ["channel"] as const,
  };

  // Pass 1 & Pass 2 (default maxFailuresBeforeQuarantine = 3): healthy sibling progresses, malformed fails and increments attempts.
  const pass1 = await syncSessionProjections(params);
  assert.deepEqual({ updated: pass1.result.updated, failed: pass1.result.failed }, { updated: 1, failed: 1 });
  assert.ok(pass1.manifest.sessions.healthy);
  assert.equal(typeof pass1.manifest.failedSessions?.malformed, "string");
  assert.equal(pass1.manifest.failedSessionAttempts?.malformed, 1);
  assert.equal(pass1.manifest.quarantinedSessions, undefined);
  assert.equal(pass1.manifest.indexSignature, undefined);
  assert.equal(await unchangedSessionSync(params, indexPath), undefined, "unquarantined failure keeps sync uncertified");

  const pass2 = await syncSessionProjections(params);
  assert.deepEqual({ unchanged: pass2.result.unchanged, failed: pass2.result.failed }, { unchanged: 1, failed: 1 });
  assert.equal(pass2.manifest.failedSessionAttempts?.malformed, 2);
  assert.equal(pass2.manifest.quarantinedSessions, undefined);

  // Pass 3: reaches quarantine threshold -> converges (`failed === 0`), certifies index, clears `failedSessions`.
  const pass3 = await syncSessionProjections(params);
  assert.deepEqual({ unchanged: pass3.result.unchanged, skipped: pass3.result.skipped, failed: pass3.result.failed },
    { unchanged: 1, skipped: 1, failed: 0 });
  assert.equal(pass3.result.diagnostics?.quarantined, 1);
  assert.equal(pass3.manifest.failedSessions, undefined);
  assert.equal(pass3.manifest.failedSessionAttempts, undefined);
  assert.equal(typeof pass3.manifest.quarantinedSessions?.malformed, "string");
  assert.ok(pass3.manifest.indexSignature, "quarantining lets the index certify");
  assert.ok(pass3.manifest.lastSuccessfulSyncAt);

  // Quiet check now converges with zero QMD writes or re-reads.
  const quiet = await unchangedSessionSync(params, indexPath);
  assert.equal(quiet?.skipReason, "no_changes");
  assert.equal(quiet?.failed, 0);

  // Updating a healthy sibling leaves the quarantined session quarantined without failing the pass.
  db.prepare("INSERT INTO transcript_events VALUES ('healthy', 2, ?, 4000)").run(JSON.stringify({
    type: "message", message: { role: "user", content: "Second healthy message" },
  }));
  db.prepare("INSERT INTO session_transcript_active_events VALUES ('healthy', 1, 2, 1)").run();
  const siblingUpdate = await syncSessionProjections(params);
  assert.deepEqual({ updated: siblingUpdate.result.updated, skipped: siblingUpdate.result.skipped, failed: siblingUpdate.result.failed },
    { updated: 1, skipped: 1, failed: 0 });
  assert.equal(siblingUpdate.result.diagnostics?.quarantined, 1);
  assert.equal(siblingUpdate.manifest.quarantinedSessions?.malformed, pass3.manifest.quarantinedSessions?.malformed);

  // Repairing `malformed` changes its source fingerprint -> auto-unquarantines and indexes cleanly.
  db.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'malformed'").run(JSON.stringify({
    type: "message", message: { role: "user", content: "Repaired transcript content" },
  }));
  db.prepare("UPDATE transcript_rewrite_watermarks SET generation = 'generation-malformed-v2' WHERE session_id = 'malformed'").run();
  assert.equal(await unchangedSessionSync(params, indexPath), undefined, "fingerprint change invalidates quiet check");
  const recovered = await syncSessionProjections(params);
  assert.deepEqual({ updated: recovered.result.updated, failed: recovered.result.failed }, { updated: 1, failed: 0 });
  assert.equal(recovered.manifest.quarantinedSessions, undefined);
  assert.equal(recovered.manifest.failedSessions, undefined);
  assert.match(fake.content(recovered.manifest.sessions.malformed!.documentPath) ?? "", /Repaired transcript content/u);
});

test("H7: maxFailuresBeforeQuarantine = 0 disables quarantine (unlimited retries)", async t => {
  const root = await tempDir(t, "unblock-memory-h7-unlimited-");
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE), "main");
  t.after(sqlite.close);
  const fake = fakeSessionIndex();
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  t.after(() => db.close());

  insertSession(db, {
    sessionId: "malformed",
    chatType: "channel",
    message: { type: "message", message: { role: "user", content: "ok" } },
  });
  db.prepare("UPDATE transcript_events SET event_json = '{broken' WHERE session_id = 'malformed'").run();

  const params = {
    databasePath,
    state: sqlite.store,
    index: fake.index,
    agentId: "main",
    agentName: "Bill",
    timezone: "UTC",
    chatTypes: ["channel"] as const,
    maxFailuresBeforeQuarantine: 0,
  };

  for (let i = 1; i <= 4; i++) {
    const pass = await syncSessionProjections(params);
    assert.equal(pass.result.failed, 1);
    assert.equal(pass.manifest.failedSessionAttempts?.malformed, i);
    assert.equal(pass.manifest.quarantinedSessions, undefined);
  }
});

test("H7: QmdMemoryRuntime persists failed receipt (never completed) when session sync returns failed > 0", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-failed-receipt-");
  const runtime = new QmdMemoryRuntime(
    [{ name: "sessions", kind: "sessions", chatTypes: ["channel"], syncIntervalMinutes: 0, maxExpandedTokens: 8000 }],
    { stateRoot },
  );
  t.after(() => runtime.close());

  let nextResult = emptySyncResult({ failed: 2, updated: 1 });
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => ({
      manager: {
        async syncSessions(_force: boolean, _onPhase: unknown, options: { persist(manifest: unknown): void }) {
          options.persist({ version: 1, sessions: {}, generation: 1 });
          return nextResult;
        },
      },
    }),
  });

  const first = await runtime.beginSessionSync({ cfg: {}, agentId: "main" }, true);
  assert.equal(first.status, "started");
  assert.equal(await first.completion, "failed");
  const failedStatus = await runtime.sessionSyncStatus("main");
  assert.equal(failedStatus.status, "failed");
  if (failedStatus.status === "failed") {
    assert.match(failedStatus.error, /2 sessions failed/u);
    assert.equal(failedStatus.failed, 2);
    assert.equal(failedStatus.updated, 1);
  }

  // Positive control: once failed drops to 0, receipt transitions to completed.
  nextResult = emptySyncResult({ failed: 0, updated: 1 });
  const second = await runtime.beginSessionSync({ cfg: {}, agentId: "main" }, true);
  assert.equal(second.status, "started");
  assert.equal(await second.completion, "completed");
  const okStatus = await runtime.sessionSyncStatus("main");
  assert.equal(okStatus.status, "completed");
  if (okStatus.status === "completed") assert.equal(okStatus.failed, 0);
});

test("OODA plugin queues session sync on user/assistant commits, never on tool_result commits", async t => {
  const h = await oodaMemory(t);
  await h.service.start();
  // Drain start()'s automatic startup sync so its 50ms coalesced timer cannot race with tool_result commits below.
  await eventually(() => h.call("memory_sync_status", {}), status => status.status === "completed");

  const { sessionId, conversationId, principal } = h.main.context;
  const before = await h.call("memory_sync_status", {});
  const baselineCompletedAt = String(before.completedAt ?? "");
  assert.ok(baselineCompletedAt);

  const emitCommitted = (event: CanonicalEvent) => {
    const rewriteGeneration = h.writer.getSessionById(sessionId).rewriteGeneration;
    for (const listener of h.listeners) {
      void listener({ ...event, conversationId, principal, rewriteGeneration });
    }
  };

  // Commit multiple tool_result events and fire onCommitted: must NOT trigger a new session sync.
  for (let i = 0; i < 4; i++) {
    const ev = h.writer.appendEvent(sessionId, {
      kind: "tool_result",
      role: "tool",
      payload: { toolName: "bash", text: `tool output ${i}` },
    });
    emitCommitted(ev);
  }
  await delay(250);
  const afterTools = await h.call("memory_sync_status", {});
  assert.equal(afterTools.completedAt, baselineCompletedAt, "tool_result commits must not trigger session sync");

  // Positive control: an assistant commit DOES trigger session sync via onCommitted.
  const assistantEv = h.writer.appendEvent(sessionId, {
    kind: "assistant",
    role: "assistant",
    payload: { text: "Final assistant answer after tool calls." },
  });
  emitCommitted(assistantEv);
  await eventually(
    () => h.call("memory_sync_status", {}),
    status => status.status === "completed" && String(status.completedAt ?? "") !== baselineCompletedAt,
  );
});

test("OODA internalWake events are excluded by visibleOodaEvent, scanVisible, and session projection", async t => {
  const base: CanonicalEvent = {
    eventId: "ev-1",
    sessionId: "s-1",
    seq: 1,
    parentEventId: null,
    runId: null,
    kind: "user",
    role: "user",
    senderId: "U1",
    senderName: "Mira",
    trustTier: "trusted_operator",
    visibility: { display: "hello", isBot: false },
    payload: { text: "hello" },
    occurredAt: 1_000,
    observedAt: 1_000,
    idempotencyKey: null,
  };
  assert.equal(visibleOodaEvent(base), true, "positive control: normal user event is visible");
  assert.equal(visibleOodaEvent({ ...base, payload: { text: "done", internalWake: "child_completion" } }), false);
  assert.equal(visibleOodaEvent({ ...base, payload: { text: "remind", internalWake: "orchestrator_reminder" } }), false);
  assert.equal(visibleOodaEvent({ ...base, payload: { text: "blank", internalWake: "" } }), true);
  assert.equal(visibleOodaEvent({ ...base, payload: { text: "whitespace", internalWake: " \t\r\n " } }), true);
  assert.equal(visibleOodaEvent({ ...base, payload: { text: "false", internalWake: false } }), true);

  const h = await oodaMemory(t);
  const { sessionId } = h.main.context;
  h.writer.appendEvent(sessionId, {
    kind: "user",
    role: "user",
    senderId: "U_MIRA",
    senderName: "Mira",
    visibility: { display: "Internal child wake zirconiumsentinel99", isBot: false },
    payload: { text: "Internal child wake zirconiumsentinel99", internalWake: "child_completion" },
  });
  h.writer.appendEvent(sessionId, {
    kind: "user",
    role: "user",
    senderId: "U_MIRA",
    senderName: "Mira",
    visibility: { display: "Real human message amberbeacon77", isBot: false },
    payload: { text: "Real human message amberbeacon77" },
  });

  // Verify SQL fast-path `scanVisible` skips internalWake directly.
  using source = await OodaTranscriptSource.open({
    kind: "ooda",
    agentId: "bill",
    dbPath: h.dbPath,
    moduleUrl: h.host.transcripts.readerModuleUrl,
  });
  const branch = source.branchMetadata(sessionId)!;
  const scannedTexts: string[] = [];
  assert.equal(await source.scanVisible(branch, event => { scannedTexts.push(String(event.payload.text ?? "")); }), "ready");
  assert.ok(scannedTexts.some(text => text.includes("amberbeacon77")), "real human message scanned");
  assert.ok(!scannedTexts.some(text => text.includes("zirconiumsentinel99")), "internalWake event excluded by scanVisible");

  // Verify end-to-end session projection excludes internalWake from indexed QMD search.
  await h.service.start();
  await h.sync();
  const realHits = await h.call("memory_search", { bm25Query: "amberbeacon77", vectorQuery: "amberbeacon77", corpora: ["sessions"] });
  assert.ok((realHits.results as unknown[]).length >= 1, "positive control: real human message is indexed");
  const wakeHits = await h.call("memory_search", { bm25Query: "zirconiumsentinel99", vectorQuery: "zirconiumsentinel99", corpora: ["sessions"] });
  assert.deepEqual(wakeHits.results, [], "internalWake event must not be indexed");
});

test("NativeMarkdownWatcher recovers after transient EMFILE beyond old 5-retry cap, delivers missed edits, and resets backoff", async t => {
  const root = await realpath(await tempDir(t, "unblock-memory-watch-recovery-"));
  const file = join(root, "note.md");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "initial\n");

  type Listener = (event: string, filename: string | null) => void;
  class FakeWatch extends EventEmitter {
    closed = false;
    constructor(readonly path: string, readonly listener: Listener) { super(); }
    close() { this.closed = true; }
  }

  let failRemaining = 7; // Exceeds old permanent death cap of 5.
  let attempts = 0;
  const opened: FakeWatch[] = [];
  t.mock.method(fs, "watch", ((path: string, _options: unknown, listener: Listener) => {
    attempts++;
    if (failRemaining > 0) {
      failRemaining--;
      throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
    }
    const watch = new FakeWatch(path, listener);
    opened.push(watch);
    return watch;
  }) as unknown as typeof fs.watch);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const watcher = new NativeMarkdownWatcher([root], undefined, { retryMs: 100, maxRetryDelayMs: 500 });
  t.after(() => watcher.close());
  const events: string[] = [];
  const errors: unknown[] = [];
  watcher.on("all", (event, path) => events.push(`${event} ${path}`));
  watcher.on("error", error => errors.push(error));
  await new Promise<void>(resolve => watcher.once("ready", resolve));

  const flush = async (waitUntil?: () => boolean) => {
    const deadline = performance.now() + (waitUntil ? 500 : 30);
    while (performance.now() < deadline) {
      if (waitUntil?.()) return;
      await new Promise(resolve => setImmediate(resolve));
    }
  };

  assert.equal(attempts, 1);
  // Expected capped delays for retries 1..7: 100, 200, 400, 500, 500, 500, 500.
  const expectedDelays = [100, 200, 400, 500, 500, 500, 500];
  for (let i = 0; i < expectedDelays.length; i++) {
    if (i === 5) await writeFile(file, "edited during outage\n");
    const delayMs = expectedDelays[i]!;
    t.mock.timers.tick(delayMs - 1);
    await flush();
    assert.equal(attempts, i + 1, `retry ${i + 1} must not fire before ${delayMs}ms`);
    t.mock.timers.tick(1);
    await flush(() => attempts >= i + 2);
    assert.equal(attempts, i + 2, `retry ${i + 1} fires at capped ${delayMs}ms`);
  }

  // Attempt 8 succeeded: watch re-opened and the outage edit was recovered.
  await flush(() => events.includes(`change ${file}`));
  assert.equal(opened.length, 1);
  assert.ok(events.includes(`change ${file}`), "missed edit during outage is delivered");

  // Deliver a live event -> `#forgive` resets the failure count so a subsequent error restarts at base retryMs (100ms).
  await writeFile(file, "live edit\n");
  const seenBefore = events.length;
  opened[0]!.listener("change", "note.md");
  await flush(() => events.length > seenBefore);
  failRemaining = 1;
  opened[0]!.emit("error", new Error("transient later error"));
  await flush();
  const attemptsAfterLaterError = attempts;
  t.mock.timers.tick(99);
  await flush();
  assert.equal(attempts, attemptsAfterLaterError);
  t.mock.timers.tick(1);
  await flush(() => attempts >= attemptsAfterLaterError + 1);
  assert.equal(attempts, attemptsAfterLaterError + 1, "backoff reset to base retryMs after #forgive");
});

test("OODA People whisperer dedupes identical blocks on wakeContextPersisted, re-injects on change/reset, and keeps channel access", async t => {
  const root = await tempDir(t, "unblock-memory-people-persisted-");
  const stores = new PeopleStores({ stateRoot: root, maxOpenTodos: 10, maxBlurbChars: 1200 });
  t.after(() => stores.closeAll());
  const store = stores.get("bill");
  const { person } = store.upsertIdentity({ provider: "slack", accountScope: "work", externalId: "U123" });
  const saveVerified = (blurb: string) => {
    store.replaceDossier(person.id, "update", { schemaVersion: 1, blurb, sections: [] });
    store.recordDossierVerification(person.id, store.getDossierRevision(person.id)!, "test");
  };
  saveVerified("Prefers concise bullet points.");

  const config = resolveConfig({ people: { enabled: true, whisperer: { enabled: true } } }).people;
  const triggers = resolveConfig({}).whispererTriggers;
  const people = createOodaPeopleWhisperer(stores, config);
  const build = createWhispererPrompt({ warn() {} }, { people }, triggers);
  const baseCtx = (runId: string, opts: { wakeContextPersisted?: boolean; chatType?: "direct" | "channel" | "group" } = {}) => ({
    agentId: "bill",
    sessionId: "sess-1",
    sessionKey: "agent:bill:slack:channel:C1",
    runId,
    trigger: "user" as const,
    wakeContextPersisted: opts.wakeContextPersisted,
    ooda: {
      conversationId: "C1",
      principal: {
        medium: "slack",
        accountId: "work",
        userId: "U123",
        threadId: "100.0",
        isBot: false,
        chatType: opts.chatType ?? "channel",
      },
    },
  });
  const event = { prompt: "hello", messages: [] };

  // Positive control: without wakeContextPersisted, identical blocks inject every turn (and channels remain allowed).
  assert.match((await build("user", event, baseCtx("np-1", { wakeContextPersisted: false, chatType: "channel" })))?.appendContext ?? "",
    /Prefers concise bullet points/u);
  assert.match((await build("user", event, baseCtx("np-2", { wakeContextPersisted: false, chatType: "channel" })))?.appendContext ?? "",
    /Prefers concise bullet points/u);

  // Dropped before finalize (tiny aggregate cap): must NOT mark as delivered.
  const cappedBuild = createWhispererPrompt({ warn() {} }, { people }, triggers, undefined, undefined, undefined, 20);
  assert.equal(await cappedBuild("user", event, baseCtx("drop-1", { wakeContextPersisted: true })), undefined);

  // Turn 1 with wakeContextPersisted: true injects once; same runId replays; Turn 2 dedupes.
  const first = await build("user", event, baseCtx("p-1", { wakeContextPersisted: true }));
  assert.match(first?.appendContext ?? "", /Prefers concise bullet points/u);
  const replay = await build("user", event, baseCtx("p-1", { wakeContextPersisted: true }));
  assert.equal(replay?.appendContext, first?.appendContext, "same runId still replays");
  assert.equal(await build("user", event, baseCtx("p-2", { wakeContextPersisted: true })), undefined,
    "unchanged dossier is not re-injected on persisted wakes");

  // Dossier changes -> re-injected once, then deduped again.
  saveVerified("Updated: prefers visual tables.");
  const updated = await build("user", event, baseCtx("p-3", { wakeContextPersisted: true }));
  assert.match(updated?.appendContext ?? "", /Updated: prefers visual tables/u);
  assert.equal(await build("user", event, baseCtx("p-4", { wakeContextPersisted: true })), undefined);

  // Compaction / reset (`wakeContextPersisted: false`) re-injects AND clears persisted state for subsequent persisted turns.
  const resetTurn = await build("user", event, baseCtx("p-5", { wakeContextPersisted: false }));
  assert.match(resetTurn?.appendContext ?? "", /Updated: prefers visual tables/u);
  const afterReset = await build("user", event, baseCtx("p-6", { wakeContextPersisted: true }));
  assert.match(afterReset?.appendContext ?? "", /Updated: prefers visual tables/u);
  assert.equal(await build("user", event, baseCtx("p-7", { wakeContextPersisted: true })), undefined);
});

test("Skill Whisperer does not count unrendered overflow entries against the active skill cap in non-persisted mode", async t => {
  const root = await tempDir(t, "unblock-memory-skill-overflow-cap-");
  const dbPath = join(root, MEMORY_DATABASE);
  const largeEntries = Array.from({ length: 16 }, (_, i) => ({
    name: `large-${i.toString().padStart(2, "0")}`,
    path: `/skills/large-${i.toString().padStart(2, "0")}/SKILL.md`,
    description: "&".repeat(300), // ~1,200 chars after XML escaping.
    score: 0.9,
  }));
  const tinySkill = {
    name: "tiny-fit",
    path: "/skills/tiny-fit/SKILL.md",
    description: "Fits.",
    score: 0.95,
  };
  const allEntries = [...largeEntries, tinySkill];
  let searchCall = 0;
  const runtime = {
    memoryDatabasePath: () => dbPath,
    listSkills: async () => allEntries,
    resolveSkillPath: (_params: unknown, path: string) => allEntries.find(e => e.path === path)?.path,
    searchSkills: async () => {
      searchCall++;
      if (searchCall <= 4) return largeEntries.slice((searchCall - 1) * 4, searchCall * 4);
      return [tinySkill];
    },
  };
  const hooks = new Map<string, (...args: never[]) => unknown>();
  const api = {
    config: {},
    logger: { warn() {} },
    on(name: string, handler: (...args: never[]) => unknown) { hooks.set(name, handler); },
  } as unknown as OpenClawPluginApi;
  const skillConfig: SkillWhispererConfig = {
    enabled: true,
    historyMessages: 5,
    minScore: 0.5,
    cooldownTurns: 0,
    maxInjectedChars: 4_200, // Fits 3 large entries (~4,000 chars) + 1 tiny entry (~75 chars), never a 4th large entry.
  };
  const whisperer = registerSkillWhisperer(api, runtime, skillConfig, {
    enabled: false,
    endpoint: DEFAULTS.decisionModel.endpoint,
    model: DEFAULTS.decisionModel.model,
    timeoutMs: 1_000,
  })!;
  t.after(() => { (hooks.get("gateway_stop") as (() => void) | undefined)?.(); });

  const ctx = (runId: string) => ({
    agentId: "main",
    sessionId: "overflow-session",
    sessionKey: "agent:main:slack:channel:C1",
    runId,
    trigger: "user" as const,
  });

  // 4 turns match 16 large skills (> MAX_ACTIVE_SKILLS = 15), but only 3 fit maxInjectedChars.
  let lastBlock = "";
  for (let i = 1; i <= 4; i++) {
    const res = await whisperer({ prompt: `run ${i}`, messages: [] }, ctx(`run-${i}`));
    lastBlock = res?.appendContext ?? "";
  }
  const renderedLarge = [...lastBlock.matchAll(/name="([^"]+)"/gu)].map(m => m[1]!);
  assert.equal(renderedLarge.length, 3, "positive control: only 3 large skills fit the char budget");

  const store = new SkillSessionStore(dbPath);
  t.after(() => store.close());
  assert.equal(store.list("overflow-session").length, 3,
    "unrendered overflow skills must not be persisted or fill the 15-skill cap");

  // Turn 5: discovery MUST still run (cap is NOT exhausted by unrendered overflow) and render `tiny-fit`!
  const fifth = await whisperer({ prompt: "run tiny", messages: [] }, ctx("run-5"));
  assert.equal(searchCall, 5, "discovery still fires because only 3 rendered skills count against the cap");
  assert.match(fifth?.appendContext ?? "", /name="tiny-fit"/u, "tiny skill renders into the remaining budget");
  assert.equal(store.list("overflow-session").length, 4);
});

test("OODA People whisperer clears persisted dedupe on onWakeContextReset (direct and via OODA plugin)", async t => {
  const root = await tempDir(t, "unblock-memory-people-reset-");
  const stores = new PeopleStores({ stateRoot: root, maxOpenTodos: 10, maxBlurbChars: 1200 });
  t.after(() => stores.closeAll());
  const store = stores.get("bill");
  const { person } = store.upsertIdentity({ provider: "slack", accountScope: "work", externalId: "U_RESET" });
  store.replaceDossier(person.id, "update", { schemaVersion: 1, blurb: "Likes crisp checklists.", sections: [] });
  store.recordDossierVerification(person.id, store.getDossierRevision(person.id)!, "test");

  const config = resolveConfig({ people: { enabled: true, whisperer: { enabled: true } } }).people;
  const triggers = resolveConfig({}).whispererTriggers;
  const people = createOodaPeopleWhisperer(stores, config);
  const build = createWhispererPrompt({ warn() {} }, { people }, triggers);
  const ctx = (runId: string) => ({
    agentId: "bill",
    sessionId: "sess-reset-1",
    sessionKey: "agent:bill:slack:direct:D1",
    runId,
    trigger: "user" as const,
    wakeContextPersisted: true,
    ooda: {
      conversationId: "D1",
      principal: {
        medium: "slack",
        accountId: "work",
        userId: "U_RESET",
        threadId: "100.0",
        isBot: false,
        chatType: "direct" as const,
      },
    },
  });

  // Deliver with wakeContextPersisted: true -> suppressed on repeat turn -> onWakeContextReset -> re-delivered!
  const first = await build("user", { prompt: "hi", messages: [] }, ctx("r-1"));
  assert.match(first?.appendContext ?? "", /Likes crisp checklists/u);
  assert.equal(await build("user", { prompt: "again", messages: [] }, ctx("r-2")), undefined, "suppressed on repeat persisted turn");
  people.onWakeContextReset("bill", "sess-reset-1");
  const afterReset = await build("user", { prompt: "post-reset", messages: [] }, ctx("r-3"));
  assert.match(afterReset?.appendContext ?? "", /Likes crisp checklists/u, "re-delivered after onWakeContextReset");
  assert.equal(await build("user", { prompt: "deduped-again", messages: [] }, ctx("r-4")), undefined);

  // End-to-end through OODA plugin retrieval contributor's onWakeContextReset hook.
  const h = await oodaMemory(t, { people: { enabled: true, whisperer: { enabled: true } } });
  await h.service.start();
  // Seed Mira's verified dossier in OODA's SQLite DB (`h.state/unblock-memory.sqlite`).
  const { PeopleStore, peopleStoreOptions } = await import("../src/people-database.js");
  const oodaStore = new PeopleStore(join(h.state, MEMORY_DATABASE), peopleStoreOptions(config));
  t.after(() => oodaStore.close());
  const { person: mira } = oodaStore.upsertIdentity({ provider: "slack", accountScope: "work", externalId: "U_MIRA" });
  oodaStore.replaceDossier(mira.id, "update", { schemaVersion: 1, blurb: "Mira prefers concise summaries.", sections: [] });
  oodaStore.recordDossierVerification(mira.id, oodaStore.getDossierRevision(mira.id)!, "test");

  const wake1 = await h.wake("turn one", { runId: "ooda-r1", wakeContextPersisted: true } as Partial<Parameters<typeof h.wake>[1]>);
  assert.match(wake1?.contextBlocks.join("\n") ?? "", /Mira prefers concise summaries/u);
  const wake2 = await h.wake("turn two", { runId: "ooda-r2", wakeContextPersisted: true } as Partial<Parameters<typeof h.wake>[1]>);
  assert.doesNotMatch(wake2?.contextBlocks.join("\n") ?? "", /Mira prefers concise summaries/u, "suppressed on repeat persisted wake");

  const retrieval = h.contributors.find(c => c.id === "unblock-memory-whisperers") as { onWakeContextReset?: (sessionId: string) => void } | undefined;
  assert.equal(typeof retrieval?.onWakeContextReset, "function");
  retrieval!.onWakeContextReset!(h.main.context.sessionId);

  const wake3 = await h.wake("turn three", { runId: "ooda-r3", wakeContextPersisted: true } as Partial<Parameters<typeof h.wake>[1]>);
  assert.match(wake3?.contextBlocks.join("\n") ?? "", /Mira prefers concise summaries/u, "OODA plugin onWakeContextReset re-delivers People block");
});

test("H7: two out-of-phase failing sessions under changed projectionKey converge in bounded runs with quarantinedSessionIds visibility", async t => {
  const root = await tempDir(t, "unblock-memory-h7-out-of-phase-");
  const indexPath = join(root, "index.sqlite");
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE), "main");
  t.after(sqlite.close);
  const fake = fakeSessionIndex({ path: indexPath });
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  t.after(() => db.close());

  for (const id of ["bad-a", "bad-b"]) {
    insertSession(db, {
      sessionId: id,
      chatType: "channel",
      message: { type: "message", message: { role: "user", content: "placeholder" } },
    });
    db.prepare("UPDATE transcript_events SET event_json = '{broken' WHERE session_id = ?").run(id);
  }

  const baseParams = {
    databasePath,
    state: sqlite.store,
    index: fake.index,
    agentId: "main",
    agentName: "Bill",
    timezone: "UTC",
    chatTypes: ["channel"] as const,
    maxFailuresBeforeQuarantine: 2,
  };

  // Seed out-of-phase state: bad-a already quarantined under old key (UTC), bad-b only at attempt 1, then change timezone (projectionKey)!
  const p1 = await syncSessionProjections(baseParams);
  const p2 = await syncSessionProjections(baseParams);
  assert.equal(p2.result.failed, 0);
  const badAFp = p2.manifest.quarantinedSessions!["bad-a"]!;
  const badBFp = p2.manifest.quarantinedSessions!["bad-b"]!;
  // Put bad-b back at attempt 1 while bad-a stays quarantined under old projectionKey (UTC).
  sqlite.store.write({
    ...p2.manifest,
    quarantinedSessions: { "bad-a": badAFp },
    failedSessions: { "bad-b": badBFp },
    failedSessionAttempts: { "bad-b": 1 },
  });

  const changedKeyParams = { ...baseParams, timezone: "America/New_York" };
  // Run 1 under changed projectionKey: bad-a re-reads once, fails deterministically, stays quarantined; bad-b hits attempt 2 -> quarantined!
  const converged = await syncSessionProjections(changedKeyParams);
  assert.equal(converged.result.failed, 0, "out-of-phase failing sessions must converge instead of oscillating");
  assert.equal(converged.result.diagnostics?.quarantined, 2);
  assert.deepEqual([...(converged.result.diagnostics?.quarantinedSessionIds ?? [])].sort(), ["bad-a", "bad-b"]);
  assert.ok(converged.manifest.indexSignature);
  assert.notEqual(converged.manifest.projectionKey, p1.manifest.projectionKey);

  // Quiet check converges and still surfaces quarantinedSessionIds visibility.
  const quiet = await unchangedSessionSync(changedKeyParams, indexPath);
  assert.equal(quiet?.skipReason, "no_changes");
  assert.equal(quiet?.diagnostics?.quarantined, 2);
  assert.deepEqual([...(quiet?.diagnostics?.quarantinedSessionIds ?? [])].sort(), ["bad-a", "bad-b"]);
});

test("H7: transient failures never quarantine; deterministic oversized failure quarantines and releases when limits rise", async t => {
  const root = await tempDir(t, "unblock-memory-h7-deterministic-and-limits-");
  const indexPath = join(root, "index.sqlite");
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE), "main");
  t.after(sqlite.close);
  const fake = fakeSessionIndex({ path: indexPath });
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  t.after(() => db.close());

  insertSession(db, {
    sessionId: "big-session",
    chatType: "channel",
    message: { type: "message", message: { role: "user", content: "x".repeat(400) } },
  });
  insertSession(db, {
    sessionId: "stale-session",
    chatType: "channel",
    message: { type: "message", message: { role: "user", content: "transiently stale host index" } },
  });
  // Mark `stale-session` as needing host rebuild (`stale` = transient failure).
  db.exec(`CREATE TABLE IF NOT EXISTS session_transcript_index_state (
    session_id TEXT PRIMARY KEY, indexed_seq INTEGER NOT NULL, needs_rebuild INTEGER NOT NULL
  )`);
  db.prepare("INSERT INTO session_transcript_index_state VALUES ('big-session', 1, 0)").run();
  db.prepare("INSERT INTO session_transcript_index_state VALUES ('stale-session', 0, 1)").run();

  const tightParams = {
    databasePath,
    state: sqlite.store,
    index: fake.index,
    agentId: "main",
    agentName: "Bill",
    timezone: "UTC",
    chatTypes: ["channel"] as const,
    limits: { maxBytes: 100 },
    maxFailuresBeforeQuarantine: 2,
  };

  // Run 4 passes: `big-session` (oversized = deterministic) quarantines at pass 2,
  // while `stale-session` (stale = transient) NEVER quarantines and stays failed/retriable on every pass!
  for (let pass = 1; pass <= 4; pass++) {
    const res = await syncSessionProjections(tightParams);
    if (pass === 1) {
      assert.equal(res.result.failed, 2);
      assert.equal(res.manifest.quarantinedSessions, undefined);
    } else {
      assert.equal(res.result.failed, 1, `pass ${pass}: only transient stale-session still fails`);
      assert.equal(res.result.diagnostics?.quarantined, 1);
      assert.deepEqual(res.result.diagnostics?.quarantinedSessionIds, ["big-session"]);
      assert.equal(res.manifest.quarantinedSessions?.["stale-session"], undefined, "transient stale failure must never quarantine");
      assert.equal(res.manifest.failedSessionAttempts?.["stale-session"], undefined, "transient failure must not accumulate strikes");
    }
  }

  // Host index finishes rebuilding -> `stale-session` indexes cleanly, `big-session` remains quarantined -> index certifies.
  db.prepare("UPDATE session_transcript_index_state SET indexed_seq = 1, needs_rebuild = 0 WHERE session_id = 'stale-session'").run();
  const afterHostCaughtUp = await syncSessionProjections(tightParams);
  assert.equal(afterHostCaughtUp.result.failed, 0);
  assert.equal(afterHostCaughtUp.result.updated, 1);
  assert.deepEqual(afterHostCaughtUp.result.diagnostics?.quarantinedSessionIds, ["big-session"]);
  assert.equal((await unchangedSessionSync(tightParams, indexPath))?.skipReason, "no_changes");

  // Raising `limits.maxBytes` changes projectionKey -> invalidates quiet check, releases quarantined `big-session`, and indexes it!
  const raisedParams = { ...tightParams, limits: { maxBytes: 10_000 } };
  assert.equal(await unchangedSessionSync(raisedParams, indexPath), undefined, "raising transcript limits must change projectionKey");
  const released = await syncSessionProjections(raisedParams);
  assert.equal(released.result.failed, 0);
  assert.equal(released.result.updated, 1);
  assert.equal(released.manifest.quarantinedSessions, undefined, "previously oversized session released from quarantine");
  assert.match(fake.content(released.manifest.sessions["big-session"]!.documentPath) ?? "", /x{100}/u);
});

test("OODA extraction page excludes internalWake events while preserving normal user and assistant events", async t => {
  const h = await oodaMemory(t);
  const { sessionId } = h.main.context;
  h.writer.appendEvent(sessionId, {
    kind: "user",
    role: "user",
    senderId: "U_MIRA",
    senderName: "Mira",
    visibility: { display: "Internal wake cobaltphantom44", isBot: false },
    payload: { text: "Internal wake cobaltphantom44", internalWake: "child_completion" },
  });
  h.writer.appendEvent(sessionId, {
    kind: "assistant",
    role: "assistant",
    visibility: { display: "Assistant reply emeraldharbor88", isBot: true },
    payload: { text: "Assistant reply emeraldharbor88" },
  });
  h.writer.appendEvent(sessionId, {
    kind: "user",
    role: "user",
    senderId: "U_MIRA",
    senderName: "Mira",
    visibility: { display: "Human follow-up sapphireport22", isBot: false },
    payload: { text: "Human follow-up sapphireport22" },
  });

  using source = await OodaTranscriptSource.open({
    kind: "ooda",
    agentId: "bill",
    dbPath: h.dbPath,
    moduleUrl: h.host.transcripts.readerModuleUrl,
  });
  const [session] = oodaExtractionSessions(source, ["direct"]);
  assert.ok(session);
  const page = readOodaExtractionPage(source, "Bill", session, null);
  assert.equal(page.kind, "page");
  const texts = page.messages.map(m => m.text);
  assert.ok(texts.some(text => text.includes("emeraldharbor88")), "assistant message preserved");
  assert.ok(texts.some(text => text.includes("sapphireport22")), "human message preserved");
  assert.ok(!texts.some(text => text.includes("cobaltphantom44")), "internalWake event excluded from extraction page");
});

test("H7: unreadable corrupt transcript quarantines, converges with 0 re-reads, and releases immediately when maxFailuresBeforeQuarantine = 0", async t => {
  const root = await tempDir(t, "unblock-memory-h7-unreadable-");
  const indexPath = join(root, "index.sqlite");
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE), "main");
  t.after(sqlite.close);
  const fake = fakeSessionIndex({ path: indexPath });
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  t.after(() => db.close());

  insertSession(db, {
    sessionId: "healthy",
    chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Healthy compressed transcript" } },
  });
  insertSession(db, {
    sessionId: "corrupt-zstd",
    chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Will be corrupted after zstd compression" } },
  });
  compressAgentTranscripts(db);
  // Corrupt the stored zstd frame so `decodeStoredTranscriptRow` returns `{ kind: "unreadable" }`.
  db.prepare("UPDATE transcript_events SET event_zstd = X'DEADBEEF' WHERE session_id = 'corrupt-zstd'").run();

  const params = {
    databasePath,
    state: sqlite.store,
    index: fake.index,
    agentId: "main",
    agentName: "Bill",
    timezone: "UTC",
    chatTypes: ["channel"] as const,
    maxFailuresBeforeQuarantine: 2,
  };

  // Pass 1: healthy indexes, corrupt-zstd fails deterministically as `unreadable` (strike 1).
  const pass1 = await syncSessionProjections(params);
  assert.deepEqual({ updated: pass1.result.updated, failed: pass1.result.failed }, { updated: 1, failed: 1 });
  assert.equal(pass1.result.diagnostics?.unavailable?.unreadable, 1);
  assert.equal(pass1.manifest.failedSessionAttempts?.["corrupt-zstd"], 1);
  assert.equal(pass1.manifest.quarantinedSessions, undefined);

  // Pass 2: hits quarantine threshold (2) -> quarantines, converges (`failed: 0`), and certifies index.
  const pass2 = await syncSessionProjections(params);
  assert.deepEqual({ unchanged: pass2.result.unchanged, skipped: pass2.result.skipped, failed: pass2.result.failed },
    { unchanged: 1, skipped: 1, failed: 0 });
  assert.equal(pass2.result.diagnostics?.unavailable?.unreadable, 1);
  assert.equal(pass2.result.diagnostics?.quarantined, 1);
  assert.deepEqual(pass2.result.diagnostics?.quarantinedSessionIds, ["corrupt-zstd"]);
  assert.ok(pass2.manifest.indexSignature);
  assert.equal(typeof pass2.manifest.quarantinedSessions?.["corrupt-zstd"], "string");

  // Pass 3: unchanged fingerprint -> 0 transcript re-reads (`unavailable` omitted), `failed: 0`, quiet check converges.
  const pass3 = await syncSessionProjections(params);
  assert.equal(pass3.result.failed, 0);
  assert.equal(pass3.result.diagnostics?.unavailable, undefined, "quarantined unreadable session must not be re-read");
  assert.equal(pass3.result.diagnostics?.quarantined, 1);
  const quiet = await unchangedSessionSync(params, indexPath);
  assert.equal(quiet?.skipReason, "no_changes");
  assert.deepEqual(quiet?.diagnostics?.quarantinedSessionIds, ["corrupt-zstd"]);

  // Disabling quarantine (`maxFailuresBeforeQuarantine: 0`) invalidates quiet check and immediately releases/retries it!
  const unlimitedParams = { ...params, maxFailuresBeforeQuarantine: 0 };
  assert.equal(await unchangedSessionSync(unlimitedParams, indexPath), undefined,
    "disabling quarantine must invalidate quiet check while quarantined sessions exist");
  const retried = await syncSessionProjections(unlimitedParams);
  assert.equal(retried.result.failed, 1);
  assert.equal(retried.result.diagnostics?.unavailable?.unreadable, 1);
  assert.equal(retried.result.diagnostics?.quarantined, undefined);
  assert.equal(retried.manifest.quarantinedSessions, undefined);
  assert.equal(typeof retried.manifest.failedSessions?.["corrupt-zstd"], "string");
});

test("H7 (OODA): transient snapshot/unavailable errors never quarantine; corrupt payload_json quarantines with one-time warning", async t => {
  const root = await tempDir(t, "unblock-memory-h7-ooda-");
  const h = await oodaMemory(t);
  const { sessionId: healthySessionId } = h.main.context;

  // Add a whitespace-only internalWake event on the healthy session to verify SQL trim matches JS `.trim()`.
  h.writer.appendEvent(healthySessionId, {
    kind: "user",
    role: "user",
    senderId: "U_MIRA",
    senderName: "Mira",
    visibility: { display: "Whitespace wake visible sapphireanchor42", isBot: false },
    payload: { text: "Whitespace wake visible sapphireanchor42", internalWake: "\t \r\n" },
  });

  // Part 1: Transient OODA preview/snapshot failure (`!snap.ok` + `status === "unavailable"`) across 3+ consecutive passes
  // must NEVER quarantine the session, and once the DB recovers the unchanged session indexes cleanly.
  const transientDir = join(root, "transient-preview-dir");
  await mkdir(transientDir, { recursive: true });
  const unavailableFlag = join(root, "ooda-unavailable.flag");
  await writeFile(unavailableFlag, "1");
  const readerModulePath = join(root, "transient-ooda-reader.mjs");
  const coreReaderUrl = import.meta.resolve("@unblocklabs/ooda-core/transcript-reader");
  await writeFile(readerModulePath, `
import { existsSync } from "node:fs";
import { openOodaTranscriptReader as open } from ${JSON.stringify(coreReaderUrl)};
export function openOodaTranscriptReader() {
  const real = open({ dbPath: ${JSON.stringify(h.dbPath)} });
  return {
    ...real,
    listSessions: opts => real.listSessions(opts),
    readBranch: (id, opts) => real.readBranch(id, opts),
    getSessionMeta: id => real.getSessionMeta(id),
    readVisibleDelta: opts => existsSync(${JSON.stringify(unavailableFlag)})
      ? { status: "unavailable", events: [], hasMore: false, cursor: null, rewriteGeneration: "" }
      : real.readVisibleDelta(opts),
    close: () => real.close(),
  };
}
`);

  const transientIndexPath = join(root, "transient-index.sqlite");
  const transientState = sqliteSessionState(join(root, "transient-memory.sqlite"), "bill");
  t.after(transientState.close);
  const transientFake = fakeSessionIndex({ path: transientIndexPath });
  const transientWarnings: string[] = [];
  const transientParams = {
    databasePath: h.dbPath,
    transcriptSource: {
      kind: "ooda" as const,
      agentId: "bill",
      // Point `dbPath` at a directory so `#withPreviewSnapshot` fails (`!snap.ok`) and falls back to `readVisibleDelta` -> `"unavailable"`.
      dbPath: transientDir,
      moduleUrl: pathToFileURL(readerModulePath).href,
    },
    state: transientState.store,
    index: transientFake.index,
    agentId: "bill",
    agentName: "Bill",
    timezone: "UTC",
    chatTypes: ["direct"] as const,
    maxFailuresBeforeQuarantine: 2,
    onWarning: (message: string) => transientWarnings.push(message),
  };

  for (let pass = 1; pass <= 4; pass++) {
    const res = await syncSessionProjections(transientParams);
    assert.equal(res.result.failed, 1, `pass ${pass}: transient OODA failure must remain failed`);
    assert.equal(res.result.diagnostics?.unavailable?.error, 1, `pass ${pass}: transient OODA failure classified as error, not unreadable`);
    assert.equal(res.result.diagnostics?.unavailable?.unreadable, undefined);
    assert.equal(res.result.diagnostics?.quarantined, undefined);
    assert.equal(res.manifest.quarantinedSessions, undefined, `pass ${pass}: must never quarantine on transient OODA error`);
    assert.equal(res.manifest.failedSessionAttempts?.[healthySessionId], undefined, "transient errors must not increment quarantine strikes");
  }
  assert.deepEqual(transientWarnings, [], "transient OODA errors must not emit quarantine warnings");

  // Once the transient outage clears (with NO change to the session), the session indexes cleanly!
  await unlink(unavailableFlag);
  const recovered = await syncSessionProjections(transientParams);
  assert.deepEqual({ updated: recovered.result.updated, failed: recovered.result.failed }, { updated: 1, failed: 0 });
  assert.equal(recovered.manifest.quarantinedSessions, undefined);
  assert.equal(recovered.manifest.failedSessions, undefined);
  const recoveredDoc = transientFake.content(recovered.manifest.sessions[healthySessionId]!.documentPath) ?? "";
  assert.match(recoveredDoc, /Remember the cobalt lantern/u);
  assert.match(recoveredDoc, /sapphireanchor42/u, "whitespace-only internalWake event stays visible");

  // Part 2: Confirmed corrupt `payload_json` row on OODA DOES return `unreadable`, quarantines after
  // `maxFailuresBeforeQuarantine` strikes, converges to `failed: 0` with 0 re-reads, and warns ONCE on transition.
  const corruptReceipt = h.commit("slack:direct:corrupt", h.main.context.principal, "Soon to be corrupted OODA event.");
  const corruptSessionId = corruptReceipt.context.sessionId;
  const rawDb = new DatabaseSync(h.dbPath);
  try {
    rawDb.prepare("UPDATE events SET payload_json = '{not valid json' WHERE session_id = ?").run(corruptSessionId);
  } finally {
    rawDb.close();
  }

  // Verify `scanVisible` directly classifies confirmed corrupt payload_json as `"unreadable"`.
  {
    using directSource = await OodaTranscriptSource.open({
      kind: "ooda",
      agentId: "bill",
      dbPath: h.dbPath,
      moduleUrl: h.host.transcripts.readerModuleUrl,
    });
    const corruptBranch = directSource.branchMetadata(corruptSessionId)!;
    assert.equal(await directSource.scanVisible(corruptBranch, () => {}), "unreadable");
    const healthyBranch = directSource.branchMetadata(healthySessionId)!;
    const healthyTexts: string[] = [];
    assert.equal(await directSource.scanVisible(healthyBranch, event => { healthyTexts.push(String(event.payload.text ?? "")); }), "ready");
    assert.ok(healthyTexts.some(text => text.includes("sapphireanchor42")), "SQL trim handles tab/CR/LF whitespace internalWake");
  }

  const corruptIndexPath = join(root, "corrupt-index.sqlite");
  const corruptState = sqliteSessionState(join(root, "corrupt-memory.sqlite"), "bill");
  t.after(corruptState.close);
  const corruptFake = fakeSessionIndex({ path: corruptIndexPath });
  const quarantineWarnings: string[] = [];
  const corruptParams = {
    databasePath: h.dbPath,
    transcriptSource: {
      kind: "ooda" as const,
      agentId: "bill",
      dbPath: h.dbPath,
      moduleUrl: h.host.transcripts.readerModuleUrl,
    },
    state: corruptState.store,
    index: corruptFake.index,
    agentId: "bill",
    agentName: "Bill",
    timezone: "UTC",
    chatTypes: ["direct"] as const,
    maxFailuresBeforeQuarantine: 2,
    onWarning: (message: string) => quarantineWarnings.push(message),
  };

  // Pass 1: healthy indexes, corrupt fails deterministically as `unreadable` (strike 1, no warning yet).
  const cPass1 = await syncSessionProjections(corruptParams);
  assert.deepEqual({ updated: cPass1.result.updated, failed: cPass1.result.failed }, { updated: 1, failed: 1 });
  assert.equal(cPass1.result.diagnostics?.unavailable?.unreadable, 1);
  assert.equal(cPass1.manifest.failedSessionAttempts?.[corruptSessionId], 1);
  assert.equal(cPass1.manifest.quarantinedSessions, undefined);
  assert.deepEqual(quarantineWarnings, []);

  // Pass 2: reaches threshold (2) -> quarantines, converges (`failed: 0`), emits ONE transition warning.
  const cPass2 = await syncSessionProjections(corruptParams);
  assert.deepEqual({ unchanged: cPass2.result.unchanged, skipped: cPass2.result.skipped, failed: cPass2.result.failed },
    { unchanged: 1, skipped: 1, failed: 0 });
  assert.equal(cPass2.result.diagnostics?.unavailable?.unreadable, 1);
  assert.equal(cPass2.result.diagnostics?.quarantined, 1);
  assert.deepEqual(cPass2.result.diagnostics?.quarantinedSessionIds, [corruptSessionId]);
  assert.ok(cPass2.manifest.indexSignature);
  assert.equal(quarantineWarnings.length, 1, `expected one-time quarantine warning, got: ${JSON.stringify(quarantineWarnings)}`);
  assert.match(quarantineWarnings[0]!, new RegExp(corruptSessionId, "u"));
  assert.match(quarantineWarnings[0]!, /unreadable/u);

  // Pass 3: unchanged fingerprint -> 0 re-reads (`unavailable` omitted), `failed: 0`, NO duplicate warning, quiet check converges.
  const cPass3 = await syncSessionProjections(corruptParams);
  assert.equal(cPass3.result.failed, 0);
  assert.equal(cPass3.result.diagnostics?.unavailable, undefined, "quarantined OODA session must not be re-read");
  assert.equal(cPass3.result.diagnostics?.quarantined, 1);
  assert.equal(quarantineWarnings.length, 1, "quarantine warning must NOT repeat on subsequent passes");
  const cQuiet = await unchangedSessionSync(corruptParams, corruptIndexPath);
  assert.equal(cQuiet?.skipReason, "no_changes");
  assert.equal(cQuiet?.failed, 0);
  assert.deepEqual(cQuiet?.diagnostics?.quarantinedSessionIds, [corruptSessionId]);
});
