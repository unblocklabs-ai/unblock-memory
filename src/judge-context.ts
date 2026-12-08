import { DEFAULTS } from "./defaults.js";
import { fitConversation, QUERY_CONTRACT, type ConversationLimits, type QueryConversation } from "./query-contract.js";

const judgeLimits = {
  maxBytes: DEFAULTS.memoryWhisperer.judgeConversationMaxBytes, maxTokens: DEFAULTS.memoryWhisperer.judgeConversationMaxTokens,
};
const version = ({ maxTokens, maxBytes }: ConversationLimits) => `whole-messages-v1:${QUERY_CONTRACT.revision}:${maxTokens}:${maxBytes}`;
export const JUDGE_CONTEXT_VERSION = version(judgeLimits);

export function selectJudgeConversation(input: QueryConversation, limits = judgeLimits) {
  const selection = fitConversation(input, limits);
  return selection.status === "ok" ? { ...selection, version: version(limits) } : selection;
}
export type SelectedJudgeConversation = Extract<ReturnType<typeof selectJudgeConversation>, { status: "ok" }>;
