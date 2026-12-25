import type { ChatType } from "./config.js";
import { projectLoggieMessage } from "./loggie-projection.js";
import { type SyntheticInputFilterConfig } from "./synthetic-input.js";
export type SessionMetadata = {
    sessionId: string;
    provider?: string;
    chatType: ChatType;
    accountId?: string;
    conversationId?: string;
    threadId?: string;
    startedAt: number;
};
export type SessionProjectionInput = SessionMetadata & {
    label?: string;
    agentName: string;
    timezone: string;
    events: readonly {
        eventJson: string;
        createdAt: number;
    }[];
    syntheticInput?: SyntheticInputFilterConfig;
    /** Optional counters for this projection pass; never contains source text. */
    diagnostics?: {
        internalMessagesCleaned: number;
        attachmentsCleaned: number;
        attachmentBudgetSkipped: number;
    };
};
type ProjectedMessage = {
    role: "user" | "assistant";
    speaker: string;
    text: string;
    timestamp: number;
    meeting?: ReturnType<typeof projectLoggieMessage>;
};
export type SessionSnippetMessage = {
    type?: "user" | "assistant";
    name?: string;
    timestamp?: string;
    body: string;
    partial?: true;
};
/** Character offsets in the exact indexed projection; end excludes message separators. */
export type SessionMessageSpan = {
    type: "user" | "assistant";
    name: string;
    timestamp: string;
    timestampMs?: number;
    start: number;
    bodyStart: number;
    end: number;
};
export type SessionContextSpans = {
    message: {
        start: number;
        end: number;
        timestamp: string;
        timestampMs?: number;
    };
    turn: {
        start: number;
        end: number;
    };
};
export declare function projectMessage(row: SessionProjectionInput["events"][number], input: SessionProjectionInput): ProjectedMessage | undefined;
export declare function projectDecodedMessage(value: unknown, source: {
    createdAt: number;
}, input: Omit<SessionProjectionInput, "events" | "timezone">, event?: Record<string, unknown>): ProjectedMessage | undefined;
export declare function projectSession(input: SessionProjectionInput): string | undefined;
type SessionDocumentProjection = {
    content: string;
    messages: SessionMessageSpan[];
};
/**
 * Incremental projector: `add` decodes and projects one raw transcript row at a time and keeps only the compact
 * projected message, so a caller streaming rows (`AgentTranscriptReader.forEachActiveEvent`) never holds the raw
 * transcript. Retained text is detached (no V8 SlicedString pinning the decoded row) and Loggie retry copies are
 * deduplicated before retention: a hidden duplicate is never stored and a superseded copy is released immediately.
 */
export declare function createSessionProjector(input: Omit<SessionProjectionInput, "events">): {
    add(event: SessionProjectionInput["events"][number]): void;
    addMessageEvent(event: Record<string, unknown>, createdAt: number): void;
    finish(): SessionDocumentProjection | undefined;
};
export declare function projectSessionDocument(input: SessionProjectionInput): SessionDocumentProjection | undefined;
/** Legacy fallback only. New projections retain exact boundaries before rendering Markdown. */
export declare function parseSessionMessageSpans(content: string): SessionMessageSpan[];
export declare function sessionContextSpans(content: string, position: number, markers?: SessionMessageSpan[]): SessionContextSpans | undefined;
export declare function sessionSnippetMessages(content: string, selected: {
    text: string;
    position: number;
    sourceText?: string;
}, spans: readonly SessionMessageSpan[], identity?: {
    agentId: string;
    agentName: string;
}): SessionSnippetMessage[];
/** `hashSessionId` forces the reserved-namespace session component (the collision alternative for a literal id). */
export declare function sessionDocumentPath(metadata: SessionMetadata, hashSessionId?: boolean): string;
export declare function resolveTimezone(configured?: string): string;
/** Calendar arithmetic is local-date arithmetic, never a subtraction of 24 hours. */
export declare function localDateFormatter(timezone: string): (now: number) => string;
export {};
