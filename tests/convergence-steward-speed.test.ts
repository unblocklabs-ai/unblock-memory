import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { resolveConfig } from "../src/config.js";
import { deepThoughtAudienceKey, DeepThoughtStore } from "../src/deep-thought-store.js";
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

test("Overnight preserves attempted history across transient readGenerations failures with 0 repeated investigations after recovery", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-overnight-gen-fail-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "memory.sqlite");
  const workStore = new WorkStore(dbPath);
  const deepThought = new DeepThoughtStore(workStore.db);
  t.after(() => workStore.close());

  for (let i = 1; i <= 5; i++) {
    deepThought.saveDerivedObservation({
      agentId: AGENT, question: `Transient gen question ${i}?`, audienceKey: AUDIENCE, corpora: ["notes"],
      collectionGenerations: { notes: 1 }, answer: `Prior ${i}.`, confidence: "high",
      citations: [{ source: `notes:tg-${i}.md`, quote: `Prior ${i}.` }], nowMs: START - 10 * DAY,
    });
  }

  let time = START;
  let generationsUnavailable = false;
  const calls: string[] = [];
  const investigate = async (params: OvernightInvestigateParams): Promise<OvernightInvestigateResult> => {
    calls.push(params.question);
    return { status: "incomplete", answer: "", citations: [] };
  };
  const runner = makeRunner(() => ({ ok: false, code: "provider_error", error: "unused", retryable: false, usage: { requests: 1 } }));
  const run = () => runOvernightThinkingPass({
    agentId: AGENT, owner: "owner-gen-fail", workStore, runner, investigate,
    postmortemsEnabled: false, preAnswerEnabled: false, maxVoltairePerRun: 10,
    getCollectionGenerations: () => {
      if (generationsUnavailable) throw new Error("transient QMD generation read error");
      return { notes: 2 };
    },
    timezone: "UTC", now: () => time, heartbeatMs: 60_000,
  });

  // Pass 1: investigates all 5 failing observations and records them in `attempted`.
  await run();
  assert.equal(calls.length, 5);
  const afterPass1 = JSON.parse(workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!).attempted as Record<string, unknown>;
  assert.equal(Object.keys(afterPass1).length, 5);

  // Pass 2: transient `getCollectionGenerations` failure -> discovery is incomplete so `attempted` MUST NOT be pruned!
  generationsUnavailable = true;
  time += 721 * MINUTE;
  calls.length = 0;
  await run();
  assert.deepEqual(calls, []);
  const afterOutage = JSON.parse(workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!).attempted as Record<string, unknown>;
  assert.equal(Object.keys(afterOutage).length, 5, "transient readGenerations failure must not wipe settled attempted history");

  // Pass 3: `getCollectionGenerations` recovers -> 0 repeated investigations occur!
  generationsUnavailable = false;
  time += 721 * MINUTE;
  calls.length = 0;
  await run();
  assert.deepEqual(calls, [], "0 repeated investigations after readGenerations recovers");
});

test("Overnight positive maxAttemptedEntries cap rotates via voltaireCursor so tail candidates are never starved", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-overnight-pos-cap-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "memory.sqlite");
  const workStore = new WorkStore(dbPath);
  const deepThought = new DeepThoughtStore(workStore.db);
  t.after(() => workStore.close());

  for (let i = 1; i <= 12; i++) {
    const q = `Capped question ${String(i).padStart(2, "0")}?`;
    deepThought.saveDerivedObservation({
      agentId: AGENT, question: q, audienceKey: AUDIENCE, corpora: ["notes"],
      collectionGenerations: { notes: 1 }, answer: `Prior ${i}.`, confidence: "high",
      citations: [{ source: `notes:cap-${i}.md`, quote: `Prior ${i}.` }], nowMs: START - 10 * DAY,
    });
    workStore.db.prepare("UPDATE derived_observations SET hit_count = ? WHERE question = ?").run((20 - i) * 10, q);
  }

  let time = START;
  const batches: string[][] = [];
  let currentBatch: string[] = [];
  const investigate = async (params: OvernightInvestigateParams): Promise<OvernightInvestigateResult> => {
    currentBatch.push(params.question);
    return { status: "incomplete", answer: "", citations: [] };
  };
  const runner = makeRunner(() => ({ ok: false, code: "provider_error", error: "unused", retryable: false, usage: { requests: 1 } }));
  const run = () => runOvernightThinkingPass({
    agentId: AGENT, owner: "owner-pos-cap", workStore, runner, investigate,
    postmortemsEnabled: false, preAnswerEnabled: false,
    maxVoltairePerRun: 5,
    maxAttemptedEntries: 5,
    getCollectionGenerations: () => ({ notes: 2 }),
    timezone: "UTC", now: () => time, heartbeatMs: 60_000,
  });

  // Run 3 consecutive capped passes (5 per pass across 12 candidates).
  for (let pass = 1; pass <= 3; pass++) {
    currentBatch = [];
    await run();
    batches.push(currentBatch);
    time += 721 * MINUTE;
  }

  const allSeen = new Set(batches.flat());
  assert.equal(allSeen.size, 12, `expected all 12 candidates to be investigated without starving 11-12; batches=${JSON.stringify(batches)}`);
  assert.ok(allSeen.has("Capped question 11?"), "tail candidate 11 must not be starved");
  assert.ok(allSeen.has("Capped question 12?"), "tail candidate 12 must not be starved");
  assert.deepEqual(batches[0], [1, 2, 3, 4, 5].map(i => `Capped question ${String(i).padStart(2, "0")}?`));
  assert.deepEqual(batches[1], [6, 7, 8, 9, 10].map(i => `Capped question ${String(i).padStart(2, "0")}?`));
  assert.deepEqual(batches[2]?.slice(0, 2), ["Capped question 11?", "Capped question 12?"]);

  const artifact = JSON.parse(workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!) as {
    attempted: Record<string, unknown>;
    voltaireCursor?: string;
    preAnswerCursor?: string;
  };
  assert.equal(Object.keys(artifact.attempted).length, 5, "positive cap on persisted attempted entries is still respected");
  assert.equal(typeof artifact.voltaireCursor, "string", "Voltaire continuation cursor is persisted when positive cap evicts entries");
  assert.equal(artifact.preAnswerCursor, undefined, "Pre-Answering cursor stays unset when Pre-Answering is disabled");
});

test("Overnight separates voltaireCursor and preAnswerCursor so Pre-Answering never starves Voltaire tail candidates under positive cap", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-overnight-dual-cursor-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "memory.sqlite");
  const workStore = new WorkStore(dbPath);
  const recallDb = openRecallLedger(dbPath);
  const deepThought = new DeepThoughtStore(workStore.db);
  t.after(() => { recallDb.close(); workStore.close(); });

  // 15 Voltaire observations (descending hit_count -> deterministic priority order V01..V15).
  for (let i = 1; i <= 15; i++) {
    const q = `Voltaire obs ${String(i).padStart(2, "0")}?`;
    deepThought.saveDerivedObservation({
      agentId: AGENT, question: q, audienceKey: AUDIENCE, corpora: ["notes"],
      collectionGenerations: { notes: 1 }, answer: `Prior ${i}.`, confidence: "high",
      citations: [{ source: `notes:v-${i}.md`, quote: `Prior ${i}.` }], nowMs: START - 10 * DAY,
    });
    workStore.db.prepare("UPDATE derived_observations SET hit_count = ? WHERE question = ?").run((30 - i) * 10, q);
  }

  // 3 recurring Pre-Answering questions in an upcoming weekday/hour rhythm (same weekday + hour + 1h on 2 prior weeks).
  for (let p = 1; p <= 3; p++) {
    const q = `Recurring rhythm ${p}?`;
    for (const weeksAgo of [1, 2]) {
      recallDb.prepare(`INSERT INTO recall_queries (event_key, created_at_ms, agent_id, source, session_key, provider, account_id, sender_id,
        chat_type, vec_query, corpora_json, ranking_mode, outcome) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(`evt-pre-${p}-w${weeksAgo}`, START - weeksAgo * 7 * DAY + 60 * MINUTE, AGENT, "whisperer", CHANNEL_SESSION, "slack", "default", "U1", "channel",
          q, JSON.stringify(["notes"]), "decision", "emitted");
    }
  }

  let time = START;
  const voltaireBatches: string[][] = [];
  const preAnswerSeen = new Set<string>();
  let currentVoltaire: string[] = [];
  const investigate = async (params: OvernightInvestigateParams): Promise<OvernightInvestigateResult> => {
    if (params.question.startsWith("Voltaire obs ")) currentVoltaire.push(params.question);
    else preAnswerSeen.add(params.question);
    return { status: "incomplete", answer: "", citations: [] };
  };
  const runner = makeRunner(() => ({ ok: false, code: "provider_error", error: "unused", retryable: false, usage: { requests: 1 } }));
  const run = () => runOvernightThinkingPass({
    agentId: AGENT, owner: "owner-dual-cursor", workStore, runner, investigate,
    postmortemsEnabled: false,
    // Both Voltaire and Pre-Answering enabled with default phase budgets (5 and 3) and tight cap 5.
    voltaireEnabled: true,
    preAnswerEnabled: true,
    maxAttemptedEntries: 5,
    getCollectionGenerations: () => ({ notes: 2 }),
    timezone: "UTC", now: () => time, heartbeatMs: 60_000,
  });

  // 3 consecutive passes (step by 7 days so the upcoming weekday/hour rhythm stays active on every pass).
  for (let pass = 1; pass <= 3; pass++) {
    currentVoltaire = [];
    await run();
    voltaireBatches.push(currentVoltaire);
    time += 7 * DAY;
  }

  const allVoltaire = new Set(voltaireBatches.flat());
  assert.equal(allVoltaire.size, 15, `expected all 15 Voltaire observations to be covered without starving 13-15; batches=${JSON.stringify(voltaireBatches)}`);
  assert.deepEqual(voltaireBatches[0], [1, 2, 3, 4, 5].map(i => `Voltaire obs ${String(i).padStart(2, "0")}?`));
  assert.deepEqual(voltaireBatches[1], [6, 7, 8, 9, 10].map(i => `Voltaire obs ${String(i).padStart(2, "0")}?`));
  assert.deepEqual(voltaireBatches[2], [11, 12, 13, 14, 15].map(i => `Voltaire obs ${String(i).padStart(2, "0")}?`));
  assert.equal(preAnswerSeen.size, 3, "Pre-Answering also investigated all 3 recurring rhythm questions");

  const artifact = JSON.parse(workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!) as {
    attempted: Record<string, unknown>;
    voltaireCursor?: string;
    preAnswerCursor?: string;
  };
  assert.equal(Object.keys(artifact.attempted).length, 5);
  assert.equal(typeof artifact.voltaireCursor, "string");
  assert.equal(typeof artifact.preAnswerCursor, "string");
  assert.notEqual(artifact.voltaireCursor, artifact.preAnswerCursor, "Voltaire and Pre-Answering cursors stay independent");
});

test("Overnight treats unknown/unconfigured corpus errors as retired observations without blocking stale attempted pruning", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conv-overnight-unknown-corpus-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "memory.sqlite");
  const workStore = new WorkStore(dbPath);
  const deepThought = new DeepThoughtStore(workStore.db);
  t.after(() => workStore.close());

  for (let i = 1; i <= 3; i++) {
    deepThought.saveDerivedObservation({
      agentId: AGENT, question: `Active notes question ${i}?`, audienceKey: AUDIENCE, corpora: ["notes"],
      collectionGenerations: { notes: 1 }, answer: `Prior ${i}.`, confidence: "high",
      citations: [{ source: `notes:a-${i}.md`, quote: `Prior ${i}.` }], nowMs: START - 10 * DAY,
    });
  }
  deepThought.saveDerivedObservation({
    agentId: AGENT, question: "Disabled extracted corpus observation?", audienceKey: AUDIENCE, corpora: ["extracted"],
    collectionGenerations: { extracted: 1 }, answer: "Prior extracted.", confidence: "high",
    citations: [{ source: "extracted:e-1.md", quote: "Prior extracted." }], nowMs: START - 10 * DAY,
  });

  let time = START;
  const calls: string[] = [];
  const investigate = async (params: OvernightInvestigateParams): Promise<OvernightInvestigateResult> => {
    calls.push(params.question);
    return { status: "incomplete", answer: "", citations: [] };
  };
  const runner = makeRunner(() => ({ ok: false, code: "provider_error", error: "unused", retryable: false, usage: { requests: 1 } }));
  const run = () => runOvernightThinkingPass({
    agentId: AGENT, owner: "owner-unknown-corpus", workStore, runner, investigate,
    postmortemsEnabled: false, preAnswerEnabled: false, maxVoltairePerRun: 10,
    getCollectionGenerations: corpora => {
      if (corpora.includes("extracted")) throw new Error("memory_search unknown corpus: extracted");
      return { notes: 2 };
    },
    timezone: "UTC", now: () => time, heartbeatMs: 60_000,
  });

  // Pass 1: investigates the 3 active `notes` observations and skips the retired `extracted` observation.
  await run();
  assert.equal(calls.length, 3);
  const afterPass1 = JSON.parse(workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!).attempted as Record<string, unknown>;
  assert.equal(Object.keys(afterPass1).length, 3);

  // Delete 1 `notes` observation; Pass 2 MUST still prune its stale attempted key despite the `extracted` unknown-corpus row!
  workStore.db.prepare("DELETE FROM derived_observations WHERE question = ?").run("Active notes question 1?");
  time += 721 * MINUTE;
  calls.length = 0;
  await run();
  assert.deepEqual(calls, [], "remaining 2 active notes observations stay converged");
  const afterPass2 = JSON.parse(workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!).attempted as Record<string, unknown>;
  assert.equal(Object.keys(afterPass2).length, 2,
    "unknown-corpus observation must be treated as retired so stale attempted keys are still pruned");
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

  // Suspend/sleep past `expiresAt`: calling `renew(laterMs)` before any external reaper runs extends the live holder
  // instead of dropping its own slot, preventing a second contender from overlapping under `maxActiveBackground: 1`.
  clock += 2_500;
  assert.equal(leaseRelease.renew(clock), true, "late heartbeat after suspend/sleep extends live un-reaped slot");
  assert.equal(activeBackgroundStewards(clock), 1, "slot remains held after post-sleep renew");
  assert.equal(tryAcquireBackgroundSlot(1, { leaseMs: 1_000, now: () => clock + 999 }), undefined,
    "post-sleep renewed slot prevents second contender from acquiring");

  // Letting the renewed lease expire WITHOUT renewing allows an external contender/reaper to reclaim it.
  clock += 1_000;
  const successorRelease = tryAcquireBackgroundSlot(1, { leaseMs: 5_000, now: () => clock });
  assert.ok(successorRelease, "expired lease is reaped and granted to successor");
  assert.equal(activeBackgroundStewards(clock), 1);
  assert.equal(leaseRelease.renew(clock), false, "renewing an already-reaped lease returns false");

  // Late release from the reaped holder must NOT steal the successor's slot or underflow.
  leaseRelease();
  assert.equal(activeBackgroundStewards(clock), 1, "late release of reaped holder never decrements successor slot");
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

  // 5) Default monotonic clock: wall-clock Date.now() jumps (NTP / host sleep) must NOT prematurely reap a live slot.
  const monotonicRelease = tryAcquireBackgroundSlot(1, { leaseMs: 2_000 });
  assert.ok(monotonicRelease);
  const realDateNow = Date.now;
  const dateMock = t.mock.method(Date, "now", () => realDateNow() + 2 * 60 * 60_000);
  try {
    assert.equal(activeBackgroundStewards(), 1, "wall-clock Date.now() jump must not reap monotonic slot lease");
    assert.equal(tryAcquireBackgroundSlot(1, { leaseMs: 2_000 }), undefined, "slot remains held across wall-clock jump");
    assert.equal(monotonicRelease.renew(), true, "monotonic lease renewal still succeeds across wall-clock jump");
  } finally {
    dateMock.mock.restore();
    monotonicRelease();
  }
  assert.equal(activeBackgroundStewards(), 0);

  // 6) StewardRuntime.pump() logs a warning if release.renew() ever returns false while a task is still unsettled.
  const realPerfNow = performance.now.bind(performance);
  let perfOffsetMs = 0;
  const perfMock = t.mock.method(performance, "now", () => realPerfNow() + perfOffsetMs);
  try {
    const hLeaseLoss = createRuntimeHarness(t, disableAllStewards({
      maxActiveBackground: 1,
      backgroundSlotLeaseMs: 90,
      crystals: { enabled: true },
    }), () => ({
      listAgents: () => ["lease-lost-agent"],
      memory: () => ({
        async getMemorySearchManager() {
          // Advance monotonic clock past the 90ms lease and trigger an external reap before the 30ms renew timer fires.
          perfOffsetMs = 500;
          assert.equal(activeBackgroundStewards(), 0, "external reaper reclaimed expired slot");
          // Keep the task unsettled long enough for pump()'s renew timer (30ms) to fire and observe renew() === false.
          await delay(80);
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
    await hLeaseLoss.runtime.tick();
    assert.ok(
      hLeaseLoss.warnings.some(w => w.includes("slot lease lost") && w.includes("lease-lost-agent")),
      `expected lease-loss warning when renew() returns false while unsettled, got: ${JSON.stringify(hLeaseLoss.warnings)}`,
    );
    await hLeaseLoss.runtime.stop();
  } finally {
    perfMock.mock.restore();
  }
  assert.equal(activeBackgroundStewards(), 0);
});
