import { DEFAULTS } from "./defaults.js";
import { o200kTokenIds } from "./o200k.js";

export type QueryLane = "lex" | "vec";
export type QueryPair = Record<QueryLane, string>;
export type QueryConversation = { history: { role: "user" | "assistant"; content: string }[]; currentRequest: string };
/** Serialized conversation budget (`DEFAULTS.queryContract`; `0` = unlimited). Must match what the query endpoint accepts. */
export const QUERY_CONTRACT = { revision: "o200k-v1", ...DEFAULTS.queryContract } as const;
export type ConversationLimits = { maxBytes: number; maxTokens: number };
const isEnabled = (limit: number) => limit > 0;
const exceeds = (size: number, limit: number) => isEnabled(limit) && size > limit;
export type Oversize = { capHit: "bytes" | "tokens"; serializedBytes: number; estimatedTokens: number | null };
export class QueryInputBudgetError extends Error {
  constructor(readonly diagnostics: Oversize, readonly source: "legacy_query_contract" | "judge_context") {
    super("Query input exceeds context budget");
    this.name = "QueryInputBudgetError";
  }
}

export function parseQueryPair(value: unknown): QueryPair {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== 2 || !("lex" in value) || !("vec" in value) ||
    typeof value.lex !== "string" || typeof value.vec !== "string" || !value.lex.trim() || !value.vec.trim()) {
    throw new Error("Expected exactly one nonempty lex/vec query pair");
  }
  return { lex: value.lex.trim(), vec: value.vec.trim() };
}

/** Escape template delimiters before budgeting the serialized conversation. */
const queryJson = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
export function serializeQueryConversation(conversation: QueryConversation): string {
  return queryJson({ history: conversation.history, currentRequest: conversation.currentRequest });
}

/** Bounded o200k_base IDs: exact for ordinary text, linear and conservative for long unbroken runs. */
export function queryTokenIds(text: string): number[] {
  return o200kTokenIds(text);
}

/** Fit whole-message suffixes in the caller's actual wire format; only the current request can cause rejection. */
export function fitConversation({ history, currentRequest }: QueryConversation, { maxBytes, maxTokens }: ConversationLimits,
  serialize: (value: unknown) => string = JSON.stringify):
  { status: "ok"; conversation: QueryConversation } | ({ status: "input_too_large" } & Oversize) {
  const suffix = (start: number) => ({ history: start ? history.slice(start) : history, currentRequest });
  if (!isEnabled(maxBytes) && !isEnabled(maxTokens)) return { status: "ok", conversation: suffix(0) };
  const current = serialize({ history: [], currentRequest });
  const serializedBytes = Buffer.byteLength(current);
  if (exceeds(serializedBytes, maxBytes)) return { status: "input_too_large", capHit: "bytes", serializedBytes, estimatedTokens: null };
  if (isEnabled(maxTokens)) {
    const estimatedTokens = queryTokenIds(current).length;
    if (exceeds(estimatedTokens, maxTokens)) return { status: "input_too_large", capHit: "tokens", serializedBytes, estimatedTokens };
  }
  let start = 0;
  if (isEnabled(maxBytes)) {
    let bytes = serializedBytes;
    for (start = history.length; start > 0; start--) {
      bytes += Buffer.byteLength(serialize(history[start - 1])) + Number(start < history.length);
      if (exceeds(bytes, maxBytes)) break;
    }
  }
  const fits = (index: number) => !exceeds(queryTokenIds(serialize(suffix(index))).length, maxTokens);
  if (isEnabled(maxTokens) && start < history.length && !fits(start)) {
    let end = history.length;
    while (end - start > 1) {
      const middle = Math.floor((start + end) / 2);
      if (fits(middle)) end = middle;
      else start = middle;
    }
    start = end;
  }
  return { status: "ok", conversation: suffix(start) };
}

export function prepareQueryConversation(history: QueryConversation["history"], currentRequest: string) {
  if (!currentRequest) throw new Error("Missing or unparseable current request");
  const result = fitConversation({ history, currentRequest }, {
    maxBytes: QUERY_CONTRACT.conversationBytes, maxTokens: QUERY_CONTRACT.conversationTokens,
  }, queryJson);
  if (result.status === "input_too_large") throw new QueryInputBudgetError(result, "legacy_query_contract");
  return { conversation: result.conversation, contextLimited: result.conversation.history.length < history.length };
}
