import type { DatabaseSync } from "node:sqlite";
import type { SyntheticInputFamily } from "./synthetic-input.js";
/**
 * Stays 1: skill event tables, token columns, and recipe stamps are purely additive, so a rollback to v0.16.0
 * (which rejects any other version) still opens the ledger. Opens self-heal missing additive objects.
 */
export declare const RECALL_LEDGER_SCHEMA_VERSION = 1;
export type RecallLedgerConfig = {
    enabled: boolean;
    retentionDays: number;
    maxQueueSize?: number;
    shutdownTimeoutMs?: number;
};
type RecallSource = "whisperer" | "tool" | "drift_rerun";
type RecallRankingMode = "decision" | "retrieval";
type RecallFallbackReason = "key_unavailable" | "all_judgments_failed";
export type RecallQueryOutcome = "emitted" | "rejected" | "empty" | "tool_ok" | "degraded" | "partial" | "missing_key" | "unavailable" | "timed_out" | "cancelled" | "skipped" | "failed";
export type RecallHitDisposition = "emitted" | "returned" | "rank_limit" | "below_threshold" | "judge_failed" | "unjudged_cap" | "cooldown" | "redundant" | "payload_limit";
type ObservedAtBasis = "extracted" | "session_message" | "filename_date" | "unknown";
export type RecallHitLocator = {
    rawLeafId: string;
    docHash?: string;
    qmdSeq?: number;
    chunkPos?: number;
    chunkLen?: number;
    observedAtMs?: number;
    observedAtBasis: ObservedAtBasis;
};
export type RecallHitRecord = {
    rawLeafId: string;
    passageId: string;
    docHash?: string;
    qmdSeq?: number;
    chunkPos?: number;
    chunkLen?: number;
    corpus: string;
    sourcePath: string;
    startLine: number;
    endLine: number;
    targetSessionId?: string;
    extractedId?: string;
    extractedRevision?: number;
    observedAtMs?: number;
    observedAtBasis: ObservedAtBasis;
    retrievalRank: number;
    retrievalScore?: number;
    usefulnessScore?: number;
    disposition: RecallHitDisposition;
    finalRank?: number;
};
export type RecallQueryRecord = {
    eventKey: string;
    createdAtMs: number;
    agentId: string;
    source: RecallSource;
    sessionId?: string;
    sessionKey?: string;
    runId?: string;
    provider?: string;
    accountId?: string;
    senderId?: string;
    channelId?: string;
    threadId?: string;
    chatType?: string;
    inputFamily?: SyntheticInputFamily;
    lexQuery?: string;
    vecQuery?: string;
    queryFallback: boolean;
    corpora: readonly string[];
    sessionFilterJson?: string;
    rankingMode: RecallRankingMode;
    fallbackReason?: RecallFallbackReason;
    decisionModel?: string;
    minUsefulness?: number;
    outcome: RecallQueryOutcome;
    parentQueryId?: number;
    inputTokens?: number;
    outputTokens?: number;
    recipeHash?: string;
    hits: readonly RecallHitRecord[];
};
type RecallReadRecord = {
    eventKey: string;
    readAtMs: number;
    agentId: string;
    sessionId?: string;
    runId?: string;
    sourcePath: string;
    startLine?: number;
    lineCount?: number;
    status: "ok" | "not_found" | "unavailable";
};
type SkillEventContext = {
    createdAtMs: number;
    agentId: string;
    sessionId?: string;
    sessionKey?: string;
    runId?: string;
};
export type SkillRoutingRecord = SkillEventContext & {
    eventKey: string;
    recipeHash?: string;
    surface?: string;
    catalogRevision?: string;
    mode: "direct" | "search" | "fallback";
    candidateCount: number;
    emitted: readonly string[];
    scores: readonly {
        path: string;
        name: string;
        score: number;
    }[];
    inputTokens?: number;
    outputTokens?: number;
    elapsedMs?: number;
    outcome: string;
    /**
     * The exact request the router judged (secret-redacted and bounded by the whisperer), so the offline description
     * optimizer replays what routing really saw. Absent on historical rows.
     */
    requestText?: string;
    /** Host chat type of the routed turn (`direct` / `group` / `channel` / ...), for replay privacy filtering. */
    chatType?: string;
    /** Host-supplied sender identity of the routed turn, so person erasure reaches this row directly. */
    provider?: string;
    accountId?: string;
    senderId?: string;
};
type SkillOpenRecord = SkillEventContext & {
    skillPath: string;
    toolName: "read" | "skills_read";
    wasWhispered: boolean;
    wasPinned: boolean;
};
export type RecallLedgerEvent = {
    kind: "query";
    record: RecallQueryRecord;
} | {
    kind: "read";
    record: RecallReadRecord;
} | {
    kind: "skill_routing";
    record: SkillRoutingRecord;
} | {
    kind: "skill_open";
    record: SkillOpenRecord;
};
export type RecallPersonIdentity = {
    provider: string;
    senderId: string;
    accountId?: string;
};
/** Parses YYYY-MM-DD.md filenames (both `2026-11-20.md` under a rooted `memory/` source and `memory/2026-11-20.md`). */
export declare function parseDailyFilenameDateMs(path: string): number | undefined;
export declare function openRecallLedger(path: string): DatabaseSync;
/** Direct synchronous batch committer (also used in tests and standalone scripts). */
export declare function writeRecallBatch(path: string, events: readonly RecallLedgerEvent[], options?: {
    retentionDays?: number;
    nowMs?: number;
    prune?: boolean;
}): {
    written: number;
    pruned: number;
};
export type RecallPurgeResult = {
    queries: number;
    skillEvents: number;
};
/** Operator erasure for one person's recall history (queries, hits and linked skill events); never creates tables. */
export declare function purgeRecallPerson(path: string, identity: RecallPersonIdentity): RecallPurgeResult;
type WorkerRequestPayload = {
    kind: "batch";
    path: string;
    events: readonly RecallLedgerEvent[];
    options: {
        retentionDays: number;
        nowMs: number;
        prune: boolean;
    };
} | {
    kind: "purge";
    path: string;
    identity: RecallPersonIdentity;
} | {
    kind: "shutdown";
};
type WorkerRequest = WorkerRequestPayload & {
    id: number;
};
type WorkerResponse = {
    id: number;
    ok: true;
    result: {
        written: number;
        pruned: number;
    } | RecallPurgeResult | null;
} | {
    id: number;
    ok: false;
    error: string;
};
/**
 * Persistent worker handler exported by name so the single background worker thread
 * reuses open SQLite connections across batches without spinning up a V8 isolate per event.
 * @public loaded by name from the persistent worker thread
 */
export declare function createRecallWorkerHandler(): {
    handle: (request: WorkerRequest) => WorkerResponse;
    closeAll: () => void;
};
/**
 * Off-event-loop recall ledger writer backed by a single lazy persistent Worker thread.
 * `enqueue` is strictly O(1) and synchronous with zero SQLite I/O on the Gateway thread.
 */
export declare class RecallLedgerWriter {
    #private;
    constructor(options?: Pick<RecallLedgerConfig, "maxQueueSize" | "shutdownTimeoutMs"> & {
        retentionDays?: number;
        pruneIntervalMs?: number;
        onError?: (error: unknown) => void;
        onDrop?: () => void;
    });
    enqueue(dbPath: string, event: RecallLedgerEvent): boolean;
    /** Orders person erasure behind any previously accepted writes so queued events cannot resurrect deleted rows. */
    purgePerson(dbPath: string, identity: RecallPersonIdentity): Promise<RecallPurgeResult>;
    flush(): Promise<void>;
    /** Timeout 0 drains all accepted work before shutting down the worker. */
    close(timeoutMs?: number): Promise<void>;
    stats(): {
        enqueued: number;
        written: number;
        dropped: number;
        errors: number;
    };
}
export {};
