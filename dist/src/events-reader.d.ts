import type { ChatType } from "./config.js";
type Access = {
    databasePath: string;
    agentId: string;
    databaseAgentId?: string;
    allowedChatTypes: readonly ChatType[];
    callerSessionId?: string;
    callerSessionKey?: string;
    sessionVisible?: (row: {
        key: string;
        requesterKey?: string;
    }) => boolean;
    includeAutomation?: boolean;
};
type Filters = {
    channel?: string;
    chatType?: ChatType;
    since?: string;
    until?: string;
};
type Page = {
    limit?: number;
    offset?: number;
};
type Role = "user" | "assistant";
type Unavailable = {
    status: "unavailable";
    reason: string;
};
export declare function listEventSessions(input: Access & Filters & Page & {
    nameContains?: string;
}): Unavailable | {
    status: "ok";
    sessions: {
        sessionId: string;
        sessionKey: string | null;
        displayName: string | null;
        channel: string | null;
        chatType: "channel" | "group" | "direct" | null;
        startedAt: number;
        updatedAt: number;
        activeEventCount: number;
        isCold: boolean;
    }[];
    total: number;
    hasMore: boolean;
};
export declare function searchEventTranscripts(input: Access & Filters & Page & {
    sessionId?: string;
    query: string;
    role?: Role;
    sort?: "relevance" | "newest" | "oldest";
    maxExcerptChars?: number;
}): Unavailable | {
    status: "unavailable";
    reason: string;
    hits?: undefined;
    totalMatched?: undefined;
    hasMore?: undefined;
    queryMode?: undefined;
    skipped?: undefined;
} | {
    status: "ok";
    hits: {
        messageId: string | null;
        snippet: string;
        channel: string | null;
        chatType: "channel" | "group" | "direct" | null;
        displayName: string | null;
        sessionId: string;
        role: "user" | "assistant";
        timestamp: number;
        score: number;
    }[];
    totalMatched: number;
    hasMore: boolean;
    queryMode: "fts5" | "literal_fallback";
    skipped: {
        cold: number;
        stale: number;
    };
    reason?: undefined;
};
type ReadEvent = {
    seq: number;
    activePosition: number;
    messageId: string | null;
    timestamp: number;
    role: Role | "toolResult";
    text?: string;
    toolName?: string;
    toolCalls?: {
        toolName: string;
        args?: string;
    }[];
    truncated?: true;
};
export declare function readSessionEvents(input: Access & {
    sessionId: string;
    fromSeq?: number;
    toSeq?: number;
    aroundMessageId?: string;
    radius?: number;
    fromPosition?: number;
    toPosition?: number;
    limit?: number;
    includeTools?: boolean;
    maxChars?: number;
    maxEvents?: number;
}): Unavailable | {
    status: "not_found";
    events?: undefined;
    truncated?: undefined;
    range?: undefined;
    activeRange?: undefined;
    totalActiveEvents?: undefined;
} | {
    status: "cold" | "oversized" | "unreadable" | "stale";
    events?: undefined;
    truncated?: undefined;
    range?: undefined;
    activeRange?: undefined;
    totalActiveEvents?: undefined;
} | {
    status: "anchor_not_found";
    events?: undefined;
    truncated?: undefined;
    range?: undefined;
    activeRange?: undefined;
    totalActiveEvents?: undefined;
} | {
    status: "ok";
    events: ReadEvent[];
    truncated: boolean;
    range: {
        fromSeq: number | null;
        toSeq: number | null;
    };
    activeRange: {
        fromPosition: number | null;
        toPosition: number | null;
    };
    totalActiveEvents: number;
};
export {};
