import type { AllowedDocumentPaths, QMDStore, VectorSearchTrace } from "@unblocklabs/qmd";
import type { QueryLane } from "./query-contract.js";
export declare class QmdLaneQueryError extends RangeError {
}
export declare function validateLaneQuery(query: string, lane: QueryLane): void;
export type LaneCandidateOptions = {
    signal?: AbortSignal;
    allowedPaths?: AllowedDocumentPaths;
    trace?: VectorSearchTrace;
    /** Set only for a native, file-backed store. */
    vectorDbPath?: string;
    /** Passages per lane before fusing lane rankings (default 10; `0` = the backend maximum). */
    candidatesPerLane?: number;
};
export declare function scanQueryVector(store: QMDStore, dbPath: string, query: string, limit: number, collections: string | string[], { signal, allowedPaths, trace }: LaneCandidateOptions): Promise<import("@unblocklabs/qmd").SearchResult[]>;
/** Discover the top passages for one lane before fusing lane rankings; each carries only its own lane's rank. */
export declare function discoverLaneCandidates(qmd: QMDStore, query: string, collection: string | string[], lane: QueryLane, options?: LaneCandidateOptions): Promise<{
    vector?: {
        score: number;
        rank: number;
    } | undefined;
    bm25?: {
        score: number;
        rank: number;
    } | undefined;
    ref?: import("@unblocklabs/qmd").PassageRef | undefined;
    file: string;
    body: string;
    bestChunk: string;
    bestChunkPos: number;
}[]>;
