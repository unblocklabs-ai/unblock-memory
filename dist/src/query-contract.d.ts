export type QueryLane = "lex" | "vec";
export type QueryPair = Record<QueryLane, string>;
export type QueryConversation = {
    history: {
        role: "user" | "assistant";
        content: string;
    }[];
    currentRequest: string;
};
/** Serialized conversation budget (`DEFAULTS.queryContract`; `0` = unlimited). Must match what the query endpoint accepts. */
export declare const QUERY_CONTRACT: {
    readonly conversationBytes: number;
    readonly conversationTokens: number;
    readonly revision: "o200k-v1";
};
export type ConversationLimits = {
    maxBytes: number;
    maxTokens: number;
};
export type Oversize = {
    capHit: "bytes" | "tokens";
    serializedBytes: number;
    estimatedTokens: number | null;
};
export declare class QueryInputBudgetError extends Error {
    readonly diagnostics: Oversize;
    readonly source: "legacy_query_contract" | "judge_context";
    constructor(diagnostics: Oversize, source: "legacy_query_contract" | "judge_context");
}
export declare function parseQueryPair(value: unknown): QueryPair;
export declare function serializeQueryConversation(conversation: QueryConversation): string;
/** Bounded o200k_base IDs: exact for ordinary text, linear and conservative for long unbroken runs. */
export declare function queryTokenIds(text: string): number[];
/** Fit whole-message suffixes in the caller's actual wire format; only the current request can cause rejection. */
export declare function fitConversation({ history, currentRequest }: QueryConversation, { maxBytes, maxTokens }: ConversationLimits, serialize?: (value: unknown) => string): {
    status: "ok";
    conversation: QueryConversation;
} | ({
    status: "input_too_large";
} & Oversize);
export declare function prepareQueryConversation(history: QueryConversation["history"], currentRequest: string): {
    conversation: QueryConversation;
    contextLimited: boolean;
};
