import { type ClusterRead } from "./analysis.js";
import type { TemporalAnnotation } from "./curation.js";
export type ClusterReadRequest = ClusterRead & {
    annotations: TemporalAnnotation[];
};
