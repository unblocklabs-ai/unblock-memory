export type OpenClawTranscriptSourceDescriptor = {
    kind: "openclaw";
    dbPath: string;
    agentId: string;
    sessionsDir?: string;
};
/** @public Worker input for the off-thread OODA reader. */
export type OodaTranscriptSourceDescriptor = {
    kind: "ooda";
    moduleUrl: string;
    dbPath: string;
    agentId: string;
};
/** Structured-cloneable worker input; no host runtime or open database handles. */
export type TranscriptSourceDescriptor = OpenClawTranscriptSourceDescriptor | OodaTranscriptSourceDescriptor;
export interface NormalizedTranscriptSession {
    sessionId: string;
    sessionKey: string;
    conversationId: string;
    medium: string;
    accountId: string | null;
    chatType: "direct" | "channel" | "group" | "internal";
    nativeChannelId: string | null;
    nativePeerId: string | null;
    threadId: string | null;
    rewriteGeneration: string;
    activeLeafEventId: string | null;
    maxSeq: number;
    createdAt: number;
    updatedAt: number;
}
export interface NormalizedTranscriptMessage {
    eventId: string;
    seq: number;
    kind: string;
    role: string;
    senderId: string | null;
    senderName: string | null;
    occurredAt: number;
    observedAt: number;
    visibility: {
        isHidden?: boolean;
        isSynthetic?: boolean;
        isBot?: boolean;
        deliveryMirror?: boolean;
    };
    text: string;
}
export interface NormalizedTranscriptDelta {
    status: "ok" | "reset" | "missing" | "unavailable";
    rewriteGeneration?: string;
    cursor: string | null;
    hasMore: boolean;
    entries: NormalizedTranscriptMessage[];
}
type Awaitable<T> = T | Promise<T>;
export interface TranscriptSourceReader {
    readActiveBranch(sessionId: string): Awaitable<{
        session: NormalizedTranscriptSession;
        entries: NormalizedTranscriptMessage[];
    } | null>;
    readVisibleDelta(options: {
        sessionId: string;
        cursor?: string | null;
        maxMessages?: number;
        maxBytes?: number;
    }): Awaitable<NormalizedTranscriptDelta>;
}
export {};
