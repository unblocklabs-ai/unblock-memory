import type { QMDStore } from "@unblocklabs/qmd";
/**
 * Secure QMD purge maintenance (inactive/orphan cleanup, FTS optimize, VACUUM, verified WAL truncate). On a 100+ MiB index the
 * VACUUM alone stalls the gateway event loop for seconds, so file-backed stores run it here on a worker thread with
 * its own connection; `:memory:` stores (tests) run it inline on the caller's connection.
 */
type MaintenanceStore = Pick<QMDStore, "internal">;
type MaintenanceDb = MaintenanceStore["internal"]["db"];
export type QmdPurgeMode = "removed" | "superseded";
/**
 * `completed` certifies physical erasure: every orphan row is gone AND the WAL was fully checkpointed and truncated, so
 * no superseded plaintext survives in `-wal` frames. Anything less keeps the caller's purge debt for a retry.
 */
export type QmdPurgeOutcome = {
    cleaned: number;
    completed: boolean;
    reason?: "wal_checkpoint_busy" | "orphan_vectors_remain" | "inactive_documents_remain";
};
/** Inactive (retracted) document tombstones: removed-document residue that only the `removed` purge erases. */
export declare function hasInactiveDocuments(db: MaintenanceDb): boolean;
/** Cheap existence probe for leftover purge work (inactive tombstones, unreferenced content, orphan vectors). */
export declare function hasPendingPurgeRows(db: MaintenanceDb): boolean;
/**
 * Hard-delete inactive documents and every orphan, then compact FTS and VACUUM when anything was cleaned or when
 * `retry` (pre-existing debt: an interrupted earlier purge may have deleted the rows but not compacted). Always
 * verifies that no tombstone or orphan vector remains and truncates the WAL before certifying.
 */
export declare function cleanupRemovedDocuments(store: MaintenanceStore, changedDocuments?: number, retry?: boolean): QmdPurgeOutcome;
/**
 * Securely purge content and vectors no live document references (e.g. a projection replaced in place), compacting
 * FTS when anything was cleaned or `retry`. The WAL still holds the superseded pages until it is checkpointed, so this
 * mode verifies and truncates it too.
 */
export declare function cleanupSupersededContent(store: MaintenanceStore, retry?: boolean): QmdPurgeOutcome;
/**
 * Run purge maintenance for a store, off the main thread whenever the store is file-backed. Purges of one database are
 * serialized; the promise settles only after the worker committed (or failed), so callers can certify afterwards.
 * Production (compiled `.js`) always uses the worker and propagates its failures. Only a tsx source checkout whose
 * worker cannot even start (an exotic harness without the loader) falls back to the caller's connection.
 */
export declare function purgeQmdStore(store: MaintenanceStore, mode: QmdPurgeMode, changedDocuments?: number, retry?: boolean): Promise<QmdPurgeOutcome>;
export {};
