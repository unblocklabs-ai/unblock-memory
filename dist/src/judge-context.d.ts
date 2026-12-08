import { type QueryConversation } from "./query-contract.js";
export declare const JUDGE_CONTEXT_VERSION: string;
export declare function selectJudgeConversation(input: QueryConversation, limits?: {
    maxBytes: number;
    maxTokens: number;
}): ({
    status: "input_too_large";
} & import("./query-contract.js").Oversize) | {
    version: string;
    status: "ok";
    conversation: QueryConversation;
};
export type SelectedJudgeConversation = Extract<ReturnType<typeof selectJudgeConversation>, {
    status: "ok";
}>;
