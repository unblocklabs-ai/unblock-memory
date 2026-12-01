import { DEFAULTS } from "./defaults.js";
import type { OpenClawConfig, OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { CorpusMemorySearchResult } from "./contracts.js";
import { resolveDecisionCredential, DecisionRequestError } from "./decision-client.js";
import { complementaryIndices, reviewMemoryRedundancy } from "./decision-review.js";
import type { WhispererDiagnostics } from "./diagnostics.js";
import { ApiQueryGenerator, fallbackQueries, QueryApiError, visibleQueryConversation } from "./query-generator.js";
import { queryUserText } from "./response-text.js";
import { classifySyntheticInput, type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { selectJudgeConversation } from "./judge-context.js";
import { prepareQueryConversation, QueryInputBudgetError, type QueryConversation, type QueryPair } from "./query-contract.js";
import { searchMemory, memoryPassageId, type MemoryCandidateManager, type RecallCandidateTrace } from "./memory-search.js";
import { startTiming, timeStage } from "./retrieval-timing.js";
import { abortable, abortedByTimeout } from "./abortable.js";
import { nonBlank } from "./guards.js";
import type { RecallHitDisposition, RecallHitRecord, RecallLedgerWriter, RecallQueryOutcome } from "./recall-ledger.js";
import { hasWhispererTrigger, trustedWhispererOrigin, type WhispererContribution, type WhispererPrompt } from "./whisperer-prompt.js";
import { WhispererAdmissionTracker } from "./whisperer-admission.js";
import { planRecall, type RecallPlan } from "./memory-query-v2.js";
import {
  canonicalCorpora,
  DEFAULT_DERIVED_MATCH_MIN_SHARED_TOKENS,
  DEFAULT_DERIVED_MATCH_MIN_TOKEN_OVERLAP,
  deepThoughtAudienceKey,
  derivedObservationGenerationsFresh,
  readDerivedObservationCandidates,
  type DeepThoughtAudienceIdentity,
  type DerivedObservationMatch,
} from "./deep-thought-store.js";
import { WORKSPACE_AUDIENCE } from "./expectations-store.js";
import { computeBrightnessMap, type BrightnessConfig } from "./memory-brightness.js";
import { findMatchingCrystalsReadOnly, recordCrystalHitsAtPath, type CrystalMatch, type CrystalTier } from "./memory-crystals.js";
import { chatTypeFromSessionKey } from "./session-chat-type.js";
import { FLEET_COMMONS_PREFIX, filterActiveFleetCitations } from "./fleet-commons.js";
import type { WhispererTurnOutcome } from "./fallback-search.js";

const MAX_GENERATION_TIMEOUT_MS = DEFAULTS.memoryWhisperer.maxQueryGenMs;
// Tracker sizes; `0` = unlimited.
const MAX_SESSIONS = DEFAULTS.memoryWhisperer.maxTrackedSessions || Number.POSITIVE_INFINITY;
const MAX_SEEN_RUNS = DEFAULTS.memoryWhisperer.maxRunsPerSession || Number.POSITIVE_INFINITY;

type MemoryHint = { source: string; lines: string; body: string };
/** A verified `deep_thought` synthesis whispered verbatim; `source` is always `derived_observation:<id>`. */
type DerivedHint = {
  source: string; kind: "verified_synthesis"; question: string; answer: string; confidence: string; citations: string[];
  verifiedAt: string;
};

/** An active Memory Crystal whispered verbatim; `source` is always `memory_crystal:<id>`. */
type CrystalHint = { source: string; tier: CrystalTier; title: string; summary: string; revision: number };

/** Rendered `[a,b,...]` length of already-encoded hints. */
const arrayLength = (encoded: readonly string[]) =>
  2 + encoded.reduce((sum, json) => sum + json.length, 0) + Math.max(0, encoded.length - 1);

/**
 * Pack whole entries (never sliced) under this kind's own `maxChars` and, when given, the one `shared` budget that
 * every kind folded into the same `<memory>` block draws from (`used` = entries already packed). `0` = unlimited.
 */
function packHints<T>(items: readonly T[], hint: (item: T) => MemoryHint | DerivedHint | CrystalHint, maxChars: number,
  shared: { maxChars: number; used: readonly string[] } = { maxChars: 0, used: [] }) {
  const emitted: T[] = [];
  const encoded: string[] = [];
  let length = 2; // JSON brackets; each subsequent item also needs a comma.
  let total = arrayLength(shared.used);
  let count = shared.used.length;
  for (const item of items) {
    const json = JSON.stringify(hint(item)).replace(/</gu, "\\u003c").replace(/>/gu, "\\u003e");
    const nextLength = length + json.length + (encoded.length ? 1 : 0);
    const nextTotal = total + json.length + (count ? 1 : 0);
    if ((maxChars > 0 && nextLength > maxChars) || (shared.maxChars > 0 && nextTotal > shared.maxChars)) continue;
    emitted.push(item);
    encoded.push(json);
    length = nextLength;
    total = nextTotal;
    count += 1;
  }
  return { emitted, encoded };
}

const renderHints = (encoded: readonly string[]) => `<memory>\n[${encoded.join(",")}]\n</memory>`;

/** Optional: whisper fresh, generation-verified `deep_thought` syntheses (`derived_observations`) matching the turn. */
type DerivedObservationWhisperOptions = {
  /** The agent's memory database holding `derived_observations` (opened read-only; missing = nothing to whisper). */
  dbPathForAgent: (agentId: string) => string;
  /** Current QMD collection generations covering exactly `corpora` (same contract as `deep_thought`). */
  getCollectionGenerations: (agentId: string, corpora: readonly string[]) => Promise<Record<string, number>> | Record<string, number>;
  /**
   * Must produce the exact key `deep_thought` saved under. Default: `deepThoughtAudienceKey` over the hook context
   * (agent + session key + provider + account, plus sender outside group/channel sessions). A blank result disables
   * the whisper for that turn.
   */
  audienceKey?: (ctx: DeepThoughtAudienceIdentity) => string | undefined;
  /** Syntheses whispered per turn (default 2; `0` = unlimited). */
  maxHints?: number;
  /** Minimum share of a stored question's meaningful tokens the turn must cover (default 0.45). */
  minTokenOverlap?: number;
  /** Minimum shared meaningful tokens for a non-exact match (default 2). */
  minSharedTokens?: number;
  /** Payload budget for the derived entries (default `memoryWhisperer.maxInjectedChars`; `0` = unlimited). Entries are never sliced.
   * The whole `<memory>` block (raw + derived + crystals) also stays within one shared `maxInjectedChars`. */
  maxPayloadChars?: number;
  /** Turns a whispered synthesis stays suppressed in a session (default `memoryWhisperer.cooldownTurns`). */
  cooldownTurns?: number;
};

/** Optional: whisper active, ACL-matched Memory Crystals (`memory_crystals`) whose title + summary match the turn. */
type CrystalWhisperOptions = {
  /** The agent's memory database holding `memory_crystals` (opened read-only; missing = nothing to whisper). */
  dbPathForAgent: (agentId: string) => string;
  /**
   * Caller audience in addition to the always-visible `workspace` audience. Default: `deepThoughtAudienceKey` over the
   * hook context (the same key derived observations use). A blank result limits the turn to `workspace` crystals.
   */
  audienceKey?: (ctx: DeepThoughtAudienceIdentity) => string | undefined;
  /** Crystals whispered per turn (default 2; `0` = unlimited). */
  maxHints?: number;
  minTokenOverlap?: number;
  minSharedTokens?: number;
  ltmRankBoost?: number;
  /** Payload budget for the crystal entries (default `memoryWhisperer.maxInjectedChars`; `0` = unlimited), within the shared block budget. */
  maxPayloadChars?: number;
  /** Count emitted crystals (STM→LTM promotion evidence). Default: a best-effort write to the existing database. */
  recordHits?: (agentId: string, ids: readonly string[]) => void;
};

/** Optional: re-order usefulness-qualified finalists by Brightness evidence (never on the `off` recipe). */
type BrightnessWhisperOptions = BrightnessConfig & { dbPathForAgent: (agentId: string) => string; baselineMinInteractions?: number };

export type MemoryWhispererOptions = {
  syntheticInput?: SyntheticInputFilterConfig;
  derivedObservations?: DerivedObservationWhisperOptions;
  crystals?: CrystalWhisperOptions;
  brightness?: BrightnessWhisperOptions;
  /** Active retrieval recipe fingerprint; forwarded on recall-ledger query records and the completed log line. */
  recipeHash?: string;
  /**
   * Called once per admitted turn as it settles, before the hook resolves: `injected` with every emitted source (raw
   * paths, `derived_observation:<id>`, `memory_crystal:<id>`), else `skipped`. Turns never admitted get no call.
   */
  onTurnOutcome?: (outcome: WhispererTurnOutcome) => void;
};

/**
 * Hook-side twin of `deep_thought`'s tool-side mapping; both read the same host run parameters (see the field table on
 * `DeepThoughtAudienceIdentity`). The hook never receives the tool's `nativeChannelId`, so it is not part of the key.
 */
function derivedAudienceContext(context: Record<string, unknown>, agentId: string, sessionKey?: string): DeepThoughtAudienceIdentity {
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
  const provider = text(context.messageProvider) ?? text(context.channel);
  const accountId = text(context.accountId);
  const senderId = text(context.senderId);
  return {
    agentId,
    ...(sessionKey ? { sessionKey } : {}),
    ...(provider ? { provider } : {}),
    ...(accountId ? { accountId } : {}),
    ...(senderId ? { senderId } : {}),
  };
}

function derivedHint(match: DerivedObservationMatch): DerivedHint {
  const found = match.observation;
  return {
    source: `derived_observation:${found.id}`, kind: "verified_synthesis", question: found.question, answer: found.answer,
    confidence: found.confidence, citations: [...new Set(found.citations.map(citation => citation.source).filter(Boolean))],
    verifiedAt: new Date(found.createdAt).toISOString(),
  };
}

const DEFAULT_DERIVED_MAX_HINTS = 2;

/**
 * Never throws. Matching is local + deterministic (zero model calls); generations are fetched once per distinct
 * corpora set among candidates and each row is verified against the exact snapshot for its own corpora.
 */
async function lookupDerivedObservations(params: {
  options: DerivedObservationWhisperOptions;
  agentId: string;
  queryText: string;
  audienceKey: string;
  allowedCorpora: readonly string[];
  allowExpired?: boolean;
  isCoolingDown: (id: string) => boolean;
}): Promise<DerivedObservationMatch[]> {
  const { options, agentId, queryText, audienceKey, allowedCorpora } = params;
  const candidates = readDerivedObservationCandidates(options.dbPathForAgent(agentId), {
    agentId, queryText, audienceKey, allowedCorpora,
    minTokenOverlap: options.minTokenOverlap ?? DEFAULT_DERIVED_MATCH_MIN_TOKEN_OVERLAP,
    minSharedTokens: options.minSharedTokens ?? DEFAULT_DERIVED_MATCH_MIN_SHARED_TOKENS,
  // This reader otherwise uses the last sync's expiry policy. Bypass expiry (not revision checks) for an active opt-in.
  }, params.allowExpired ? Number.NEGATIVE_INFINITY : Date.now()).filter(match => !params.isCoolingDown(match.observation.id));
  if (!candidates.length) return [];
  const sets = new Map<string, string[]>();
  for (const match of candidates) {
    const corpora = canonicalCorpora(match.observation.corpora);
    sets.set(JSON.stringify(corpora), corpora);
  }
  const snapshots = new Map<string, Record<string, number> | undefined>(await Promise.all([...sets].map(async ([key, corpora]) => {
    try { return [key, await options.getCollectionGenerations(agentId, corpora)] as const; }
    catch { return [key, undefined] as const; }
  })));
  return candidates.filter(match => derivedObservationGenerationsFresh(match.observation.collectionGenerations,
    snapshots.get(JSON.stringify(canonicalCorpora(match.observation.corpora)))));
}

function crystalHint({ crystal }: CrystalMatch): CrystalHint {
  return { source: `memory_crystal:${crystal.id}`, tier: crystal.tier, title: crystal.title, summary: crystal.summary,
    revision: crystal.revision };
}

const DEFAULT_CRYSTAL_MAX_HINTS = 2;

function failureFields(error: unknown) {
  return error instanceof DecisionRequestError || error instanceof QueryApiError
    ? { errorCode: error.code, httpStatus: error.status }
    : { errorCode: "unexpected" };
}

type MemoryWhispererRuntime = {
  readonly fleetCommonsAllowExpired?: boolean;
  getMemorySearchManager(params: { cfg: OpenClawConfig; agentId: string }): Promise<{
    manager: MemoryCandidateManager | null;
  }>;
};

/** Per-session data carried across turns; admission bookkeeping lives in WhispererAdmissionTracker. */
type SessionData = {
  passages: Map<string, number>;
  syntheses: Map<string, number>;
  crystals: Map<string, number>;
};

function pruneCooldown(recent: Map<string, number>, turn: number, cooldownTurns: number): void {
  for (const [id, recordedTurn] of recent) {
    if (turn - recordedTurn > cooldownTurns) recent.delete(id);
  }
}
type WhisperResult = { appendContext: string };

type RankedHint = { hit: CorpusMemorySearchResult; excerpt: string; id: string };

type TurnTelemetry = {
  stage: string;
  reason: string;
  queryCount?: number;
  queryFallback: boolean;
  gateScore?: number;
  topicCount?: number;
  requestsSucceeded: number;
  requestsFailed: number;
  measurement: Parameters<WhispererDiagnostics["measureMemory"]>[1];
};

type TurnLogger = (level: "info" | "warn", event: string, fields: Record<string, string | number | boolean | undefined>) => void;

function startOptionalLookup<T>(signal: AbortSignal, log: TurnLogger, event: string, lookup?: () => T[] | Promise<T[]>) {
  let settled = false;
  let matches: T[] = [];
  const ready = lookup ? (async () => {
    try {
      await Promise.resolve(); // Let normal retrieval start before the synchronous local read.
      const found = lookup();
      matches = Array.isArray(found) ? found : await found;
    } catch (error) {
      if (!signal.aborted) log("warn", event, failureFields(error));
    } finally {
      settled = true;
    }
  })() : Promise.resolve();
  return {
    get matches() { return matches; },
    /** Wait at most until the turn deadline (or cancellation). */
    async settle() {
      if (settled) return true;
      await new Promise<void>(resolve => {
        if (signal.aborted) return resolve();
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        void ready.finally(() => { signal.removeEventListener("abort", onAbort); resolve(); });
      });
      return !signal.aborted;
    },
  };
}

async function generateQueriesWithFallback(params: {
  generator?: ApiQueryGenerator;
  conversation: QueryConversation;
  timeoutMs: number;
  signal: AbortSignal;
  turn: TurnTelemetry;
  agentId: string;
  diagnostics?: WhispererDiagnostics;
  log: TurnLogger;
}): Promise<QueryPair | undefined> {
  const { generator, conversation, timeoutMs, signal, turn, agentId, diagnostics, log } = params;
  turn.stage = "generation";
  if (!generator) {
    if (signal.aborted) return;
    turn.queryFallback = true;
    diagnostics?.record(agentId, "memory", "generation_fallback");
    return fallbackQueries(conversation);
  }
  const generationStarted = performance.now();
  const endGeneration = startTiming("generationMs", turn.measurement, signal);
  const generationTimeoutMs = Math.min(MAX_GENERATION_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs / 2)));
  const generationSignal = AbortSignal.any([signal, AbortSignal.timeout(generationTimeoutMs)]);
  try {
    const queries = await generator.generate(conversation, generationSignal);
    if (signal.aborted) return;
    diagnostics?.record(agentId, "memory", "queries_generated");
    return queries;
  } catch (error) {
    if (signal.aborted) return;
    turn.queryFallback = true;
    log("warn", "generation_fallback", {
      ...failureFields(error),
      elapsedMs: performance.now() - generationStarted,
      timeoutMs: generationTimeoutMs,
    });
    diagnostics?.record(agentId, "memory", "generation_fallback");
    return fallbackQueries(conversation);
  } finally {
    endGeneration();
  }
}

/** Drop unset limits so `planRecall` falls back to its own `DEFAULTS` for hand-built configs. */
function definedLimits<T extends Record<string, number | undefined>>(limits: T): Partial<T> {
  return Object.fromEntries(Object.entries(limits).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** v2: d1.2 recall gate + corpus router, then grounded topic extraction. Never calls a query-model API. */
async function planQueriesV2(params: {
  conversation: QueryConversation;
  corpora: readonly string[];
  asOf: string;
  apiKey: string;
  decisionModel: UnblockMemoryConfig["decisionModel"];
  turnTimeoutMs: number;
  /** Resolved `memoryWhisperer` planning limits (`0` keeps each one's documented unlimited/inherit meaning). */
  limits: Pick<UnblockMemoryConfig["memoryWhisperer"],
    "maxTopics" | "gateTimeoutMs" | "extractTimeoutMs" | "planningTurnShare" | "planningTimeoutMs">;
  signal: AbortSignal;
  turn: TurnTelemetry;
  agentId: string;
  diagnostics?: WhispererDiagnostics;
  log: TurnLogger;
}): Promise<RecallPlan> {
  const { conversation, corpora, asOf, apiKey, decisionModel, turnTimeoutMs, limits, signal, turn, agentId, diagnostics, log } = params;
  turn.stage = "gate";
  const started = performance.now();
  const endPlanning = startTiming("generationMs", turn.measurement, signal);
  let plan: RecallPlan;
  try {
    plan = await planRecall({
      apiKey, endpoint: decisionModel.endpoint, model: decisionModel.model, timeoutMs: decisionModel.timeoutMs,
      conversation, asOf, corpora, signal, turnTimeoutMs, onStage: stage => { turn.stage = stage; },
      ...definedLimits(limits),
    });
  } finally {
    endPlanning();
  }
  turn.gateScore = plan.gateScore;
  turn.queryFallback = plan.queryFallback;
  if (plan.gateFallback) {
    diagnostics?.record(agentId, "memory", "gate_fallback");
    log("warn", "gate_fallback", { ...failureFields(plan.gateFallback.cause), elapsedMs: performance.now() - started });
  }
  if (plan.extractionFallback) {
    diagnostics?.record(agentId, "memory", "extraction_fallback");
    log("warn", "extraction_fallback", {
      reason: plan.extractionFallback.reason,
      ...(plan.extractionFallback.cause !== undefined ? failureFields(plan.extractionFallback.cause) : {}),
      elapsedMs: performance.now() - started,
    });
  }
  if (plan.shouldRecall && !plan.queryFallback) diagnostics?.record(agentId, "memory", "topics_extracted");
  return plan;
}

async function selectComplementaryHints(params: {
  ranked: readonly RankedHint[];
  config: UnblockMemoryConfig["memoryWhisperer"];
  decisionModel: UnblockMemoryConfig["decisionModel"];
  apiKey: string;
  signal: AbortSignal;
  turn: TurnTelemetry;
  agentId: string;
  diagnostics?: WhispererDiagnostics;
  log: TurnLogger;
}): Promise<{ selected: RankedHint[]; redundant: number[] }> {
  const { ranked, config, decisionModel, apiKey, signal, turn, agentId, diagnostics, log } = params;
  const baseline = { selected: ranked.slice(0, config.maxHints), redundant: [] };
  if (!config.complementaryHints || config.maxHints <= 1 || ranked.length <= 1) {
    return baseline;
  }
  turn.stage = "redundancy";
  try {
    const pairs = await reviewMemoryRedundancy({
      apiKey, endpoint: decisionModel.endpoint, model: decisionModel.model, timeoutMs: decisionModel.timeoutMs, signal,
      excerpts: ranked.slice(0, DEFAULTS.review.maxRedundancyCandidates).map(candidate => candidate.excerpt),
    });
    const { selected, redundant } = complementaryIndices(ranked.length, pairs, config.maxHints);
    return {
      selected: selected.map(index => ranked[index]!),
      redundant,
    };
  } catch (error) {
    // Preserve the original useful candidates when the optional refinement is unavailable.
    if (!signal.aborted) {
      diagnostics?.record(agentId, "memory", "redundancy_unavailable");
      log("warn", "redundancy_unavailable", failureFields(error));
    }
    return baseline;
  }
}

const memoryHint = ({ hit, excerpt }: RankedHint): MemoryHint => ({
  source: hit.path, lines: `${hit.startLine}-${hit.endLine}`, body: excerpt,
});

type RecallLedgerSink = {
  writer: RecallLedgerWriter;
  dbPathForAgent: (agentId: string) => string;
};

type RecallSelection = { disposition: RecallHitDisposition; finalRank?: number };

function buildRecallHits(
  traces: readonly RecallCandidateTrace[],
  selection?: ReadonlyMap<string, RecallSelection>,
): RecallHitRecord[] {
  return traces.map((trace) => {
    const { disposition, finalRank }: RecallSelection = trace.disposition === "passed"
      ? selection?.get(trace.passageId) ?? { disposition: "rank_limit" }
      : { disposition: trace.disposition, finalRank: trace.finalRank };
    return {
      rawLeafId: trace.locator.rawLeafId,
      passageId: trace.passageId,
      docHash: trace.locator.docHash,
      qmdSeq: trace.locator.qmdSeq,
      chunkPos: trace.locator.chunkPos,
      chunkLen: trace.locator.chunkLen,
      corpus: trace.hit.corpus,
      sourcePath: trace.hit.path,
      startLine: trace.hit.startLine,
      endLine: trace.hit.endLine,
      targetSessionId: trace.hit.session?.sessionId,
      extractedId: trace.hit.extracted?.id,
      extractedRevision: trace.hit.extracted?.revision,
      observedAtMs: trace.locator.observedAtMs,
      observedAtBasis: trace.locator.observedAtBasis,
      retrievalRank: trace.retrievalRank,
      retrievalScore: trace.retrievalScore,
      usefulnessScore: trace.usefulnessScore,
      disposition,
      finalRank,
    };
  });
}

export function registerMemoryWhisperer(
  api: OpenClawPluginApi,
  runtime: MemoryWhispererRuntime,
  config: UnblockMemoryConfig["memoryWhisperer"],
  decisionModel: UnblockMemoryConfig["decisionModel"],
  diagnostics?: WhispererDiagnostics,
  recallLedger?: RecallLedgerSink,
  options: MemoryWhispererOptions = {},
): WhispererPrompt | undefined {
  if (!config.enabled || !decisionModel.enabled) return;
  const { derivedObservations, crystals, recipeHash } = options;
  const brightness = options.brightness && options.brightness.recipe !== "off" && options.brightness.weight > 0
    ? options.brightness : undefined;
  const recordCrystalHits = crystals?.recordHits ?? ((agentId: string, ids: readonly string[]) => {
    recordCrystalHitsAtPath(crystals!.dbPathForAgent(agentId), ids, agentId);
  });
  const mode = config.mode ?? DEFAULTS.memoryWhisperer.mode;
  const legacy = mode === "legacy";
  const maxPayloadChars = config.maxInjectedChars ?? DEFAULTS.memoryWhisperer.maxInjectedChars;
  // `0` = unlimited: searchMemory judges every candidate when the cap is undefined and keeps all finalists at Infinity.
  const maxJudgeCandidates = (config.maxJudgeCandidates ?? DEFAULTS.memoryWhisperer.maxJudgeCandidates) || undefined;
  const maxFinalists = (config.maxFinalists ?? DEFAULTS.memoryWhisperer.maxFinalists) || Number.POSITIVE_INFINITY;
  const planningLimits = {
    maxTopics: config.maxTopics, gateTimeoutMs: config.gateTimeoutMs, extractTimeoutMs: config.extractTimeoutMs,
    planningTurnShare: config.planningTurnShare, planningTimeoutMs: config.planningTimeoutMs,
  };
  const replayChecks = new WeakMap<WhisperResult, () => WhisperResult | undefined>();
  /** Every source a rendered result actually carries (folded sources first, then raw paths), for turn telemetry. */
  const resultSources = new WeakMap<WhisperResult, readonly string[]>();
  /** Turn telemetry: `injected` with exactly the sources `result` carries, else `skipped` with none. */
  const reportOutcome = (agentId: string, runId: string, result: WhisperResult | undefined) => {
    try {
      options.onTurnOutcome?.({ agentId, runId, state: result ? "injected" : "skipped",
        injectedPaths: result ? [...(resultSources.get(result) ?? [])] : [] });
    } catch { /* Telemetry must never change the whisper. */ }
  };
  /**
   * A result with a live recheck (raw Fleet hits, derived citations) exposes it as `finalize`, so the combined prompt
   * re-checks at its OWN delivery boundary: a Fleet hit retired while sibling whisperers were still finishing is dropped.
   * That boundary is also the ONLY place its turn outcome is reported (never a provisional pre-finalization render): what
   * `finalize` returns is what this prompt delivers. A throwing recheck delivers nothing and is reported `skipped`.
   */
  const withFinalize = (
    result: WhisperResult | undefined, check: () => WhisperResult | undefined, report: (final: WhisperResult | undefined) => void,
  ): WhispererContribution | undefined => result && {
    ...result,
    finalize: () => {
      let final: WhisperResult | undefined;
      try { final = check(); }
      catch (error) { report(undefined); throw error; }
      report(final);
      return final;
    },
  };
  const sessions = new WhispererAdmissionTracker<SessionData, WhisperResult>({
    maxSessions: MAX_SESSIONS, maxRunsPerSession: MAX_SEEN_RUNS,
  });
  // v2 never constructs the query-model client, even when an old config still names its endpoint.
  const generator = legacy && config.api.endpoint ? new ApiQueryGenerator(config.api) : undefined;
  if (!legacy && config.api.endpoint) {
    api.logger.info("unblock-memory memory_whisperer " + JSON.stringify({
      event: "query_api_ignored", mode,
      note: "memoryWhisperer.mode \"v2\" plans queries with the decision model (d1.2) and ignores memoryWhisperer.api.endpoint; " +
        "set mode \"legacy\" to keep using the query-model API",
    }));
  }

  const beforePrompt: WhispererPrompt = async (event, context, surface) => {
    const { agentId, runId, sessionId, sessionKey } = context;
    const scope = sessionId || sessionKey;
    if (!hasWhispererTrigger(context.trigger, surface) || !agentId || !runId || !scope) return;
    const corpora = config.corpora;
    if (!corpora.length) return;
    const rawCurrent = event.currentUserMessage ?? event.prompt;
    const input = classifySyntheticInput({
      // A legacy prompt can wrap the wake in a sender envelope.
      text: queryUserText(rawCurrent) ?? rawCurrent,
      inputProvenance: context.inputProvenance,
      display: (event as Record<string, unknown>).display,
    }, options.syntheticInput);
    if (input.action === "skip" ||
        ((input.family === "cron_wrapper" || input.family === "heartbeat_control") && surface !== "cron" && surface !== "heartbeat")) return;
    const admission = sessions.lookup({ agentId, scope, runId });
    if (admission.kind === "replay") {
      const result = await admission.result;
      const check = result && replayChecks.get(result);
      // No live recheck: the admitted build already reported this exact, final result.
      if (!check) return result;
      // A same-run rebuild is its own delivery: report what IT finally delivers (it may settle and emit before the
      // original build finalizes), so the turn observer never consumes a stale or missing outcome for this run.
      const report = (final: WhisperResult | undefined) => reportOutcome(agentId, runId, final);
      let current: WhisperResult | undefined;
      try { current = check(); }
      catch (error) { report(undefined); throw error; }
      if (!current) { report(undefined); return undefined; }
      return withFinalize(current, check, report);
    }
    if (admission.kind === "superseded") return undefined;
    const currentRequest = queryUserText(input.text);
    if (!currentRequest) return;
    const inputFamily = surface === "cron" ? "cron_wrapper" : surface === "heartbeat" ? "heartbeat_control" : undefined;
    const started = performance.now();
    const asOf = new Date().toISOString();
    const turn: TurnTelemetry = {
      stage: "input",
      reason: "completed",
      queryFallback: false,
      requestsSucceeded: 0,
      requestsFailed: 0,
      measurement: { outcome: "skipped", elapsedMs: 0 },
    };
    const log: TurnLogger = (level, eventName, fields) =>
      api.logger[level]("unblock-memory memory_whisperer " + JSON.stringify({ event: eventName, agentId, runId, sessionId, stage: turn.stage, ...fields }));
    const state = sessions.admit({
      agentId, scope, runId, sessionId, sessionKey,
      init: previous => previous ?? { passages: new Map(), syntheses: new Map(), crystals: new Map() },
    });
    const { passages, syntheses, crystals: recentCrystals } = state.state;
    pruneCooldown(passages, state.turn, config.cooldownTurns);
    pruneCooldown(recentCrystals, state.turn, config.cooldownTurns);
    const { signal } = state;
    const clearDeadline = sessions.deadline(state, config.timeoutMs, "Memory deadline");
    const createdAtMs = Date.now();
    const rawMessageId = nonBlank((event as Record<string, unknown>).currentUserMessageId);
    const eventKey = `whisperer:${scope}:${rawMessageId ?? runId}`;
    const hostContext = context as Record<string, unknown>;
    const origin = trustedWhispererOrigin(hostContext);
    origin.threadId ??= nonBlank(hostContext.threadId);
    const chatType = nonBlank(hostContext.chatType)?.toLowerCase() ?? chatTypeFromSessionKey(sessionKey);
    let generatedQueries: readonly QueryPair[] | undefined;
    let searchedCorpora: readonly string[] = corpora;
    let traces: RecallCandidateTrace[] = [];
    let judgeUsage: { inputTokens?: number; outputTokens?: number } = {};
    let ledgerRecorded = false;
    const recordLedger = (
      outcome: RecallQueryOutcome,
      rankingMode: "decision" | "retrieval" = "decision",
      selection?: ReadonlyMap<string, RecallSelection>,
    ) => {
      if (!recallLedger || ledgerRecorded) return;
      ledgerRecorded = true;
      recallLedger.writer.enqueue(recallLedger.dbPathForAgent(agentId), {
        kind: "query",
        record: {
          eventKey,
          createdAtMs,
          agentId,
          source: "whisperer",
          sessionId,
          sessionKey,
          runId,
          ...origin,
          chatType,
          inputFamily,
          lexQuery: generatedQueries?.map(pair => pair.lex).join("\n"),
          vecQuery: generatedQueries?.map(pair => pair.vec).join("\n"),
          ...(recipeHash ? { recipeHash } : {}),
          queryFallback: turn.queryFallback,
          corpora: searchedCorpora,
          rankingMode,
          decisionModel: decisionModel.model,
          minUsefulness: config.minUsefulness,
          outcome,
          ...judgeUsage,
          hits: buildRecallHits(traces, selection),
        },
      });
    };
    // Fresh verified deep_thought syntheses: started up front, in parallel, off the retrieval critical path.
    const derivedCooldownTurns = derivedObservations?.cooldownTurns ?? config.cooldownTurns;
    pruneCooldown(syntheses, state.turn, derivedCooldownTurns);
    const derivedLookup = startOptionalLookup(signal, log, "derived_unavailable", derivedObservations ? () => {
      const audience = derivedAudienceContext(hostContext, agentId, sessionKey);
      const audienceKey = nonBlank((derivedObservations.audienceKey ?? deepThoughtAudienceKey)(audience));
      if (!audienceKey) return [];
      return lookupDerivedObservations({
        options: derivedObservations, agentId, queryText: currentRequest, audienceKey, allowedCorpora: corpora,
        allowExpired: runtime.fleetCommonsAllowExpired,
        isCoolingDown: id => syntheses.has(id),
      });
    } : undefined);
    // Memory Crystals: one local read-only lookup (zero model calls), also off the retrieval critical path.
    const crystalLookup = startOptionalLookup(signal, log, "crystals_unavailable", crystals ? () => {
      const audience = derivedAudienceContext(hostContext, agentId, sessionKey);
      const audienceKey = nonBlank((crystals.audienceKey ?? deepThoughtAudienceKey)(audience));
      const matches = findMatchingCrystalsReadOnly(crystals.dbPathForAgent(agentId), {
        agentId, queryText: currentRequest, audienceKeys: [WORKSPACE_AUDIENCE, ...(audienceKey ? [audienceKey] : [])], allowedCorpora: corpora,
        ...(crystals.minTokenOverlap !== undefined ? { minTokenOverlap: crystals.minTokenOverlap } : {}),
        ...(crystals.minSharedTokens !== undefined ? { minSharedTokens: crystals.minSharedTokens } : {}),
        ...(crystals.ltmRankBoost !== undefined ? { ltmRankBoost: crystals.ltmRankBoost } : {}),
        nowMs: Date.now(),
      }).filter(match => !recentCrystals.has(match.crystal.id));
      const maxHints = crystals.maxHints ?? DEFAULT_CRYSTAL_MAX_HINTS;
      return maxHints > 0 ? matches.slice(0, maxHints) : matches;
    } : undefined);
    let memoryHints: string[] = [];
    /** Raw hits behind `memoryHints`, and the live-cache recheck for any Fleet Commons hit among them. */
    let rawEmitted: RankedHint[] = [];
    const withSources = (result: WhisperResult, sources: readonly string[]) => { resultSources.set(result, sources); return result; };
    const rawPaths = (hints: readonly RankedHint[]) => hints.map(({ hit }) => hit.path);
    let liveRaw: ((hints: readonly RankedHint[]) => RankedHint[]) | undefined;
    const activeRaw = (hints: readonly RankedHint[]) => {
      if (!liveRaw || !hints.some(({ hit }) => hit.path.startsWith(FLEET_COMMONS_PREFIX))) return [...hints];
      return liveRaw(hints);
    };
    /**
     * `memoryHints` as they may be delivered NOW: a raw Fleet hit retired, superseded or expired (under the running
     * `allowExpired` policy) since it was rendered is dropped. The very same array when nothing changed.
     */
    const liveRawPack = () => {
      const active = activeRaw(rawEmitted);
      return active.length === rawEmitted.length ? { encoded: memoryHints, emitted: rawEmitted } : packHints(active, memoryHint, maxPayloadChars);
    };
    const liveMemoryHints = () => liveRawPack().encoded;
    const rawFleetEmitted = () => rawEmitted.some(({ hit }) => hit.path.startsWith(FLEET_COMMONS_PREFIX));
    /** The raw-only result rechecked at delivery: `normal` itself when nothing changed. */
    const liveNormal = (normal: WhisperResult | undefined): WhisperResult | undefined => {
      const { encoded: hints, emitted } = liveRawPack();
      if (hints === memoryHints) return normal;
      return hints.length ? withSources({ appendContext: renderHints(hints) }, rawPaths(emitted)) : undefined;
    };
    const run = async () => {
      const visible = visibleQueryConversation(event.prompt, event.messages, currentRequest, options.syntheticInput);
      const judgeConversation = selectJudgeConversation(visible);
      if (judgeConversation.status === "input_too_large") throw new QueryInputBudgetError();
      // Legacy only: the query-model contract has its own token budget. v2 plans from the bounded judge context.
      const legacyConversation = legacy
        ? prepareQueryConversation(visible.history, visible.currentRequest).conversation
        : undefined;
      turn.stage = "credentials";
      const apiKey = await timeStage("setupMs", turn.measurement, signal, () => resolveDecisionCredential(decisionModel));
      if (signal.aborted) return;
      if (!apiKey) {
        turn.reason = "missing_key";
        diagnostics?.record(agentId, "memory", "missing_key");
        recordLedger("missing_key");
        return;
      }
      let queries: QueryPair | readonly QueryPair[];
      if (legacyConversation) {
        const generated = await generateQueriesWithFallback({
          generator, conversation: legacyConversation, timeoutMs: config.timeoutMs, signal, turn, agentId, diagnostics, log,
        });
        if (!generated || signal.aborted) return;
        queries = generated;
        generatedQueries = [generated];
        turn.queryCount = 2;
      } else {
        const plan = await planQueriesV2({
          conversation: judgeConversation.conversation, corpora, asOf, apiKey, decisionModel, turnTimeoutMs: config.timeoutMs,
          limits: planningLimits, signal, turn, agentId, diagnostics, log,
        });
        if (signal.aborted) return;
        if (!plan.shouldRecall) {
          turn.reason = "gate_skipped";
          diagnostics?.record(agentId, "memory", "gate_skipped");
          searchedCorpora = [];
          recordLedger("skipped");
          return;
        }
        searchedCorpora = plan.corpora;
        queries = plan.topics;
        generatedQueries = plan.topics;
        turn.topicCount = plan.topics.length;
        turn.queryCount = plan.topics.length * 2;
      }
      turn.stage = "retrieval";
      const { manager } = await timeStage("setupMs", turn.measurement, signal,
        () => runtime.getMemorySearchManager({ cfg: api.config, agentId }));
      if (signal.aborted) return;
      if (!manager) {
        turn.reason = "unavailable";
        diagnostics?.record(agentId, "memory", "unavailable");
        recordLedger("unavailable");
        return;
      }
      const search = await searchMemory(manager, queries, {
        corpora: searchedCorpora, signal, apiKey, endpoint: decisionModel.endpoint, model: decisionModel.model, timeoutMs: decisionModel.timeoutMs, conversation: judgeConversation,
        asOf, timings: turn.measurement, minUsefulness: config.minUsefulness, maxResults: maxFinalists,
        ...(maxJudgeCandidates !== undefined ? { maxJudgeCandidates } : {}), excludedPassages: passages,
        ...(brightness ? { brightness: {
          recipe: brightness.recipe, weight: brightness.weight, maxBoost: brightness.maxBoost,
          lookup: (subjects: readonly string[]) => computeBrightnessMap(brightness.dbPathForAgent(agentId), {
            agentId, recipe: brightness.recipe, subjects, decayRate: brightness.decayRate, lookbackDays: brightness.lookbackDays,
            emotionDecayStretch: brightness.emotionDecayStretch, emotionMaxBonus: brightness.emotionMaxBonus,
            ...(brightness.baselineMinInteractions !== undefined ? { baselineMinInteractions: brightness.baselineMinInteractions } : {}),
          }),
        } } : {}),
        onCandidates: observation => {
          turn.measurement.retrievalMs = observation.retrievalMs;
          turn.measurement.candidates = observation.candidates;
          turn.measurement.eligible = observation.eligible;
          turn.measurement.outcome = "empty";
          turn.stage = "judgment";
        },
        onJudgment: ({ candidateIndex, elapsedMs, error }) => {
          const fields = { stage: "judgment", candidateIndex, elapsedMs, timeoutMs: decisionModel.timeoutMs };
          if (error !== undefined) {
            turn.requestsFailed++;
            diagnostics?.record(agentId, "memory", "judge_candidate_failed");
            log("warn", "candidate_failed", { ...fields, ...failureFields(error) });
          } else {
            turn.requestsSucceeded++;
            log("info", "candidate_completed", fields);
          }
        },
        ...(recallLedger ? { onTrace: (recorded: RecallCandidateTrace[]) => { traces = recorded; } } : {}),
      });
      if (signal.aborted || !sessions.isCurrent(state)) return;
      turn.measurement.judgeMs = search.judgeMs;
      judgeUsage = {
        ...(search.inputTokens !== undefined ? { inputTokens: search.inputTokens } : {}),
        ...(search.outputTokens !== undefined ? { outputTokens: search.outputTokens } : {}),
      };
      if (search.topicsFailed) {
        diagnostics?.record(agentId, "memory", "topic_search_failed");
        log("warn", "topic_search_failed", { topicsFailed: search.topicsFailed, topicCount: turn.topicCount });
      }
      if (!search.eligible && search.topicsFailed) {
        // A partially failed retrieval with nothing to judge is not a clean empty result.
        turn.reason = "topic_search_failed"; turn.measurement.outcome = "failed";
        recordLedger("failed", search.rankingMode);
        return;
      }
      if (!search.eligible) {
        turn.reason = "no_candidates";
        diagnostics?.record(agentId, "memory", "no_candidates");
        recordLedger("empty", search.rankingMode);
        return;
      }
      if (!search.requestsSucceeded) {
        turn.reason = "all_candidates_failed"; turn.measurement.outcome = "failed";
        diagnostics?.record(agentId, "memory", "failed");
        recordLedger("failed", search.rankingMode);
        return;
      }
      const ranked: RankedHint[] = search.results.map(hit => ({ hit, excerpt: hit.snippet, id: memoryPassageId(hit.snippet) }));
      if (!ranked.length) {
        turn.reason = "rejected";
        diagnostics?.record(agentId, "memory", "rejected");
        recordLedger("rejected", search.rankingMode);
        return;
      }
      const { selected, redundant } = await selectComplementaryHints({
        ranked, config, decisionModel, apiKey, signal, turn, agentId, diagnostics, log,
      });
      if (signal.aborted || !sessions.isCurrent(state)) return;
      turn.stage = "render";
      // Judging is async: a raw Fleet entry retired or expired meanwhile is dropped before it can be rendered.
      if (manager.activeFleetHits) {
        const check = manager.activeFleetHits.bind(manager);
        liveRaw = hints => {
          const active = new Set(check(hints.map(({ hit }) => hit)));
          return hints.filter(({ hit }) => active.has(hit));
        };
      }
      const deliverable = activeRaw(selected);
      const { emitted, encoded } = packHints(deliverable, memoryHint, maxPayloadChars);
      let selection: Map<string, RecallSelection> | undefined;
      if (recallLedger) {
        selection = new Map();
        for (const index of redundant) selection.set(ranked[index]!.id, { disposition: "redundant" });
        for (const { id } of selected) selection.set(id, { disposition: "payload_limit" });
        for (const [index, { id }] of emitted.entries()) selection.set(id, { disposition: "emitted", finalRank: index + 1 });
      }
      if (!emitted.length) {
        turn.reason = "payload_limit";
        diagnostics?.record(agentId, "memory", "payload_limit");
        recordLedger("rejected", search.rankingMode, selection);
        return;
      }
      for (const candidate of emitted) passages.set(candidate.id, state.turn);
      memoryHints = encoded;
      rawEmitted = emitted;
      diagnostics?.record(agentId, "memory", "emitted");
      const appendContext = renderHints(memoryHints);
      turn.measurement.outcome = "ok";
      turn.reason = "emitted";
      turn.measurement.results = emitted.length;
      turn.measurement.contextChars = appendContext.length;
      recordLedger("emitted", search.rankingMode, selection);
      return withSources({ appendContext }, rawPaths(emitted));
    };
    let derivedEmitted = 0;
    let crystalsEmitted = 0;
    let derivedWaitAborted = false;
    /**
     * Folds verified syntheses (first), then matched crystals, into the same `<memory>` block ahead of raw chunks;
     * without any, the normal result is returned as-is. An abort here never discards the normal result.
     */
    const withDerived = async (normal: WhisperResult | undefined): Promise<WhisperResult | undefined> => {
      if ((!derivedObservations && !crystals) || signal.aborted) return liveNormal(normal);
      if (!await derivedLookup.settle() || !await crystalLookup.settle()) {
        derivedWaitAborted = true;
        return liveNormal(normal);
      }
      if ((!derivedLookup.matches.length && !crystalLookup.matches.length) || !sessions.isCurrent(state)) return liveNormal(normal);
      const activeDerived = (matches: readonly DerivedObservationMatch[]) => derivedObservations && matches.length
        ? filterActiveFleetCitations(derivedObservations.dbPathForAgent(agentId), matches,
          match => match.observation.citations.map(citation => citation.source), runtime.fleetCommonsAllowExpired)
        : [];
      const matches = activeDerived(derivedLookup.matches);
      const maxHints = derivedObservations?.maxHints ?? DEFAULT_DERIVED_MAX_HINTS;
      const budget = derivedObservations?.maxPayloadChars ?? maxPayloadChars;
      // Raw hints, derived observations and crystals share ONE remaining `maxInjectedChars` budget (not one each).
      const { encoded: rawHints, emitted: rawLive } = liveRawPack();
      const derived = packHints(maxHints > 0 ? matches.slice(0, maxHints) : matches, derivedHint, budget,
        { maxChars: maxPayloadChars, used: rawHints });
      const crystal = packHints(crystalLookup.matches, crystalHint, crystals?.maxPayloadChars ?? maxPayloadChars,
        { maxChars: maxPayloadChars, used: [...rawHints, ...derived.encoded] });
      if (!derived.emitted.length && !crystal.emitted.length) return liveNormal(normal);
      for (const match of derived.emitted) syntheses.set(match.observation.id, state.turn);
      for (const match of crystal.emitted) recentCrystals.set(match.crystal.id, state.turn);
      derivedEmitted = derived.emitted.length;
      crystalsEmitted = crystal.emitted.length;
      const crystalSources = crystal.emitted.map(match => crystalHint(match).source);
      const derivedSources = (matches: readonly DerivedObservationMatch[]) => matches.map(match => derivedHint(match).source);
      if (crystal.emitted.length) {
        // Real hit counts feed STM→LTM promotion; best-effort and off the hook's return path.
        const ids = crystal.emitted.map(match => match.crystal.id);
        setImmediate(() => {
          try { recordCrystalHits(agentId, ids); }
          catch (error) { log("warn", "crystal_hits_unrecorded", failureFields(error)); }
        });
      }
      if (!normal) {
        diagnostics?.record(agentId, "memory", "emitted");
        turn.reason = derived.emitted.length ? "derived_emitted" : "crystal_emitted";
      }
      const appendContext = renderHints([...derived.encoded, ...crystal.encoded, ...rawHints]);
      turn.measurement.outcome = "ok";
      turn.measurement.results = rawHints.length + derived.emitted.length + crystal.emitted.length;
      turn.measurement.contextChars = appendContext.length;
      const result = withSources({ appendContext }, [...derivedSources(derived.emitted), ...crystalSources, ...rawPaths(rawLive)]);
      if (derived.emitted.length || rawFleetEmitted()) replayChecks.set(result, () => {
        const active = activeDerived(derived.emitted);
        const { encoded: raw, emitted: rawNow } = liveRawPack();
        if (active.length === derived.emitted.length && raw === rawHints) return result;
        const fresh = packHints(active, derivedHint, budget, { maxChars: maxPayloadChars, used: [...raw, ...crystal.encoded] });
        if (!fresh.emitted.length && !crystal.emitted.length) return liveNormal(normal);
        return withSources({ appendContext: renderHints([...fresh.encoded, ...crystal.encoded, ...raw]) },
          [...derivedSources(fresh.emitted), ...crystalSources, ...rawPaths(rawNow)]);
      });
      return result;
    };
    const report = (final: WhisperResult | undefined) => reportOutcome(agentId, runId, final);
    // Prompt rebuilds need the same context, not another retrieval or an empty hook result.
    let delivered: WhisperResult | undefined;
    state.result = (async () => {
      try {
        const normal = await abortable(run(), signal);
        const result = await withDerived(normal);
        // Same-run prompt replay rechecks raw Fleet hits too: one retired after this render is never replayed.
        if (result && !replayChecks.has(result) && rawFleetEmitted()) replayChecks.set(result, () => liveNormal(result));
        delivered = result;
        return result;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof QueryInputBudgetError) {
          turn.reason = "input_too_large";
          turn.measurement.outcome = "skipped";
          diagnostics?.record(agentId, "memory", "input_too_large");
          if (sessions.isCurrent(state)) recordLedger("skipped");
          return;
        }
        turn.reason = "stage_failed";
        turn.measurement.outcome = "failed";
        diagnostics?.record(agentId, "memory", "failed");
        log("warn", "stage_failed", failureFields(error));
        if (sessions.isCurrent(state)) recordLedger("failed");
        return;
      } finally {
        turn.measurement.elapsedMs = performance.now() - started;
        const timedOut = abortedByTimeout(signal);
        if (signal.aborted && !derivedWaitAborted) {
          turn.measurement.outcome = timedOut ? "timed_out" : "cancelled";
          turn.reason = timedOut ? "deadline" : "cancelled";
          if (sessions.isCurrent(state)) recordLedger(timedOut ? "timed_out" : "cancelled");
        }
        diagnostics?.measureMemory(agentId, turn.measurement);
        log("info", "completed", {
          ...turn.measurement,
          reason: turn.reason,
          mode,
          gateScore: turn.gateScore,
          topicCount: turn.topicCount,
          queryCount: turn.queryCount,
          queryFallback: turn.queryFallback,
          requestsSucceeded: turn.requestsSucceeded,
          requestsFailed: turn.requestsFailed,
          judgedCandidates: turn.requestsSucceeded,
          partial: turn.requestsSucceeded > 0 && turn.requestsFailed > 0,
          timeoutMs: config.timeoutMs,
          requestTimeoutMs: decisionModel.timeoutMs,
          ...(derivedObservations ? { derivedEmitted } : {}),
          ...(crystals ? { crystalsEmitted } : {}),
          ...(brightness ? { brightnessRecipe: brightness.recipe } : {}),
          ...(recipeHash ? { recipeHash } : {}),
        });
        if (signal.aborted && !derivedWaitAborted) diagnostics?.record(agentId, "memory", timedOut ? "timed_out" : "cancelled");
        // A result with a live recheck is reported ONLY from what its `finalize` delivers; never provisionally here,
        // where an overlapping same-run rebuild's turn observer could consume it before finalization.
        if (!delivered || !replayChecks.has(delivered)) report(delivered);
        clearDeadline();
        // Stop sibling provider/worker work after an error or an empty early result too.
        state.controller.abort();
      }
    })();
    // The admitted turn's final delivery boundary also settles its telemetry: a contribution whose only hit was retired
    // before the combined prompt was emitted is reported `skipped` with no paths, never `injected` with the retired one.
    return state.result.then(result => {
      const check = result && replayChecks.get(result);
      return check ? withFinalize(result, check, report) : result;
    });
  };

  sessions.attach(api);
  return beforePrompt;
}
