import { interactions } from "./inside-out.js";
import { type InsideOutSourceRef } from "./inside-out-sources.js";
export type InsideOutTranscriptRequest = {
    op: "next_source";
} | {
    op: "load";
    budget: number;
    after: number;
    rubric: string;
    retryIds?: Set<string>;
    reconcile?: boolean;
} | {
    op: "next_interaction";
} | {
    op: "identities";
    ids: Set<string>;
};
export type InsideOutTranscriptReply = {
    kind: "source";
    source?: InsideOutSourceRef;
    errors: string[];
} | {
    kind: "loaded";
    sessionId: string;
    lastSeq: number;
    staleGrades: [interactionId: string, rubric: string][];
} | {
    kind: "unavailable";
    reason: string;
} | {
    kind: "interaction";
    value?: ReturnType<typeof interactions> extends Generator<infer T> ? T : never;
    cached: number;
} | {
    kind: "identities";
    values: {
        messageId: string;
        channel: string;
        sender: string;
        human: string;
    }[];
};
