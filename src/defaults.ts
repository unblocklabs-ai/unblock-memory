import { readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type bundledDefaults from "../defaults.json";

type ReadonlyDefaults<T> = { readonly [K in keyof T]: ReadonlyDefaults<T[K]> };
type OperationalDefaults = ReadonlyDefaults<typeof bundledDefaults>;
type RecordValue = Record<string, unknown>;

const here = new URL(import.meta.url);
// Use the package-root copy even when tsc emits a type-import copy under dist/.
const bundledPath = new URL(basename(fileURLToPath(new URL("../", here))) === "dist"
  ? "../../defaults.json" : "../defaults.json", here);
const probabilities = new Set([
  "minProposalConfidence", "minSupport", "minRetention", "minReplacement",
  "defaultMinUsefulness", "minDecisionUsefulness", "defaultMinScore", "nudgeMaxProbability",
  "defaultMinProbability", "minClaimSupport", "minRedundancy", "minClusterConfidence",
  "defaultMinNoise", "triageNoiseThreshold", "triageEvidenceHigh", "triageEvidenceLow",
  "primerUncertainFloor", "scoreHigh", "scoreLow", "gateMinScore", "corpusMinScore", "planningTurnShare",
]);
const deprecatedKeys: Record<string, Record<string, string>> = {
  extraction: {
    validatorBatchMaxChars: "validatorBatchMaxStateBytes",
  },
  review: { maxRedundancyChars: "maxRedundancyStateBytes" },
  quality: { judgeBatchMaxChars: "judgeBatchMaxStateBytes" },
  people: { primerBatchMaxChars: "primerBatchMaxStateBytes" },
};
/** Removed sections still accepted (and ignored) so older override files keep loading. */
const retiredKeys: Record<string, readonly string[]> = {
  "": ["training"],
  extraction: ["maxExistingFacts", "maxExistingChars", "replacementOptionsPerChoice", "replacementBatchSize",
    "replacementBatchMaxPayloadBytes", "replacementBatchMaxChars"],
};
const COUNT = Number.MAX_SAFE_INTEGER;
const TIMER = 2_147_483_647; // Node timer overflow otherwise schedules at 1 ms.
const DAYS = Math.floor(Number.MAX_SAFE_INTEGER / 86_400_000); // Day counts stay safe once converted to ms.
/**
 * Capacity/budget leaves whose consumers treat `0` as unlimited (`[0, COUNT]`). Every other count/size leaf keeps `>= 1`
 * until its consumer is wired: many still read `0` literally (empty slices, rejected payloads, zero-step loops).
 */
const unlimited = new Set([
  "queryContract.conversationBytes", "queryContract.conversationTokens",
  "memoryWhisperer.maxTrackedSessions", "memoryWhisperer.maxRunsPerSession",
  "memoryWhisperer.minJudgeBudgetMs", "memoryWhisperer.renderReserveMs",
  "memoryWhisperer.judgeConversationMaxBytes", "memoryWhisperer.judgeConversationMaxTokens",
  "skillWhisperer.maxTrackedSessions", "skillWhisperer.maxRunsPerSession", "skillWhisperer.maxEndedSessions",
  "skillWhisperer.maxRedactionChars", "myTurn.maxTrackedSessions", "myTurn.maxRunsPerSession",
  "safetyWhisperer.maxTrackedSessions", "safetyWhisperer.maxRunsPerSession",
  "review.maxCitations", "review.maxCitationPathChars",
  "steward.skillApply.lockWaitMs", "steward.skillApply.lockStaleMs", "steward.overnightDailyLogMaxSources",
  "manager.watchRetries", "manager.maxDuplicateGroups",
  "extraction.maxProposals", "extraction.maxFactChars", "extraction.maxQuoteChars", "extraction.maxEvidencePerProposal",
  "responseAudit.maxSessionEvents", "responseAudit.maxSessionBytes", "responseAudit.maxEpisodeChars",
  "responseAudit.maxFollowupChars", "responseAudit.maxFollowupMessages", "responseAudit.maxFeedbackMessages",
  "responseAudit.memoryCandidateMaxDocChars", "responseAudit.memoryCandidateLimit",
  "people.defaultWhispererMaxChars", "people.defaultTodosMaxOpen", "people.dossierMaxBytes",
  "recallLedger.maxQueueSize", "recallLedger.maxBusyRetries",
  "transcripts.maxEvents", "transcripts.maxBytes", "transcripts.maxCompressedEventBytes",
  "syntheticInput.headerScanChars", "loggie.maxSpeakerLabelChars", "sessionSync.maxConcurrentWorkers",
]);
const unlimitedSections = ["steward.peopleShadow.", "eventsTools."];
const ranges: Record<string, readonly [number, number]> = {
  "decisionModel.timeoutMs": [1, 60_000],
  "decisionModel.unboundedTimeoutMs": [1, 60_000],
  "extraction.proposalTimeoutMs": [1, 60_000],
  "extraction.validationTimeoutMs": [1, 60_000],
  "extraction.intervalMinutes": [0, COUNT],
  "extraction.historyMessages": [0, COUNT],
  "extraction.maxBatches": [0, COUNT],
  "retrieval.maxResults": [0, COUNT],
  "retrieval.candidatesPerLane": [0, COUNT],
  "memoryWhisperer.maxJudgeCandidates": [0, COUNT],
  "memoryWhisperer.maxFinalists": [0, COUNT],
  "memoryWhisperer.defaultMaxHints": [0, COUNT],
  "memoryWhisperer.defaultCooldownTurns": [0, COUNT],
  "memoryWhisperer.defaultTimeoutMs": [0, TIMER],
  "memoryWhisperer.maxInjectedChars": [0, COUNT],
  // A cursor must be able to advance over one astral scalar without splitting it.
  "memoryWhisperer.memoryGetMaxChars": [2, Number.MAX_SAFE_INTEGER],
  "memoryWhisperer.maxTopics": [0, COUNT],
  "memoryWhisperer.gateTimeoutMs": [0, TIMER],
  "memoryWhisperer.extractTimeoutMs": [0, TIMER],
  "memoryWhisperer.planningTimeoutMs": [0, TIMER],
  "skillWhisperer.maxCandidates": [0, COUNT],
  "skillWhisperer.maxDirectCatalogSkills": [0, COUNT],
  "skillWhisperer.maxMatchesPerTurn": [0, COUNT],
  "skillWhisperer.maxInjectedChars": [0, COUNT],
  "skillWhisperer.timeoutMs": [0, TIMER],
  "skillWhisperer.defaultHistoryMessages": [0, Number.MAX_SAFE_INTEGER],
  "skillWhisperer.defaultCooldownTurns": [0, Number.MAX_SAFE_INTEGER],
  "skillWhisperer.sessionRetentionDays": [1, DAYS],
  "safetyWhisperer.defaultHistoryMessages": [0, COUNT],
  "safetyWhisperer.defaultTimeoutMs": [0, TIMER],
  "people.slackMaxEntriesPerRun": [0, COUNT],
  "people.primerRequestTimeoutMs": [1, 60_000],
  "responseAudit.defaultHistoryMessages": [0, COUNT],
  "responseAudit.defaultLookbackDays": [0, COUNT],
  "responseAudit.defaultMaxEpisodes": [0, COUNT],
  "responseAudit.defaultIntervalMinutes": [0, COUNT],
  "responseAudit.maxSessionsPerPass": [0, COUNT],
  // Mirrors `resolveInsideOut` (`inside-out.ts`): long pass periods are chunked, so only the ms conversion bounds them.
  "insideOut.defaultIntervalMinutes": [0, Math.floor(Number.MAX_SAFE_INTEGER / 60_000)],
  "insideOut.defaultMaxInteractions": [0, COUNT],
  "insideOut.defaultMaxContextTokens": [256, COUNT],
  "insideOut.defaultBaselineMinInteractions": [1, COUNT],
  "recallLedger.defaultRetentionDays": [0, COUNT],
  "sessionSync.maxAgeDays": [0, COUNT],
  "steward.maxActiveBackground": [0, COUNT],
  // `0` drains every accepted event before shutdown; 1..99 ms is raised to the writer's 100 ms floor.
  "recallLedger.shutdownTimeoutMs": [0, TIMER],
  // `0` = unlimited preview / never-expiring turn context / unlimited turn contexts (lazy cleanup, not a timer).
  "recallLedger.defaultFallbackPreviewMaxChars": [0, COUNT],
  "recallLedger.defaultTurnContextTtlMs": [0, COUNT],
  "recallLedger.defaultMaxTurnContexts": [0, COUNT],
  "steward.leaseMs": [30_000, TIMER],
  "steward.shutdownGraceMs": [0, TIMER],
  "steward.work.maxStrikes": [0, COUNT],
  "steward.provider.maxTransientRetries": [0, COUNT],
  "steward.provider.retryBaseMs": [0, TIMER],
  "steward.provider.maxSchemaRetries": [0, COUNT],
  "steward.provider.maxResponseBytes": [0, COUNT],
  "fleetOrganism.maxAliasLength": [0, COUNT],
  "sessionSync.leaseMs": [30_000, TIMER],
  "startup.jitterMaxMs": [0, TIMER],
  "sqlite.hotPathBusyTimeoutMs": [0, TIMER],
};

function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(path: string | URL): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot load operational defaults from ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validUrl(value: string, http: "none" | "loopback" | "any"): boolean {
  try {
    const url = new URL(value);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return !/[\s?#]/u.test(value) && (url.protocol === "https:" ||
      (url.protocol === "http:" && (http === "any" || (http === "loopback" && loopback)))) &&
      !url.username && !url.password && !url.hash && !url.search;
  } catch { return false; }
}

function validLeaf(base: unknown, value: unknown, path: string, key: string): boolean {
  if (typeof base === "boolean") return typeof value === "boolean";
  if (typeof base === "number" && typeof value === "number") {
    if (probabilities.has(key)) return Number.isFinite(value) && value >= 0 && value <= 1;
    const [min, max] = ranges[path] ?? (unlimited.has(path) || unlimitedSections.some(prefix => path.startsWith(prefix))
      ? [0, COUNT] : [1, key.endsWith("Ms") ? TIMER : COUNT]);
    return Number.isSafeInteger(value) && value >= min && value <= max;
  }
  if (typeof base !== "string" || typeof value !== "string") return false;
  if (path === "memoryWhisperer.defaultApiEndpoint") return value === "" || validUrl(value, "any");
  if (path === "memoryWhisperer.mode") return value === "v2" || value === "legacy";
  if (path === "decisionModel.endpoint") return validUrl(value, "loopback");
  if (path === "people.slackApiUrl") return validUrl(value, "none");
  return value.trim() === value && value.length > 0 && !/\s/u.test(value);
}

function merge(base: RecordValue, patch: unknown, parent = ""): RecordValue {
  if (!record(patch)) throw new Error(`Invalid operational default ${parent || "(root)"}: expected an object`);
  const normalized = { ...patch };
  for (const key of retiredKeys[parent] ?? []) delete normalized[key];
  for (const [oldKey, newKey] of Object.entries(deprecatedKeys[parent] ?? {})) {
    if (!Object.hasOwn(normalized, oldKey)) continue;
    if (Object.hasOwn(normalized, newKey) && normalized[newKey] !== normalized[oldKey]) {
      throw new Error(`Conflicting operational defaults ${parent}.${oldKey} and ${parent}.${newKey}`);
    }
    normalized[newKey] = normalized[oldKey];
    delete normalized[oldKey];
  }
  for (const key of Object.keys(normalized)) {
    if (!Object.hasOwn(base, key)) throw new Error(`Unknown operational default ${parent ? `${parent}.` : ""}${key}`);
  }
  return Object.freeze(Object.fromEntries(Object.entries(base).map(([key, fallback]) => {
    const path = parent ? `${parent}.${key}` : key;
    const value = Object.hasOwn(normalized, key) ? normalized[key] : fallback;
    if (record(fallback)) return [key, merge(fallback, value, path)];
    if (!validLeaf(fallback, value, path, key)) throw new Error(`Invalid operational default ${path}: wrong type or out of range`);
    return [key, value];
  })));
}

/** An explicit override path takes precedence over the process-wide environment setting. */
export function loadOperationalDefaults(overridePath = process.env.UNBLOCK_MEMORY_DEFAULTS_FILE): OperationalDefaults {
  if (overridePath !== undefined && !isAbsolute(overridePath)) {
    throw new Error("UNBLOCK_MEMORY_DEFAULTS_FILE / operational defaults path must be absolute");
  }
  const base = readJson(bundledPath);
  if (!record(base)) throw new Error("Bundled defaults.json must be an object");
  const result = merge(base, overridePath === undefined ? {} : readJson(overridePath)) as OperationalDefaults;
  const { extraction, quality, responseAudit } = result;
  if (extraction.inputTargetTokens > extraction.inputLimitTokens ||
      extraction.historyTokenBudget + extraction.promptReserveTokens >= extraction.inputTargetTokens) {
    throw new Error("Invalid operational defaults: extraction history, reserve, target and limit token budgets conflict");
  }
  if (extraction.heartbeatMs >= extraction.leaseMs) {
    throw new Error("Invalid operational defaults: extraction heartbeat must be shorter than its lease");
  }
  if (result.sessionSync.heartbeatMs >= result.sessionSync.leaseMs) {
    throw new Error("Invalid operational defaults: session sync heartbeat must be shorter than its lease");
  }
  if (quality.triageEvidenceLow > quality.triageEvidenceHigh || responseAudit.scoreLow > responseAudit.scoreHigh) {
    throw new Error("Invalid operational defaults: low score threshold exceeds high score threshold");
  }
  return result;
}

export const DEFAULTS = loadOperationalDefaults();
