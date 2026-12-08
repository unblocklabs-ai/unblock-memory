import { DEFAULTS } from "./defaults.js";
import { o200kTokenIds } from "./o200k.js";
/** Serialized conversation budget (`DEFAULTS.queryContract`; `0` = unlimited). Must match what the query endpoint accepts. */
export const QUERY_CONTRACT = { revision: "o200k-v1", ...DEFAULTS.queryContract };
const isEnabled = (limit) => limit > 0;
const exceeds = (size, limit) => isEnabled(limit) && size > limit;
export class QueryInputBudgetError extends Error {
    diagnostics;
    source;
    constructor(diagnostics, source) {
        super("Query input exceeds context budget");
        this.diagnostics = diagnostics;
        this.source = source;
        this.name = "QueryInputBudgetError";
    }
}
export function parseQueryPair(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 2 || !("lex" in value) || !("vec" in value) ||
        typeof value.lex !== "string" || typeof value.vec !== "string" || !value.lex.trim() || !value.vec.trim()) {
        throw new Error("Expected exactly one nonempty lex/vec query pair");
    }
    return { lex: value.lex.trim(), vec: value.vec.trim() };
}
/** Escape template delimiters before budgeting the serialized conversation. */
const queryJson = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");
export function serializeQueryConversation(conversation) {
    return queryJson({ history: conversation.history, currentRequest: conversation.currentRequest });
}
/** Bounded o200k_base IDs: exact for ordinary text, linear and conservative for long unbroken runs. */
export function queryTokenIds(text) {
    return o200kTokenIds(text);
}
/** Fit whole-message suffixes in the caller's actual wire format; only the current request can cause rejection. */
export function fitConversation({ history, currentRequest }, { maxBytes, maxTokens }, serialize = JSON.stringify) {
    const suffix = (start) => ({ history: start ? history.slice(start) : history, currentRequest });
    if (!isEnabled(maxBytes) && !isEnabled(maxTokens))
        return { status: "ok", conversation: suffix(0) };
    const current = serialize({ history: [], currentRequest });
    const serializedBytes = Buffer.byteLength(current);
    if (exceeds(serializedBytes, maxBytes))
        return { status: "input_too_large", capHit: "bytes", serializedBytes, estimatedTokens: null };
    if (isEnabled(maxTokens)) {
        const estimatedTokens = queryTokenIds(current).length;
        if (exceeds(estimatedTokens, maxTokens))
            return { status: "input_too_large", capHit: "tokens", serializedBytes, estimatedTokens };
    }
    let start = 0;
    if (isEnabled(maxBytes)) {
        let bytes = serializedBytes;
        for (start = history.length; start > 0; start--) {
            bytes += Buffer.byteLength(serialize(history[start - 1])) + Number(start < history.length);
            if (exceeds(bytes, maxBytes))
                break;
        }
    }
    const fits = (index) => !exceeds(queryTokenIds(serialize(suffix(index))).length, maxTokens);
    if (isEnabled(maxTokens) && start < history.length && !fits(start)) {
        let end = history.length;
        while (end - start > 1) {
            const middle = Math.floor((start + end) / 2);
            if (fits(middle))
                end = middle;
            else
                start = middle;
        }
        start = end;
    }
    return { status: "ok", conversation: suffix(start) };
}
export function prepareQueryConversation(history, currentRequest) {
    if (!currentRequest)
        throw new Error("Missing or unparseable current request");
    const result = fitConversation({ history, currentRequest }, {
        maxBytes: QUERY_CONTRACT.conversationBytes, maxTokens: QUERY_CONTRACT.conversationTokens,
    }, queryJson);
    if (result.status === "input_too_large")
        throw new QueryInputBudgetError(result, "legacy_query_contract");
    return { conversation: result.conversation, contextLimited: result.conversation.history.length < history.length };
}
