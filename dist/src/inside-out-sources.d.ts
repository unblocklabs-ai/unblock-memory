import { type TranscriptReadLimits } from "./agent-transcript.js";
import type { InsideOutTranscriptRequest, InsideOutTranscriptReply } from "./inside-out-transcript-worker.js";
import type { SyntheticInputFilterConfig } from "./synthetic-input.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";
/**
 * Marks a streamed live user turn whose `message.content` is already grading's visible text (a {@link UserTurnDecision}
 * `keep`). A symbol, never a JSON field: raw file/archive JSONL can never carry it, so those turns are always classified.
 */
export declare const INSIDE_OUT_PRECLASSIFIED: unique symbol;
type InsideOutEvent = {
    type: string;
    seq: number;
    id?: string;
    parentId?: string | null;
    targetId?: string | null;
    timestamp?: string;
    [INSIDE_OUT_PRECLASSIFIED]?: true;
    message?: {
        role: string;
        content?: unknown;
        timestamp?: number;
        channel?: string;
        provider?: string;
        model?: string;
        sourceChannel?: string;
        senderId?: string;
        openclawDeliveryMirror?: unknown;
        openclawMessageToolMirror?: unknown;
        provenance?: {
            kind?: string;
        };
        __openclaw?: {
            senderId?: string;
            senderIsOwner?: boolean;
            senderIdentity?: {
                id?: string;
                senderKind?: string;
                type?: string;
                pluginId?: string;
                accountId?: string;
            };
            transport?: {
                channel?: string;
                threadId?: string | number;
            };
        };
    };
};
/**
 * The message identity Inside Out stores as `message_id` for a live transcript row: the event id, or the hash of the
 * event exactly as {@link liveTranscriptEvent} builds it. Captain's Log joins grades on this, so ID-less events match.
 */
export declare function liveTranscriptMessageId(row: {
    eventJson: string;
    seq: number;
    createdAt: number;
}): string;
/**
 * The exclusions where grading skips an event without touching history, so dropping it while streaming is exact.
 * `provenance: false` leaves out the host-provenance carrier check: a user turn is first decided by grading's
 * {@link UserTurnClassifier} (which reads `message.provenance` too, so a cron carrier resets history exactly as it does
 * via `inputProvenance`), and only a turn it keeps is then dropped as a provenance carrier.
 */
export declare function ungraded(m: NonNullable<InsideOutEvent["message"]>, provenance?: boolean): boolean;
/**
 * Grading's decision for a user turn, shared by Inside Out's grader and the streaming visitor so both agree exactly:
 * `skip` leaves history untouched (a bare control reply); `reset` clears history without reading the body (synthetic
 * input under the configured policy, including `extraPrefixes`, any provenance/`display: false` carrier, or a decorated
 * prompt with no visible human text); `keep` grades only the returned visible text. A `threaded` reset is reached after
 * grading has tracked the turn's transport thread.
 */
export type UserTurnDecision = {
    action: "skip";
} | {
    action: "reset";
    threaded: boolean;
} | {
    action: "keep";
    text: string;
};
/** Grading's user-turn classifier (`userTurnClassifier` in `inside-out.ts`), passed in so this reader stays SDK-free. */
export type UserTurnClassifier = (message: Record<string, unknown>, event: Record<string, unknown>, text: string) => UserTurnDecision;
/** Timestamp for chronological sorting: user `message.timestamp` takes precedence over `event.timestamp`. */
export declare function eventTimestamp(event: Pick<InsideOutEvent, "timestamp" | "message">): number;
/**
 * Resolves a user turn using `classify` (or the preclassified text for streamed live turns) and applies
 * the post-classification provenance-carrier exclusion (`ungraded(m)`), returning `{ action: "skip" }` if excluded.
 */
export declare function resolveUserTurn(m: NonNullable<InsideOutEvent["message"]>, event: InsideOutEvent, text: string, classify: UserTurnClassifier): UserTurnDecision;
/** `lastSeq`: the highest source sequence read (live sources retain only gradeable events, so it can exceed theirs). */
export type InsideOutSource = {
    sessionId: string;
    channel: string;
    account: string;
    source: string;
    events: InsideOutEvent[];
    lastSeq?: number;
};
type SourceReader = InsideOutSourceRef & {
    read: () => InsideOutSource;
};
export type InsideOutSourceRef = {
    source: string;
    sessionId?: string;
    signature: string;
    revision: string;
    filePath?: string;
};
type Paths = {
    agentId: string;
    databasePath: string;
    sessionsDir?: string;
    sessionId?: string;
    transcriptSource?: TranscriptSourceDescriptor;
    reasoningModule?: string;
    /** Live-transcript read limits; `0`/omitted = unlimited, so long sessions are graded rather than skipped. */
    limits?: Omit<TranscriptReadLimits, "maxSeq">;
    /** Grading's exact user-turn classifier: every live user turn is decided by it while streaming. */
    classifyUserTurn: UserTurnClassifier;
};
export type InsideOutSourcePaths = Omit<Paths, "classifyUserTurn"> & {
    syntheticInput?: SyntheticInputFilterConfig;
};
export declare class InsideOutTranscriptUnavailable extends Error {
    readonly reason: "cold" | "oversized" | "unreadable" | "stale";
    constructor(reason: "cold" | "oversized" | "unreadable" | "stale");
}
export declare function openInsideOutTranscriptReader(paths: InsideOutSourcePaths, storePath: string, signal?: AbortSignal): {
    sources(errors: string[], unavailable?: {
        unreadable: number;
    }): AsyncGenerator<InsideOutSourceRef, void, unknown>;
    request(request: InsideOutTranscriptRequest): Promise<InsideOutTranscriptReply>;
    close: (reason?: unknown) => Promise<void>;
};
export declare function matchesInsideOutFileSignature(path: string, signature: string): boolean;
/** No age cutoff. Visit live sessions, then archives, then files, newest first within each tier. */
export declare function readInsideOutSources(paths: Paths, errors: string[]): AsyncGenerator<SourceReader>;
export {};
