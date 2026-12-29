import type { QMDStore } from "@unblocklabs/qmd";
import type { CurationStore, MaintenanceTask } from "./curation.js";
import { type ResolvedSource } from "./sources.js";
import type { DecisionReviewOptions } from "./decision-client.js";
import { qualityTriage } from "./quality-triage.js";
/** Resolved `qualityAudit` settings. */
export type QualityAuditConfig = {
    enabled: boolean;
    corpora: readonly string[];
    minNoise: number;
};
export type QualityCursor = {
    documentId: number;
    seq: number;
};
type QualityStructure = "empty" | "encoded_message" | "serialized_message" | "plain_or_structured";
/** A formatting clue, never proof that JSON or structured data is worthless. */
export declare function qualityStructure(text: string): QualityStructure;
export declare function auditQualityPage(params: DecisionReviewOptions & {
    db: QMDStore["internal"]["db"];
    curation: CurationStore;
    sources: readonly ResolvedSource[];
    minNoise: number;
    limit?: number;
    after?: QualityCursor;
    isActive: () => boolean;
}): Promise<{
    status: "ok" | "partial";
    done: boolean;
    next: QualityCursor | undefined;
    scanned: number;
    judged: number;
    cached: number;
    skippedOversized: number;
    skippedStale: number;
    flagged: number;
    groups: {
        corpus: string;
        source: string;
        reason: string;
        pending: number;
        examples: MaintenanceTask[];
        triage: ReturnType<typeof qualityTriage>;
    }[];
    policy: string;
    scope: string;
} | {
    error: string;
    status: "ok" | "partial";
    done: boolean;
    next: QualityCursor | undefined;
    scanned: number;
    judged: number;
    cached: number;
    skippedOversized: number;
    skippedStale: number;
    flagged: number;
    groups: {
        corpus: string;
        source: string;
        reason: string;
        pending: number;
        examples: MaintenanceTask[];
        triage: ReturnType<typeof qualityTriage>;
    }[];
    policy: string;
    scope: string;
}>;
export {};
