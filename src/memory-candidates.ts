import type { AllowedDocumentPaths, QMDStore, VectorSearchTrace } from "@unblocklabs/qmd";
import { DEFAULTS } from "./defaults.js";
import type { QueryLane } from "./query-contract.js";

/** Per-lane discovery depth when a caller omits `retrieval.candidatesPerLane` (`defaults.json`; bundled 10). */
const DEFAULT_CANDIDATES_PER_LANE = DEFAULTS.retrieval.candidatesPerLane;
/** QMD's maximum exact discovery depth; `candidatesPerLane: 0` asks for it. */
const MAX_CANDIDATES_PER_LANE = 1500;
// Mirrors @unblocklabs/qmd's discoverCandidates query/intent contract (UTF-16 length).
const MAX_QMD_LANE_QUERY_CHARS = 12_000;

export class QmdLaneQueryError extends RangeError {}

export function validateLaneQuery(query: string, lane: QueryLane): void {
  if (query.length > MAX_QMD_LANE_QUERY_CHARS) {
    throw new QmdLaneQueryError(`memory_search ${lane === "lex" ? "bm25Query" : "vectorQuery"} exceeds QMD's ${MAX_QMD_LANE_QUERY_CHARS}-character limit`);
  }
}

export type LaneCandidateOptions = {
  signal?: AbortSignal;
  allowedPaths?: AllowedDocumentPaths;
  trace?: VectorSearchTrace;
  /** Passages per lane before fusing lane rankings (default 10; `0` = the backend maximum). */
  candidatesPerLane?: number;
};

function laneDepth(candidatesPerLane = DEFAULT_CANDIDATES_PER_LANE): number {
  if (candidatesPerLane === 0) return MAX_CANDIDATES_PER_LANE;
  if (!Number.isSafeInteger(candidatesPerLane) || candidatesPerLane < 0) throw new RangeError("candidatesPerLane must be a non-negative integer");
  return Math.min(candidatesPerLane, MAX_CANDIDATES_PER_LANE);
}

/** Discover the top passages for one lane before fusing lane rankings; each carries only its own lane's rank. */
export async function discoverLaneCandidates(qmd: QMDStore, query: string, collection: string | string[], lane: QueryLane,
  options: LaneCandidateOptions = {}) {
  validateLaneQuery(query, lane);
  const hits = await qmd.discoverCandidates({ query, lane, collection, limit: laneDepth(options.candidatesPerLane),
    signal: options.signal,
    // Preserve keyword chunk tie-breaking against this lane's own query.
    intent: query, allowedPaths: options.allowedPaths, trace: options.trace });
  return hits.map(({ method, rank, score, file, body, bestChunk, bestChunkPos, ref }) => {
    const retrieval: Partial<Record<typeof method, { score: number; rank: number }>> = {
      [method]: { score, rank: rank + 1 },
    };
    return { file, body, bestChunk, bestChunkPos, ...(ref ? { ref } : {}), ...retrieval };
  });
}
