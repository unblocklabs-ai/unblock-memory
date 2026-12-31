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
import { deepThoughtAudienceKey, DeepThoughtStore } from "../src/deep-thought-store.js";
import { searchOodaEventTranscripts } from "../src/events-reader.js";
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

  // Positive control: a genuine change to Question 1's own inputs (new recall query for Q1) re-evaluates ONLY Q1.
  recallDb.prepare(`INSERT INTO recall_queries (event_key, created_at_ms, agent_id, source, session_key, provider, account_id, sender_id,
    chat_type, vec_query, corpora_json, ranking_mode, outcome) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("evt-q1-new", time + MINUTE, AGENT, "whisperer", CHANNEL_SESSION, "slack", "default", "U1", "channel",
      "Question 1: what is policy 1?", JSON.stringify(["notes"]), "decision", "emitted");
  time += 721 * MINUTE;
  calls.length = 0;
  await run();
  assert.deepEqual(calls, ["Question 1: what is policy 1?"], "genuine candidate-specific recall input re-evaluates Q1 only");

  // Subsequent pass with no new input converges back to 0 calls.
  time += 721 * MINUTE;
  calls.length = 0;
  await run();
  assert.deepEqual(calls, [], "converges to 0 calls after re-evaluating Q1");
});

test("Overnight retains 200+ attempted entries by default (0 = unlimited) without eviction loops", async t => {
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

  // Negative maxAttemptedEntries is rejected.
  await assert.rejects(() => run(-1), /maxAttemptedEntries/u);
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

/* ═══════════════ 3. B8: Bounded Steward global slot lease ═══════════════ */

test("background Steward slot enforces configurable lease timeout (with 0 = unlimited) and recovers wedged passes", async t => {
  assert.equal(activeBackgroundStewards(), 0, "clean baseline before slot test");

  // 1) Virtual-clock lease expiry + stale recovery + safe late release of expired holder.
  let clock = 10_000;
  const wedgedRelease = tryAcquireBackgroundSlot(1, { leaseMs: 1_000, now: () => clock });
  assert.ok(wedgedRelease);
  assert.equal(activeBackgroundStewards(clock), 1);
  assert.equal(tryAcquireBackgroundSlot(1, { leaseMs: 1_000, now: () => clock + 999 }), undefined,
    "slot stays held before lease expires");

  clock += 1_000;
  const successorRelease = tryAcquireBackgroundSlot(1, { leaseMs: 5_000, now: () => clock });
  assert.ok(successorRelease, "expired lease is reaped and granted to successor");
  assert.equal(activeBackgroundStewards(clock), 1);

  // Late release from the wedged holder must NOT steal the successor's slot or underflow.
  wedgedRelease();
  assert.equal(activeBackgroundStewards(clock), 1, "late release of expired holder never decrements successor slot");
  successorRelease();
  assert.equal(activeBackgroundStewards(clock), 0);

  // 2) leaseMs = 0 means unlimited (never reaped regardless of elapsed time).
  const unlimitedRelease = tryAcquireBackgroundSlot(1, { leaseMs: 0, now: () => clock });
  assert.ok(unlimitedRelease);
  assert.equal(tryAcquireBackgroundSlot(1, { leaseMs: 1_000, now: () => clock + 365 * DAY }), undefined,
    "leaseMs=0 holds slot without expiring");
  unlimitedRelease();
  assert.equal(activeBackgroundStewards(clock + 365 * DAY), 0);

  // Negative leaseMs is rejected.
  assert.throws(() => tryAcquireBackgroundSlot(1, { leaseMs: -1 }), /leaseMs/u);

  // 3) Real wall-clock recovery inside createStewardRuntime when a pass wedges forever.
  let releaseWedged!: () => void;
  const wedgedPromise = new Promise<void>(resolve => { releaseWedged = resolve; });
  let healthyRan = false;
  const h = createRuntimeHarness(t, disableAllStewards({
    maxActiveBackground: 1,
    crystals: { enabled: true },
  }), () => ({
    backgroundSlotLeaseMs: 40,
    shutdownGraceMs: 20,
    listAgents: () => ["wedged", "healthy"],
    memory: () => ({
      async getMemorySearchManager({ agentId }) {
        if (agentId === "wedged") {
          await wedgedPromise;
          return { manager: null, error: "wedged" };
        }
        healthyRan = true;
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

  const tickPromise = h.runtime.tick();
  // Wait for the 40ms lease to expire and automatically wake the queued healthy agent!
  const deadline = Date.now() + 2_000;
  while (!healthyRan && Date.now() < deadline) await delay(15);
  assert.equal(healthyRan, true, "expired slot lease automatically woke queued healthy pass despite wedged pass");

  releaseWedged();
  await tickPromise;
  await h.runtime.stop();
  assert.equal(activeBackgroundStewards(), 0, "all slots cleanly released after wedged pass settles");
});

/* ═══════════════ 4. B9: OODA events-reader.ts events_fts prefilter ═══════════════ */

test("OODA searchOodaEventTranscripts prefilters via events_fts, preserves active-branch/archived/Pi semantics, and falls back cleanly", async t => {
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

  // 1 active target session with: active hit, abandoned-branch hit (rewritten away), hidden hit, Pi blank-searchable_text hit, and Porter/diacritic/punctuation hits.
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

  // Verify the OODA DB really has events_fts and that piBlank really has blank searchable_text.
  {
    using check = new DatabaseSync(dbPath, { readOnly: true });
    assert.ok(check.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events_fts'").get());
    assert.equal(check.prepare("SELECT searchable_text FROM events WHERE event_id=?").get(piBlank.eventId)?.searchable_text, "");
  }

  const baseInput = (path: string) => ({
    agentId: "bill",
    allowedChatTypes: ["channel"] as const,
    transcriptSource: { kind: "ooda" as const, agentId: "bill", dbPath: path, moduleUrl: readerModuleUrl },
  });

  // A) Positive FTS prefilter hits ONLY the target session, skips all 15 distractors, counts 1 cold archived session, excludes abandoned + hidden!
  const ftsRes = await searchOodaEventTranscripts({ ...baseInput(dbPath), query: '"cerulean batteries"' }, { diagnostics: true });
  assert.equal(ftsRes.status, "ok");
  assert.equal(ftsRes.diagnostics?.planKind, "events_fts_prefilter");
  assert.equal(ftsRes.diagnostics?.scannedSessions, 1, "all 15 non-matching active sessions were skipped by events_fts");
  assert.equal(ftsRes.skipped.cold, 1, "archived authorized session is still counted in skipped.cold");
  assert.deepEqual(ftsRes.hits.map(h => h.messageId), [activeHit.eventId],
    "abandoned branch and hidden events must never leak through events_fts");

  // B) Pi message with blank searchable_text is STILL found losslessly under events_fts prefilter!
  const piRes = await searchOodaEventTranscripts({ ...baseInput(dbPath), query: '"cobalt widget"' }, { diagnostics: true });
  assert.equal(piRes.status, "ok");
  assert.equal(piRes.diagnostics?.planKind, "events_fts_prefilter");
  assert.deepEqual(piRes.hits.map(h => h.messageId), [piBlank.eventId]);

  // C) Fallback cases on a DB WITH events_fts:
  //    1) Punctuation-only (no FTS terms)
  const punctRes = await searchOodaEventTranscripts({ ...baseInput(dbPath), query: "???" }, { diagnostics: true });
  assert.equal(punctRes.status, "ok");
  assert.equal(punctRes.diagnostics?.planKind, "visible_scan");
  assert.deepEqual(punctRes.hits.map(h => h.messageId), [target.eventId]);

  //    2) Boolean NOT query
  const notRes = await searchOodaEventTranscripts({ ...baseInput(dbPath), query: "cerulean NOT quartz" }, { diagnostics: true });
  assert.equal(notRes.status, "ok");
  assert.equal(notRes.diagnostics?.planKind, "visible_scan");
  assert.deepEqual(notRes.hits.map(h => h.messageId), [activeHit.eventId]);

  //    3) Porter prefix trap: `runn*` MUST still match `"running"` by falling back cleanly when events_fts uses porter!
  const porterPrefixRes = await searchOodaEventTranscripts({ ...baseInput(dbPath), query: "runn*" }, { diagnostics: true });
  assert.equal(porterPrefixRes.status, "ok");
  assert.equal(porterPrefixRes.diagnostics?.planKind, "visible_scan");
  assert.deepEqual(porterPrefixRes.hits.map(h => h.messageId), [target.eventId]);

  //    4) Non-ASCII diacritic query falls back cleanly for remove_diacritics 2 parity!
  const diacriticRes = await searchOodaEventTranscripts({ ...baseInput(dbPath), query: "café" }, { diagnostics: true });
  assert.equal(diacriticRes.status, "ok");
  assert.equal(diacriticRes.diagnostics?.planKind, "visible_scan");
  assert.deepEqual(diacriticRes.hits.map(h => h.messageId), [target.eventId]);

  // D) Absent events_fts table: copy DB, drop events_fts + triggers, verify identical results via seamless visible_scan fallback!
  const noFtsPath = join(root, "ooda-no-fts.db");
  // Checkpoint WAL before copying so the copy has all committed rows.
  {
    const reader = openOodaTranscriptReader({ dbPath });
    reader.close();
    using ckpt = new DatabaseSync(dbPath);
    ckpt.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  copyFileSync(dbPath, noFtsPath);
  {
    using raw = new DatabaseSync(noFtsPath);
    raw.exec("DROP TRIGGER IF EXISTS events_fts_insert; DROP TRIGGER IF EXISTS events_fts_update; DROP TRIGGER IF EXISTS events_fts_delete; DROP TABLE IF EXISTS events_fts;");
  }
  const fallbackRes = await searchOodaEventTranscripts({ ...baseInput(noFtsPath), query: '"cerulean batteries"' }, { diagnostics: true });
  assert.equal(fallbackRes.status, "ok");
  assert.equal(fallbackRes.diagnostics?.planKind, "visible_scan");
  assert.equal(fallbackRes.skipped.cold, ftsRes.skipped.cold);
  assert.deepEqual(fallbackRes.hits, ftsRes.hits, "events_fts prefilter and visible_scan fallback produce identical hits");
});
