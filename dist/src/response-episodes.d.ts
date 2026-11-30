import { type ResponseAuditConfig } from "./response-config.js";
import { type WorkerTracker } from "./worker-threads.js";
export declare const RESPONSE_EXTRACTOR_VERSION = 7;
type Row = {
    seq: number;
    eventJson: string;
    createdAt: number;
};
export type ResponseSession = {
    sessionId: string;
    accountId: string;
    chatType: string;
    conversationId: string;
};
type Text = {
    seq: number;
    role: "user" | "assistant";
    text: string;
};
export type ResponseEpisode = {
    id: string;
    inputHash: string;
    session: ResponseSession;
    senderId: string;
    thread: string;
    timestamp: number;
    model: string;
    before: Text[];
    request: Text[];
    answer: Text[];
    feedback: Text[];
    followup: {
        status: "pending" | "complete" | "partial" | "unavailable" | "oversized";
        messages: Text[];
    };
    memorySearchCalls: number;
    contextLimited: boolean;
};
type ResponseCoverage = {
    completedResponses: number;
    eligible: number;
    noFeedback: number;
    pendingFeedback: number;
    oversized: number;
    filteredEvents: number;
};
/** Never deduce human identity from text or the user role alone. */
export declare function responseEpisodes(session: ResponseSession, rows: readonly Row[], config: ResponseAuditConfig): {
    episodes: ResponseEpisode[];
    coverage: ResponseCoverage;
};
/** Bounded, read-only active transcript snapshot; cold history is deferred, inactive branches excluded. */
export declare class ResponseTranscriptReader {
    #private;
    constructor(path: string, agentId: string);
    sessions(config: ResponseAuditConfig, now: number, after?: string, signal?: AbortSignal): Promise<{
        sessions: ResponseSession[];
        oversizedSessionIds: Set<string>;
    }>;
    /** null = confirmed absent/ineligible; undefined = unavailable/over budget, never evidence of deletion. */
    read(input: ResponseSession | string, config: ResponseAuditConfig): (ReturnType<typeof responseEpisodes> & {
        revision: string;
    }) | null | undefined;
    read(input: ResponseSession | string, config: ResponseAuditConfig, previousRevision: string | undefined): (ReturnType<typeof responseEpisodes> & {
        revision: string;
    }) | {
        unchanged: true;
        revision: string;
    } | null | undefined;
    close(): void;
}
type ResponseSessions = Awaited<ReturnType<ResponseTranscriptReader["sessions"]>>;
type ResponseRead = ReturnType<ResponseTranscriptReader["read"]>;
/** One read-only transcript request: candidate discovery, or one session's streamed episode read. */
export type ResponseTranscriptRequest = {
    op: "sessions";
    config: ResponseAuditConfig;
    now: number;
    after: string;
} | {
    op: "read";
    input: ResponseSession | string;
    config: ResponseAuditConfig;
    previousRevision?: string;
};
/** `response-episodes-worker` `workerData`. */
export type ResponseTranscriptWorkerData = {
    databasePath: string;
    agentId: string;
    request: ResponseTranscriptRequest;
};
/** Runs one request on its own read-only connection (the worker's body, and the source-checkout inline fallback). */
export declare function runResponseTranscriptRequest({ databasePath, agentId, request }: ResponseTranscriptWorkerData, signal?: AbortSignal): Promise<ResponseSessions | ResponseRead>;
/**
 * Response Audit's transcript access off the gateway event loop: candidate discovery and each session read run on a
 * short-lived `worker_threads` worker with its own read-only SQLite connection (`query_only`), streaming decoded rows
 * straight into the extractor. A worker lives only for one request, so runtime drains never wait on inference between
 * reads. Abort terminates the in-flight worker (tracked by `workers` until it exits) and rejects with the abort reason.
 * Compiled builds always run off-thread; only a source (`.ts`) checkout whose harness cannot load a worker runs inline.
 */
export declare class ResponseTranscriptSource {
    #private;
    constructor(databasePath: string, agentId: string, options?: {
        signal?: AbortSignal;
        workers?: WorkerTracker;
    });
    sessions(config: ResponseAuditConfig, now: number, after?: string): Promise<ResponseSessions>;
    /** null = confirmed absent/ineligible; undefined = unavailable/over budget, never evidence of deletion. */
    read(input: ResponseSession | string, config: ResponseAuditConfig, previousRevision?: string): Promise<ResponseRead>;
}
export {};
