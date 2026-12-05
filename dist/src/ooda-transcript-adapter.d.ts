import type { OodaTranscriptReader } from "@unblocklabs/ooda-sdk";
import type { NormalizedTranscriptDelta, NormalizedTranscriptMessage, NormalizedTranscriptSession, TranscriptSourceReader } from "./transcript-source.js";
export declare function projectOodaSession(session: NormalizedTranscriptSession, entries: readonly NormalizedTranscriptMessage[]): {
    path: string;
    citation: string;
    seq: number;
    createdAt: string;
    modifiedAt: string;
    title: string;
    content: string;
}[];
/** Adapts the host's canonical reader without taking ownership of it. */
export declare class OodaTranscriptAdapter implements TranscriptSourceReader {
    private readonly source;
    constructor(source: OodaTranscriptReader);
    listSessions(): import("@unblocklabs/ooda-sdk").SessionRecord[];
    /** A same-generation append leaves the indexed prefix valid. */
    isCurrent(snapshot: NormalizedTranscriptSession): boolean;
    readActiveBranch(sessionId: string): {
        session: NormalizedTranscriptSession;
        entries: NormalizedTranscriptMessage[];
    } | null;
    readVisibleDelta(options: Parameters<TranscriptSourceReader["readVisibleDelta"]>[0]): NormalizedTranscriptDelta;
}
