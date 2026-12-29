import type { OpenClawConfig, OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { type DecisionModelPluginConfig, type ExtractionModelPluginConfig, type HostDecisionCredential } from "./decision-client.js";
import type { WhispererDiagnostics } from "./diagnostics.js";
import { type QueryApiConfig } from "./query-generator.js";
import { type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { type MemoryCandidateManager } from "./memory-search.js";
import type { RecallLedgerWriter } from "./recall-ledger.js";
import { type WhispererPrompt } from "./whisperer-prompt.js";
import { type DeepThoughtAudienceIdentity } from "./deep-thought-store.js";
import { type BrightnessConfig } from "./memory-brightness.js";
export type MemoryWhispererMode = "v2" | "legacy";
/** Resolved `memoryWhisperer` settings. */
export type MemoryWhispererConfig = Partial<Record<"maxJudgeCandidates" | "maxConcurrentJudgments" | "minJudgePerCorpus" | "maxFinalists" | "minJudgeBudgetMs" | "renderReserveMs" | "judgeConversationMaxBytes" | "judgeConversationMaxTokens" | "maxInjectedChars" | "maxTopics" | "planningTimeoutMs" | "gateTimeoutMs" | "extractTimeoutMs", number>> & {
    enabled: boolean;
    complementaryHints: boolean;
    corpora: readonly string[];
    minUsefulness: number;
    maxHints: number;
    cooldownTurns: number;
    timeoutMs: number;
    planningTurnShare?: number;
    /**
     * `v2`: d1.2 recall gate + grounded topic extraction. `legacy`: the optional query-model API path.
     * Always set by `resolveConfig`; hand-built configs that omit it get the operational default (`v2`).
     */
    mode?: MemoryWhispererMode;
    /** Only used by `mode: "legacy"`; still accepted in `v2` so existing fleet configs keep loading. */
    api: QueryApiConfig;
    /** Retrieval recipe label stamped on memory exposures (whisperer + `memory_search`). Resolved default: `"default"`. */
    recipeHash?: string;
    /** Whisper fresh, generation-verified `deep_thought` syntheses matching the turn. Resolved default: `true`. */
    derivedObservations?: boolean;
    /** Verified syntheses whispered per turn. Resolved default: `2`; `0` = unlimited. */
    derivedMaxHints?: number;
    /** Minimum share (0..1) of a stored question's meaningful tokens the turn must cover. Resolved default: `0.45`. */
    derivedMinTokenOverlap?: number;
    /** Minimum shared meaningful tokens for a non-exact question match. Resolved default: `2`. */
    derivedMinSharedTokens?: number;
    /**
     * Brightness A/B recipe: re-orders usefulness-qualified finalists by recall, outcome, or emotion evidence. Resolved default:
     * `recipe: "off"` (no lookup). A non-`off` recipe also stamps `brightness:<recipe>` as `recipeHash` unless one is set.
     */
    brightness?: BrightnessConfig;
    /** Whisper active Memory Crystals (`memory_crystals`) matching the turn. Resolved default: `true`. */
    crystalsEnabled?: boolean;
    /** Crystals whispered per turn. Resolved default: `2`; `0` = unlimited. */
    crystalMaxHints?: number;
    /** Minimum overlap coefficient (0..1) between the turn and a crystal's title + summary. Resolved default: `0.35`. */
    crystalMinTokenOverlap?: number;
    /** Minimum shared meaningful tokens for a crystal match. Resolved default: `2`. */
    crystalMinSharedTokens?: number;
    /** Additive rank boost for long-term (`ltm`) crystals. Resolved default: `0.01`. */
    crystalLtmRankBoost?: number;
};
/** Optional: whisper fresh, generation-verified `deep_thought` syntheses (`derived_observations`) matching the turn. */
type DerivedObservationWhisperOptions = {
    /** The agent's memory database holding `derived_observations` (opened read-only; missing = nothing to whisper). */
    dbPathForAgent: (agentId: string) => string;
    /** Current QMD collection generations covering exactly `corpora` (same contract as `deep_thought`). */
    getCollectionGenerations: (agentId: string, corpora: readonly string[]) => Record<string, number> | undefined | Promise<Record<string, number> | undefined>;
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
type BrightnessWhisperOptions = BrightnessConfig & {
    responseCohort?: string;
    dbPathForAgent: (agentId: string) => string;
    baselineMinInteractions?: number;
};
export type MemoryWhispererOptions = {
    syntheticInput?: SyntheticInputFilterConfig;
    extractionModel?: ExtractionModelPluginConfig;
    hostCredential?: HostDecisionCredential;
    derivedObservations?: DerivedObservationWhisperOptions;
    crystals?: CrystalWhisperOptions;
    brightness?: BrightnessWhisperOptions;
    /** Active retrieval recipe fingerprint; forwarded on recall-ledger query records and the completed log line. */
    recipeHash?: string;
};
type MemoryWhispererRuntime = {
    readonly fleetCommonsAllowExpired?: boolean;
    getMemorySearchManager(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }): Promise<{
        manager: MemoryCandidateManager | null;
    }>;
};
type RecallLedgerSink = {
    writer: RecallLedgerWriter;
    dbPathForAgent: (agentId: string) => string;
};
/**
 * One startup probe of the real credential resolver. Without a key every turn skips at `stage: "credentials"`, which is
 * only visible per turn at info level, so an enabled Memory Whisperer that cannot resolve one warns once, loudly.
 * The message names configuration surfaces only: never a key, file path or resolver error text.
 */
export declare function warnIfMemoryWhispererCredentialMissing(params: {
    config: Pick<MemoryWhispererConfig, "enabled">;
    decisionModel: Pick<DecisionModelPluginConfig, "enabled" | "endpoint" | "apiKey" | "apiKeyFile">;
    extractionModel?: ExtractionModelPluginConfig;
    resolve: () => Promise<string | undefined>;
    resolveExtraction?: () => Promise<string | undefined>;
    warn: (message: string) => void;
    hostProviders?: boolean;
}): Promise<boolean>;
export declare function registerMemoryWhisperer(api: Pick<OpenClawPluginApi, "config" | "on" | "logger">, runtime: MemoryWhispererRuntime, config: MemoryWhispererConfig, decisionModel: DecisionModelPluginConfig, diagnostics?: WhispererDiagnostics, recallLedger?: RecallLedgerSink, options?: MemoryWhispererOptions): WhispererPrompt | undefined;
export {};
