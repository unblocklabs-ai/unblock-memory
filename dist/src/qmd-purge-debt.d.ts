import type { QMDStore } from "@unblocklabs/qmd";
import { type QmdPurgeMode } from "./qmd-purge-worker.js";
export type MaintenanceStore = Pick<QMDStore, "internal">;
type MaintenanceDb = MaintenanceStore["internal"]["db"];
/** Aggregate durable purge debt: one row per mutation `token`; `removed` dominates `superseded`. */
type PurgeDebt = {
    mode: QmdPurgeMode;
    tokens: string[];
};
export declare function ensureMaintenanceTable(db: MaintenanceDb): void;
/** Persisted purge debt in the QMD index itself, so it survives crashes, aborts and restarts between mutation and purge. */
export declare function readPurgeDebt(db: MaintenanceDb): PurgeDebt | undefined;
/**
 * Records settled purge debt (`ready`) as a fresh token row and returns the token: for a mutation that already
 * committed, or one in the same transaction. Concurrent writers never share a row, so no writer can release another's.
 */
export declare function recordPurgeDebt(db: MaintenanceDb, mode: QmdPurgeMode): string;
/**
 * Runs one mutation under its own `pending` debt token, recorded BEFORE the mutation can rewrite or delete indexed
 * plaintext. A concurrent purge never certifies a pending token (it may predate the commit), so a writer that commits
 * after a purge snapshot and then dies still leaves debt. Once the mutation settles the token flips to `ready`; a
 * mutation that changed nothing releases only its own token. A failed mutation may have partially committed: `ready`.
 */
export declare function mutateOwingPurge<T>(db: MaintenanceDb | undefined, mode: QmdPurgeMode, mutate: () => Promise<T>, changed: (result: T) => boolean): Promise<T>;
/**
 * Runs QMD's file-backed `update()` owing the `removed` purge BEFORE it can rewrite or delete indexed plaintext (as the
 * session retract and full-reconcile paths do): a crash right after QMD commits leaves retried debt, never superseded
 * FTS/content residue with none. An update that changed nothing releases only its own token, so a clean store still
 * never spawns the purge worker and a concurrent writer's debt always survives; a failed update keeps it.
 */
export declare function updateOwingPurge<T extends {
    updated: number;
    removed: number;
}>(db: MaintenanceDb | undefined, update: () => Promise<T>): Promise<T>;
/**
 * Runs a verified purge and clears durable debt only once the worker certified physical erasure (no orphan vector left,
 * WAL fully checkpointed and truncated). `pending` marks debt this caller just created. A clean store (no pending work,
 * no persisted debt, no leftover tombstones/orphans) never spawns the worker. Any inactive tombstone escalates to the
 * `removed` purge, whose verification refuses to certify while one remains. Pre-existing debt is a retry: the worker
 * compacts FTS (and VACUUMs for `removed`) even when this attempt deletes nothing, since an interrupted earlier purge
 * may have deleted rows without compacting. Only the settled tokens snapshotted before the purge started are cleared, so
 * debt a concurrent mutation records meanwhile, or an in-flight (`pending`) mutation still owes, stays for the next purge.
 * An incomplete purge throws, keeping the debt, so the sync fails closed instead of certifying an index whose WAL may
 * still hold erased plaintext.
 */
export declare function purgeWithDebt(store: MaintenanceStore, mode: QmdPurgeMode, changedDocuments?: number, pending?: boolean): Promise<number>;
type ProjectedSyncStore = Pick<QMDStore, "syncProjectedCollection"> & MaintenanceStore;
type ProjectedSyncArgs = Parameters<QMDStore["syncProjectedCollection"]>;
/**
 * QMD's projected-collection replace owing the `removed` purge BEFORE it can retract or rewrite indexed plaintext, then a
 * verified purge before the caller acknowledges the withdrawal: QMD's own `cleanup` drops the rows but leaves the
 * withdrawn tokens in FTS segment blocks, which only the debt-driven FTS optimize + VACUUM erase. A crash in between
 * leaves retried debt; a sync that changed nothing releases only its own token (a clean store never spawns the worker).
 *
 * "Changed" is not just `upserted + retracted`: `cleanup` also deletes tombstones a prior sync left inactive (and their
 * orphaned content) while reporting neither, so any inactive document before the sync, or any change in the document or
 * content row count across it, keeps the debt and runs the purge. A store without purge capability (`internal.db`) is
 * rejected BEFORE the projection is touched: a withdrawal must never be acknowledged without its verified purge.
 */
export declare function syncProjectedOwingPurge(store: ProjectedSyncStore, ...[collection, documents, options]: ProjectedSyncArgs): ReturnType<QMDStore["syncProjectedCollection"]>;
export {};
