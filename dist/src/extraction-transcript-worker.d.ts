import { prepareExtractionChunk, type ExtractionChunkInput } from "./extraction-chunk.js";
import { extractionSessions, oodaExtractionSessions, readExtractionPage } from "./extraction-source.js";
type Source = {
    agentId: string;
    agentName: string;
    session: Parameters<typeof readExtractionPage>[2];
    syntheticInput: Parameters<typeof readExtractionPage>[6];
    maxEntryBytes?: number;
};
export type ExtractionTranscriptRequest = {
    op: "catalog";
    args: Parameters<typeof extractionSessions>;
} | {
    op: "ooda-catalog";
    chatTypes: Parameters<typeof oodaExtractionSessions>[1];
} | (Source & ({
    op: "chunk";
    input: ExtractionChunkInput;
} | {
    op: "verify";
    cursor: string;
}));
export type ExtractionTranscriptResult = ReturnType<typeof extractionSessions> | Awaited<ReturnType<typeof prepareExtractionChunk>> | {
    kind: Awaited<ReturnType<typeof readExtractionPage>>["kind"];
    cursor?: string;
};
export {};
