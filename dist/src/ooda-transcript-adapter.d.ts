import type { CanonicalEvent, ChatType, OodaTranscriptReader } from "@unblocklabs/ooda-sdk";
export interface OodaSession {
    sessionId: string;
    sessionKey: string;
    conversationId: string;
    medium: string;
    channel: string;
    accountId: string | null;
    chatType: ChatType;
    nativeChannelId: string | null;
    nativePeerId: string | null;
    threadId: string | null;
    rewriteGeneration: string;
    activeLeafEventId: string | null;
    createdAt: number;
    updatedAt: number;
}
export type OodaSessionSnapshot = OodaSession & {
    maxSeq: number;
};
export type OodaTranscriptEntry = Pick<CanonicalEvent, "eventId" | "seq" | "role" | "senderId" | "senderName" | "occurredAt" | "observedAt" | "visibility"> & {
    kind: CanonicalEvent["kind"];
    text: string;
};
export interface OodaVisibleDelta {
    status: "ok" | "reset" | "missing" | "unavailable";
    rewriteGeneration?: string;
    cursor: string | null;
    hasMore: boolean;
    entries: OodaTranscriptEntry[];
}
export declare function isVisibleOodaMessage(e: OodaTranscriptEntry): boolean;
export declare function projectOodaSession(session: OodaSession, entries: readonly OodaTranscriptEntry[]): {
    path: string;
    citation: string;
    seq: number;
    createdAt: string;
    modifiedAt: string;
    title: string;
    content: string;
}[];
/** Borrows a host reader or owns a dedicated read-only SQLite handle. Never mutates the event log. */
export declare class OodaSqliteTranscriptAdapter {
    #private;
    private readonly source;
    constructor(source: string | OodaTranscriptReader);
    listSessions(): OodaSession[];
    /** A same-generation append leaves the indexed prefix valid. */
    isCurrent(snapshot: OodaSessionSnapshot): boolean;
    readActiveBranch(sessionId: string): {
        session: OodaSessionSnapshot;
        entries: OodaTranscriptEntry[];
    } | null;
    /** maxBytes bounds UTF-8 text bytes. An indivisible oversized message can be retried with a larger budget. */
    readVisibleDelta({ sessionId, cursor, maxMessages, maxBytes }: Parameters<OodaTranscriptReader["readVisibleDelta"]>[0]): OodaVisibleDelta;
    close(): void;
}
