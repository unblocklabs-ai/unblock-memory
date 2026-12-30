import type { DatabaseSync } from "node:sqlite";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { type ExpectationChatType } from "./expectations-store.js";
import { type PersistedWakeWhisperer } from "./whisperer-prompt.js";
/** Narrowest to widest. Relevance only: every scope still applies the audience authorization below it. */
export declare const EXPECTATION_RELEVANCE_SCOPES: readonly ["session", "conversation", "audience"];
type RelevanceScope = typeof EXPECTATION_RELEVANCE_SCOPES[number];
export type ExpectationsWhispererConfig = {
    enabled: boolean;
    maxHints: number;
    cooldownTurns: number;
    dueLeadMs: number;
    maxPayloadChars: number;
    includeWorkspaceBlockers: boolean;
    /** Let a widened operator DM show other audiences' rows merely because they are due or overdue. */
    includeForeignOverdueInDirect: boolean;
    /**
     * Which session-derived expectations a turn may show: those grounded in its own session, in its conversation (thread),
     * or any in its audience. Rows that cite no session (manual items, people todos) are never filtered. Omitted: `session`
     * when the host persists the wake context, except on cron and heartbeat turns; `audience` everywhere else. That implicit
     * `session` leaves alone the other audiences' rows a widened operator DM sees: they never cite its session, and the
     * operator already opted into them. An explicit scope applies to them too.
     */
    relevanceScope?: RelevanceScope;
};
export declare const EXPECTATIONS_WHISPERER_DEFAULTS: Readonly<Omit<ExpectationsWhispererConfig, "relevanceScope">>;
type TurnAudience = {
    chatType?: ExpectationChatType;
    /** The conversation's native id (scopes channel/group audiences). */
    channelId?: string;
    /** Every channel id the host exposed for this turn (`nativeChannelId`, `chatId`, `channelContext.chat.id`, `channelId`). */
    channelIds?: readonly string[];
    channelLabel?: string;
    provider?: string;
    accountId?: string;
    senderId?: string;
};
export type ExpectationsQuery = TurnAudience & {
    agentId: string;
    nowMs: number;
    prompt?: string;
    personId?: string;
    dueLeadMs?: number;
    includeWorkspaceBlockers?: boolean;
    includeForeignOverdueInDirect?: boolean;
    /** Read every audience. Honored only on a direct (private) turn: a shared turn never sees another audience's rows. */
    allAudiences?: boolean;
    /** Keep the triggered rows relevant to this turn. Called once per read with all of them. Omitted: every one is. */
    relevant?: <T extends Grounding>(candidates: readonly T[]) => readonly T[];
};
/** `sessionRefs` is empty for a row that cites no session. */
type Grounding = {
    sessionRefs: readonly string[];
    foreignAudience: boolean;
};
type ExpectationKind = "commitment" | "prediction" | "blocker" | "decision_outcome" | "todo";
type Reason = "channel_match" | "person_match" | "due_or_overdue" | "active_blocker" | "keyword_match";
type HintStatus = "overdue" | "due_soon" | "open";
type TriggeredExpectation = {
    id: string;
    kind: ExpectationKind;
    status: HintStatus;
    dueAtMs: number | null;
    channel: string | null;
    subject: string | null;
    summary: string;
    expectedState: string;
    reasons: Reason[];
    createdAtMs: number;
    updatedAtMs: number;
};
/** Return eligible, triggered open rows in display order. Does not write or apply session/payload limits. */
export declare function selectTriggeredExpectations(db: DatabaseSync, query: ExpectationsQuery): TriggeredExpectation[];
export declare function createExpectationsWhisperer(api: Pick<OpenClawPluginApi, "on"> & Partial<Pick<OpenClawPluginApi, "logger">>, dbPathForAgent: (agentId: string) => string, config?: Partial<ExpectationsWhispererConfig> & {
    busyTimeoutMs?: number;
    allAudiences?: (conversationId: string) => boolean;
    /**
     * The conversation (thread) of each session, leaving out unknown ones. Throws when the transcripts cannot be read.
     * Without it, `conversation` scope matches the current session only.
     */
    resolveSessionConversations?: (agentId: string, sessionIds: readonly string[]) => ReadonlyMap<string, string>;
}): PersistedWakeWhisperer;
export {};
