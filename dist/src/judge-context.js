import { DEFAULTS } from "./defaults.js";
import { fitConversation, QUERY_CONTRACT } from "./query-contract.js";
const judgeLimits = {
    maxBytes: DEFAULTS.memoryWhisperer.judgeConversationMaxBytes, maxTokens: DEFAULTS.memoryWhisperer.judgeConversationMaxTokens,
};
const version = ({ maxTokens, maxBytes }) => `whole-messages-v1:${QUERY_CONTRACT.revision}:${maxTokens}:${maxBytes}`;
export const JUDGE_CONTEXT_VERSION = version(judgeLimits);
export function selectJudgeConversation(input, limits = judgeLimits) {
    const selection = fitConversation(input, limits);
    return selection.status === "ok" ? { ...selection, version: version(limits) } : selection;
}
