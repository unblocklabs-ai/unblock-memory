import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openOodaTranscriptReader } from "@unblocklabs/ooda-core/transcript-reader";
import type { CanonicalEvent, IngestCommitReceipt, IngestMessageInput, Principal, SessionRecord } from "@unblocklabs/ooda-sdk";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { resolveConfig } from "../src/config.js";
import { deepThoughtAudienceKey, DeepThoughtStore } from "../src/deep-thought-store.js";
import { searchOodaEventTranscripts } from "../src/events-reader.js";
import { resolveOodaConfig } from "../src/ooda-config.js";
import { registerStewardRuntime } from "../src/openclaw-steward-runtime.js";
import { openRecallLedger } from "../src/recall-ledger.js";
import { resolveStewardConfig } from "../src/steward-config.js";
import {
  OVERNIGHT_KIND, runOvernightThinkingPass, type OvernightInvestigateParams, type OvernightInvestigateResult, type VoltaireDiff,
} from "../src/steward-overnight.js";
import type { StewardCompleteRequest, StewardCompleteResult, StewardRunner } from "../src/steward-runner.js";
import { activeBackgroundStewards, tryAcquireBackgroundSlot, type StewardMemoryAccess } from "../src/steward-runtime.js";
import { WorkStore } from "../src/work-store.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { disableAllStewards } from "./helpers/steward-config.js";

const MINUTE = 60_000;
const DAY = 86_400_000;
const START = Date.parse("2026-11-25T06:00:00Z");
const AGENT = "main";
const CHANNEL_SESSION = "agent:main:slack:channel:c0ffee";
const AUDIENCE = deepThoughtAudienceKey({ agentId: AGENT, sessionKey: CHANNEL_SESSION, provider: "slack", accountId: "default" })!;

type EventInput = Pick<CanonicalEvent, "kind" | "role" | "payload"> & Partial<Omit<CanonicalEvent, "sessionId" | "eventId" | "seq">>;
const { StateDb } = await import(new URL("./store/db.js", import.meta.resolve("@unblocklabs/ooda-core")).href) as {
  StateDb: new (path: string) => {
    commitIngress(input: IngestMessageInput): IngestCommitReceipt;
    appendEvent(sessionId: string, input: EventInput): CanonicalEvent;
    setActiveLeaf(sessionId: string, eventId: string): void;
    getSessionById(id: string): SessionRecord;
    close(): void;
  };
};

function makeRunner(respond: (req: StewardCompleteRequest<unknown>) => StewardCompleteResult<unknown>): Pick<StewardRunner, "complete"> {
  return {
    async complete<T>(req: StewardCompleteRequest<T>): Promise<StewardCompleteResult<T>> {
      return respond(req as StewardCompleteRequest<unknown>) as StewardCompleteResult<T>;
    },
  };
}

function createRuntimeHarness(
  t: TestContext,
  steward: unknown,
  overrides: (root: string) => Partial<Parameters<typeof registerStewardRuntime>[1]> = () => ({}),
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-steward-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const warnings: string[] = [];
  const api = {
    registrationMode: "full",
    config: {},
    logger: { warn: (message: string) => warnings.push(message), info() {}, error() {}, debug() {} },
    on() {},
    registerCli() {},
  } as unknown as OpenClawPluginApi;
  const runtime = registerStewardRuntime(api, {
    config: resolveStewardConfig(steward),
    createRunner: () => undefined,
    dbPathForAgent: agentId => join(root, `${agentId}-memory.sqlite`),
    workspaceDirForAgent: agentId => {
      const dir = join(root, `ws-${agentId}`);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    listAgents: () => ["main"],
    ...overrides(root),
  });
  return { root, warnings, runtime };
}

/* ═══════════════ 1. Overnight convergence: per-candidate fingerprint + unbounded attempted map ═══════════════ */

test("Overnight attempted questions ignore unrelated corpus generation churn, advance past top-5 failures, and re-evaluate on genuine input changes", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-overnight-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "memory.sqlite");
  const workStore = new WorkStore(dbPath);
  const recallDb = openRecallLedger(dbPath);
  const deepThought = new DeepThoughtStore(workStore.db);
  t.after(() => { recallDb.close(); workStore.close(); });

  // Seed 7 stale observations: Q1..Q5 have highest hit_count and fail terminally; Q6..Q7 are healthy tail items.
  for (let i = 1; i <= 7; i++) {
    const q = `Question ${i}: what is policy ${i}?`;
    deepThought.saveDerivedObservation({
      agentId: AGENT, question: q, audienceKey: AUDIENCE, corpora: ["notes"],
      collectionGenerations: { notes: 3 }, answer: `Old policy ${i}.`, confidence: "high",
      citations: [{ source: `notes:policy-${i}.md`, quote: `Old policy ${i}.` }], nowMs: START - 10 * DAY,
    });
    workStore.db.prepare("UPDATE derived_observations SET hit_count = ? WHERE question = ?").run(100 - i, q);
  }

  let time = START;
  let generation = 4;
  const calls: string[] = [];
  const investigate = async (params: OvernightInvestigateParams): Promise<OvernightInvestigateResult> => {
    calls.push(params.question);
    const num = Number(/Question (\d+):/u.exec(params.question)?.[1]);
    if (num <= 5) return { status: "needs_decision", answer: "", citations: [] };
    return {
      status: "complete", confidence: "high", answer: `Updated policy ${num}.`,
      citations: [{ corpus: "notes", path: `policy-${num}.md`, quote: `Updated policy ${num}.` }],
      collectionGenerations: { notes: generation },
    };
  };
  const runner = makeRunner(() => ({
    ok: true,
    data: { shifted: true, shiftType: "updated", confidence: "high", priorTruth: "Old.", newTruth: "Updated.", summary: "Policy changed." } satisfies VoltaireDiff,
    usage: { requests: 1 },
    backend: "responses_api",
  }));

  const run = () => runOvernightThinkingPass({
    agentId: AGENT, owner: "owner-1", workStore, runner, investigate,
    postmortemsEnabled: false, preAnswerEnabled: false, maxVoltairePerRun: 5,
    getCollectionGenerations: () => ({ notes: generation }),
    timezone: "UTC", now: () => time, heartbeatMs: 60_000,
  });

  // Pass 1 (notes=4): Q1..Q5 consume the 5 slots and fail terminally.
  const r1 = await run();
  assert.equal(r1.voltaire.shifts, 0);
  assert.deepEqual(calls, [1, 2, 3, 4, 5].map(i => `Question ${i}: what is policy ${i}?`));

  // Unrelated document edit bumps corpus generation 4 -> 5.
  // Pass 2 MUST skip Q1..Q5 (0 calls) and advance to the healthy tail Q6..Q7!
  generation = 5;
  time += 721 * MINUTE;
  calls.length = 0;
  const r2 = await run();
  assert.deepEqual(calls, [6, 7].map(i => `Question ${i}: what is policy ${i}?`),
    "unrelated corpus generation bump must not invalidate Q1..Q5 or starve Q6..Q7");
  assert.equal(r2.voltaire.skippedUnchanged, 5);
  assert.equal(r2.voltaire.shifts, 2);

  // Another unrelated edit bumps generation 5 -> 6.
  // Q1..Q5 still skipped; Q6..Q7 were freshly updated at gen 5 so only Q6..Q7 recheck once if stale, then converge.
  // Verify Q1..Q5 STILL make 0 calls across gen 6!
  generation = 6;
  time += 721 * MINUTE;
  calls.length = 0;
  await run();
  assert.ok(!calls.some(q => /Question [1-5]:/u.test(q)), "Q1..Q5 stay converged across further corpus bumps");

  // Recurring recall query alone must NOT reset convergence for terminally failed Q1.
  recallDb.prepare(`INSERT INTO recall_queries (event_key, created_at_ms, agent_id, source, session_key, provider, account_id, sender_id,
    chat_type, vec_query, corpora_json, ranking_mode, outcome) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("evt-q1-new", time + MINUTE, AGENT, "whisperer", CHANNEL_SESSION, "slack", "default", "U1", "channel",
      "Question 1: what is policy 1?", JSON.stringify(["notes"]), "decision", "emitted");
  time += 721 * MINUTE;
  calls.length = 0;
  await run();
  assert.ok(!calls.includes("Question 1: what is policy 1?"),
    "new recall query alone must not reset terminal convergence for Q1");

  // Positive control: a genuine change to Question 1's own prior observation re-evaluates ONLY Q1.
  deepThought.saveDerivedObservation({
    agentId: AGENT, question: "Question 1: what is policy 1?", audienceKey: AUDIENCE, corpora: ["notes"],
    collectionGenerations: { notes: 3 }, answer: "Revised prior policy 1.", confidence: "high",
    citations: [{ source: "notes:policy-1.md", quote: "Revised prior policy 1." }], nowMs: time - 2 * DAY,
  });
  workStore.db.prepare("UPDATE derived_observations SET hit_count = 99 WHERE question = ?").run("Question 1: what is policy 1?");
  time += 721 * MINUTE;
  calls.length = 0;
  await run();
  assert.deepEqual(calls, ["Question 1: what is policy 1?"], "genuine candidate-specific prior observation change re-evaluates Q1 only");

  // Subsequent pass with no new input converges back to 0 calls.
  time += 721 * MINUTE;
  calls.length = 0;
  await run();
  assert.deepEqual(calls, [], "converges to 0 calls after re-evaluating Q1");
});

test("Overnight retains 200+ attempted entries by default (0 = unlimited), prunes retired keys, and enforces explicit positive caps", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-overnight-205-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "memory.sqlite");
  const workStore = new WorkStore(dbPath);
  const deepThought = new DeepThoughtStore(workStore.db);
  t.after(() => workStore.close());

  for (let i = 1; i <= 205; i++) {
    deepThought.saveDerivedObservation({
      agentId: AGENT, question: `Unresolved question ${i}?`, audienceKey: AUDIENCE, corpora: ["notes"],
      collectionGenerations: { notes: 1 }, answer: `Prior ${i}.`, confidence: "high",
      citations: [{ source: `notes:q-${i}.md`, quote: `Prior ${i}.` }], nowMs: START - 10 * DAY,
    });
  }
  let time = START;
  let calls = 0;
  const investigate = async (): Promise<OvernightInvestigateResult> => {
    calls++;
    return { status: "incomplete", answer: "", citations: [] };
  };
  const runner = makeRunner(() => ({ ok: false, code: "provider_error", error: "unused", retryable: false, usage: { requests: 1 } }));

  const run = (maxAttemptedEntries?: number) => runOvernightThinkingPass({
    agentId: AGENT, owner: "owner-205", workStore, runner, investigate,
    postmortemsEnabled: false, preAnswerEnabled: false, maxVoltairePerRun: 0,
    ...(maxAttemptedEntries !== undefined ? { maxAttemptedEntries } : {}),
    getCollectionGenerations: () => ({ notes: 2 }),
    timezone: "UTC", now: () => time, heartbeatMs: 60_000,
  });

  await run();
  assert.equal(calls, 205, "pass 1 investigates all 205 candidates once");
  const persisted = JSON.parse(workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!).attempted as Record<string, unknown>;
  assert.equal(Object.keys(persisted).length, 205, "all 205 attempted keys persisted without 200-entry eviction");

  // Pass 2 on the unchanged index MUST make 0 calls (no eviction loop!).
  time += 721 * MINUTE;
  await run();
  assert.equal(calls, 205, "pass 2 makes 0 calls across all 205 attempted candidates");

  // Retire 10 observations: next pass with 0 = unlimited prunes the 10 dead keys while keeping all 195 active ones.
  for (let i = 1; i <= 10; i++) {
    workStore.db.prepare("DELETE FROM derived_observations WHERE question = ?").run(`Unresolved question ${i}?`);
  }
  time += 721 * MINUTE;
  await run(0);
  assert.equal(calls, 205, "pruning retired candidates makes 0 new model calls");
  const pruned = JSON.parse(workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!).attempted as Record<string, unknown>;
  assert.equal(Object.keys(pruned).length, 195, "10 retired keys pruned while 195 active keys retained");

  // Explicit positive cap enforces the configured ceiling on active entries.
  time += 721 * MINUTE;
  await run(50);
  const capped = JSON.parse(workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!).attempted as Record<string, unknown>;
  assert.equal(Object.keys(capped).length, 50, "explicit positive maxAttemptedEntries caps persisted entries");

  // Negative maxAttemptedEntries is rejected.
  await assert.rejects(() => run(-1), /maxAttemptedEntries/u);
});

test("Overnight retry strikes do not reset on latestRecallAt bumps and converge cleanly at MAX_RETRYABLE_ATTEMPTS", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-overnight-strikes-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "memory.sqlite");
  const workStore = new WorkStore(dbPath);
  const recallDb = openRecallLedger(dbPath);
  t.after(() => { recallDb.close(); workStore.close(); });

  const question = "What is our recurring flaky policy?";
  const insertRecall = (eventKey: string, atMs: number) => {
    recallDb.prepare(`INSERT INTO recall_queries (event_key, created_at_ms, agent_id, source, session_key, provider, account_id, sender_id,
      chat_type, vec_query, corpora_json, ranking_mode, outcome) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(eventKey, atMs, AGENT, "whisperer", CHANNEL_SESSION, "slack", "default", "U1", "channel",
        question, JSON.stringify(["notes"]), "decision", "emitted");
  };
  // Seed initial recurring question (2 asks).
  insertRecall("evt-flaky-1", START - 2 * DAY);
  insertRecall("evt-flaky-2", START - DAY);

  let time = START;
  let calls = 0;
  const investigate = async (): Promise<OvernightInvestigateResult> => {
    calls++;
    return { status: "timed_out", answer: "", citations: [] };
  };
  const runner = makeRunner(() => ({ ok: false, code: "provider_error", error: "unused", retryable: false, usage: { requests: 1 } }));
  const run = () => runOvernightThinkingPass({
    agentId: AGENT, owner: "owner-strikes", workStore, runner, investigate,
    postmortemsEnabled: false, preAnswerEnabled: false, maxVoltairePerRun: 5,
    getCollectionGenerations: () => ({ notes: 4 }),
    timezone: "UTC", now: () => time, heartbeatMs: 60_000,
  });

  // Pass 1: fails with retryable timed_out (strike 1).
  await run();
  assert.equal(calls, 1);

  // User asks the same recurring question again before Pass 2 (bumping latestRecallAt).
  insertRecall("evt-flaky-3", time + 60 * MINUTE);
  time += 721 * MINUTE;
  await run();
  assert.equal(calls, 2, "Pass 2 performs the 2nd (final) retryable attempt");

  // User asks the same question AGAIN before Pass 3 and Pass 4: strikes MUST NOT reset!
  insertRecall("evt-flaky-4", time + 60 * MINUTE);
  time += 721 * MINUTE;
  await run();
  assert.equal(calls, 2, "Pass 3 converges at MAX_RETRYABLE_ATTEMPTS despite newer recall query");

  insertRecall("evt-flaky-5", time + 60 * MINUTE);
  time += 721 * MINUTE;
  await run();
  assert.equal(calls, 2, "Pass 4 stays converged at 0 calls despite repeated recall queries");
});

test("maxAttemptedEntries and backgroundSlotLeaseMs resolve across OpenClaw manifest and OODA hosts", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-config-hosts-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { validateJsonSchemaValue } = await import(import.meta.resolve("openclaw/plugin-sdk/json-schema-runtime")) as {
    validateJsonSchemaValue: (args: { schema: Record<string, unknown>; cacheKey: string; value: unknown; applyDefaults?: boolean }) =>
      { ok: boolean; value?: Record<string, unknown>; errors?: unknown[] };
  };
  for (const [steward, expectedCap, expectedLease] of [
    [{}, 0, 1_800_000],
    [{ backgroundSlotLeaseMs: 0, overnight: { maxAttemptedEntries: 0 } }, 0, 0],
    [{ backgroundSlotLeaseMs: 120_000, overnight: { maxAttemptedEntries: 42 } }, 42, 120_000],
  ] as const) {
    const validated = validateJsonSchemaValue({
      schema: manifest.configSchema,
      cacheKey: "unblock-memory:test:conv-steward-host-config",
      value: { steward },
      applyDefaults: true,
    });
    assert.equal(validated.ok, true, JSON.stringify(validated.errors));
    const openclawCfg = resolveConfig(validated.value);
    assert.equal(openclawCfg.steward.overnight.maxAttemptedEntries, expectedCap);
    assert.equal(openclawCfg.steward.backgroundSlotLeaseMs, expectedLease);

    const oodaCfg = resolveOodaConfig({
      configPath: join(root, "ooda.json"),
      agentId: "bill",
      workspace: join(root, "ws"),
      stateDir: join(root, "state"),
      timezone: "UTC",
      pluginConfig: { steward },
      transcripts: {
        agentId: "bill",
        dbPath: join(root, "ooda-transcripts.sqlite"),
        readerModuleUrl: new URL("./fixtures/ooda-transcript-reader.mjs", import.meta.url).href,
        getConversation: () => null,
      },
    });
    assert.equal(oodaCfg.config.steward.overnight.maxAttemptedEntries, expectedCap);
    assert.equal(oodaCfg.config.steward.backgroundSlotLeaseMs, expectedLease);
  }
});

/* ═══════════════ 2. H8: Steward failure logging & failure-driven rotation ═══════════════ */

test("Steward runtime logs returned pass failures (including Captain's Log total failure) without double-logging", async t => {
  const h = createRuntimeHarness(t, disableAllStewards({
    captainsLog: { enabled: true },
    expectations: { enabled: true },
    overnight: { enabled: true },
  }), root => {
    const agentPath = join(root, "openclaw-agent.sqlite");
    const agent = createAgentDatabase(agentPath);
    try {
      insertSession(agent, { sessionId: "s-fail", chatType: "channel" });
      const msg = { type: "message", message: { role: "user", content: [{ type: "text", text: "Ship the Q4 build by Friday." }] } };
      agent.prepare("INSERT INTO transcript_events VALUES ('s-fail', 1, ?, ?)").run(JSON.stringify(msg), Date.now() - 60_000);
      agent.prepare("INSERT INTO session_transcript_active_events VALUES ('s-fail', 0, 1, 0)").run();
    } finally { agent.close(); }
    const failingRunner = makeRunner(() => ({
      ok: false, code: "auth_denied", error: "invalid api key", retryable: false, usage: { requests: 1 },
    }));
    const failingMemory: StewardMemoryAccess = {
      async getMemorySearchManager() { return { manager: null, error: "qmd index corrupted" }; },
      deepThought: () => ({} as never),
    };
    return {
      createRunner: () => failingRunner,
      transcriptDbForAgent: () => agentPath,
      memory: () => failingMemory,
    };
  });

  await h.runtime.tick();

  const clResult = h.runtime.lastCaptainsLogResults().get("main");
  assert.equal(clResult?.status, "failed", "Captain's Log hit total failure (distillationError omitted)");
  assert.equal(clResult?.distillationError, undefined);
  const clWarnings = h.warnings.filter(w => w.includes("captains_log (main):"));
  assert.equal(clWarnings.length, 1, `expected exactly one Captain's Log total-failure warning, got: ${JSON.stringify(h.warnings)}`);

  const expResult = h.runtime.lastExpectationsResults().get("main");
  assert.equal(expResult?.status, "failed");
  assert.ok(h.warnings.some(w => w.includes("expectations (main):")),
    `expected Expectations failure warning, got: ${JSON.stringify(h.warnings)}`);

  const overnightResult = h.runtime.lastOvernightResults().get("main");
  assert.equal(overnightResult?.status, "failed");
  assert.ok(h.warnings.some(w => w.includes("overnight_thinking (main):")),
    `expected Overnight failure warning, got: ${JSON.stringify(h.warnings)}`);
});

test("Steward runtime rotates past persistently failing agents so healthy agents are not starved behind maxActiveBackground", async t => {
  const startOrder: string[] = [];
  const h = createRuntimeHarness(t, disableAllStewards({
    maxActiveBackground: 1,
    crystals: { enabled: true },
  }), () => ({
    listAgents: () => ["bad-1", "bad-2", "healthy"],
    memory: () => ({
      async getMemorySearchManager({ agentId }) {
        startOrder.push(agentId);
        if (agentId.startsWith("bad-")) return { manager: null, error: `${agentId} unavailable` };
        return {
          manager: {
            async listClusters() { return { status: "ok" as const, clusters: [], noise: null, stale: false, staleSince: null, analyzedAt: null }; },
            async fetchCluster() { throw new Error("unused"); },
            async recluster() { throw new Error("unused"); },
            async getCollectionGenerations() { return {}; },
            corpusForCollection: () => undefined,
          },
        };
      },
    }),
  }));

  // Tick 1: starts in initial order [bad-1, bad-2, healthy]; bad-1 and bad-2 fail, healthy succeeds.
  await h.runtime.tick();
  assert.deepEqual(startOrder, ["bad-1", "bad-2", "healthy"]);

  // Requeue healthy so all 3 agents are due again on Tick 2: healthy MUST run FIRST ahead of persistently failing bad-1 and bad-2!
  {
    const store = new WorkStore(join(h.root, "healthy-memory.sqlite"));
    try { store.requeue("memory_crystals", "healthy"); }
    finally { store.close(); }
  }
  startOrder.length = 0;
  await h.runtime.tick();
  assert.equal(startOrder[0], "healthy", `expected healthy agent to run first after bad-1/bad-2 failed, got: ${JSON.stringify(startOrder)}`);
  assert.deepEqual([...startOrder].sort(), ["bad-1", "bad-2", "healthy"]);
});

test("Steward runtime pump honors due-time ordering and yields a once-failed task to healthy peers without starving it", async t => {
  // 1) Due-time ordering: two healthy passes with distinct intervals (earlier due runs first regardless of enqueue order).
  const orderedByDue: string[] = [];
  const hInterval = createRuntimeHarness(t, disableAllStewards({
    maxActiveBackground: 1,
    crystals: { enabled: true, intervalMinutes: 120 },
    maintenance: { enabled: true, intervalMinutes: 1 },
  }), () => ({
    listAgents: () => ["main"],
    memory: () => ({
      async getMemorySearchManager() {
        return {
          manager: {
            async listClusters() {
              orderedByDue.push("crystals");
              return { status: "ok" as const, clusters: [], noise: null, stale: false, staleSince: null, analyzedAt: null };
            },
            async fetchCluster() { throw new Error("unused"); },
            async recluster() { throw new Error("unused"); },
            async getCollectionGenerations() { return {}; },
            corpusForCollection: () => undefined,
            async listMaintenanceTasks() {
              orderedByDue.push("maintenance");
              return [];
            },
            updateMaintenanceTask: (() => { throw new Error("unused"); }) as never,
            async readFile() { return { path: "", text: "" }; },
          },
        };
      },
    }),
  }));
  // Tick 1: crystals is listed before maintenance in `passes` (both due = now), so crystals runs first, setting
  // crystals.due = T + 120m and maintenance.due = T + 1m.
  await hInterval.runtime.tick();
  assert.deepEqual(orderedByDue, ["crystals", "maintenance"]);
  // Tick 2: crystals is still enqueued before maintenance (smaller `order`), but maintenance has much earlier `due` (T + 1m < T + 120m).
  // Requeue both so neither short-circuits before hitting the manager callback.
  for (const kind of ["memory_crystals", "steward_maintenance"]) {
    const store = new WorkStore(join(hInterval.root, "main-memory.sqlite"));
    try { store.requeue(kind, "main"); }
    finally { store.close(); }
  }
  orderedByDue.length = 0;
  await hInterval.runtime.tick();
  assert.deepEqual(orderedByDue, ["maintenance", "crystals"],
    "pump() must order queued tasks by earlier due time before enqueue order");
  await hInterval.runtime.stop();

  // 2) Anti-starvation: once-failed agent yields to ONE healthy peer, then gets its turn ahead of later-due healthy peers.
  const runs: string[] = [];
  let flakyShouldFail = true;
  const hFair = createRuntimeHarness(t, disableAllStewards({
    maxActiveBackground: 1,
    crystals: { enabled: true, intervalMinutes: 360 },
  }), () => ({
    listAgents: () => ["flaky", "healthy-1", "healthy-2"],
    memory: () => ({
      async getMemorySearchManager({ agentId }) {
        runs.push(agentId);
        if (agentId === "flaky" && flakyShouldFail) return { manager: null, error: "transient outage" };
        return {
          manager: {
            async listClusters() { return { status: "ok" as const, clusters: [], noise: null, stale: false, staleSince: null, analyzedAt: null }; },
            async fetchCluster() { throw new Error("unused"); },
            async recluster() { throw new Error("unused"); },
            async getCollectionGenerations() { return {}; },
            corpusForCollection: () => undefined,
          },
        };
      },
    }),
  }));
  // Tick 1: flaky fails (next due = T + 60m, demoted once), healthy-1 and healthy-2 succeed (next due = T + 360m).
  await hFair.runtime.tick();
  assert.deepEqual(runs, ["flaky", "healthy-1", "healthy-2"]);
  flakyShouldFail = false;
  for (const agentId of ["healthy-1", "healthy-2"]) {
    const store = new WorkStore(join(hFair.root, `${agentId}-memory.sqlite`));
    try { store.requeue("memory_crystals", agentId); }
    finally { store.close(); }
  }
  // Tick 2: flaky is demoted so healthy-1 runs first; after healthy-1 runs, flaky's one-cycle demotion clears
  // and flaky (earlier due = T + 60m < T + 360m) runs SECOND ahead of healthy-2 instead of starving at the back!
  runs.length = 0;
  await hFair.runtime.tick();
  assert.deepEqual(runs, ["healthy-1", "flaky", "healthy-2"],
    `once-failed task must yield to one healthy peer and then run on due-time priority, got: ${JSON.stringify(runs)}`);
  await hFair.runtime.stop();
});

/* ═══════════════ 3. B8: Bounded Steward global slot lease with liveness renewal ═══════════════ */

test("background Steward slot renews live leases, never overlaps active long-running passes, and reaps orphaned handles", async t => {
  assert.equal(activeBackgroundStewards(), 0, "clean baseline before slot test");

  // 1) Virtual-clock lease renewal, expiry, stale recovery, and safe late release of expired holder.
  let clock = 10_000;
  const leaseRelease = tryAcquireBackgroundSlot(1, { leaseMs: 1_000, now: () => clock });
  assert.ok(leaseRelease);
  assert.equal(activeBackgroundStewards(clock), 1);
  assert.equal(tryAcquireBackgroundSlot(1, { leaseMs: 1_000, now: () => clock + 999 }), undefined,
    "slot stays held before lease expires");

  // Renewing before expiry extends the lease past the original deadline.
  clock += 800;
  assert.equal(leaseRelease.renew(clock), true, "live lease renewal succeeds");
  assert.equal(tryAcquireBackgroundSlot(1, { leaseMs: 1_000, now: () => clock + 999 }), undefined,
    "renewed slot stays held past original deadline");

  // Letting the renewed lease expire without renewing allows a successor to reclaim it.
  clock += 1_000;
  assert.equal(leaseRelease.renew(clock), false, "renewing an expired lease returns false");
  const successorRelease = tryAcquireBackgroundSlot(1, { leaseMs: 5_000, now: () => clock });
  assert.ok(successorRelease, "expired lease is reaped and granted to successor");
  assert.equal(activeBackgroundStewards(clock), 1);

  // Late release from the expired holder must NOT steal the successor's slot or underflow.
  leaseRelease();
  assert.equal(activeBackgroundStewards(clock), 1, "late release of expired holder never decrements successor slot");
  successorRelease();
  assert.equal(successorRelease.renew(clock), false, "renewing a released lease returns false");
  assert.equal(activeBackgroundStewards(clock), 0);

  // 2) leaseMs = 0 means unlimited (never reaped regardless of elapsed time).
  const unlimitedRelease = tryAcquireBackgroundSlot(1, { leaseMs: 0, now: () => clock });
  assert.ok(unlimitedRelease);
  assert.equal(unlimitedRelease.renew(clock + 100 * DAY), true);
  assert.equal(tryAcquireBackgroundSlot(1, { leaseMs: 1_000, now: () => clock + 365 * DAY }), undefined,
    "leaseMs=0 holds slot without expiring");
  unlimitedRelease();
  assert.equal(activeBackgroundStewards(clock + 365 * DAY), 0);

  // Negative leaseMs is rejected.
  assert.throws(() => tryAcquireBackgroundSlot(1, { leaseMs: -1 }), /leaseMs/u);

  // 3) Active long-running pass exceeding `leaseMs` with `maxActiveBackground: 1`:
  //    StewardRuntime continuously renews its slot lease so the second pass NEVER overlaps!
  let activeCount = 0;
  let maxObservedActive = 0;
  const order: string[] = [];
  const hLong = createRuntimeHarness(t, disableAllStewards({
    maxActiveBackground: 1,
    backgroundSlotLeaseMs: 45,
    crystals: { enabled: true },
  }), () => ({
    listAgents: () => ["long-running", "second"],
    memory: () => ({
      async getMemorySearchManager({ agentId }) {
        activeCount++;
        maxObservedActive = Math.max(maxObservedActive, activeCount);
        order.push(`start:${agentId}`);
        try {
          // Run for > 3x the 45ms leaseMs while actively alive.
          if (agentId === "long-running") await delay(160);
          return {
            manager: {
              async listClusters() { return { status: "ok" as const, clusters: [], noise: null, stale: false, staleSince: null, analyzedAt: null }; },
              async fetchCluster() { throw new Error("unused"); },
              async recluster() { throw new Error("unused"); },
              async getCollectionGenerations() { return {}; },
              corpusForCollection: () => undefined,
            },
          };
        } finally {
          order.push(`end:${agentId}`);
          activeCount--;
        }
      },
    }),
  }));

  await hLong.runtime.tick();
  assert.equal(maxObservedActive, 1, "active long-running pass exceeding leaseMs must NEVER overlap a second pass");
  assert.deepEqual(order, ["start:long-running", "end:long-running", "start:second", "end:second"]);
  await hLong.runtime.stop();
  assert.equal(activeBackgroundStewards(), 0);

  // 4) Abandoned/orphaned external slot handle (never renewed, never released):
  //    expires after leaseMs, wakes the waiting StewardRuntime, and admits the queued pass!
  const orphanedRelease = tryAcquireBackgroundSlot(1, { leaseMs: 45 });
  assert.ok(orphanedRelease, "external caller acquired the sole slot");
  let queuedPassRan = false;
  const hOrphan = createRuntimeHarness(t, disableAllStewards({
    maxActiveBackground: 1,
    backgroundSlotLeaseMs: 500,
    crystals: { enabled: true },
  }), () => ({
    listAgents: () => ["waiting-agent"],
    memory: () => ({
      async getMemorySearchManager() {
        queuedPassRan = true;
        return {
          manager: {
            async listClusters() { return { status: "ok" as const, clusters: [], noise: null, stale: false, staleSince: null, analyzedAt: null }; },
            async fetchCluster() { throw new Error("unused"); },
            async recluster() { throw new Error("unused"); },
            async getCollectionGenerations() { return {}; },
            corpusForCollection: () => undefined,
          },
        };
      },
    }),
  }));

  const tickPromise = hOrphan.runtime.tick();
  assert.equal(queuedPassRan, false, "pass waits while orphaned slot is still live");
  await tickPromise;
  assert.equal(queuedPassRan, true, "expired orphaned slot automatically woke waiter and admitted queued pass");
  // Late release of orphaned handle is a safe no-op.
  orphanedRelease();
  await hOrphan.runtime.stop();
  assert.equal(activeBackgroundStewards(), 0, "all slots cleanly released after orphan recovery");
});

/* ═══════════════ 4. B9: OODA events-reader.ts events_fts prefilter ═══════════════ */

function rebuildOodaEventsFts(dbPath: string, tokenizer: string) {
  using raw = new DatabaseSync(dbPath);
  raw.exec(`
    DROP TRIGGER IF EXISTS events_fts_insert;
    DROP TRIGGER IF EXISTS events_fts_update;
    DROP TRIGGER IF EXISTS events_fts_delete;
    DROP TABLE IF EXISTS events_fts;
    CREATE VIRTUAL TABLE events_fts USING fts5(
      searchable_text, session_id UNINDEXED, event_id UNINDEXED, seq UNINDEXED,
      tokenize='${tokenizer}'
    );
    INSERT INTO events_fts(searchable_text, session_id, event_id, seq)
      SELECT searchable_text, session_id, event_id, seq FROM events WHERE searchable_text <> '';
  `);
}

test("OODA searchOodaEventTranscripts prefilters via events_fts, preserves active-branch/diacritics/literal parity, and supports paged cancellation", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-ooda-fts-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "ooda.db");
  const writer = new StateDb(dbPath);
  const readerModuleUrl = new URL("./fixtures/ooda-transcript-reader.mjs", import.meta.url).href;
  t.after(() => writer.close());

  const makePrincipal = (userId: string): Principal => ({
    medium: "slack", accountId: "work", userId, userName: userId,
    channelId: `C_${userId}`, threadId: "1.0", chatType: "channel", isBot: false,
  });

  // 15 non-matching active distractor sessions.
  for (let i = 1; i <= 15; i++) {
    writer.commitIngress({
      eventKey: `distractor:${i}`, sessionKey: `slack:channel:d${i}`,
      principal: makePrincipal(`U_D${i}`), prompt: `Routine standup note number ${i}.`, displayText: `Routine standup note number ${i}.`,
    });
  }

  // 1 archived non-matching session (must still increment skipped.cold!).
  const archived = writer.commitIngress({
    eventKey: "archived:1", sessionKey: "slack:channel:archived",
    principal: makePrincipal("U_ARCH"), prompt: "Old archived discussion.", displayText: "Old archived discussion.",
  });
  {
    using raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE sessions SET status='archived' WHERE session_id=?").run(archived.sessionId);
  }

  // 1 active target session with: active hit, abandoned-branch hit, hidden hit, Pi blank-searchable_text hit,
  // Vietnamese diacritics (`Việt`), and punctuated tokens (`ABC-123`, `my_variable`, `api.example.com`).
  const target = writer.commitIngress({
    eventKey: "target:root", sessionKey: "slack:channel:target",
    principal: makePrincipal("U_TARGET"), prompt: "Root message: running café check ???", displayText: "Root message: running café check ???",
  });
  const abandoned = writer.appendEvent(target.sessionId, {
    kind: "assistant", role: "assistant", payload: { text: "ABANDONED cerulean batteries branch" },
  });
  assert.ok(abandoned.eventId);
  // Rewrite active leaf back to root, abandoning `abandoned`.
  writer.setActiveLeaf(target.sessionId, target.eventId!);
  const activeHit = writer.appendEvent(target.sessionId, {
    kind: "assistant", role: "assistant", payload: { text: "Active cerulean batteries verified." },
  });
  writer.appendEvent(target.sessionId, {
    kind: "assistant", role: "assistant", visibility: { isHidden: true },
    payload: { text: "Hidden cerulean batteries secret." },
  });
  // Pi message with empty `searchable_text` (no payload.text or visibility.display).
  const piBlank = writer.appendEvent(target.sessionId, {
    kind: "assistant", role: "assistant",
    payload: { message: { role: "assistant", content: [{ type: "text", text: "Pi cobalt widget verified." }] } },
  });
  writer.appendEvent(target.sessionId, {
    kind: "assistant", role: "assistant", payload: { text: "Active cerulean quartz excluded by NOT." },
  });
  const diacriticHit = writer.appendEvent(target.sessionId, {
    kind: "assistant", role: "assistant", payload: { text: "Xin chào Việt Nam team." },
  });
  const literalHit = writer.appendEvent(target.sessionId, {
    kind: "assistant", role: "assistant", payload: { text: "Ticket ABC-123 uses my_variable on api.example.com." },
  });

  // Checkpoint WAL before cloning DB variants so every copy has all committed rows.
  {
    const reader = openOodaTranscriptReader({ dbPath });
    reader.close();
    using ckpt = new DatabaseSync(dbPath);
    ckpt.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    assert.ok(ckpt.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events_fts'").get());
    assert.equal(ckpt.prepare("SELECT searchable_text FROM events WHERE event_id=?").get(piBlank.eventId)?.searchable_text, "");
  }

  // Variant 2: host `events_fts` with `porter unicode61 remove_diacritics 2` (activates fast prefilter path).
  const rd2Path = join(root, "ooda-rd2.db");
  copyFileSync(dbPath, rd2Path);
  rebuildOodaEventsFts(rd2Path, "porter unicode61 remove_diacritics 2");

  // Variant 3: absent `events_fts` table (pure visible_scan ground truth).
  const noFtsPath = join(root, "ooda-no-fts.db");
  copyFileSync(dbPath, noFtsPath);
  {
    using raw = new DatabaseSync(noFtsPath);
    raw.exec("DROP TRIGGER IF EXISTS events_fts_insert; DROP TRIGGER IF EXISTS events_fts_update; DROP TRIGGER IF EXISTS events_fts_delete; DROP TABLE IF EXISTS events_fts;");
  }

  const baseInput = (path: string) => ({
    agentId: "bill",
    allowedChatTypes: ["channel"] as const,
    transcriptSource: { kind: "ooda" as const, agentId: "bill", dbPath: path, moduleUrl: readerModuleUrl },
  });

  // 1) Default OODA `porter unicode61` (no `remove_diacritics 2`) falls back cleanly for ALL queries,
  //    preserving ASCII `viet` -> `Việt` diacritics parity!
  const defaultViet = await searchOodaEventTranscripts({ ...baseInput(dbPath), query: "viet" }, { diagnostics: true });
  assert.equal(defaultViet.status, "ok");
  assert.equal(defaultViet.diagnostics?.planKind, "visible_scan",
    "host events_fts without remove_diacritics 2 must fall back to visible_scan even for ASCII queries");
  assert.deepEqual(defaultViet.hits.map(h => h.messageId), [diacriticHit.eventId]);

  // 2) Host `events_fts` WITH `porter unicode61 remove_diacritics 2`:
  //    - Uses fast path for exact phrase, Pi blank searchable_text, AND ASCII `viet` -> `Việt`!
  const ftsRes = await searchOodaEventTranscripts({ ...baseInput(rd2Path), query: '"cerulean batteries"' }, { diagnostics: true });
  assert.equal(ftsRes.status, "ok");
  assert.equal(ftsRes.diagnostics?.planKind, "events_fts_prefilter");
  assert.equal(ftsRes.diagnostics?.scannedSessions, 1, "all 15 non-matching active sessions were skipped by events_fts");
  assert.equal(ftsRes.skipped.cold, 1, "archived authorized session is still counted in skipped.cold");
  assert.deepEqual(ftsRes.hits.map(h => h.messageId), [activeHit.eventId],
    "abandoned branch and hidden events must never leak through events_fts");

  const piRes = await searchOodaEventTranscripts({ ...baseInput(rd2Path), query: '"cobalt widget"' }, { diagnostics: true });
  assert.equal(piRes.status, "ok");
  assert.equal(piRes.diagnostics?.planKind, "events_fts_prefilter");
  assert.deepEqual(piRes.hits.map(h => h.messageId), [piBlank.eventId]);

  const rd2Viet = await searchOodaEventTranscripts({ ...baseInput(rd2Path), query: "viet" }, { diagnostics: true });
  assert.equal(rd2Viet.status, "ok");
  assert.equal(rd2Viet.diagnostics?.planKind, "events_fts_prefilter",
    "host events_fts with remove_diacritics 2 activates fast path for ASCII viet -> Việt");
  assert.deepEqual(rd2Viet.hits.map(h => h.messageId), [diacriticHit.eventId]);

  // 3) Lossless fallback cases on `rd2Path` (WITH `remove_diacritics 2` events_fts) + exact parity against `noFtsPath`:
  //    - Partial punctuated literal matches: `ABC-12` -> `ABC-123`, `my_var` -> `my_variable`, `api.exam` -> `api.example.com`
  for (const [query, expectedIds] of [
    ["ABC-12", [literalHit.eventId]],
    ["my_var", [literalHit.eventId]],
    ["api.exam", [literalHit.eventId]],
    ["???", [target.eventId]],
    ["cerulean NOT quartz", [activeHit.eventId]],
    ["runn*", [target.eventId]],
  ] as const) {
    const withFts = await searchOodaEventTranscripts({ ...baseInput(rd2Path), query }, { diagnostics: true });
    const withoutFts = await searchOodaEventTranscripts({ ...baseInput(noFtsPath), query }, { diagnostics: true });
    assert.equal(withFts.status, "ok", query);
    assert.equal(withoutFts.status, "ok", query);
    assert.equal(withFts.diagnostics?.planKind, "visible_scan", `${query} must fall back cleanly`);
    assert.deepEqual(withFts.hits.map(h => h.messageId), expectedIds, `withFts hits for ${query}`);
    assert.deepEqual(withFts.hits, withoutFts.hits, `parity mismatch between events_fts and visible_scan for ${query}`);
  }

  // Exact parity for FTS fast-path queries against `noFtsPath`.
  for (const query of ['"cerulean batteries"', '"cobalt widget"', "viet", "café"]) {
    const withFts = await searchOodaEventTranscripts({ ...baseInput(rd2Path), query }, { diagnostics: true });
    const withoutFts = await searchOodaEventTranscripts({ ...baseInput(noFtsPath), query }, { diagnostics: true });
    assert.equal(withFts.status, "ok", query);
    assert.equal(withoutFts.status, "ok", query);
    assert.equal(withFts.diagnostics?.planKind, "events_fts_prefilter", query);
    assert.equal(withoutFts.diagnostics?.planKind, "visible_scan", query);
    assert.equal(withFts.skipped.cold, withoutFts.skipped.cold);
    assert.deepEqual(withFts.hits, withoutFts.hits, `parity mismatch for ${query}`);
  }

  // 4) Paged hydration + mid-branch AbortSignal cancellation on a large matching branch.
  const largePath = join(root, "ooda-large.db");
  const largeWriter = new StateDb(largePath);
  t.after(() => largeWriter.close());
  const largeSession = largeWriter.commitIngress({
    eventKey: "large:0", sessionKey: "slack:channel:large",
    principal: makePrincipal("U_LARGE"), prompt: "Paged cobalt beacon 0", displayText: "Paged cobalt beacon 0",
  });
  for (let i = 1; i < 120; i++) {
    largeWriter.appendEvent(largeSession.sessionId, {
      kind: "assistant", role: "assistant", payload: { text: `Paged cobalt beacon ${i}` },
    });
  }
  {
    const reader = openOodaTranscriptReader({ dbPath: largePath });
    reader.close();
    using ckpt = new DatabaseSync(largePath);
    ckpt.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  rebuildOodaEventsFts(largePath, "porter unicode61 remove_diacritics 2");

  const fullPaged = await searchOodaEventTranscripts(
    { ...baseInput(largePath), query: '"cobalt beacon"', limit: 0 },
    { diagnostics: true, matchBatchRows: 16, yieldEveryRows: 16 },
  );
  assert.equal(fullPaged.status, "ok");
  assert.equal(fullPaged.diagnostics?.planKind, "events_fts_prefilter");
  assert.equal(fullPaged.totalMatched, 120);
  assert.equal(fullPaged.diagnostics?.hydratedEvents, 120);

  // Cooperative abort fires right after page 1 yields (proving hydration is genuinely paged and cancellable).
  const ac = new AbortController();
  await assert.rejects(
    () => searchOodaEventTranscripts(
      {
        ...baseInput(largePath),
        query: '"cobalt beacon"',
        signal: ac.signal,
        windowVisible: () => {
          setImmediate(() => ac.abort(new Error("cancelled-mid-branch")));
          return true;
        },
      },
      { diagnostics: true, matchBatchRows: 8, yieldEveryRows: 8 },
    ),
    (error: unknown) => error instanceof Error && (
      /cancelled-mid-branch/u.test(error.message) ||
      (error.name === "AbortError" && /cancelled-mid-branch/u.test(String((error as { cause?: unknown }).cause)))
    ),
  );
});
