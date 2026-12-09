import type { SearchResult, VectorScanOptions } from "@unblocklabs/qmd";
type ScanOptions = VectorScanOptions & {
    limit: number;
    signal?: AbortSignal;
};
export declare function scanVectorInWorker(dbPath: string, { signal, trace, ...options }: ScanOptions): Promise<SearchResult[]>;
export declare function withVectorReadFence<T>(dbPath: string, fn: () => Promise<T>): Promise<T>;
export declare function closeVectorReadWorker(dbPath: string): Promise<void>;
export {};
