import type { OpenClawConfig, OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { type SkillCatalogEntry, type SkillSearchCandidate } from "./manager.js";
import { type DecisionModelPluginConfig } from "./decision-client.js";
import type { WhispererDiagnostics } from "./diagnostics.js";
import type { RecallLedgerWriter } from "./recall-ledger.js";
import { type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { type PersistedWakeWhisperer } from "./whisperer-prompt.js";
/** Resolved `skillWhisperer` settings. */
export type SkillWhispererConfig = Partial<Record<"maxCandidates" | "maxDirectCatalogSkills" | "maxMatchesPerTurn" | "maxInjectedChars" | "timeoutMs", number>> & {
    enabled: boolean;
    historyMessages: number;
    minScore: number;
    /** Legacy fleet setting; active skills no longer cool down. */
    cooldownTurns: number;
    /** Retrieval recipe label stamped on skill routing exposures (A/B experiments). Resolved default: `"default"`. */
    recipeHash?: string;
};
export declare const SKILL_WHISPERER_TIMEOUT_MS: number;
type RuntimeParams = {
    cfg: OpenClawConfig;
    agentId: string;
};
type SkillWhispererRuntime = {
    listSkills?(params: RuntimeParams): Promise<SkillCatalogEntry[]>;
    memoryDatabasePath?(agentId: string): string;
    searchSkills(params: RuntimeParams, query: string, minScore: number, limit: number, signal?: AbortSignal): Promise<SkillSearchCandidate[]>;
    resolveSkillPath(params: RuntimeParams, path: string): string | undefined;
};
/** Fingerprint the effective routing settings; the legacy cooldown no longer affects routing.
 * @public For callers assigning experiment recipes.
 */
export declare function skillRecipeHash(config: SkillWhispererConfig): string;
export declare function registerSkillWhisperer(api: Pick<OpenClawPluginApi, "config" | "on" | "logger">, runtime: SkillWhispererRuntime, config: SkillWhispererConfig, decisionModel: DecisionModelPluginConfig, diagnostics?: WhispererDiagnostics, recallLedger?: {
    writer: RecallLedgerWriter;
    dbPathForAgent: (agentId: string) => string;
    recipeHash?: string;
}, syntheticInput?: SyntheticInputFilterConfig): PersistedWakeWhisperer | undefined;
export {};
