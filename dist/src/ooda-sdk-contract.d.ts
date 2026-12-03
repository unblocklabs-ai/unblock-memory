export type TurnLane = "user" | "cron" | "heartbeat" | "subagent" | "api" | "cli";
export type ChatType = "channel" | "direct" | "group" | "internal";
type TrustTier = "trusted_operator" | "internal" | "external_untrusted" | "tool_output";
export interface Principal {
    medium: string;
    accountId?: string;
    userId?: string;
    userName?: string;
    channelId?: string;
    threadTs?: string;
    messageId?: string;
    chatType: ChatType;
    trustTier?: TrustTier;
    isBot?: boolean;
}
export interface ConversationRecord {
    conversationId: string;
    medium: string;
    accountId: string | null;
    chatType: ChatType;
    nativeChannelId: string | null;
    nativePeerId: string | null;
    threadId: string | null;
    label: string | null;
    createdAt: number;
    updatedAt: number;
}
export interface SessionRecord {
    sessionId: string;
    sessionKey: string;
    conversationId: string;
    lane: TurnLane;
    parentSessionId: string | null;
    activeLeafEventId: string | null;
    rewriteGeneration: string;
    status: "active" | "idle" | "archived";
    title: string | null;
    createdAt: number;
    updatedAt: number;
}
export interface EventVisibility {
    display?: string | null;
    isHidden?: boolean;
    isSynthetic?: boolean;
    taint?: string | null;
    provenanceKind?: string | null;
    sourceTool?: string | null;
    deliveryMirror?: boolean;
    attachments?: Array<{
        name?: string;
        mimeType?: string;
        localPath?: string;
    }>;
}
export interface CanonicalEvent {
    eventId: string;
    sessionId: string;
    seq: number;
    parentEventId: string | null;
    runId: string | null;
    kind: "user" | "assistant" | "tool_call" | "tool_result" | "receipt" | "system" | "compaction";
    role: "user" | "assistant" | "tool" | "system";
    senderId: string | null;
    senderName: string | null;
    trustTier: TrustTier;
    visibility: EventVisibility;
    payload: Record<string, unknown>;
    occurredAt: number;
    observedAt: number;
    idempotencyKey: string | null;
}
export interface ActiveBranchSnapshot {
    session: SessionRecord;
    conversation: ConversationRecord;
    rewriteGeneration: string;
    maxSeq: number;
    events: CanonicalEvent[];
}
export interface VisibleDeltaOptions {
    sessionId: string;
    cursor?: string | null;
    maxMessages?: number;
    maxBytes?: number;
}
export interface OodaTranscriptReader {
    readonly dbPath: string;
    readonly agentId: string;
    listSessions(opts?: {
        limit?: number;
        lane?: TurnLane;
        medium?: string;
    }): SessionRecord[];
    getSession(sessionId: string): SessionRecord | null;
    getConversation(conversationId: string): ConversationRecord | null;
    readActiveBranch(sessionId: string, opts?: {
        fromSeq?: number;
        limit?: number;
    }): ActiveBranchSnapshot | null;
    readVisibleDelta(opts: VisibleDeltaOptions): {
        status: "ok" | "reset" | "missing" | "unavailable";
        rewriteGeneration?: string;
        cursor: string | null;
        hasMore: boolean;
        events: CanonicalEvent[];
    };
}
export interface ToolCallContext {
    agentId: string;
    sessionId: string;
    sessionKey: string;
    conversationId: string;
    runId: string;
    lane: TurnLane;
    principal: Principal;
    workspace: string;
    signal?: AbortSignal;
}
interface JsonSchemaObject {
    type?: "object" | "string" | "number" | "integer" | "boolean" | "array" | "null" | string[];
    properties?: Record<string, JsonSchemaObject>;
    required?: string[];
    additionalProperties?: boolean | JsonSchemaObject;
    [key: string]: unknown;
}
export interface OodaTool {
    name: string;
    label: string;
    description: string;
    parameters: JsonSchemaObject;
    execute(params: Record<string, unknown>, ctx: ToolCallContext): Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        details?: Record<string, unknown>;
        isError?: boolean;
    }>;
}
export interface WakeContext extends Omit<ToolCallContext, "workspace"> {
    contextStrategy: "append" | "situated";
    prompt: string;
    recentEvents: CanonicalEvent[];
    deadlineMs: number;
}
export interface WakeContributor {
    readonly id: string;
    readonly lanes?: TurnLane[];
    readonly deadlineMs?: number;
    contribute(ctx: WakeContext): Promise<{
        contextBlocks?: string[];
    } | null>;
}
export interface OodaService {
    readonly id: string;
    start(): Promise<void>;
    stop(): Promise<void>;
}
export interface OodaPluginApi {
    readonly host: {
        readonly sdkApiVersion: number;
        readonly agentId: string;
        readonly workspace: string;
        readonly stateDir: string;
        readonly pluginConfig: Record<string, unknown>;
        readonly logger: {
            warn(msg: string, meta?: Record<string, unknown>): void;
        };
        readonly transcripts: OodaTranscriptReader;
        onTurnEnded(listener: (ev: {
            result: {
                sessionId: string;
            };
        }) => void | Promise<void>): () => void;
        onMessageCommitted(listener: (ev: {
            principal: Principal;
        }) => void | Promise<void>): () => void;
    };
    registerTool(tool: OodaTool): void;
    registerWakeContributor(contributor: WakeContributor): void;
    registerService(service: OodaService): void;
}
export interface OodaPluginDefinition {
    readonly manifest: {
        id: string;
        name: string;
        version: string;
        sdkApiVersion: number;
        entry: string;
    };
    register(api: OodaPluginApi): void | Promise<void>;
}
export {};
