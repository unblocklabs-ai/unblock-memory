import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
export declare const hostSessionCatalog: {
    from: string;
    provider: string;
    accountId: string;
};
export declare function decodeTranscriptEvent(row: {
    eventJson: string;
}): Record<string, unknown> | undefined;
/** Share column inspection only within one snapshot, not across host migrations. */
export declare function inspectTranscriptColumns(db: DatabaseSync): (table: string) => ReadonlySet<SQLOutputValue>;
/** Identity fence, not a payload-format allowlist. Required capabilities are checked below. */
export declare function agentTranscriptSchemaVersion(db: DatabaseSync, errorMessage?: string): number;
export declare function assertAgentTranscriptIdentity(db: DatabaseSync, agentId: string, version: number, errorMessage?: string): void;
type AgentTranscriptRow = {
    seq: number;
    eventJson: string;
    createdAt: number;
};
/**
 * `stale`: the host index has not caught up with the hot rows (or the schema migrated under a long-lived reader);
 * `unreadable`: the stored payload fails integrity checks; `oversized`: a caller-configured limit was exceeded.
 */
type TranscriptUnavailable = {
    kind: "cold";
} | {
    kind: "oversized";
} | {
    kind: "unreadable";
} | {
    kind: "stale";
};
type TranscriptSnapshot = {
    kind: "ready";
    rows: AgentTranscriptRow[];
} | TranscriptUnavailable;
/** `0` or `Infinity` = unlimited; omitted = `DEFAULTS.transcripts.*` (bundled `0` = unlimited). `maxSeq` omitted = all. */
export type TranscriptReadLimits = {
    maxEvents?: number;
    maxBytes?: number;
    maxSeq?: number;
    /** Per-event bound on stored compressed and declared decoded bytes. */
    maxCompressedEventBytes?: number;
};
/**
 * One read-only storage boundary for full-fidelity active transcripts. The public
 * SDK's full reader may restore cold archives; its read-only catalog truncates and
 * redacts content. Neither currently provides the contract these consumers need.
 * Keep payload SQL here until the SDK offers a bounded, full-fidelity read-only API.
 */
export declare class AgentTranscriptReader {
    #private;
    readonly db: DatabaseSync;
    constructor(db: DatabaseSync, agentId: string, errorMessage?: string, columns?: (table: string) => ReadonlySet<SQLOutputValue>);
    /** Include storage availability in incremental fingerprints, not just hot row counts. */
    coldSql(sessionIdExpression: string): string;
    /**
     * `0` while hot, else the archive's identity `cold:<generation>:<last_seq>` (absent columns read as empty), so an
     * incremental fingerprint stays stable while a session stays archived and changes when it is re-archived or restored.
     */
    coldMarkerSql(sessionIdExpression: string): string;
    /**
     * Collects every decoded row: only for callers that bound it with explicit `limits` or need the whole array.
     * Unbounded consumers (session sync, Inside Out, Steward) stream through {@link forEachActiveEvent} instead.
     * Caller owns a transaction so metadata, cold marker, bounds and rows share one snapshot.
     */
    read(sessionId: string, limits?: TranscriptReadLimits): TranscriptSnapshot;
    /**
     * Streams active events in branch order, decoding one at a time, so huge transcripts never need to be resident.
     * `visit` returning `false` stops early (still `ready`). An `oversized`/`unreadable` result after some visits means
     * the visited prefix was not the whole transcript. Caller owns the snapshot transaction.
     */
    forEachActiveEvent(sessionId: string, visit: (row: AgentTranscriptRow) => boolean | void, limits?: TranscriptReadLimits): {
        kind: "ready";
    } | TranscriptUnavailable;
}
export {};
