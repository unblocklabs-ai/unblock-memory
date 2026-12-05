import { DatabaseSync } from "node:sqlite";
import type { ExtractionMessage, MemoryProposal } from "./extraction-model.js";
import type { SessionMetadata } from "./session-projector.js";
export type ExtractionSession = SessionMetadata & {
    chatType: Exclude<SessionMetadata["chatType"], "internal">;
    sessionKey: string;
    changedAt?: number;
    sourceRevision?: string;
};
type Checkpoint = {
    cursor: string | null;
    context: ExtractionMessage[];
    since: number;
    completeRevision: string | null;
    policyFingerprint: string | null;
};
export type ExtractedRecord = {
    id: string;
    revision: number;
    text: string;
    sessionId: string;
    observedAt: number;
    evidence: MemoryProposal["evidence"];
    metadata: ExtractionSession;
    judgment: unknown;
};
export declare class ExtractionLeaseLostError extends Error {
    constructor();
}
export declare function extractionPolicyFingerprint(params: {
    version: string;
    historyMessages: number;
    minSupport: number;
    minRetention: number;
    /** Deprecated for immutable observations, but still hashed: the v0.15.x fingerprint shape must not change. */
    minReplacement: number;
    extractorModel?: string;
    validatorModel?: string;
}): string;
export declare function buildCompleteRevision(sourceRevision: string, policyFingerprint: string): string;
type ExtractionReportCursor = {
    observedAt: number;
    id: string;
} | {
    sessionId: string;
};
export type ExtractedKey = Pick<ExtractedRecord, "id" | "revision" | "metadata">;
/**
 * Search hot path: one read-only connection, no DDL and no writable open. A store the worker never initialized
 * (missing file or table) reads as empty. `readExtractedKeys` returns only the allowlist columns (`id`, `revision`, metadata).
 */
export declare function readExtractedRecords(path: string, options?: {
    paths?: readonly string[];
    busyTimeoutMs?: number;
}): ExtractedRecord[];
export declare function readExtractedKeys(path: string, options?: {
    paths?: readonly string[];
    busyTimeoutMs?: number;
}): ExtractedKey[];
/** Constant-size identity of the active publication input, changed atomically with the facts. */
export declare function readExtractedRevision(source: string | DatabaseSync): string | undefined;
/** A synthetic generation key preserves the full revision without changing the snapshot/storage format. */
export declare const extractedRevisionGenerationKey: (revision: string) => string;
export declare function parseExtractionReportCursor(cursor: string): ExtractionReportCursor;
export declare function extractionReport(db: DatabaseSync, limit?: number, cursor?: string): {
    status: string;
    memories?: undefined;
    sessions?: undefined;
    next?: undefined;
} | {
    memories: ExtractedRecord[];
    sessions: Record<string, import("node:sqlite").SQLOutputValue>[];
    status?: undefined;
    next?: undefined;
} | {
    memories: ExtractedRecord[];
    sessions: Record<string, import("node:sqlite").SQLOutputValue>[];
    next: string;
    status?: undefined;
};
export declare class ExtractionStore {
    readonly db: DatabaseSync;
    constructor(path: string);
    close(): void;
    liveSince(): number;
    claim(scheduled: boolean, intervalMs: number): string | undefined;
    renew(owner: string): void;
    release(owner: string): void;
    readCheckpoint(sessionId: string): (Checkpoint & {
        error: string | null;
    }) | undefined;
    /**
     * The stored cursor that `checkpoint()` would discard by rewinding (a broader backfill or a policy change), or
     * null when it would resume. The caller must verify this cursor against the source first: once discarded, a
     * rewritten or deleted session reads as a fresh page and its stale observations would stay active.
     */
    rewindCursor(session: ExtractionSession, since?: number, policyFingerprint?: string): string | null;
    checkpoint(session: ExtractionSession, owner: string, since?: number, policyFingerprint?: string): Checkpoint;
    records(sessionId?: string, paths?: readonly string[]): ExtractedRecord[];
    reset(sessionId: string, cursor: string | null, owner: string, policyFingerprint?: string): void;
    private assertCheckpointFenced;
    completeEmpty(params: {
        sessionId: string;
        expected: string | null;
        owner: string;
        completeRevision?: string;
        policyFingerprint?: string;
    }): void;
    commit(params: {
        session: ExtractionSession;
        expected: string | null;
        cursor: string;
        context: ExtractionMessage[];
        accepted: {
            proposal: MemoryProposal;
            observedAt: number;
            judgment: unknown;
        }[];
        owner: string;
        version: string;
        completeRevision?: string;
        policyFingerprint?: string;
    }): number;
    error(sessionId: string, code: string, owner: string): void;
    report(): {
        memories: ExtractedRecord[];
        sessions: Record<string, import("node:sqlite").SQLOutputValue>[];
    };
}
export {};
