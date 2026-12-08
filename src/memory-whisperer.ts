import { DEFAULTS } from "./defaults.js";
import type { OpenClawConfig, OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { CorpusMemorySearchResult } from "./contracts.js";
import { decisionStageDeadline, resolveDecisionCredential, DecisionRequestError } from "./decision-client.js";
import { complementaryIndices, reviewMemoryRedundancy } from "./decision-review.js";
import type { WhispererDiagnostics } from "./diagnostics.js";
import { ApiQueryGenerator, fallbackQueries, QueryApiError, visibleQueryConversation } from "./query-generator.js";
import { queryUserText } from "./response-text.js";
import { classifySyntheticInput, type SyntheticInputFamily, type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { selectJudgeConversation } from "./judge-context.js";
import { prepareQueryConversation, QueryInputBudgetError, type QueryConversation, type QueryPair } from "./query-contract.js";
import { searchMemory, memoryPassageId, type MemoryCandidateManager, type MemorySearchObservation, type RecallCandidateTrace } from "./memory-search.js";
import { startTiming, timeStage, unaccounted } from "./retrieval-timing.js";
import { abortable, abortedByTimeout } from "./abortable.js";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { getSystemErrorMap } from "node:util";
import { nonBlank, record } from "./guards.js";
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
  filterCurrentDerivedObservations,
  readDerivedObservationCandidates,
  type DeepThoughtAudienceIdentity,
  type DerivedObservationMatch,
} from "./deep-thought-store.js";
import { WORKSPACE_AUDIENCE } from "./expectations-store.js";
import { createBrightnessWorkerPool, type BrightnessConfig } from "./memory-brightness.js";
import { crystalDeliveryVersions, createCrystalLookup, recordCrystalHitsAtPath, type CrystalMatch, type CrystalTier } from "./memory-crystals.js";
import { chatTypeFromSessionKey } from "./session-chat-type.js";
import { filterActiveFleetCitations } from "./fleet-commons.js";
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
  getCollectionGenerations: (agentId: string, corpora: readonly string[]) =>
    Record<string, number> | undefined | Promise<Record<string, number> | undefined>;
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
  allAudiences?: (conversationId: string) => boolean;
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

function resolveHintAudience(options: { audienceKey?: (identity: DeepThoughtAudienceIdentity) => string | undefined },
  identity: DeepThoughtAudienceIdentity): string | undefined {
  try { return nonBlank((options.audienceKey ?? deepThoughtAudienceKey)(identity)); }
  catch { return undefined; } // An optional audience resolver must not disable ordinary recall.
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

// A bare alphanumeric token can be a credential as easily as an errno. Accept known system
// codes and structured transport/database identifiers, never arbitrary upstream strings.
const systemErrorCodes = new Set([...getSystemErrorMap().values()].map(([code]) => code).concat("ENOTFOUND", "ABORT_ERR"));
function failureFields(error: unknown) {
  if (error instanceof DecisionRequestError || error instanceof QueryApiError) {
    return { errorCode: error.code, httpStatus: error.status };
  }
  const fields = record(error);
  const name = fields?.name;
  if (name === "TimeoutError") return { errorCode: "timeout" };
  const causeCode = [fields?.code, record(fields?.cause)?.code].find((code): code is string =>
    typeof code === "string" && (systemErrorCodes.has(code) || /^(?:UND_ERR|ERR|SQLITE)_[A-Z][A-Z0-9_]{0,55}$/u.test(code)));
  return { errorCode: "unexpected",
    errorName: typeof name === "string" && /^(?:[A-Z][A-Za-z0-9]{0,55})?(?:Error|Exception)$/u.test(name) ? name : undefined,
    causeCode };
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
/**
 * One rendered whisper. `telemetry` is this exact render's turn outcome (`injected` with every source it carries: raw
 * paths, `derived_observation:<id>`, `memory_crystal:<id>`), delivered with it to the combined prompt.
 */
type WhisperResult = { appendContext: string; telemetry: WhispererTurnOutcome };

type RankedHint = { hit: CorpusMemorySearchResult; excerpt: string; id: string };

type TurnTelemetry = {
  stage: string;
  reason: string;
  queryCount?: number;
  queryFallback: boolean;
  gateScore?: number;
  topicCount?: number;
  search?: MemorySearchObservation;
  oversize?: QueryInputBudgetError;
  measurement: Parameters<WhispererDiagnostics["measureMemory"]>[1];
};

type TurnLogger = (level: "info" | "warn", event: string, fields: Record<string, string | number | boolean | null | undefined>) => void;

function startOptionalLookup<T>(signal: AbortSignal, log: TurnLogger, event: string, lookup?: () => T[] | Promise<T[]>) {
  const result = { matches: [] as T[], pending: Boolean(lookup) };
  if (lookup) void (async () => {
    try {
      await Promise.resolve(); // Let normal retrieval start before the synchronous local read.
      if (signal.aborted) return;
      const found = lookup();
      result.matches = Array.isArray(found) ? found : await found;
    } catch (error) {
      if (!signal.aborted) log("warn", event, failureFields(error));
    } finally { result.pending = false; }
  })();
  return result;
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
  inputFamily: SyntheticInputFamily | "unknown";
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
    log("warn", "gate_fallback", { stage: "gate", ...failureFields(plan.gateFallback.cause), elapsedMs: performance.now() - started });
  }
  if (plan.extractionFallback) {
    diagnostics?.record(agentId, "memory", "extraction_fallback");
    log("warn", "extraction_fallback", {
      stage: "extraction", reason: plan.extractionFallback.reason, ...plan.grounding, inputFamily: params.inputFamily,
      ...(plan.extractionFallback.cause !== undefined ? failureFields(plan.extractionFallback.cause) : {}),
      elapsedMs: performance.now() - started,
    });
  } else if (plan.shouldRecall) {
    diagnostics?.record(agentId, "memory", "topics_extracted");
    log("info", "topics_extracted", { stage: "extraction", ...plan.grounding, inputFamily: params.inputFamily });
  }
  return plan;
}

async function selectComplementaryHints(params: {
  ranked: readonly RankedHint[];
  config: UnblockMemoryConfig["memoryWhisperer"];
  decisionModel: UnblockMemoryConfig["decisionModel"];
  apiKey: string;
  signal: AbortSignal;
  stageSignal: AbortSignal;
  turn: TurnTelemetry;
  agentId: string;
  diagnostics?: WhispererDiagnostics;
  log: TurnLogger;
}): Promise<{ selected: RankedHint[]; redundant: number[] }> {
  const { ranked, config, decisionModel, apiKey, signal, stageSignal, turn, agentId, diagnostics, log } = params;
  const baseline = { selected: ranked.slice(0, config.maxHints), redundant: [] };
  if (!config.complementaryHints || config.maxHints <= 1 || ranked.length <= 1 || stageSignal.aborted) {
    return baseline;
  }
  turn.stage = "redundancy";
  try {
    const pairs = await timeStage("redundancyMs", turn.measurement, signal, () => abortable(reviewMemoryRedundancy({
      apiKey, endpoint: decisionModel.endpoint, model: decisionModel.model, timeoutMs: decisionModel.timeoutMs, signal: stageSignal,
      excerpts: ranked.slice(0, DEFAULTS.review.maxRedundancyCandidates).map(candidate => candidate.excerpt),
    }), stageSignal));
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
      preBrightnessRank: trace.preBrightnessRank,
      brightnessScore: trace.brightnessScore,
      brightnessBoost: trace.brightnessBoost,
      emotionSalience: trace.emotionSalience,
      emotionBonus: trace.emotionBonus,
      disposition,
      finalRank,
    };
  });
}

export function registerMemoryWhisperer(
  api: Pick<OpenClawPluginApi, "config" | "on" | "logger">,
  runtime: MemoryWhispererRuntime,
  config: UnblockMemoryConfig["memoryWhisperer"],
  decisionModel: UnblockMemoryConfig["decisionModel"],
  diagnostics?: WhispererDiagnostics,
  recallLedger?: RecallLedgerSink,
  options: MemoryWhispererOptions = {},
): WhispererPrompt | undefined {
  if (!config.enabled || !decisionModel.enabled) return;
  const { derivedObservations, crystals, recipeHash } = options;
  const crystalReader = crystals && createCrystalLookup();
  if (crystalReader) {
    api.on("gateway_start", () => crystalReader.start());
  }
  const brightness = options.brightness && options.brightness.recipe !== "off" && options.brightness.weight > 0
    ? options.brightness : undefined;
  const brightnessPool = brightness ? createBrightnessWorkerPool() : undefined;
  if (brightnessPool) {
    api.on("gateway_start", () => brightnessPool.start());
    api.on("gateway_stop", () => brightnessPool.close());
  }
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
  /**
   * An admitted (considered) build that delivers no memory: `skipped`, carried on an empty contribution so the combined
   * prompt reports it at its own delivery. Builds never admitted return nothing (`not_run`).
   */
  const skipped = (): WhispererContribution => ({ appendContext: "", telemetry: { whispererState: "skipped", injectedPaths: [] } });
  const sessions = new WhispererAdmissionTracker<SessionData, { audience: string; contribution?: WhispererContribution }>({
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

  const beforePrompt: WhispererPrompt = async (event, context, surface, credential) => {
    const { agentId, runId, sessionId, sessionKey } = context;
    const hostSignal = (context as Record<string, unknown>).abortSignal;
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
    const hostContext = context as Record<string, unknown>;
    const identity = { ...derivedAudienceContext(hostContext, agentId, sessionKey), conversationId: context.ooda?.conversationId };
    const origin = trustedWhispererOrigin(hostContext);
    origin.threadId ??= nonBlank(hostContext.threadId);
    const chatType = nonBlank(hostContext.chatType)?.toLowerCase() ?? chatTypeFromSessionKey(sessionKey);
    const derivedAudience = derivedObservations && resolveHintAudience(derivedObservations, identity);
    const crystalAudience = crystals && resolveHintAudience(crystals, identity);
    const audience = JSON.stringify([identity, origin, chatType, derivedAudience, crystalAudience]);
    const admission = sessions.lookup({ agentId, scope, runId });
    if (admission.kind === "replay") {
      // A same-run rebuild is its own delivery: it carries the outcome of what IT delivers (it may settle and emit
      // before the original build finalizes), never the original build's render.
      const replay = await admission.result;
      const result = replay?.audience === audience ? replay.contribution : undefined;
      if (!result) return skipped();
      return hostSignal instanceof AbortSignal && result.finalize
        ? { ...result, finalize: () => hostSignal.aborted ? undefined : result.finalize!() } : result;
    }
    // A delayed rebuild of an already-superseded run was considered, but delivers no memory.
    if (admission.kind === "superseded") return skipped();
    const currentRequest = queryUserText(input.text);
    if (!currentRequest) return;
    const inputFamily = surface === "cron" ? "cron_wrapper" : surface === "heartbeat" ? "heartbeat_control" : undefined;
    const classifiedFamily = input.family ?? inputFamily ?? (surface === "subagent" ? "intersession_subagent" : "unknown");
    const started = performance.now();
    const asOf = new Date().toISOString();
    const turn: TurnTelemetry = {
      stage: "input",
      reason: "completed",
      queryFallback: false,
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
    const signal = hostSignal instanceof AbortSignal ? AbortSignal.any([state.signal, hostSignal]) : state.signal;
    const judgment = decisionStageDeadline(signal, config.timeoutMs, config.renderReserveMs, started);
    const clearDeadline = judgment.hardAt === undefined ? () => {} :
      sessions.deadline(state, Math.max(0, Math.ceil(judgment.hardAt - performance.now())), "Memory deadline");
    const createdAtMs = Date.now();
    const rawMessageId = nonBlank((event as Record<string, unknown>).currentUserMessageId);
    const eventKey = `whisperer:${scope}:${rawMessageId ?? runId}`;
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
    // Verify syntheses only after credential and recall admission, in parallel with ordinary retrieval.
    const derivedCooldownTurns = derivedObservations?.cooldownTurns ?? config.cooldownTurns;
    pruneCooldown(syntheses, state.turn, derivedCooldownTurns);
    const lookupDerived = derivedObservations && derivedAudience ? () => {
      return lookupDerivedObservations({
        options: derivedObservations, agentId, queryText: currentRequest, audienceKey: derivedAudience, allowedCorpora: corpora,
        allowExpired: runtime.fleetCommonsAllowExpired,
        isCoolingDown: id => syntheses.has(id),
      });
    } : undefined;
    let derivedLookup: { matches: DerivedObservationMatch[]; pending: boolean } | undefined;
    let readyManager: MemoryCandidateManager | undefined;
    // Memory Crystals: one local read-only lookup (zero model calls), also off the retrieval critical path.
    const crystalLookup = startOptionalLookup(signal, log, "crystals_unavailable", crystals && crystalReader ? () => {
      const matches = crystalReader.find(crystals.dbPathForAgent(agentId), {
        agentId, queryText: currentRequest, audienceKeys: context.ooda && crystals.allAudiences?.(context.ooda.conversationId)
          ? "all" : [WORKSPACE_AUDIENCE, ...(crystalAudience ? [crystalAudience] : [])], allowedCorpora: corpora,
        ...(crystals.minTokenOverlap !== undefined ? { minTokenOverlap: crystals.minTokenOverlap } : {}),
        ...(crystals.minSharedTokens !== undefined ? { minSharedTokens: crystals.minSharedTokens } : {}),
        ...(crystals.ltmRankBoost !== undefined ? { ltmRankBoost: crystals.ltmRankBoost } : {}),
        nowMs: Date.now(),
      }).filter(match => !recentCrystals.has(match.crystal.id));
      const maxHints = crystals.maxHints ?? DEFAULT_CRYSTAL_MAX_HINTS;
      return maxHints > 0 ? matches.slice(0, maxHints) : matches;
    } : undefined);
    let rawEmitted: RankedHint[] = [];
    let recallSelection: Map<string, RecallSelection> | undefined;
    let recallRanking: "decision" | "retrieval" = "decision";
    let endRender: (() => void) | undefined;
    const withSources = ({ appendContext }: { appendContext: string }, sources: readonly string[]): WhisperResult =>
      ({ appendContext, telemetry: { whispererState: "injected", injectedPaths: [...sources] } });
    const rawPaths = (hints: readonly RankedHint[]) => hints.map(({ hit }) => hit.path);
    const activeRaw = (hints: readonly RankedHint[]) => {
      const check = readyManager?.activeMemoryHits ?? readyManager?.activeFleetHits;
      if (!check || !hints.length) return hints;
      const active = new Set(check.call(readyManager, hints.map(({ hit }) => hit)));
      return hints.filter(({ hit }) => active.has(hit));
    };
    const run = async () => {
      const visible = visibleQueryConversation(event.prompt, event.messages, currentRequest, options.syntheticInput);
      const judgeConversation = selectJudgeConversation(visible, {
        maxBytes: config.judgeConversationMaxBytes ?? DEFAULTS.memoryWhisperer.judgeConversationMaxBytes,
        maxTokens: config.judgeConversationMaxTokens ?? DEFAULTS.memoryWhisperer.judgeConversationMaxTokens,
      });
      if (judgeConversation.status === "input_too_large") throw new QueryInputBudgetError(judgeConversation, "judge_context");
      // Legacy only: the query-model contract has its own token budget. v2 plans from the bounded judge context.
      const legacyConversation = legacy
        ? prepareQueryConversation(visible.history, visible.currentRequest).conversation
        : undefined;
      turn.stage = "credentials";
      const apiKey = await timeStage("setupMs", turn.measurement, signal, credential ?? (() => resolveDecisionCredential(decisionModel)));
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
          inputFamily: classifiedFamily,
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
      derivedLookup = startOptionalLookup(signal, log, "derived_unavailable", lookupDerived);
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
      readyManager = manager;
      const search = await searchMemory(manager, queries, {
        ...(context.ooda ? { requestContext: { oodaConversationId: context.ooda.conversationId, sessionId, sessionKey } } : {}),
        corpora: searchedCorpora, signal, apiKey, endpoint: decisionModel.endpoint, model: decisionModel.model, timeoutMs: decisionModel.timeoutMs, conversation: judgeConversation,
        turnBudget: judgment, minJudgeBudgetMs: config.minJudgeBudgetMs ?? DEFAULTS.memoryWhisperer.minJudgeBudgetMs,
        asOf, timings: turn.measurement, minUsefulness: config.minUsefulness, maxResults: maxFinalists,
        ...(maxJudgeCandidates !== undefined ? { maxJudgeCandidates } : {}), excludedPassages: passages,
        ...(brightness && brightnessPool ? { brightness: {
          recipe: brightness.recipe, weight: brightness.weight, maxBoost: brightness.maxBoost,
          lookup: (subjects: readonly string[]) => brightnessPool.lookup(brightness.dbPathForAgent(agentId), {
            agentId, recipe: brightness.recipe, subjects, decayRate: brightness.decayRate, lookbackDays: brightness.lookbackDays,
            emotionDecayStretch: brightness.emotionDecayStretch, emotionMaxBonus: brightness.emotionMaxBonus,
            ...(brightness.baselineMinInteractions !== undefined ? { baselineMinInteractions: brightness.baselineMinInteractions } : {}),
          }, config.timeoutMs ? judgment.signal : signal),
        } } : {}),
        onCandidates: observation => {
          turn.search = observation;
          turn.measurement.retrievalMs = observation.retrievalMs;
          turn.measurement.candidates = observation.candidates;
          turn.measurement.eligible = observation.eligible;
          turn.measurement.outcome = "empty";
          turn.stage = "judgment";
          // From here inference is bounded by the soft deadline. The hard timer must not erase
          // completed judgments if both timers become runnable in the same event-loop tick.
          clearDeadline();
        },
        onJudgment: ({ candidateIndex, elapsedMs, error }) => {
          const fields = { stage: "judgment", candidateIndex, elapsedMs, timeoutMs: decisionModel.timeoutMs };
          if (error !== undefined) {
            diagnostics?.record(agentId, "memory", "judge_candidate_failed");
            log("warn", "candidate_failed", { ...fields, ...failureFields(error) });
          } else {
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
      if (!search.requestsSucceeded && (search.judgmentsDeadline ?? 0) > 0) {
        turn.reason = "judgment_deadline"; turn.measurement.outcome = "timed_out";
        diagnostics?.record(agentId, "memory", "timed_out");
        recordLedger("timed_out", search.rankingMode);
        return;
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
        ranked, config, decisionModel, apiKey, signal, stageSignal: judgment.signal,
        turn, agentId, diagnostics, log,
      });
      if (signal.aborted || !sessions.isCurrent(state)) return;
      turn.stage = "render";
      endRender = startTiming("renderMs", turn.measurement, signal);
      const deliverable = activeRaw(selected);
      const { emitted } = packHints(deliverable, memoryHint, maxPayloadChars);
      let selection: Map<string, RecallSelection> | undefined;
      if (recallLedger) {
        selection = new Map();
        for (const index of redundant) selection.set(ranked[index]!.id, { disposition: "redundant" });
        for (const { id } of selected) selection.set(id, { disposition: "payload_limit" });
      }
      if (!emitted.length) {
        turn.reason = "payload_limit";
        diagnostics?.record(agentId, "memory", "payload_limit");
        recordLedger("rejected", search.rankingMode, selection);
        return;
      }
      rawEmitted = emitted;
      recallSelection = selection;
      recallRanking = search.rankingMode;
    };
    let derivedEmitted = 0;
    let crystalsEmitted = 0;
    const activeDerived = (matches: readonly DerivedObservationMatch[]) => {
      const readGenerations = readyManager?.currentCollectionGenerations?.bind(readyManager);
      if (!derivedObservations || !readGenerations || !matches.length) return [];
      const snapshots = new Map<string, Record<string, number> | undefined>();
      const fresh = matches.filter(({ observation }) => {
        const corpora = canonicalCorpora(observation.corpora);
        const key = JSON.stringify(corpora);
        if (!snapshots.has(key)) {
          try { snapshots.set(key, readGenerations(corpora)); }
          catch { snapshots.set(key, undefined); } // Fail closed for this synthesis only.
        }
        return derivedObservationGenerationsFresh(observation.collectionGenerations, snapshots.get(key));
      });
      const path = derivedObservations.dbPathForAgent(agentId);
      return filterCurrentDerivedObservations(path, filterActiveFleetCitations(path, fresh,
        match => match.observation.citations.map(citation => citation.source), runtime.fleetCommonsAllowExpired));
    };
    const withOptionalHints = (): WhispererContribution | undefined => {
      if (signal.aborted || !sessions.isCurrent(state)) return;
      const matches = activeDerived(derivedLookup?.matches ?? []);
      const maxHints = derivedObservations?.maxHints ?? DEFAULT_DERIVED_MAX_HINTS;
      const pack = (raw: readonly RankedHint[], derived: readonly DerivedObservationMatch[], crystal: readonly CrystalMatch[]) => {
        const r = packHints(raw, memoryHint, maxPayloadChars);
        const d = packHints(derived, derivedHint, derivedObservations?.maxPayloadChars ?? maxPayloadChars,
          { maxChars: maxPayloadChars, used: r.encoded });
        const c = packHints(crystal, crystalHint, crystals?.maxPayloadChars ?? maxPayloadChars,
          { maxChars: maxPayloadChars, used: [...r.encoded, ...d.encoded] });
        const sources = [...d.emitted.map(match => derivedHint(match).source),
          ...c.emitted.map(match => crystalHint(match).source), ...rawPaths(r.emitted)];
        const result = sources.length ? withSources({ appendContext: renderHints([...d.encoded, ...c.encoded, ...r.encoded]) }, sources) : undefined;
        return { raw: r.emitted, derived: d.emitted, crystal: c.emitted, result };
      };
      const crystalPath = crystals && crystalLookup.matches.length ? crystals.dbPathForAgent(agentId) : undefined;
      const approvedCrystals = crystalPath === undefined ? new Map<string, string>() :
        crystalDeliveryVersions(crystalPath, agentId, crystalLookup.matches);
      const preview = pack(activeRaw(rawEmitted), maxHints > 0 ? matches.slice(0, maxHints) : matches,
        crystalLookup.matches.filter(({ crystal }) => approvedCrystals.has(crystal.id)));
      if (!preview.result) {
        if (rawEmitted.length) recordLedger("rejected", recallRanking, recallSelection);
        return;
      }
      derivedEmitted = preview.derived.length;
      crystalsEmitted = preview.crystal.length;
      turn.stage = "render";
      turn.reason = preview.raw.length ? "emitted" : derivedEmitted ? "derived_emitted" : "crystal_emitted";
      turn.measurement.outcome = "ok";
      turn.measurement.results = preview.result.telemetry.injectedPaths.length;
      turn.measurement.contextChars = preview.result.appendContext.length;
      const countedCrystals = new Set<string>();
      let delivered = false;
      return Object.defineProperty(preview.result, "finalize", { value: () => {
        if (!sessions.isCurrent(state) || (hostSignal instanceof AbortSignal && hostSignal.aborted)) return;
        const currentCrystals = crystalPath === undefined ? new Map<string, string>() :
          crystalDeliveryVersions(crystalPath, agentId, preview.crystal);
        const live = pack(activeRaw(preview.raw), activeDerived(preview.derived),
          preview.crystal.filter(({ crystal }) => currentCrystals.get(crystal.id) === approvedCrystals.get(crystal.id)));
        if (!live.result) {
          if (rawEmitted.length) recordLedger("rejected", recallRanking, recallSelection);
          return;
        }
        for (const { id } of live.raw) passages.set(id, state.turn);
        for (const match of live.derived) syntheses.set(match.observation.id, state.turn);
        const ids: string[] = [];
        for (const { crystal } of live.crystal) {
          recentCrystals.set(crystal.id, state.turn);
          if (!countedCrystals.has(crystal.id)) ids.push(crystal.id);
          countedCrystals.add(crystal.id);
        }
        if (ids.length) {
          const record = () => {
            try { recordCrystalHits(agentId, ids); }
            catch (error) { log("warn", "crystal_hits_unrecorded", failureFields(error)); }
          };
          if (crystals?.recordHits) record();
          else setImmediate(record);
        }
        if (!delivered) {
          delivered = true;
          diagnostics?.record(agentId, "memory", "emitted");
        }
        if (rawEmitted.length) {
          for (const [index, { id }] of live.raw.entries()) recallSelection?.set(id, { disposition: "emitted", finalRank: index + 1 });
          recordLedger(live.raw.length ? "emitted" : "rejected", recallRanking, recallSelection);
        }
        return live.result.appendContext === preview.result!.appendContext ? preview.result : live.result;
      } });
    };
    // Prompt rebuilds need the same context, not another retrieval or an empty hook result.
    state.result = (async () => {
      try {
        await abortable(run(), signal);
        // With nothing ready, let an already-started local snapshot settle on this loop turn (including a cached
        // dynamic import). Never wait for the lookup itself, and never hold ready raw hints or crystals for it.
        if (!rawEmitted.length && !crystalLookup.matches.length && derivedLookup?.pending) {
          endRender?.();
          endRender = undefined;
          await timeStage("derivedWaitMs", turn.measurement, signal, () => yieldTurn(undefined, { signal }));
        }
        if (derivedLookup?.matches.length || crystalLookup.matches.length) {
          endRender ??= startTiming("renderMs", turn.measurement, signal);
        }
        return withOptionalHints();
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof QueryInputBudgetError) {
          turn.oversize = error;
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
        endRender?.();
        turn.measurement.elapsedMs = performance.now() - started;
        turn.measurement.otherMs = unaccounted(turn.measurement.elapsedMs, turn.measurement,
          ["setupMs", "generationMs", "retrievalMs", "candidatePrepMs", "judgeMs", "brightnessMs", "activeCheckMs",
            "redundancyMs", "renderMs", "derivedWaitMs"]);
        const timedOut = abortedByTimeout(signal);
        if (signal.aborted) {
          turn.measurement.outcome = timedOut ? "timed_out" : "cancelled";
          turn.reason = timedOut ? "deadline" : "cancelled";
          if (sessions.isCurrent(state)) recordLedger(timedOut ? "timed_out" : "cancelled");
        }
        const { requestsSucceeded = 0, requestsFailed = 0, skippedBeforeDispatch = 0, abortedInFlight = 0,
          providerTimeout = 0, judgmentsDeadline = 0, remainingJudgeBudgetMs } = turn.search ?? {};
        Object.assign(turn.measurement, { requestsSucceeded, requestsFailed, skippedBeforeDispatch, abortedInFlight,
          providerTimeout, judgmentsDeadline, remainingJudgeBudgetMs });
        diagnostics?.measureMemory(agentId, turn.measurement);
        log("info", "completed", {
          ...turn.measurement,
          reason: turn.reason,
          mode,
          gateScore: turn.gateScore,
          topicCount: turn.topicCount,
          queryCount: turn.queryCount,
          queryFallback: turn.queryFallback,
          judgedCandidates: requestsSucceeded,
          partial: requestsSucceeded > 0 && (requestsFailed > 0 || judgmentsDeadline > 0),
          ...(turn.oversize && { budgetSource: turn.oversize.source, capHit: turn.oversize.diagnostics.capHit,
            serializedBytes: turn.oversize.diagnostics.serializedBytes, estimatedTokens: turn.oversize.diagnostics.estimatedTokens,
            inputFamily: classifiedFamily }),
          timeoutMs: config.timeoutMs,
          requestTimeoutMs: decisionModel.timeoutMs,
          ...(derivedObservations ? { derivedEmitted } : {}),
          ...(crystals ? { crystalsEmitted } : {}),
          ...(brightness ? { brightnessRecipe: brightness.recipe } : {}),
          ...(recipeHash ? { recipeHash } : {}),
        });
        if (signal.aborted) diagnostics?.record(agentId, "memory", timedOut ? "timed_out" : "cancelled");
        clearDeadline();
        judgment.clear();
        // Stop sibling provider/worker work after an error or an empty early result too.
        state.controller.abort();
      }
    })().then(contribution => ({ audience, contribution }));
    // The admitted build's telemetry rides on its own contribution and is read at the combined prompt's delivery: a
    // contribution whose only hit was retired before then is `skipped` with no paths, never `injected` with it.
    return state.result.then(replay => {
      const result = replay?.contribution;
      if (!result || !sessions.isCurrent(state)) return skipped();
      return result;
    });
  };

  sessions.attach(api, crystalReader?.stop);
  return beforePrompt;
}
