import { randomUUID } from "node:crypto";
import { DEFAULTS } from "./defaults.js";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { jsonResult } from "openclaw/plugin-sdk/agent-runtime";
import type {
  OpenClawConfig,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig, type UnblockMemoryConfig } from "./config.js";
import { registerPeopleHooks } from "./people-hooks.js";
import { PeopleStores, peopleStoreOptions } from "./people-store.js";
import { registerPeopleTools } from "./people-tools.js";
import { registerPeoplePrimerTool } from "./people-primer-tool.js";
import { QmdMemoryRuntime } from "./runtime.js";
import { registerSkillWhisperer } from "./skill-whisperer.js";
import { registerSafetyWhisperer } from "./safety-whisperer.js";
import { registerMyTurn } from "./my-turn.js";
import { registerMemoryWhisperer } from "./memory-whisperer.js";
import { registerWhispererPrompt, trustedWhispererOrigin, type WhispererTurnObserver } from "./whisperer-prompt.js";
import { createExpectationsWhisperer } from "./expectations-whisperer.js";
import { getContext } from "./tool-context.js";
import { WhispererDiagnostics } from "./diagnostics.js";
import { registerReviewTools, reviewRequestContext } from "./review-tools.js";
import { registerResponseAudit } from "./response-runtime.js";
import { registerInsideOut } from "./inside-out-runtime.js";
import { resolveTimezone } from "./session-projector.js";
import { searchMemory, type RecallCandidateTrace } from "./memory-search.js";
import { prepareQueryConversation, QueryInputBudgetError } from "./query-contract.js";
import { selectJudgeConversation } from "./judge-context.js";
import type { RetrievalObservation } from "./retrieval-telemetry.js";
import { promptDecisionCredential, resolveDecisionCredential } from "./decision-client.js";
import { QmdLaneQueryError, validateLaneQuery } from "./memory-candidates.js";
import { scheduleO200kWarmup } from "./o200k.js";
import { abortedByTimeout } from "./abortable.js";
import { registerExtraction } from "./extraction-runtime.js";
import { registerPeopleLearning, registerPeopleLearningCli } from "./people-learning-runtime.js";
import { nonBlank } from "./guards.js";
import { cancelAllDeepThoughtJobs, createDeepThoughtTool, type DeepThoughtDeps } from "./deep-thought.js";
import { DeepThoughtStore } from "./deep-thought-store.js";
import { resolveStewardCredential } from "./steward-config.js";
import { createStewardRunner, type StewardRunner } from "./steward-runner.js";
import { registerStewardRuntime, type StewardMemoryAccess } from "./steward-runtime.js";
import type { SkillCatalogEntry } from "./manager.js";
import { brightnessRecipeHash } from "./memory-brightness.js";
import { RecallLedgerWriter, type RecallHitRecord, type RecallQueryOutcome } from "./recall-ledger.js";
import type { MemoryReadResult } from "./contracts.js";
import { chatTypeFromSessionKey } from "./session-chat-type.js";
import type { WorkerTracker } from "./worker-threads.js";
import { FallbackSearchTracker } from "./fallback-search.js";
import { classifySyntheticInput } from "./synthetic-input.js";
import { queryUserText } from "./response-text.js";
import { registerEventsTools } from "./events-tools.js";

function managerUnavailable(error?: string) {
  return jsonResult({ status: "unavailable", error: error ?? "memory unavailable" });
}

const ISO_TIMESTAMP_PATTERN = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?(?:Z|[+-]\\d{2}:\\d{2})$";

const searchParameters = Type.Object(
  {
    bm25Query: Type.String({ pattern: "\\S", description: "Distinctive names, identifiers and keywords for BM25 retrieval." }),
    vectorQuery: Type.String({ pattern: "\\S", description: "Natural-language question describing the information needed; also the intent used to judge usefulness." }),
    corpora: Type.Optional(Type.Array(Type.String({ pattern: "\\S" }), {
      minItems: 1, description: 'Configured corpus names; default is all non-skill corpora. Use ["all"] alone for explicit all-corpora recall.',
    })),
    sessionFilter: Type.Optional(
      Type.Object(
        {
          startedFrom: Type.Optional(
            Type.String({
              description: "Inclusive lower bound on session start time, not message or claim dates (ISO 8601).",
              pattern: ISO_TIMESTAMP_PATTERN,
            }),
          ),
          startedTo: Type.Optional(
            Type.String({
              description: "Inclusive upper bound on session start time, not message or claim dates (ISO 8601).",
              pattern: ISO_TIMESTAMP_PATTERN,
            }),
          ),
          provider: Type.Optional(Type.String({ pattern: "\\S" })),
          chatType: Type.Optional(
            Type.Union([Type.Literal("channel"), Type.Literal("group"), Type.Literal("direct")]),
          ),
          accountId: Type.Optional(Type.String({ pattern: "\\S" })),
          conversationId: Type.Optional(Type.String({ pattern: "\\S" })),
        },
        { additionalProperties: false, description: "Restricts session documents only; selected file corpora remain eligible. Not an audience access control." },
      ),
    ),
    maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Maximum hits; defaults to the configured retrieval limit." })),
    minUsefulness: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: "Minimum decision model usefulness probability; default 0.7. Not confidence in factual truth. Not applied to unjudged retrieval fallback." })),
  },
  { additionalProperties: false },
);

const getParameters = Type.Object(
  {
    path: Type.String({ pattern: "\\S" }),
    from: Type.Optional(Type.Integer({ minimum: 1, description: "First source line, 1-based; default 1. Use nextFrom from a truncated read to continue." })),
    cursor: Type.Optional(Type.Object({
      line: Type.Integer({ minimum: 1 }),
      offset: Type.Integer({ minimum: 0 }),
      revision: Type.String({ pattern: "\\S" }),
    }, { additionalProperties: false, description: "Use nextCursor from a truncated read, without from." })),
    lines: Type.Optional(Type.Integer({ minimum: 1, maximum: DEFAULTS.memoryWhisperer.memoryGetMaxLines, description: `Requested lines; default ${DEFAULTS.memoryWhisperer.memoryGetDefaultLines}, also bounded by ${DEFAULTS.memoryWhisperer.memoryGetMaxChars} content characters.` })),
  },
  { additionalProperties: false, not: { required: ["from", "cursor"] } },
);

const syncSessionsParameters = Type.Object(
  {
    force: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const syncStatusParameters = Type.Object({}, { additionalProperties: false });

type RecallLedgerSink = {
  writer: RecallLedgerWriter;
  dbPathForAgent: (agentId: string) => string;
  /** Retrieval recipe label stamped on every exposure this sink records. */
  recipeHash?: string;
};

type ActiveToolContext = NonNullable<ReturnType<typeof getContext>>;
type MemoryManager = NonNullable<Awaited<ReturnType<QmdMemoryRuntime["getMemorySearchManager"]>>["manager"]>;

function toolOrigin(active: ActiveToolContext) {
  const provider = nonBlank(active.requestContext.messageChannel)?.toLowerCase();
  const accountId = nonBlank(active.requestContext.agentAccountId)?.toLowerCase();
  const senderId = nonBlank(active.requesterSenderId);
  const rawChannel = nonBlank(active.requestContext.nativeChannelId);
  const lower = rawChannel?.toLowerCase();
  const threadIdx = lower ? lower.lastIndexOf(":thread:") : -1;
  const topicIdx = lower ? lower.lastIndexOf(":topic:") : -1;
  const splitAt = Math.max(threadIdx, topicIdx);
  const baseChannel = rawChannel && splitAt > 0 ? rawChannel.slice(0, splitAt).toLowerCase() : lower;
  const deliveryThread = active.requestContext.deliveryContext?.threadId;
  const deliveryThreadStr = typeof deliveryThread === "number" ? String(deliveryThread) : nonBlank(deliveryThread);
  const threadId = rawChannel && splitAt > 0
    ? nonBlank(rawChannel.slice(splitAt + (splitAt === threadIdx ? ":thread:".length : ":topic:".length)))
    : deliveryThreadStr;
  const chatType = chatTypeFromSessionKey(active.requestContext.sessionKey);
  return {
    provider,
    accountId,
    senderId,
    channelId: baseChannel && baseChannel !== provider ? baseChannel : undefined,
    threadId,
    chatType,
  };
}

function toolEventScope(active: ActiveToolContext): string {
  return nonBlank(active.runId) ?? nonBlank(active.requestContext.sessionId) ?? nonBlank(active.requestContext.sessionKey) ?? active.agentId;
}

/** Queue one fallback-search row for a manual memory tool call; best-effort, never changes the tool's result. */
function recordFallbackCall(
  fallback: FallbackSearchTracker | undefined,
  active: ActiveToolContext,
  call: Pick<Parameters<FallbackSearchTracker["recordToolCall"]>[0], "tool" | "eventKey" | "createdAtMs" | "query" | "resultCount" | "resultPaths">,
): void {
  if (!fallback) return;
  try {
    // Sender attribution is local-only (person erasure); it never reaches snapshots, the Hub or Prometheus. The host may
    // omit part of it (e.g. `messageChannel` on `memory_get`); the tracker completes missing keys from this run's own turn
    // when they do not conflict, so erasure of the turn's sender also matches this row.
    const { provider, accountId, senderId } = toolOrigin(active);
    fallback.recordToolCall({
      ...call, agentId: active.agentId, runId: nonBlank(active.runId),
      sessionKey: nonBlank(active.requestContext.sessionKey), sessionId: nonBlank(active.requestContext.sessionId),
      provider, accountId, senderId,
    });
  } catch { /* Telemetry must never change a memory tool's output. */ }
}

function toolTraceToHits(traces: readonly RecallCandidateTrace[]): RecallHitRecord[] {
  return traces.map((trace) => ({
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
    disposition: trace.disposition === "passed" ? "returned" : trace.disposition,
    finalRank: trace.finalRank,
  }));
}

/** Request facts filled in as `memory_search` parsing progresses; read when its single ledger row is written. */
type ToolQueryRequest = {
  queries?: { lex: string; vec: string };
  corpora: string[];
  sessionFilterJson?: string;
  minUsefulness?: number;
};

/** Records at most one recall-ledger query row per `memory_search` execution; later calls are no-ops. */
function toolQueryRecorder(
  recallLedger: RecallLedgerSink | undefined,
  active: ActiveToolContext,
  decisionModel: UnblockMemoryConfig["decisionModel"],
  identity: { eventKey: string; createdAtMs: number },
  request: ToolQueryRequest,
) {
  let recorded = false;
  return (
    outcome: RecallQueryOutcome,
    rankingMode: "decision" | "retrieval",
    hits: readonly RecallHitRecord[] = [],
    fallbackReason?: "key_unavailable" | "all_judgments_failed",
    usage: { inputTokens?: number; outputTokens?: number } = {},
  ) => {
    if (!recallLedger || recorded) return;
    recorded = true;
    recallLedger.writer.enqueue(recallLedger.dbPathForAgent(active.agentId), {
      kind: "query",
      record: {
        eventKey: identity.eventKey,
        createdAtMs: identity.createdAtMs,
        agentId: active.agentId,
        source: "tool",
        sessionId: active.requestContext.sessionId,
        sessionKey: active.requestContext.sessionKey,
        runId: active.runId,
        ...toolOrigin(active),
        lexQuery: request.queries?.lex,
        vecQuery: request.queries?.vec,
        queryFallback: false,
        corpora: request.corpora,
        sessionFilterJson: request.sessionFilterJson,
        rankingMode,
        fallbackReason,
        decisionModel: decisionModel.model,
        minUsefulness: request.minUsefulness ?? 0.7,
        outcome,
        ...usage,
        ...(recallLedger.recipeHash ? { recipeHash: recallLedger.recipeHash } : {}),
        hits,
      },
    });
  };
}

/**
 * Compact only the public tool response; internal ranking and consumers keep
 * full-precision scores and the host's source/citation compatibility fields.
 */
function formatSearchResponse(search: Awaited<ReturnType<typeof searchMemory>>) {
  const retrieval = search.rankingMode === "retrieval";
  const payload = {
    rankingMode: search.rankingMode,
    scoreMeaning: retrieval ? "retrieval_rank" : "usefulness_probability",
    minUsefulnessApplied: !retrieval,
    ...(search.fallbackReason ? { fallbackReason: search.fallbackReason,
      warning: "decision model usefulness ranking unavailable; returning unjudged retrieval-ranked leads. Scores are retrieval ranks, not usefulness probabilities; minUsefulness was not applied. Verify evidence with memory_get." }
      : search.requestsFailed ? { warning: `${search.requestsFailed} candidate usefulness judgments failed; results are partial` } : {}),
    results: search.results.map(({ source: _source, citation: _citation, vectorScore: _vectorScore,
      textScore: _textScore, locator: _locator, session, sessionMessages, ...result }) => ({
      ...result,
      snippet: result.corpus === "sessions" ? sessionMessages ?? [{ body: result.snippet, partial: true }] : result.snippet,
      // Retrieval fallback keeps raw retrieval scores; decision ranking rounds usefulness probabilities.
      score: retrieval ? result.score : Number(result.score.toFixed(2)),
      ...(session ? { session: { ...session, startedAt: new Date(session.startedAt).toISOString() } } : {}),
    })),
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
  };
}

function createSearchTool(
  runtime: QmdMemoryRuntime,
  ctx: OpenClawPluginToolContext,
  decisionModel: UnblockMemoryConfig["decisionModel"],
  retrieval: UnblockMemoryConfig["retrieval"],
  diagnostics: WhispererDiagnostics,
  recallLedger?: RecallLedgerSink,
  fallback?: FallbackSearchTracker,
) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_search",
    label: "Memory Search",
    description:
      "Search this agent's memory corpora with BM25 and vector queries. The configured decision endpoint (Codex LB by default) receives the semantic query and candidate passages to rank usefulness. If judging is unavailable, returns unjudged retrieval leads without applying minUsefulness. Supply keywords in bm25Query and the information needed in vectorQuery. Skills are excluded. Inspect source context with memory_get. Empty results or errors do not prove absence of a fact.",
    parameters: searchParameters,
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal) {
      const started = performance.now();
      const createdAtMs = Date.now();
      const measurement: RetrievalObservation = { outcome: "failed", elapsedMs: 0 };
      const eventKey = `tool:${toolEventScope(active)}:${nonBlank(toolCallId) ?? randomUUID()}`;
      const request: ToolQueryRequest = { corpora: runtime.searchableCorpora() };
      const enqueueToolQuery = toolQueryRecorder(recallLedger, active, decisionModel, { eventKey, createdAtMs }, request);
      let fallbackQuery: string | undefined;
      let resultPaths: string[] = [];
      try {
        signal?.throwIfAborted();
        const {
          bm25Query,
          vectorQuery,
          corpora,
          sessionFilter,
          maxResults: requestedResults,
          minUsefulness,
        } = Value.Parse(searchParameters, params);
        const maxResults = Math.min(requestedResults ?? retrieval.defaultResults, retrieval.maxResults || Infinity);
        const queries = { lex: bm25Query.trim(), vec: vectorQuery.trim() };
        const normalizedCorpora = corpora?.map((corpus) => corpus.trim());
        request.corpora = normalizedCorpora?.length && !normalizedCorpora.includes("all")
          ? normalizedCorpora
          : runtime.searchableCorpora();
        request.sessionFilterJson = sessionFilter ? JSON.stringify(sessionFilter) : undefined;
        request.minUsefulness = minUsefulness;
        // Reject oversized explicit inputs before credential resolution, query capture, or any service call.
        validateLaneQuery(queries.lex, "lex");
        validateLaneQuery(queries.vec, "vec");
        prepareQueryConversation([], queries.lex);
        const { conversation } = prepareQueryConversation([], queries.vec);
        // Only an admitted query is kept (redacted, bounded) in the local fallback preview; a rejected one never is.
        fallbackQuery = `${queries.vec} [bm25: ${queries.lex}]`;
        request.queries = queries;
        let apiKey: string | undefined;
        try { apiKey = await resolveDecisionCredential(decisionModel); }
        catch { /* Explicit search can still return local evidence; never expose credential errors. */ }
        signal?.throwIfAborted();
        const { manager, error } = await runtime.getMemorySearchManager(active);
        measurement.setupMs = performance.now() - started;
        if (!manager) {
          enqueueToolQuery("unavailable", "decision");
          return jsonResult({ results: [], error: error ?? "memory unavailable" });
        }
        let traces: RecallCandidateTrace[] = [];
        const search = await searchMemory(manager, queries, {
          corpora: normalizedCorpora,
          sessionFilter,
          maxResults,
          minUsefulness,
          apiKey, endpoint: decisionModel.endpoint, model: decisionModel.model, timeoutMs: decisionModel.timeoutMs,
          conversation: selectJudgeConversation(conversation), allowRetrievalFallback: true,
          signal, timings: measurement,
          requestContext: active.requestContext,
          onCandidates: ({ retrievalMs, candidates, eligible }) => {
            Object.assign(measurement, { retrievalMs, candidates, eligible });
          },
          ...(recallLedger ? { onTrace: (recorded: RecallCandidateTrace[]) => { traces = recorded; } } : {}),
        });
        measurement.requestsSucceeded = search.requestsSucceeded;
        measurement.requestsFailed = search.requestsFailed;
        measurement.fallbackKeyUnavailable = Number(search.fallbackReason === "key_unavailable");
        measurement.fallbackAllJudgmentsFailed = Number(search.fallbackReason === "all_judgments_failed");
        measurement.results = search.results.length;
        resultPaths = search.results.map(hit => hit.path);
        measurement.contextChars = search.results.reduce((sum, hit) => sum + hit.snippet.length, 0);
        measurement.outcome = search.rankingMode === "retrieval" ? "degraded" : search.requestsFailed ? "partial" : search.results.length ? "ok" : "empty";
        if (recallLedger && !signal?.aborted) {
          const ledgerOutcome: RecallQueryOutcome = measurement.outcome === "ok"
            ? "tool_ok"
            : measurement.outcome === "empty" && search.eligible > 0 && search.rankingMode === "decision"
            ? "rejected"
            : measurement.outcome;
          enqueueToolQuery(ledgerOutcome, search.rankingMode, toolTraceToHits(traces),
            search.fallbackReason === "input_too_large" ? undefined : search.fallbackReason,
            { ...(search.inputTokens !== undefined ? { inputTokens: search.inputTokens } : {}),
              ...(search.outputTokens !== undefined ? { outputTokens: search.outputTokens } : {}) });
        }
        return formatSearchResponse(search);
      } catch (error) {
        if (error instanceof QueryInputBudgetError || error instanceof QmdLaneQueryError) {
          measurement.outcome = "skipped";
          enqueueToolQuery("skipped", "decision");
        } else if (signal?.aborted) {
          enqueueToolQuery(abortedByTimeout(signal) ? "timed_out" : "cancelled", "decision");
        } else {
          enqueueToolQuery("failed", "decision");
        }
        throw error;
      } finally {
        measurement.elapsedMs = performance.now() - started;
        measurement.setupMs ??= measurement.elapsedMs;
        // Residual overhead for manual search; whisperer tracks stage timings separately without a whole-run residual.
        measurement.otherMs = Math.max(0, measurement.elapsedMs - measurement.setupMs -
          (measurement.retrievalMs ?? 0) - (measurement.candidatePrepMs ?? 0) - (measurement.judgeMs ?? 0));
        if (signal?.aborted) measurement.outcome = abortedByTimeout(signal) ? "timed_out" : "cancelled";
        diagnostics.measureSearch(active.agentId, measurement);
        recordFallbackCall(fallback, active, { tool: "memory_search", eventKey, createdAtMs, query: fallbackQuery,
          resultCount: resultPaths.length, resultPaths });
      }
    },
  };
}

function createGetTool(
  runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext, recallLedger?: RecallLedgerSink, fallback?: FallbackSearchTracker,
) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_get",
    label: "Memory Get",
    description: `Read an exact indexed qmd:// source path. Defaults to ${DEFAULTS.memoryWhisperer.memoryGetDefaultLines} lines and at most ${DEFAULTS.memoryWhisperer.memoryGetMaxChars} content characters. Continue with nextFrom as from or nextCursor as cursor. On stale_cursor, restart the read.`,
    parameters: getParameters,
    async execute(toolCallId: string, params: unknown) {
      const readAtMs = Date.now();
      const { path: untrimmedPath, from, lines, cursor } = Value.Parse(getParameters, params);
      const path = untrimmedPath.trim();
      const startLine = cursor?.line ?? from;
      const eventKey = `get:${toolEventScope(active)}:${nonBlank(toolCallId) ?? randomUUID()}`;
      const recordRead = (result?: MemoryReadResult) => {
        const found = result?.status === "ok" ? [result.path || path] : [];
        recordFallbackCall(fallback, active, { tool: "memory_get", eventKey, createdAtMs: readAtMs, query: path,
          resultCount: found.length, resultPaths: found });
        recallLedger?.writer.enqueue(recallLedger.dbPathForAgent(active.agentId), {
          kind: "read",
          record: {
            eventKey,
            readAtMs,
            agentId: active.agentId,
            sessionId: active.requestContext.sessionId,
            runId: active.runId,
            sourcePath: result?.path || path,
            startLine: result?.status === "ok" ? (result.from ?? startLine) : startLine,
            lineCount: result?.status === "ok" ? (result.lines ?? lines) : lines,
            status: !result || result.status === "stale_cursor" ? "unavailable" : result.status,
          },
        });
      };
      const { manager, error } = await runtime.getMemorySearchManager(active);
      if (!manager) {
        recordRead();
        return managerUnavailable(error);
      }
      try {
        const result = await manager.readFile({
          relPath: path,
          from,
          lines,
          ...(cursor ? { cursor } : {}),
          requestContext: active.requestContext,
        });
        recordRead(result);
        return jsonResult(result);
      } catch (readError) {
        recordRead();
        throw readError;
      }
    },
  };
}

function createSyncSessionsTool(runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_sync_sessions",
    label: "Sync Memory Sessions",
    description:
      "Start projecting and indexing this agent's configured OpenClaw session transcripts. Use memory_sync_status to check completion.",
    parameters: syncSessionsParameters,
    async execute(_toolCallId: string, params: unknown) {
      const { force } = Value.Parse(syncSessionsParameters, params);
      return jsonResult(await runtime.startSessionSync(active, force));
    },
  };
}

function createSyncStatusTool(runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_sync_status",
    label: "Memory Session Sync Status",
    description: "Check the current or latest session transcript sync.",
    parameters: syncStatusParameters,
    async execute(_toolCallId: string, params: unknown) {
      Value.Parse(syncStatusParameters, params);
      return jsonResult(await runtime.sessionSyncStatus(active.agentId));
    },
  };
}

/** A tool that parses its parameters, then runs against this agent's memory manager (unavailable if none opens). */
type ManagerToolDescriptor<Parameters extends TSchema> = {
  name: string;
  label: string;
  description: string;
  parameters: Parameters;
  run: (manager: MemoryManager, params: Static<Parameters>, signal?: AbortSignal) => Promise<ReturnType<typeof jsonResult>>;
};

function managerTool<Parameters extends TSchema>(descriptor: ManagerToolDescriptor<Parameters>) {
  return descriptor;
}

function registerManagerTool<Parameters extends TSchema>(
  api: OpenClawPluginApi,
  runtime: QmdMemoryRuntime,
  descriptor: ManagerToolDescriptor<Parameters>,
) {
  const { name, label, description, parameters, run } = descriptor;
  api.registerTool((ctx) => {
    const active = getContext(ctx);
    if (!active) return null;
    return {
      name,
      label,
      description,
      parameters,
      async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
        const options = Value.Parse(parameters, params);
        const { manager, error } = await runtime.getMemorySearchManager(active);
        if (!manager) return managerUnavailable(error);
        return run(manager, options, signal);
      },
    };
  }, { names: [name] });
}

const reclusterParameters = Type.Object(
  {
    space: Type.Optional(
      Type.Object(
        {
          method: Type.Optional(Type.Union([Type.Literal("umap"), Type.Literal("none")])),
          nComponents: Type.Optional(Type.Integer({ minimum: 2, maximum: 100 })),
          nNeighbors: Type.Optional(Type.Integer({ minimum: 2, maximum: 200 })),
          minDist: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
        },
        { additionalProperties: false },
      ),
    ),
    hdbscan: Type.Optional(
      Type.Object(
        {
          minClusterSize: Type.Optional(Type.Integer({ minimum: 2, maximum: 100_000 })),
          minSamples: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
          clusterSelectionMethod: Type.Optional(
            Type.Union([Type.Literal("eom"), Type.Literal("leaf")]),
          ),
          clusterSelectionEpsilon: Type.Optional(Type.Number({ minimum: 0 })),
          allowSingleCluster: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    seed: Type.Optional(Type.Integer({ minimum: 0, maximum: 4_294_967_295 })),
  },
  { additionalProperties: false },
);

const reclusterTool = managerTool({
  name: "memory_recluster",
  label: "Recluster Memory",
  description:
    "Rebuild memory clusters from existing QMD vectors. Call only when memory_list_clusters reports missing or stale analysis.",
  parameters: reclusterParameters,
  async run(manager, options, signal) {
    try {
      return jsonResult(await manager.recluster(options, signal));
    } catch (analysisError) {
      return jsonResult({
        status: "unavailable",
        error: analysisError instanceof Error ? analysisError.message : String(analysisError),
      });
    }
  },
});

// Page sizes are bounded by the store (`page.hasMore` / `page.nextOffset` report the rest), not by the schema.
const listClustersParameters = Type.Object(
  {
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
  { additionalProperties: false },
);

const listClustersTool = managerTool({
  name: "memory_list_clusters",
  label: "List Memory Clusters",
  description:
    "List current memory clusters and freshness. Call this before memory_recluster or memory_fetch_cluster. " +
    "Pass offset = page.nextOffset to read the next page.",
  parameters: listClustersParameters,
  async run(manager, { limit, offset }) {
    return jsonResult(await manager.listClusters(limit, offset));
  },
});

const fetchClusterParameters = Type.Object(
  {
    clusterId: Type.String({ pattern: "^[0-9a-f]{10}$" }),
    topK: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    sort: Type.Optional(
      Type.Union([
        Type.Literal("representative"),
        Type.Literal("score_desc"),
        Type.Literal("score_asc"),
        Type.Literal("date_desc"),
        Type.Literal("date_asc"),
      ]),
    ),
  },
  { additionalProperties: false },
);

const fetchClusterTool = managerTool({
  name: "memory_fetch_cluster",
  label: "Fetch Memory Cluster",
  description:
    "Fetch a sorted page of QMD chunks for a clusterId returned by memory_list_clusters.",
  parameters: fetchClusterParameters,
  async run(manager, { clusterId, topK, offset, sort }) {
    return jsonResult(await manager.fetchCluster({ clusterId, topK, offset, sort }));
  },
});

const maintenanceStatus = Type.Union([
  Type.Literal("pending"),
  Type.Literal("resolved"),
  Type.Literal("deferred"),
  Type.Literal("irrelevant"),
]);

const auditQualityParameters = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  after: Type.Optional(Type.Object({
    documentId: Type.Integer({ minimum: 1 }), seq: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

function createAuditQualityTool(runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext, config: UnblockMemoryConfig) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_audit_quality", label: "Audit Memory Quality",
    description: "Audit a bounded page of approved indexed chunks using decision model. Records review indicators in the maintenance inbox; never edits, deletes or suppresses source data. Continue with the returned next cursor; restart without after for a cached rescan.",
    parameters: auditQualityParameters,
    async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
      const options = Value.Parse(auditQualityParameters, params);
      if (!config.qualityAudit.enabled || !config.decisionModel.enabled) return jsonResult({ status: "disabled" });
      try {
        const context = await reviewRequestContext(runtime, active, config.decisionModel, signal);
        if (context.status !== "ready") return jsonResult(context);
        return jsonResult(await context.manager.auditQuality({
          ...options, corpora: config.qualityAudit.corpora, minNoise: config.qualityAudit.minNoise,
          apiKey: context.apiKey, endpoint: context.endpoint, model: context.model, timeoutMs: context.timeoutMs, signal: context.signal,
        }));
      } catch {
        return jsonResult({ status: "unavailable", reason: "Quality audit failed or was cancelled; retry the same page" });
      }
    },
  };
}

/** Matches the curation inbox's own default page. */
const DEFAULT_MAINTENANCE_PAGE = 5;
const listMaintenanceParameters = Type.Object(
  {
    status: Type.Optional(maintenanceStatus),
    /** `0` = every matching task. */
    limit: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
  { additionalProperties: false },
);

const listMaintenanceTool = managerTool({
  name: "memory_list_maintenance_tasks",
  label: "List Memory Maintenance Tasks",
  description:
    "List a bounded curation inbox of chronology, duplicate and quality-review indicators. Skip `offset` tasks to page; `limit: 0` lists all.",
  parameters: listMaintenanceParameters,
  async run(manager, { status, limit = DEFAULT_MAINTENANCE_PAGE, offset = 0 }) {
    // The curation inbox pages natively in SQL (`LIMIT`/`OFFSET`); `limit: 0` is unlimited.
    const tasks = await manager.listMaintenanceTasks({ ...(status ? { status } : {}), limit, offset });
    return jsonResult({ status: "ok", tasks });
  },
});

const isoTimestamp = Type.String({ pattern: ISO_TIMESTAMP_PATTERN });

const updateMaintenanceParameters = Type.Object(
  {
    taskId: Type.String({ pattern: "\\S" }),
    action: Type.Union([
      Type.Literal("resolve"),
      Type.Literal("defer"),
      Type.Literal("irrelevant"),
    ]),
    note: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    annotation: Type.Optional(
      Type.Object(
        {
          scope: Type.Optional(Type.Union([Type.Literal("chunk"), Type.Literal("document")])),
          eventTime: isoTimestamp,
          basis: Type.Union([
            Type.Literal("path"),
            Type.Literal("frontmatter"),
            Type.Literal("session"),
            Type.Literal("agent_verified"),
          ]),
          evidence: Type.String({ minLength: 1, maxLength: 500 }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const updateMaintenanceTool = managerTool({
  name: "memory_update_maintenance_task",
  label: "Update Memory Maintenance Task",
  description:
    "Resolve completed work, defer outstanding work, or dismiss an irrelevant memory-maintenance proposal. This tool never edits source Markdown.",
  parameters: updateMaintenanceParameters,
  async run(manager, { taskId, action, note, annotation }) {
    const updated = manager.updateMaintenanceTask({
      id: taskId,
      status: action === "resolve" ? "resolved" : action === "defer" ? "deferred" : "irrelevant",
      note,
      ...(annotation
        ? { annotation: { ...annotation, scope: annotation.scope ?? "chunk" } }
        : {}),
    });
    return jsonResult(updated ? { status: "ok", task: updated } : { status: "not_found" });
  },
});

function formatDateInTimezone(timestamp: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function parseByteSize(value: unknown): number | undefined {
  if (typeof value === "number") {
    const bytes = Math.floor(value);
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
  }
  if (typeof value !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)(b|k|kb|m|mb|g|gb|t|tb)?$/i.exec(value.trim());
  if (!match) return undefined;
  const unit = (match[2] ?? "b").toLowerCase();
  const powers: Record<string, number> = {
    b: 0,
    k: 1,
    kb: 1,
    m: 2,
    mb: 2,
    g: 3,
    gb: 3,
    t: 4,
    tb: 4,
  };
  const bytes = Math.round(Number(match[1]) * 1024 ** powers[unit]!);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

export function resolveFlushPlan(params: { cfg?: OpenClawConfig; nowMs?: number } = {}) {
  const configured = params.cfg?.agents?.defaults?.compaction?.memoryFlush;
  if (configured?.enabled === false) return null;
  // 2026.11.5+ owns model selection; preserve explicit overrides on older hosts.
  const legacyModel = configured && "model" in configured && typeof configured.model === "string"
    ? configured.model.trim() : "";

  const nowMs = params.nowMs ?? Date.now();
  const date = formatDateInTimezone(nowMs, resolveTimezone(params.cfg?.agents?.defaults?.userTimezone?.trim()));
  const target = `memory/${date}.md`;
  return {
    softThresholdTokens: nonNegativeInteger(configured?.softThresholdTokens, 4000),
    forceFlushTranscriptBytes:
      parseByteSize(configured?.forceFlushTranscriptBytes) ?? 2 * 1024 * 1024,
    reserveTokensFloor: DEFAULTS.sqlite.flushReserveTokensFloor,
    ...(legacyModel ? { model: legacyModel } : {}),
    prompt: `Pre-compaction memory flush. Store durable memories only in ${target}. If it exists, append; never overwrite it or bootstrap files. Do not create timestamped variants. If nothing is durable, reply NO_REPLY.`,
    systemPrompt: `Capture durable memories in ${target}; append only and do not overwrite bootstrap files. Usually NO_REPLY is correct.`,
    relativePath: target,
  };
}

/**
 * One shared, stateless Steward runner. Credentials resolve per call (steward overrides, else the same-origin
 * decision key). Structured `complete` goes direct to `steward.endpoint`: the host LLM runtime denies plugin
 * model overrides by default (`LLM_COMPLETION_NOT_AUTHORIZED`) and would ignore the steward endpoint and key.
 */
function stewardRunnerFactory(config: UnblockMemoryConfig): () => StewardRunner {
  let runner: StewardRunner | undefined;
  return () => {
    runner ??= createStewardRunner({
      config: config.steward,
      resolveApiKey: () => resolveStewardCredential(config.steward, config.decisionModel),
    });
    return runner;
  };
}

export function registerUnblockMemory(api: OpenClawPluginApi): void {
  const config = resolveConfig(api.pluginConfig);
  registerPeopleLearningCli(api, config);
  // Scheduled audits hand their transcript threads to the runtime, so its shutdown drains them.
  let responseTranscriptWorkers: WorkerTracker | undefined;
  registerResponseAudit(api, config, () => responseTranscriptWorkers);
  registerInsideOut(api, config);
  const stewardRunner = stewardRunnerFactory(config);
  // Set once the QMD runtime exists (never in `cli-metadata` mode); the Crystals/Overnight passes read it lazily.
  let stewardMemory: StewardMemoryAccess | undefined;
  // Registers `memory-steward` CLI always; background loops only when the steward and at least one pass are enabled.
  registerStewardRuntime(api, {
    config: config.steward,
    pluginConfig: config,
    createRunner: () => config.steward.enabled ? stewardRunner() : undefined,
    memory: () => stewardMemory,
    shutdownGraceMs: config.steward.shutdownGraceMs,
  });
  if (api.registrationMode === "cli-metadata") { registerExtraction(api, config); return; }
  let cancelTokenizerWarmup = () => {};
  api.on("gateway_start", () => {
    cancelTokenizerWarmup();
    cancelTokenizerWarmup = scheduleO200kWarmup();
  });
  api.on("gateway_stop", () => cancelTokenizerWarmup());
  // These consumers compare against a numeric cap; normalize the public zero sentinel at registration.
  const extraction = config.extraction.maxBatches === 0 ? { ...config.extraction, maxBatches: Infinity } : config.extraction;
  const runtime = new QmdMemoryRuntime(config.corpora.map(corpus => corpus.kind === "sessions" && corpus.maxExpandedTokens === 0
    ? { ...corpus, maxExpandedTokens: Infinity } : corpus), {
    analysisExecutable: config.analysis.executable,
    keepEmbeddingModelWarm: config.keepEmbeddingModelWarm,
    extraction,
    fleetCommons: config.fleetCommons,
    syntheticInput: config.syntheticInput,
    recallLedgerEnabled: config.recallLedger.enabled,
    candidatesPerLane: config.retrieval.candidatesPerLane,
  });
  responseTranscriptWorkers = runtime.responseTranscriptWorkers;
  registerExtraction(api, { ...config, extraction }, runtime);
  const capability = {
    deterministicRecallToolName: "memory_search",
    supportsPrivateTranscriptRecall: false,
    promptBuilder: ({ availableTools }: { availableTools: Set<string> }) =>
      availableTools.has("memory_search")
        ? [
            "Use memory_search for relevant past facts, then memory_get to verify source context, attribution and dates. Follow read continuation when present. Empty search is not proof of absence; historical memory is not current authorization.",
          ]
        : [],
    flushPlanResolver: resolveFlushPlan,
    runtime,
  };
  api.registerMemoryCapability(capability);
  if (config.corpora.some((corpus) => corpus.kind === "sessions" && corpus.syncIntervalMinutes > 0)) {
    api.on("gateway_start", () => runtime.startSessionSyncSchedule(api.config, (error) => {
      api.logger.warn(`unblock-memory scheduled session sync could not start: ${String(error)}`);
    }));
  }
  if (config.fleetCommons.enabled) {
    // Each tick pulls the sanitized fleet feed into every open agent's cache and projected `unblock-fleet` collection.
    api.on("gateway_start", (_event, ctx) => runtime.startFleetCommonsSchedule((error) => {
      api.logger.warn(`unblock-memory fleet commons sync failed: ${String(error)}`);
    }, {
      onRejected: (message) => api.logger.warn(message),
      ...(ctx?.abortSignal ? { signal: ctx.abortSignal } : {}),
    }));
  }
  let peopleWhisperer: ReturnType<typeof registerPeopleHooks>;
  const peopleStores = new PeopleStores(peopleStoreOptions(config.people));
  // Always reconcile so disabling PeopleSQL or promoting Steward publishing disables previously owned jobs.
  registerPeopleLearning(api, config, peopleStores, {
    stewardOwnsPublishing: (resolved) =>
      resolved.steward.enabled && resolved.steward.peopleShadow.enabled && resolved.steward.peopleShadow.mode === "publish",
  });
  if (config.people.enabled) {
    peopleWhisperer = registerPeopleHooks(api, peopleStores, config.people);
    registerPeopleTools(api, peopleStores, config, runtime);
    registerPeoplePrimerTool(api, runtime, peopleStores, config);
    api.on("gateway_stop", () => peopleStores.closeAll());
  }
  const diagnostics = WhispererDiagnostics.shared();
  const recallLedger: RecallLedgerSink | undefined = config.recallLedger.enabled
    ? {
        writer: new RecallLedgerWriter({
          retentionDays: config.recallLedger.retentionDays,
          ...(config.recallLedger.maxQueueSize !== undefined ? { maxQueueSize: config.recallLedger.maxQueueSize } : {}),
          ...(config.recallLedger.shutdownTimeoutMs !== undefined ? { shutdownTimeoutMs: config.recallLedger.shutdownTimeoutMs } : {}),
          onError: (error) => api.logger.warn(`unblock-memory recall_ledger write failed: ${String(error)}`),
          onDrop: () => api.logger.warn("unblock-memory recall_ledger queue full; dropped event"),
        }),
        dbPathForAgent: (agentId) => runtime.memoryDatabasePath(agentId),
      }
    : undefined;
  if (recallLedger) {
    api.on("gateway_stop", () => recallLedger.writer.close());
  }
  // The manifest sets no default for `enabled`, so true here was written by the operator.
  const skillSettings = (api.pluginConfig as { skillWhisperer?: { enabled?: unknown } } | undefined)?.skillWhisperer;
  if (skillSettings?.enabled === true && !config.skillWhisperer.enabled) {
    api.logger.warn('unblock-memory skillWhisperer.enabled is true but no corpus has kind "skills"; Skill Whisperer is inactive');
  }
  const memoryDatabasePath = (agentId: string) => runtime.memoryDatabasePath(agentId);
  const collectionGenerations = async (cfg: OpenClawConfig, agentId: string, corpora: readonly string[]) => {
    const { manager, error } = await runtime.getMemorySearchManager({ cfg, agentId });
    if (!manager) throw new Error(error ?? "memory manager unavailable");
    return manager.getCollectionGenerations(corpora);
  };
  const whisperer = config.memoryWhisperer;
  // Mirror the host's effective prompt-hook timeout when a whisperer has no separate timeout.
  const hooks = api.config?.plugins?.entries?.["unblock-memory"]?.hooks;
  const hostDeadlineMs = hooks?.timeouts?.before_prompt_build || hooks?.timeoutMs || 15_000;
  const whispererDeadlineMs = Math.min(hostDeadlineMs, 2_147_483_647);
  const brightness = whisperer.brightness && whisperer.brightness.recipe !== "off" ? whisperer.brightness : undefined;
  // Fallback-search telemetry joins each turn's Memory Whisperer outcome to later manual memory tool calls. The recipe is
  // the whisperer's own label (brightness:<recipe> or an operator label) only when Memory Whisperer can run at all.
  const fallbackSearch = recallLedger ? new FallbackSearchTracker({
    writer: recallLedger.writer, dbPathForAgent: memoryDatabasePath,
    recipeHash: whisperer.enabled && config.decisionModel.enabled ? whisperer.recipeHash || "default" : "default",
    previewMaxChars: config.recallLedger.fallbackPreviewMaxChars ?? DEFAULTS.recallLedger.defaultFallbackPreviewMaxChars,
    ttlMs: config.recallLedger.turnContextTtlMs ?? DEFAULTS.recallLedger.defaultTurnContextTtlMs,
    maxEntries: config.recallLedger.maxTurnContexts ?? DEFAULTS.recallLedger.defaultMaxTurnContexts,
  }) : undefined;
  // The turn's Memory Whisperer outcome is the one carried by exactly the memory contribution this prompt delivered.
  const observeTurn: WhispererTurnObserver | undefined = fallbackSearch && ((event, context, _surface, delivered) => {
    const raw = event.currentUserMessage ?? event.prompt;
    const input = classifySyntheticInput({
      text: queryUserText(raw) ?? raw, inputProvenance: context.inputProvenance, display: (event as Record<string, unknown>).display,
    }, config.syntheticInput);
    // Host-supplied sender only (never prompt claims); local-only attribution for person erasure.
    const { provider, accountId, senderId } = trustedWhispererOrigin(context as Record<string, unknown>);
    fallbackSearch.observeTurn({
      agentId: context.agentId ?? "", runId: nonBlank(context.runId), sessionKey: nonBlank(context.sessionKey),
      sessionId: nonBlank(context.sessionId), trigger: context.trigger, inputFamily: input.family, provider, accountId, senderId,
      whisperer: delivered.memory,
    });
  });
  registerWhispererPrompt(api, {
    memory: registerMemoryWhisperer(api, runtime, {
      ...whisperer, maxHints: whisperer.maxHints || Infinity, timeoutMs: whisperer.timeoutMs || whispererDeadlineMs,
    }, config.decisionModel, diagnostics, recallLedger, {
      syntheticInput: config.syntheticInput,
      ...(whisperer.derivedObservations ? {
        derivedObservations: {
          dbPathForAgent: memoryDatabasePath,
          maxHints: whisperer.derivedMaxHints,
          maxPayloadChars: whisperer.maxInjectedChars,
          minTokenOverlap: whisperer.derivedMinTokenOverlap,
          minSharedTokens: whisperer.derivedMinSharedTokens,
          // Same per-agent index snapshot deep_thought stamps on a synthesis; any advance retires the whisper.
          getCollectionGenerations: (agentId, corpora) => runtime.committedCollectionGenerations({ cfg: api.config, agentId }, corpora),
        },
      } : {}),
      ...(whisperer.crystalsEnabled ? {
        // Read-only, zero-model lookup of active crystals; hit counts feed STM→LTM promotion.
        crystals: {
          dbPathForAgent: memoryDatabasePath,
          maxHints: whisperer.crystalMaxHints,
          maxPayloadChars: whisperer.maxInjectedChars,
          minTokenOverlap: whisperer.crystalMinTokenOverlap,
          minSharedTokens: whisperer.crystalMinSharedTokens,
          ltmRankBoost: whisperer.crystalLtmRankBoost,
        },
      } : {}),
      ...(brightness ? { brightness: { ...brightness, dbPathForAgent: memoryDatabasePath,
        baselineMinInteractions: config.insideOut.baselineMinInteractions } } : {}),
      ...(whisperer.recipeHash ? { recipeHash: whisperer.recipeHash } : {}),
    }),
    skill: registerSkillWhisperer(api, runtime, config.skillWhisperer, config.decisionModel, diagnostics, recallLedger && {
      writer: recallLedger.writer, dbPathForAgent: memoryDatabasePath,
      ...(config.skillWhisperer.recipeHash ? { recipeHash: config.skillWhisperer.recipeHash } : {}),
    }),
    people: peopleWhisperer,
    myTurn: registerMyTurn(api, config.myTurn, config.decisionModel, diagnostics),
    // A disabled whisperer must not register the conversation-access prompt hook at all.
    expectations: config.expectationsWhisperer.enabled
      ? createExpectationsWhisperer(api, memoryDatabasePath, config.expectationsWhisperer) : undefined,
    safety: registerSafetyWhisperer(api, config.safetyWhisperer.timeoutMs === 0 ? {
      ...config, safetyWhisperer: { ...config.safetyWhisperer, timeoutMs: whispererDeadlineMs },
    } : config, diagnostics),
  }, config.whispererTriggers, observeTurn,
  // Every in-flight build pins its run so a late overlapping build stays ignored past turnContextTtlMs; the last release
  // sweeps the expired observed-run marker.
  fallbackSearch && (context => fallbackSearch.beginTurn(context.agentId, nonBlank(context.runId))),
  () => promptDecisionCredential(config.decisionModel));
  api.on("gateway_stop", () => runtime.close());
  // memory_search never applies Brightness, so it never carries a label derived from the whisperer's brightness recipe.
  const searchRecipeHash = brightness && whisperer.recipeHash === brightnessRecipeHash(brightness.recipe)
    ? undefined : whisperer.recipeHash;
  const searchLedger = recallLedger && searchRecipeHash ? { ...recallLedger, recipeHash: searchRecipeHash } : recallLedger;
  api.registerTool((ctx) => createSearchTool(runtime, ctx, config.decisionModel, config.retrieval, diagnostics, searchLedger,
    fallbackSearch), { names: ["memory_search"] });
  api.registerTool((ctx) => createGetTool(runtime, ctx, recallLedger, fallbackSearch), { names: ["memory_get"] });
  registerEventsTools(api, config.eventsTools);
  api.registerTool((ctx) => createSyncSessionsTool(runtime, ctx), {
    names: ["memory_sync_sessions"],
  });
  api.registerTool((ctx) => createSyncStatusTool(runtime, ctx), { names: ["memory_sync_status"] });
  registerManagerTool(api, runtime, reclusterTool);
  registerManagerTool(api, runtime, listClustersTool);
  registerManagerTool(api, runtime, fetchClusterTool);
  api.registerTool((ctx) => createAuditQualityTool(runtime, ctx, config), { names: ["memory_audit_quality"] });
  registerManagerTool(api, runtime, listMaintenanceTool);
  registerManagerTool(api, runtime, updateMaintenanceTool);
  registerReviewTools(api, runtime, config, diagnostics);
  stewardMemory = {
    getMemorySearchManager: params => runtime.getMemorySearchManager(params),
    analysisExecutable: Boolean(config.analysis.executable),
    release: agentId => runtime.closeMemorySearchManager({ agentId }),
    // Canonical paths only (what skill_open_events / memory_outcomes record), first entry per canonical file.
    skillCatalog: async params => {
      const canonical = new Map<string, SkillCatalogEntry>();
      for (const entry of await runtime.listSkills(params)) {
        const path = runtime.resolveSkillPath(params, entry.path);
        if (path && !canonical.has(path)) canonical.set(path, { ...entry, path });
      }
      return [...canonical.values()];
    },
  };
  if (config.steward.enabled && config.steward.deepThought.enabled) {
    const deepThought: DeepThoughtDeps = {
      runtime,
      runner: stewardRunner(),
      config: config.steward.deepThought,
      decisionModel: config.decisionModel,
      ...(config.people.enabled ? { people: { enabled: true, stores: peopleStores } } : {}),
    };
    // One lazily opened durable store per agent memory database (jobs survive restarts; verified answers are cached).
    const deepThoughtStores = new Map<string, DeepThoughtStore>();
    const deepThoughtStoreWarnings = new Set<string>();
    const deepThoughtStore = (agentId: string): DeepThoughtStore | undefined => {
      let store = deepThoughtStores.get(agentId);
      if (store) return store;
      try {
        store = new DeepThoughtStore(runtime.memoryDatabasePath(agentId));
      } catch (error) {
        // Durability is optional: fall back to in-process jobs and no cache rather than failing the tool.
        if (!deepThoughtStoreWarnings.has(agentId)) {
          deepThoughtStoreWarnings.add(agentId);
          api.logger.warn(`unblock-memory deep_thought store unavailable for ${agentId}: ${String(error)}`);
        }
        return undefined;
      }
      deepThoughtStores.set(agentId, store);
      return store;
    };
    // Per-agent deps over the supplied config: durable store when it opens, plus that agent's index generations.
    const deepThoughtFor = (agentId: string, cfg: OpenClawConfig): DeepThoughtDeps => {
      const store = deepThoughtStore(agentId);
      return {
        ...deepThought,
        ...(store ? { store } : {}),
        // Generations are per agent index; any indexed change behind the searched corpora invalidates a cached answer.
        getCollectionGenerations: (corpora) => collectionGenerations(cfg, agentId, corpora),
        // audienceKey stays unset: the default isolates cached answers per agent + session key + channel + account +
        // native channel, so a private DM/session answer is never served to another session.
      };
    };
    // Headless Overnight Thinking investigations: same deps and durable store, explicit audience, no caller session.
    stewardMemory.deepThought = deepThoughtFor;
    api.registerTool((ctx) => {
      const active = getContext(ctx);
      return createDeepThoughtTool(ctx, active ? deepThoughtFor(active.agentId, active.cfg) : deepThought);
    }, { names: ["deep_thought"] });
    api.on("gateway_stop", () => {
      cancelAllDeepThoughtJobs();
      for (const store of deepThoughtStores.values()) { try { store.close(); } catch {} }
      deepThoughtStores.clear();
      deepThoughtStoreWarnings.clear();
    });
  }
}
