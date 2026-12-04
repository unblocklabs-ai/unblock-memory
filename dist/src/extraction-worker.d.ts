import type { UnblockMemoryConfig } from "./config.js";
import { type ExtractionProposalLimits } from "./extraction-config.js";
import { extractWithDecisionModel, validateExtractedMemories } from "./extraction-model.js";
import { type ExtractionSession } from "./extraction-store.js";
import { readExtractionPage } from "./extraction-source.js";
/**
 * Extends the legacy fingerprint only with settings that differ from their legacy values, so an unchanged node keeps
 * its cursor while a changed proposal limit or validator state budget reopens previously judged deltas.
 */
export declare function extractionRunFingerprint(legacyFingerprint: string, config: ExtractionProposalLimits, validatorBatchMaxStateBytes?: number): string;
export declare function runExtraction(params: {
    config: UnblockMemoryConfig;
    storePath: string;
    agentId: string;
    agentName: string;
    signal: AbortSignal;
    since?: number;
    sessionId?: string;
    scheduled?: boolean;
    version?: string;
    readPage?: typeof readExtractionPage;
    extract?: typeof extractWithDecisionModel;
    validate?: typeof validateExtractedMemories;
} & ({
    sessions: () => ExtractionSession[];
    databasePath?: never;
} | {
    databasePath: string;
    sessions?: never;
})): Promise<{
    status: "disabled";
    reason?: undefined;
    processed?: undefined;
    accepted?: undefined;
    readonly rejected?: undefined;
    unchanged?: undefined;
    failed?: undefined;
} | {
    status: "unavailable";
    reason: string;
    processed?: undefined;
    accepted?: undefined;
    readonly rejected?: undefined;
    unchanged?: undefined;
    failed?: undefined;
} | {
    status: "not_due_or_busy";
    reason?: undefined;
    processed?: undefined;
    accepted?: undefined;
    readonly rejected?: undefined;
    unchanged?: undefined;
    failed?: undefined;
} | {
    status: "completed";
    processed: number;
    accepted: number;
    rejected: number;
    unchanged: number;
    failed: number;
    reason?: undefined;
}>;
