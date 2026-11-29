import type { AllowedDocumentPaths, QMDStore, VectorSearchTrace } from "@unblocklabs/qmd";
import type { QueryLane } from "./query-contract.js";
/** Per-lane discovery depth when a caller omits `retrieval.candidatesPerLane` (`defaults.json`; bundled 10). */
export declare const DEFAULT_CANDIDATES_PER_LANE: number;
/** QMD's maximum exact discovery depth; `candidatesPerLane: 0` asks for it. */
export declare const MAX_CANDIDATES_PER_LANE = 1500;
export type LaneCandidateOptions = {
    signal?: AbortSignal;
    allowedPaths?: AllowedDocumentPaths;
    trace?: VectorSearchTrace;
    /** Passages per lane before fusing lane rankings (default 10; `0` = the backend maximum). */
    candidatesPerLane?: number;
};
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
