import { AgentTranscriptReader } from "./agent-transcript.js";
import type { ChatType } from "./config.js";
import { classifySyntheticInput, type SyntheticInputFilterConfig } from "./synthetic-input.js";
/**
 * Transcript mechanics shared by the Captain's Log and Expectations Steward passes. Audience admission, per-pass filters
 * and malformed-event errors, session caps and message projection stay with each pass.
 */
export type TranscriptRole = "user" | "assistant";
export declare const UNSEEN_SEQUENCE = -1;
type ClassifiedInput = ReturnType<typeof classifySyntheticInput>;
/**
 * One session of the active-window query. `provider` / `accountId` / `senderId` are selected only with `identity`.
 * `earliestAt` is the earliest timestamp among its active events past the cursor in `[from, to]`: the true minimum
 * outstanding time, which a pass that cannot consume the session must not move its capture time past.
 */
export type ActiveSessionWindow = {
    sessionId: string;
    sessionKey: string;
    chatType: ChatType;
    conversationKind: ChatType | null;
    conversationLabel: string | null;
    latestSeq: number;
    latestAt: number;
    earliestAt: number;
    nativeChannelId: unknown;
    provider?: unknown;
    accountId?: unknown;
    senderId?: unknown;
    pooled?: number;
};
/** Each listed session's transcript rewrite generation (`transcript_rewrite_watermarks.generation`, `""` when unset). */
type SessionGenerations = ReadonlyMap<string, string>;
/**
 * Opens the live agent database read-only inside one snapshot transaction and lists every session with active-branch
 * events in `[from, to]` newer than its `cursor` sequence, whose chat type is not in `excludeChatTypes` (default
 * `["direct"]`), oldest activity first. Returns `empty` when no chat type remains or the database does not exist.
 *
 * The cursor is a keyed `Map` probed in JS, and each session's activity is one primary-key range scan of
 * `transcript_events` past its cursor sequence (active membership is an existence probe), so thousands of
 * already-consumed sessions cost one empty range probe each, never a quadratic `json_each` join. No timestamp shortcut:
 * a higher sequence can carry an earlier timestamp, so only the `[from, to]` predicate on each event decides.
 *
 * A configured database that does not exist returns `missing` (a pass's `sourceUnavailable` read), never a
 * certified-empty read: callers must not advance capture or sweep marks on it. A cold-archived session whose hot rows were deleted is still listed (its read
 * is `unavailable`) whenever its archive may hold unseen sequences in `[from, to]`, so it holds capture time.
 */
export declare function readActiveSessionWindows<T>(options: {
    databasePath: string;
    agentId: string;
    excludeChatTypes?: readonly ChatType[];
    from: number;
    to: number;
    identity?: boolean;
    cursor?: Readonly<Record<string, number>>;
}, empty: T, read: (windows: readonly ActiveSessionWindow[], reader: AgentTranscriptReader, generations: SessionGenerations) => T, missing?: T): T;
/**
 * Read-only re-check of a paged sweep's transcript snapshot before taking the memory write lock. Returns the
 * sessions whose evidence changed since the sweep read them — a watched session whose rewrite generation moved (or that
 * left the window), or any listed, non-`skip` session that still owes activity in `[from, to]` past what the sweep
 * consumed under the page reader's exact rule ({@link owedActivityProbe}: a hot active event, an unindexed event behind a
 * stale active index, or a cold archive that may hold an unseen sequence; one that newly entered the window included) —
 * or `undefined` when the database no longer exists. Indexed probes per session, on a `readOnly` connection: the agent
 * database is never write-locked. Keep the connection open just long enough to validate its cheap revision at commit.
 */
export declare function verifySweepSnapshotUnchanged(options: {
    databasePath: string;
    excludeChatTypes?: readonly ChatType[];
    from: number;
    to: number;
    /** Each watched session's rewrite generation as the sweep first read it. */
    generations: ReadonlyMap<string, string>;
    /** Per session, the sequence the sweep consumed it through. */
    consumed: Readonly<Record<string, number>>;
    /** Sessions the sweep never reads (automation, cron). */
    skip: (sessionKey: string) => boolean;
}): {
    changed: Set<string>;
    stillCurrent: () => boolean;
    close: () => void;
} | undefined;
/** Plain, structured-cloneable inputs of a pass's excerpt read (no runner, store or signal). */
export type StewardExcerptInput = {
    databasePath: string;
    agentId: string;
    excludeChatTypes?: readonly ChatType[];
    syntheticInput?: SyntheticInputFilterConfig;
    from: number;
    to: number;
    cursor: Readonly<Record<string, number>>;
    /** Partially consumed oversized messages: resume each at its redacted-text offset. */
    partial?: Readonly<Record<string, PartialMessage>>;
    /** `0` = unlimited. */
    maxSessions: number;
    maxCharsPerSession: number;
    /** Report rewrite generations (Expectations sweep pages): for these sessions and every session this read consumed. */
    watchGenerations?: readonly string[];
};
export type StewardExcerptPass = "captains-log" | "expectations";
/**
 * Resolves once every transcript worker spawned so far, including ones still terminating after an abort, has exited.
 * Shutdown awaits this so "stopped" means no steward thread still holds the agent database open.
 */
export declare function drainTranscriptWorkers(): Promise<void>;
/** Transcript worker threads spawned and not yet exited (diagnostics and tests). */
export declare function activeTranscriptWorkers(): number;
/**
 * Runs a pass's transcript read and excerpt extraction on a `worker_threads` worker with its own read-only SQLite
 * connection, so decompression and window queries never stall the gateway event loop. Abort terminates the worker
 * (tracked until it exits: see {@link drainTranscriptWorkers}). Compiled builds always run off-thread; only a source
 * (`.ts`) checkout whose harness cannot load a worker falls back to `inline`.
 */
export declare function runStewardExcerptRead<T>(pass: StewardExcerptPass, input: StewardExcerptInput, signal: AbortSignal | undefined, inline: () => T): Promise<T>;
/** A `cron` session key is an unattended run whenever the `cron_wrapper` family is filtered. */
export declare function isCronSessionKey(sessionKey: string, syntheticInput?: SyntheticInputFilterConfig): boolean;
/**
 * The host-visible text of one parsed transcript event, classified for synthetic input. Only user and assistant messages:
 * never hidden reasoning, and an explicit empty assistant display (`[]`) shows nothing even when raw content exists.
 * `undefined` for anything else, empty text, or text opening with `injectedContext`.
 */
export declare function visibleTranscriptMessage(parsed: unknown, injectedContext: RegExp, syntheticInput?: SyntheticInputFilterConfig): {
    role: TranscriptRole;
    input: ClassifiedInput;
} | undefined;
/** Compact and detached: never the decoded row (`eventJson`), whose image or tool payloads may dwarf the visible text. */
export type SessionCandidate = {
    role: TranscriptRole;
    text: string;
    seq: number;
    createdAt: number;
    messageId?: string;
};
/**
 * `ready`: the collected candidates; `overflowAt` is the earliest timestamp of an eligible message the character budget
 * left uncollected (its text is never retained). `automated`: a trusted automation turn marks the session as our own.
 * `unavailable`: the transcript could not be read (cold, stale, unreadable, oversized).
 */
export type SessionCandidateRead = {
    kind: "ready";
    candidates: SessionCandidate[];
    overflowAt?: number;
} | {
    kind: "automated";
} | {
    kind: "unavailable";
};
/** Short identity of a message's redacted text, so a resume offset is only reused against the same text. */
export declare function partialContentHash(redacted: string): string;
/**
 * Streams one session's active branch and collects the eligible visible messages (`seq > seenSeq`, in `[from, to]`, not
 * a routine ping), tracking unattended turns from the start. With a character budget, text collection stops once the
 * collected candidates exceed it, but every remaining event is still classified: a later automation marker still
 * disqualifies the session, and the earliest uncollected eligible message is reported as `overflowAt`. (Active
 * branches are root-to-leaf paths, so active order is sequence order — the order the budget consumes.)
 */
export declare function readSessionCandidates(reader: AgentTranscriptReader, sessionId: string, options: {
    seenSeq: number;
    from: number;
    to: number;
    maxChars: number;
    resume?: PartialMessage;
    classify: (eventJson: string) => ReturnType<typeof visibleTranscriptMessage>;
    automation: RegExp;
    routinePing: RegExp;
    /** Also record each candidate's Inside Out message id (computed now, while its row is in hand). */
    messageIds?: boolean;
}): SessionCandidateRead;
/**
 * The earliest timestamp a read still owes after consuming through `maxSeq`: unconsumed candidates and any budget
 * overflow. Timestamps are not sequence-ordered, so this is a true minimum, never the next sequence's time.
 */
export declare function outstandingAt(read: {
    candidates: readonly SessionCandidate[];
    overflowAt?: number;
}, maxSeq: number): number | undefined;
/**
 * The earliest in-window message still owed by the `windows` a session cap left unread (`Infinity` when every one of
 * them would be skipped anyway). Each window's `earliestAt` is exact, so capture time holds no further back than needed.
 */
export declare function earliestOwed(windows: readonly ActiveSessionWindow[], skipped: (window: ActiveSessionWindow) => boolean): number;
/**
 * A message only partly consumed under a character budget: `offset` redacted characters were already emitted.
 * `contentHash` identifies the redacted text the offset applies to; a rewritten message restarts at `0`.
 */
export type PartialMessage = {
    seq: number;
    offset: number;
    contentHash?: string;
};
/**
 * Consumes a sequence prefix of `candidates` (sorted in place by `seq`) under a per-session character budget (`0` =
 * unlimited), so the watermark never skips a message the budget excluded. Each text is redacted, then clipped to the
 * remaining budget (never below one whole code point). `maxSeq` is the last fully consumed sequence (else `seenSeq`).
 * A message larger than a whole budget is emitted in budget-sized slices across passes: `partial` names it, its resume
 * offset and its content hash, and `maxSeq` stays below it until its last slice is emitted. `resume` continues such a
 * slice when its text is unchanged. `drained` is false whenever any candidate (or any part of one) was not consumed.
 */
export declare function budgetSequencePrefix<T extends {
    text: string;
    seq: number;
}>(candidates: T[], maxChars: number, seenSeq: number, resume?: PartialMessage): {
    emitted: T[];
    maxSeq: number;
    partial?: PartialMessage;
    drained: boolean;
};
/** A redacted, human-readable channel label (`#name` when present); never for DMs or opaque native ids. */
export declare function humanChannelLabel(chatType: ChatType, rawLabel: string | null | undefined): string | undefined;
export {};
