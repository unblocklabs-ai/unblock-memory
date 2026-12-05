import { DatabaseSync } from "node:sqlite";
export declare const MEMORY_DATABASE = "unblock-memory.sqlite";
/**
 * Default lock wait for hot-path readers/observers (per-turn hooks): fail fast instead of stalling the gateway.
 * `sqlite.hotPathBusyTimeoutMs` in `defaults.json` (or `UNBLOCK_MEMORY_DEFAULTS_FILE`); callers may still pass their own.
 */
export declare const HOT_PATH_BUSY_TIMEOUT_MS: number;
/** Refuses a symlink (or other non-regular entry) so a repointed link cannot open another agent's database. */
export declare function requireRegularFile(path: string): void;
/** Preview an existing store without migrations or creating SQLite sidecars. */
export declare function openMemoryPreview(path: string): DatabaseSync | undefined;
/** Separate domain stores share settings, not a monolithic data-access API. */
export declare function openMemoryDatabase(path: string, { busyTimeoutMs }?: {
    busyTimeoutMs?: number | undefined;
}): DatabaseSync;
/** Runs synchronous writes atomically; never pass an async callback. */
export declare function immediateTransaction<T>(db: DatabaseSync, fn: () => T): T;
/** Runs `fn` with a temporary per-connection busy timeout, restoring the previous one afterwards. */
export declare function withBusyTimeout<T>(db: DatabaseSync, busyTimeoutMs: number, fn: () => T): T;
/**
 * Double-checked schema install: `ready()` first runs lock-free (avoiding the write lock on every open),
 * then again under `BEGIN IMMEDIATE` before `install()` runs in that same transaction.
 */
export declare function ensureSchemaUnderWriteLock(db: DatabaseSync, ready: () => boolean, install: () => void): void;
export declare function tableExists(db: DatabaseSync, name: string): boolean;
export declare function readTableColumns(db: DatabaseSync, name: string): ReadonlySet<string>;
/** File existence no longer tells us which feature has initialized its tables. */
export declare function hasMemoryTable(path: string, table: string, legacyPath?: string): boolean;
/** Per-owner hot-path readers. Cache only one query scope per agent, invalidated by identity or an external commit. */
export declare function createMemoryReaders<Cache>(busyTimeoutMs?: number): {
    start(): void;
    stop(): void;
    read<T>(agentId: string, path: string, key: string, load: (db: DatabaseSync) => Cache, use: (data: Cache, db: DatabaseSync) => T, fallback: T): T;
};
