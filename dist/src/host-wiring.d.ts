import type { DecisionModelPluginConfig, ExtractionModelPluginConfig, HostDecisionCredential } from "./decision-client.js";
import { emitFleetEvent } from "./fleet-events.js";
import { FallbackSearchTracker } from "./fallback-search.js";
import type { InsideOutConfig } from "./inside-out-config.js";
import type { SkillCatalogEntry } from "./manager.js";
import type { MemoryWhispererConfig, MemoryWhispererOptions } from "./memory-whisperer.js";
import type { RecallLedgerSink } from "./memory-tools.js";
import { RecallLedgerWriter, type RecallLedgerConfig } from "./recall-ledger.js";
import type { ResponseAuditPluginConfig } from "./response-config.js";
import type { SafetyPluginConfig } from "./safety-whisperer.js";
import type { CorpusConfig } from "./sources.js";
import { type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { type WhispererTurnObserver } from "./whisperer-prompt.js";
type FleetEventHost = Parameters<typeof emitFleetEvent>[0];
type RecallTelemetryConfig = {
    memoryWhisperer: MemoryWhispererConfig;
    decisionModel: DecisionModelPluginConfig;
    recallLedger: RecallLedgerConfig;
    syntheticInput?: SyntheticInputFilterConfig;
};
type MemoryWhispererWiringConfig = ResponseAuditPluginConfig & {
    memoryWhisperer: MemoryWhispererConfig;
    insideOut: InsideOutConfig;
    extractionModel?: ExtractionModelPluginConfig;
    syntheticInput?: SyntheticInputFilterConfig;
};
/**
 * Shared recall-ledger, Brightness recipe, and fallback-search turn telemetry wiring for both OpenClaw and OODA hosts.
 * Keeps `onDrop` queue-full reporting and `brightness.recipe !== "off"` filtering identical across hosts.
 */
export declare function createRecallTelemetry(options: {
    config: RecallTelemetryConfig;
    host: FleetEventHost;
    dbPathForAgent: (agentId: string) => string;
    /** Fixed agent ID for single-agent hosts (OODA); falls back to `context.agentId ?? ""`. */
    agentId?: string;
    /** Optional host lifetime signal: suppresses write-failure fleet events after shutdown begins. */
    signal?: AbortSignal;
    /** OpenClaw events may carry a `display` flag for synthetic-input classification; OODA wake events do not. */
    includeEventDisplay?: boolean;
}): {
    trackCrystals: boolean;
    writer: RecallLedgerWriter | undefined;
    recallLedger: RecallLedgerSink | undefined;
    brightness: import("./memory-brightness.js").BrightnessConfig | undefined;
    searchLedger: RecallLedgerSink | undefined;
    fallbackSearch: FallbackSearchTracker | undefined;
    observeTurn: WhispererTurnObserver | undefined;
};
/** Build shared `registerMemoryWhisperer` options for OpenClaw and OODA hosts, preserving host-specific audience hooks. */
export declare function buildMemoryWhispererOptions(options: {
    config: MemoryWhispererWiringConfig;
    dbPathForAgent: (agentId: string) => string;
    getCollectionGenerations: NonNullable<MemoryWhispererOptions["derivedObservations"]>["getCollectionGenerations"];
    telemetry: Pick<ReturnType<typeof createRecallTelemetry>, "trackCrystals" | "writer" | "brightness">;
    derivedAudienceKey?: NonNullable<MemoryWhispererOptions["derivedObservations"]>["audienceKey"];
    crystalAudience?: Pick<NonNullable<MemoryWhispererOptions["crystals"]>, "allAudiences" | "audienceKey">;
    hostCredential?: HostDecisionCredential;
}): MemoryWhispererOptions;
type SkillCatalogRuntime<P> = {
    listSkills(params: P): Promise<SkillCatalogEntry[]>;
    resolveSkillPath(params: P, path: string): string | undefined;
};
/** Canonical skill paths only (what `skill_open_events` records), first entry per canonical file. */
export declare function canonicalSkillCatalog<P>(runtime: SkillCatalogRuntime<P>, params: P): Promise<SkillCatalogEntry[]>;
/** Expand the repo-wide `0 = unlimited` convention for session expansion tokens before handing corpora to the runtime. */
export declare function normalizeRuntimeCorpora(corpora: readonly CorpusConfig[]): readonly CorpusConfig[];
/** Expand `0 = inherit host deadline` and `0 = unlimited hints` consistently across OpenClaw and OODA hosts. */
export declare function normalizeWhispererBudgets<Config extends SafetyPluginConfig & {
    memoryWhisperer: MemoryWhispererConfig;
}>(config: Config, whispererDeadlineMs: number): {
    memory: {
        maxHints: number;
        timeoutMs: number;
        minJudgeBudgetMs: number | undefined;
        maxJudgeCandidates?: number | undefined;
        minJudgePerCorpus?: number | undefined;
        maxConcurrentJudgments?: number | undefined;
        renderReserveMs?: number | undefined;
        maxFinalists?: number | undefined;
        maxInjectedChars?: number | undefined;
        judgeConversationMaxTokens?: number | undefined;
        judgeConversationMaxBytes?: number | undefined;
        maxTopics?: number | undefined;
        gateTimeoutMs?: number | undefined;
        extractTimeoutMs?: number | undefined;
        planningTimeoutMs?: number | undefined;
        enabled: boolean;
        complementaryHints: boolean;
        corpora: readonly string[];
        minUsefulness: number;
        cooldownTurns: number;
        planningTurnShare?: number;
        mode?: import("./memory-whisperer.js").MemoryWhispererMode;
        api: import("./query-generator.js").QueryApiConfig;
        recipeHash?: string;
        derivedObservations?: boolean;
        derivedMaxHints?: number;
        derivedMinTokenOverlap?: number;
        derivedMinSharedTokens?: number;
        brightness?: import("./memory-brightness.js").BrightnessConfig;
        crystalsEnabled?: boolean;
        crystalMaxHints?: number;
        crystalMinTokenOverlap?: number;
        crystalMinSharedTokens?: number;
        crystalLtmRankBoost?: number;
    };
    safetyConfig: Config;
};
export {};
