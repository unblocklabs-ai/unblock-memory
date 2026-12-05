import type { ActiveBranchSnapshot, CanonicalEvent, PublicOodaTranscriptReader } from "@unblocklabs/ooda-sdk";
import type { OodaTranscriptSourceDescriptor } from "./transcript-source.js";
export type OodaBranch = Omit<ActiveBranchSnapshot, "events">;
/** The public core reader owns all OODA database access and snapshot semantics. */
export declare class OodaTranscriptSource {
    readonly reader: PublicOodaTranscriptReader;
    private constructor();
    static open({ moduleUrl, dbPath }: OodaTranscriptSourceDescriptor): Promise<OodaTranscriptSource>;
    listSessions(): import("@unblocklabs/ooda-sdk").SessionRecord[];
    branchMetadata(sessionId: string): OodaBranch | null;
    isCurrent(branch: OodaBranch): boolean;
    /** Stream only visible messages within the captured prefix. A forward append does not invalidate that prefix. */
    scanVisible(branch: OodaBranch, visit: (event: CanonicalEvent) => void, { maxBytes, maxEvents, signal }?: {
        maxBytes?: number;
        maxEvents?: number;
        signal?: AbortSignal;
    }): Promise<"oversized" | "unreadable" | "stale" | "ready">;
    [Symbol.dispose](): void;
}
export declare function visibleOodaEvent(event: CanonicalEvent): boolean;
/** Normalize Pi and text-only runner messages; never let payload role/identity override the canonical envelope. */
export declare function oodaMessage(event: CanonicalEvent): {
    __openclaw: {
        senderId: string;
        senderName: string | null;
        senderIdentity: {
            id: string;
            senderKind: string;
        };
    } | undefined;
    provenance?: {
        kind: string;
        sourceTool: string | null | undefined;
    } | undefined;
    toolName?: unknown;
    toolCallId?: unknown;
    content: unknown;
    role: string;
    timestamp: number;
    senderId: string | null;
    senderName: string | null;
};
export declare function oodaMessageEvent(event: CanonicalEvent): {
    type: string;
    id: string;
    seq: number;
    timestamp: number;
    observedAt: number;
    runId: string | null;
    kind: import("@unblocklabs/ooda-sdk").CanonicalEventKind;
    message: {
        __openclaw: {
            senderId: string;
            senderName: string | null;
            senderIdentity: {
                id: string;
                senderKind: string;
            };
        } | undefined;
        provenance?: {
            kind: string;
            sourceTool: string | null | undefined;
        } | undefined;
        toolName?: unknown;
        toolCallId?: unknown;
        content: unknown;
        role: string;
        timestamp: number;
        senderId: string | null;
        senderName: string | null;
    };
};
