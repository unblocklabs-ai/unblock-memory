import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
const TASK_KIND = "unblock-memory:qmd-purge";
const ORPHAN_VECTORS_SQL = `SELECT COUNT(*) AS n FROM content_vectors cv
  WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = cv.hash AND d.active = 1)`;
/**
 * Embedding rows whose hash no active document references. Reads `content_vectors` directly, so a worker connection
 * without sqlite-vec (whose `cleanupOrphanedVectors` silently returns 0) can never certify a cleanup it skipped.
 */
function countOrphanVectors(db) {
    try {
        return Number(db.prepare(ORPHAN_VECTORS_SQL).get()?.n ?? 0);
    }
    catch (error) {
        if (/no such table/iu.test(error instanceof Error ? error.message : String(error)))
            return 0;
        throw error;
    }
}
function exists(db, sql) {
    try {
        return db.prepare(sql).get() !== undefined;
    }
    catch (error) {
        if (/no such table/iu.test(error instanceof Error ? error.message : String(error)))
            return false;
        throw error;
    }
}
/** Inactive (retracted) document tombstones: removed-document residue that only the `removed` purge erases. */
export function hasInactiveDocuments(db) {
    return exists(db, "SELECT 1 FROM documents WHERE active = 0 LIMIT 1");
}
/** Cheap existence probe for leftover purge work (inactive tombstones, unreferenced content, orphan vectors). */
export function hasPendingPurgeRows(db) {
    return hasInactiveDocuments(db) ||
        exists(db, "SELECT 1 FROM content c WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = c.hash) LIMIT 1") ||
        exists(db, `SELECT 1 FROM content_vectors cv
      WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = cv.hash AND d.active = 1) LIMIT 1`);
}
/**
 * `PRAGMA wal_checkpoint(TRUNCATE)` reports `busy` when a reader or writer blocked it and `checkpointed < log` when
 * frames are still un-checkpointed. A non-WAL database reports `log = -1`, which needs no truncation.
 */
function truncateWal(db) {
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    const busy = Number(row?.busy ?? 0), log = Number(row?.log ?? -1), checkpointed = Number(row?.checkpointed ?? -1);
    return busy === 0 && (log < 0 || checkpointed >= log);
}
function verify(db, cleaned) {
    if (hasInactiveDocuments(db))
        return { cleaned, completed: false, reason: "inactive_documents_remain" };
    if (countOrphanVectors(db) > 0)
        return { cleaned, completed: false, reason: "orphan_vectors_remain" };
    if (!truncateWal(db))
        return { cleaned, completed: false, reason: "wal_checkpoint_busy" };
    return { cleaned, completed: true };
}
/** Merges FTS5 segments so deleted tokens (with `secure_delete`, zeroed pages) no longer survive in old segments. */
function optimizeFts(db) {
    db.exec("INSERT INTO documents_fts(documents_fts) VALUES('optimize')");
}
/**
 * Hard-delete inactive documents and every orphan, then compact FTS and VACUUM when anything was cleaned or when
 * `retry` (pre-existing debt: an interrupted earlier purge may have deleted the rows but not compacted). Always
 * verifies that no tombstone or orphan vector remains and truncates the WAL before certifying.
 */
export function cleanupRemovedDocuments(store, changedDocuments = 0, retry = false) {
    const { internal } = store;
    internal.db.exec("PRAGMA secure_delete = ON");
    const cleaned = changedDocuments + internal.deleteInactiveDocuments() + internal.cleanupOrphanedVectors() +
        internal.cleanupOrphanedContent();
    if (cleaned > 0 || retry) {
        optimizeFts(internal.db);
        internal.vacuumDatabase();
    }
    return verify(internal.db, cleaned);
}
/**
 * Securely purge content and vectors no live document references (e.g. a projection replaced in place), compacting
 * FTS when anything was cleaned or `retry`. The WAL still holds the superseded pages until it is checkpointed, so this
 * mode verifies and truncates it too.
 */
export function cleanupSupersededContent(store, retry = false) {
    store.internal.db.exec("PRAGMA secure_delete = ON");
    const cleaned = store.internal.cleanupOrphanedVectors() + store.internal.cleanupOrphanedContent();
    if (cleaned > 0 || retry)
        optimizeFts(store.internal.db);
    return verify(store.internal.db, cleaned);
}
function runMaintenance(store, task) {
    return task.mode === "removed" ? cleanupRemovedDocuments(store, task.changedDocuments, task.retry)
        : cleanupSupersededContent(store, task.retry);
}
/** Published code runs the compiled `.js` sibling; under tsx only the `.ts` source exists. */
function workerEntry() {
    const compiled = new URL("./qmd-purge-worker.js", import.meta.url);
    if (existsSync(fileURLToPath(compiled)))
        return { url: compiled, source: false };
    return { url: new URL("./qmd-purge-worker.ts", import.meta.url), source: true };
}
function spawnPurge(task) {
    return new Promise(resolve => {
        let reply;
        let failure;
        const worker = new Worker(workerEntry().url, { workerData: task });
        worker.once("message", (message) => { reply = message; });
        worker.once("error", error => { failure = error; });
        worker.once("exit", code => resolve(reply ? { reply } : {
            failure: failure ?? new Error(`QMD purge worker exited with code ${code} before replying`),
        }));
    });
}
const chains = new Map();
/**
 * Run purge maintenance for a store, off the main thread whenever the store is file-backed. Purges of one database are
 * serialized; the promise settles only after the worker committed (or failed), so callers can certify afterwards.
 * Production (compiled `.js`) always uses the worker and propagates its failures. Only a tsx source checkout whose
 * worker cannot even start (an exotic harness without the loader) falls back to the caller's connection.
 */
export function purgeQmdStore(store, mode, changedDocuments = 0, retry = false) {
    const task = { mode, changedDocuments, retry };
    const dbPath = store.internal.dbPath;
    if (typeof dbPath !== "string" || !dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:") ||
        !existsSync(dbPath)) {
        return Promise.resolve().then(() => runMaintenance(store, task));
    }
    const run = async () => {
        const { reply, failure } = await spawnPurge({ kind: TASK_KIND, dbPath, ...task });
        if (reply && "outcome" in reply)
            return reply.outcome;
        if (reply)
            throw new Error(reply.error);
        if (workerEntry().source)
            return runMaintenance(store, task);
        throw failure;
    };
    const previous = chains.get(dbPath) ?? Promise.resolve();
    const result = previous.then(run, run);
    const settled = result.then(() => undefined, () => undefined);
    chains.set(dbPath, settled);
    void settled.then(() => { if (chains.get(dbPath) === settled)
        chains.delete(dbPath); });
    return result;
}
if (!isMainThread && parentPort && workerData?.kind === TASK_KIND) {
    const port = parentPort;
    const task = workerData;
    void (async () => {
        let store;
        try {
            const { createStore } = await import("@unblocklabs/qmd");
            store = await createStore({ dbPath: task.dbPath });
            port.postMessage({ outcome: runMaintenance(store, task) });
        }
        catch (error) {
            port.postMessage({ error: error instanceof Error ? error.message : String(error) });
        }
        finally {
            await store?.close().catch(() => undefined);
        }
    })();
}
