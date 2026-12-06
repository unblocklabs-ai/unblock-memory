import { DEFAULTS } from "./defaults.js";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { immediateTransaction, openMemoryDatabase, readTableColumns, tableExists } from "./memory-database.js";
import { INSIDE_OUT_VALENCE_SQL, PURGED_GRADE, baselineFingerprints, baselineInputSnapshot, previewEmotionPurge, purgeEmotionProfile, refreshEmotionBaselines } from "./emotion-baselines.js";
// Imported by the baseline worker with plain Node resolution: host SDK aliases do not
// reach worker threads, so this module and its imports must stay free of `openclaw`.
const SCHEMA = `CREATE TABLE IF NOT EXISTS inside_out (
  interaction_id TEXT NOT NULL, rubric TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL, human_key TEXT NOT NULL, sender_id TEXT NOT NULL, channel TEXT NOT NULL, source TEXT NOT NULL,
  target_at INTEGER, reviewed_at INTEGER NOT NULL, model TEXT NOT NULL, context_trimmed INTEGER NOT NULL,
  joy REAL, sadness REAL, fear REAL, anger REAL, disgust REAL, surprise REAL, error TEXT, person_id TEXT,
  PRIMARY KEY(interaction_id,rubric)
) STRICT;
CREATE INDEX IF NOT EXISTS inside_out_human_time ON inside_out(human_key,target_at);
CREATE INDEX IF NOT EXISTS inside_out_failed_rubric ON inside_out(rubric,reviewed_at) WHERE error IS NOT NULL;
CREATE TABLE IF NOT EXISTS inside_out_checkpoints (
  source TEXT NOT NULL, rubric TEXT NOT NULL, session_id TEXT NOT NULL, signature TEXT NOT NULL,
  revision TEXT NOT NULL, last_seq INTEGER NOT NULL, needs_reconcile INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(source,rubric)
) STRICT;
CREATE TABLE IF NOT EXISTS inside_out_person_generations (
  person_id TEXT PRIMARY KEY, generation INTEGER NOT NULL
) STRICT;`;
// A missing account may match across scopes only when every candidate names the same person.
export const PERSON_MATCH = `SELECT min(i.person_id) person_id FROM person_identities i
  WHERE i.provider=e.channel AND i.external_id=e.sender_id
  AND (i.account_scope=json_extract(e.human_key,'$[1]') OR substr(json_extract(e.human_key,'$[1]'),1,8)='session:')
  HAVING count(DISTINCT i.person_id)=1`;
/**
 * Additive columns (never a rubric change, so per-person 6-emotion history and grade caches stay valid):
 * - `intensity`: expected unsigned 0..3 emotional weight; NULL on rows graded before it existed (unknown, not calm).
 * - `intensity_probs_json`: the 0..3 probability distribution behind it.
 * - `intensity_rubric`: which intensity question produced it, versioned separately from the presence rubric.
 * - `valence`: stored `joy - max(sadness, fear, anger, disgust)`; backfilled once because it derives from existing grades.
 * - `input_hash`: exact graded input for rewrite reconciliation; legacy grades have no proof until regraded.
 */
const ADDITIVE_COLUMNS = [
    ["person_id", "TEXT"], ["intensity", "REAL"], ["intensity_probs_json", "TEXT"], ["intensity_rubric", "TEXT"], ["valence", "REAL"],
    ["input_hash", "TEXT"],
];
function ensureInsideOutSchema(db) {
    db.exec(SCHEMA);
    db.exec("CREATE INDEX IF NOT EXISTS inside_out_source_rubric ON inside_out(source,rubric)");
    const initial = readTableColumns(db, "inside_out");
    const missing = ADDITIVE_COLUMNS.filter(([name]) => !initial.has(name));
    const needsCheckpointUpgrade = !readTableColumns(db, "inside_out_checkpoints").has("needs_reconcile");
    if (missing.length || needsCheckpointUpgrade) {
        immediateTransaction(db, () => {
            // Rechecked under the write lock: a concurrent opener may have added some columns meanwhile.
            const present = readTableColumns(db, "inside_out");
            let markUnproven = false;
            for (const [name, type] of missing) {
                if (!present.has(name)) {
                    db.exec(`ALTER TABLE inside_out ADD COLUMN ${name} ${type}`);
                    if (name === "valence") {
                        db.exec(`UPDATE inside_out SET valence=${INSIDE_OUT_VALENCE_SQL} WHERE error IS NULL AND (${INSIDE_OUT_VALENCE_SQL}) IS NOT NULL`);
                    }
                    if (name === "input_hash")
                        markUnproven = true;
                }
            }
            if (needsCheckpointUpgrade && !readTableColumns(db, "inside_out_checkpoints").has("needs_reconcile")) {
                db.exec("ALTER TABLE inside_out_checkpoints ADD COLUMN needs_reconcile INTEGER NOT NULL DEFAULT 0");
                markUnproven = true;
            }
            // An unchanged legacy checkpoint says nothing about what those grades were based on.
            if (markUnproven)
                db.prepare(`UPDATE inside_out_checkpoints AS c SET needs_reconcile=1 WHERE EXISTS (
        SELECT 1 FROM inside_out e WHERE e.source=c.source AND e.rubric=c.rubric AND e.input_hash IS NULL AND e.error IS NOT ?
      )`).run(PURGED_GRADE);
        });
    }
    db.exec("CREATE INDEX IF NOT EXISTS inside_out_person_time ON inside_out(person_id,target_at)");
    // Salience (Captain's Log, Crystals, Brightness) and the Outcome Ledger read grades by session, often in a time window.
    db.exec("CREATE INDEX IF NOT EXISTS idx_inside_out_session_target ON inside_out(session_id, target_at)");
}
export function openInsideOutStore(path) {
    const db = openMemoryDatabase(path);
    try {
        ensureInsideOutSchema(db);
        return db;
    }
    catch (error) {
        db.close();
        throw error;
    }
}
function linkInsideOutPeopleInDb(db) {
    let updated = 0;
    if (tableExists(db, "person_identities")) {
        const person = `(${PERSON_MATCH})`;
        const changes = db.prepare(`SELECT e.rowid id,${person} person_id FROM inside_out e
      WHERE e.person_id IS NOT ${person} AND e.error IS NOT ?`).all(PURGED_GRADE);
        const link = db.prepare("UPDATE inside_out SET person_id=? WHERE rowid=? AND error IS NOT ?");
        for (let start = 0; start < changes.length; start += DEFAULTS.insideOut.batchSize) {
            immediateTransaction(db, () => {
                for (const change of changes.slice(start, start + DEFAULTS.insideOut.batchSize))
                    updated += Number(link.run(change.person_id, change.id, PURGED_GRADE).changes);
            });
        }
    }
    const counts = db.prepare(`SELECT count(person_id) linked,count(*)-count(person_id) unlinked FROM inside_out`).get();
    return { updated, linked: Number(counts.linked), unlinked: Number(counts.unlinked) };
}
/**
 * Refresh People links without loading transcripts or calling the decision model. Known accounts stay exact.
 * Purged grades stay unlinked. Matching is a read; only changed links are written, in short batches.
 */
export function linkInsideOutPeople(path) {
    const db = openInsideOutStore(path);
    try {
        return linkInsideOutPeopleInDb(db);
    }
    finally {
        db.close();
    }
}
/** Rebuild local statistics from existing grades, refreshing exact People links first unless the caller just did. */
export function refreshInsideOutBaselines(path, options = {}) {
    return refreshWithFingerprint(path, options).result;
}
/**
 * Worker entry, also behind the synchronous API. `unless`: the fingerprint left by this store's
 * previous refresh; unchanged inputs skip the pass.
 * @public loaded by name from the worker thread
 */
export function refreshWithFingerprint(path, options, control) {
    const cancelled = control && new Int32Array(control);
    const checkAbort = () => { if (cancelled && Atomics.load(cancelled, 0))
        throw new Error("Inside Out baseline refresh cancelled"); };
    checkAbort();
    if (!existsSync(path))
        return { result: { snapshots: 0, comparisons: 0 } };
    const db = openInsideOutStore(path);
    try {
        if (options.link !== false)
            linkInsideOutPeopleInDb(db);
        const settings = { ...options, minInteractions: options.minInteractions ?? 20, now: options.now ?? Date.now() };
        let beforeInputs;
        let expectedGenerations;
        if (!options.recompare && options.unless) {
            const before = baselineFingerprints(db, settings);
            if (before.fullFingerprint === options.unless) {
                return { result: { snapshots: 0, comparisons: 0 }, fingerprint: options.unless };
            }
            beforeInputs = before.inputFingerprint;
            expectedGenerations = before.personGenerations;
        }
        else {
            const before = baselineInputSnapshot(db, settings);
            beforeInputs = before.inputFingerprint;
            expectedGenerations = before.personGenerations;
        }
        const result = refreshEmotionBaselines(db, { ...settings, expectedGenerations, checkAbort });
        const after = baselineFingerprints(db, settings);
        // Only certify the post-pass fingerprint if grades, People inputs, and purge generations stayed unchanged mid-pass.
        const fingerprint = after.inputFingerprint === beforeInputs ? after.fullFingerprint : undefined;
        return { result, fingerprint };
    }
    finally {
        db.close();
    }
}
function runBaselineWorker(path, options, signal) {
    return new Promise((resolve, reject) => {
        const control = new SharedArrayBuffer(4);
        const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      // tsx's CLI preload only registers on the main thread. Source-mode
      // development needs explicit registration; compiled installs do not.
      if (workerData.module.endsWith(".ts")) require("node:module").createRequire(workerData.module)("tsx/esm/api").register();
      import(workerData.module).then(({ refreshWithFingerprint }) => {
        parentPort.postMessage(refreshWithFingerprint(workerData.path, workerData.options, workerData.control));
      }).catch(error => { throw error; });
    `, { eval: true, workerData: { module: import.meta.url, path, options, control } });
        let outcome;
        let workerError;
        let hasError = false;
        let aborted = false;
        const abort = () => {
            Atomics.store(new Int32Array(control), 0, 1);
            aborted = true;
            void worker.terminate();
        };
        signal?.addEventListener("abort", abort, { once: true });
        worker.once("message", (value) => { outcome = value; });
        // Record worker errors and settle only on "exit" so the next queued job cannot open SQLite early.
        worker.on("error", error => {
            if (!hasError) {
                hasError = true;
                workerError = error;
            }
        });
        // Settle only after the worker closes its database and exits.
        worker.once("exit", code => {
            signal?.removeEventListener("abort", abort);
            if (aborted)
                reject(signal.reason);
            else if (hasError)
                reject(workerError);
            else if (code === 0 && outcome)
                resolve(outcome);
            else
                reject(new Error(`Inside Out baseline worker exited without a result (code ${code})`));
        });
    });
}
const baselineJobs = new Map();
const fingerprints = new Map();
/**
 * Keep historical aggregation off the Gateway event loop; serialize refreshes per store, and skip
 * one whose inputs have not changed since this process's previous refresh of that store.
 * Aborting skips queued work and terminates a running worker. Its connection closes with the
 * worker, so SQLite rolls back the open batch; committed batches are idempotent and the next refresh resumes.
 */
export function refreshInsideOutBaselinesAsync(path, options = {}, signal) {
    const job = (baselineJobs.get(path) ?? Promise.resolve()).catch(() => { }).then(async () => {
        signal?.throwIfAborted();
        if (!existsSync(path))
            return { snapshots: 0, comparisons: 0 };
        const settings = { ...options, now: options.now ?? Date.now(), unless: fingerprints.get(path) };
        try {
            const outcome = await runBaselineWorker(path, settings, signal);
            if (outcome.fingerprint)
                fingerprints.set(path, outcome.fingerprint);
            else
                fingerprints.delete(path);
            return outcome.result;
        }
        catch (error) {
            fingerprints.delete(path);
            throw error;
        }
    }).finally(() => { if (baselineJobs.get(path) === job)
        baselineJobs.delete(path); });
    baselineJobs.set(path, job);
    return job;
}
/** Operator erasure for one person; see purgeEmotionProfile. */
export function previewInsideOutPurge(db, personId, grades) {
    const linked = readTableColumns(db, "inside_out").has("person_id") ? "e.person_id" : "NULL";
    const effective = tableExists(db, "person_identities")
        ? `CASE WHEN e.error IS NOT '${PURGED_GRADE}' THEN (${PERSON_MATCH}) ELSE ${linked} END` : linked;
    return { status: "preview", ...previewEmotionPurge(db, personId, grades, effective) };
}
export function purgeInsideOutPerson(path, personId, options = {}) {
    if (!personId.trim())
        throw new Error("A PeopleSQL person ID is required");
    if (!existsSync(path))
        return { baselines: 0, assessments: 0, grades: 0, captainsLogEntries: 0, outcomes: 0 };
    // Never create Inside Out tables in a store that has none.
    const db = openMemoryDatabase(path);
    try {
        if (!tableExists(db, "inside_out"))
            return { baselines: 0, assessments: 0, grades: 0, captainsLogEntries: 0, outcomes: 0 };
        ensureInsideOutSchema(db);
        // Erasing grades must cover replies linked to this person since the last refresh.
        if (options.grades)
            linkInsideOutPeopleInDb(db);
        return purgeEmotionProfile(db, personId, options);
    }
    finally {
        db.close();
    }
}
