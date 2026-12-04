import type { VectorSearchResult } from "@unblocklabs/qmd";
import type { indexMeetingPassages } from "./loggie-projection.js";
import { type SessionMessageSpan } from "./session-projector.js";
export declare const MEMORY_PASSAGE_CHARS: number;
type Passage = Pick<VectorSearchResult, "body" | "bestChunk" | "chunkPos" | "chunkLen">;
type PassageContext = {
    messages?: SessionMessageSpan[];
    meeting?: ReturnType<typeof indexMeetingPassages>;
};
/** Offset lookup shared by every hit on a document in a search job. */
export declare function indexPassageLines(body: string): (position: number, text: string) => {
    startLine: number;
    endLine: number;
};
/** Preserve a complete match and, when it fits, its whole turn/message context. */
export declare function expandSessionSearchHit(result: Passage, maxTokens: number, countTokens: (text: string) => Promise<number>, maxChars?: number, context?: PassageContext): Promise<{
    text: string;
    position: number;
    sourceText?: string;
}>;
/** Render a complete passage within the shared search and Whisperer excerpt limit. */
export declare function renderMemoryPassage(result: Passage, context?: PassageContext): Promise<{
    sourceText: string;
    text: string;
    position: number;
} | undefined>;
export {};
