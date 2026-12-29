import { type QueryConversation, type QueryPair } from "./query-contract.js";
import { type SyntheticInputFilterConfig } from "./synthetic-input.js";
/** Preserve whole visible messages and the complete current request, never tool/thinking text. */
export declare function visibleQueryConversation(prompt: string, messages: readonly unknown[], currentUserMessage?: string, syntheticInput?: SyntheticInputFilterConfig): QueryConversation;
export declare function queryConversation(prompt: string, messages: readonly unknown[], currentUserMessage?: string): QueryConversation;
/** Deterministic query pair used when the resident query API fails or times out. */
export declare function fallbackQueries(conversation: QueryConversation): QueryPair;
export declare class QueryApiError extends Error {
    readonly code: "credentials" | "http_error" | "invalid_response" | "timeout" | "unavailable";
    readonly status?: number | undefined;
    constructor(code: "credentials" | "http_error" | "invalid_response" | "timeout" | "unavailable", status?: number | undefined);
}
/** Resolved `memoryWhisperer.api` settings for the optional query-model API. */
export type QueryApiConfig = {
    endpoint: string;
    apiKeyFile?: string;
};
/** The host owns model warmth/lifecycle; the plugin only sends bounded, cancellable requests. */
export declare class ApiQueryGenerator {
    private readonly config;
    constructor(config: QueryApiConfig);
    generate(conversation: QueryConversation, signal: AbortSignal): Promise<QueryPair>;
}
