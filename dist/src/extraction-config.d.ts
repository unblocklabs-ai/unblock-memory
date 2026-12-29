import { DEFAULTS } from "./defaults.js";
import type { DecisionModelPluginConfig, ExtractionModelPluginConfig } from "./decision-client.js";
import type { ChatType } from "./session-chat-type.js";
import type { CorpusConfig } from "./sources.js";
import type { SyntheticInputFilterConfig } from "./synthetic-input.js";
export type ExtractionProposalLimits = Partial<Pick<typeof DEFAULTS.extraction, "maxProposals" | "maxFactChars" | "maxQuoteChars" | "maxEvidencePerProposal">>;
export declare const LEGACY_EXTRACTION_PROPOSAL_LIMITS: {
    maxProposals: number;
    maxFactChars: number;
    maxQuoteChars: number;
    maxEvidencePerProposal: number;
};
export declare function extractionProposalLimits(config: ExtractionProposalLimits): {
    maxProposals: number;
    maxFactChars: number;
    maxQuoteChars: number;
    maxEvidencePerProposal: number;
};
export type ExtractionConfig = {
    enabled: boolean;
    publish: boolean;
    intervalMinutes: number;
    chatTypes: ChatType[];
    historyMessages: number;
    maxBatches: number;
    maxEntryBytes?: number;
    minSupport: number;
    minRetention: number;
    /** Validation packs judged in parallel per chunk; `0` = unlimited. Omitted = `DEFAULTS.extraction.validatorConcurrency`. */
    validatorConcurrency?: number;
    /** @deprecated Accepted for existing configs. Observations never replace prior facts. */
    minReplacement: number;
} & ExtractionProposalLimits;
/** The plugin config slice the extraction pass and its host wiring read. */
export type ExtractionPluginConfig = {
    extraction: ExtractionConfig;
    decisionModel: DecisionModelPluginConfig;
    extractionModel?: ExtractionModelPluginConfig;
    syntheticInput?: SyntheticInputFilterConfig;
};
export declare function resolveExtraction(value: unknown, corpora: readonly CorpusConfig[]): ExtractionConfig;
