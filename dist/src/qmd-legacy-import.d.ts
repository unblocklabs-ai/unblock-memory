import type { QMDStore } from "@unblocklabs/qmd";
import type { ResolvedSource } from "./sources.js";
export type LegacyImport = {
    indexPath: string;
    collections: string[];
};
export declare function legacySources(legacy: LegacyImport | undefined): ResolvedSource[];
/** Receipt and projected documents commit together; the source index is never opened for writing. */
export declare function prepareOodaCollections(store: QMDStore, indexPath: string, agentId: string, sources: readonly ResolvedSource[], projectedCollections: readonly string[], legacy: LegacyImport | undefined, signal: AbortSignal): Promise<void>;
