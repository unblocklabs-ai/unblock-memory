var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
/** One read-only transcript job per worker. Never send a live SQLite handle across threads. */
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { isCronSessionKey, isSqliteBusy, owedActivityProbe, readActiveSessionWindows, sameSweepFile, UNSEEN_SEQUENCE } from "./steward-transcript.js";
import { OodaTranscriptSource } from "./ooda-transcript-reader.js";
/** Apply the page reader's exact owed-activity rule and compare watched generations in one SQLite snapshot. */
function scanSweepSnapshot({ input: options, file }) {
    const excluded = options.excludeChatTypes ?? ["direct"];
    const chatTypes = ["channel", "group", "direct"].filter(type => !excluded.includes(type));
    const changed = new Set();
    if (!chatTypes.length)
        return new Set();
    let db;
    try {
        db = new DatabaseSync(options.databasePath, { readOnly: true });
        if (!sameSweepFile(options.databasePath, file))
            return undefined;
        db.exec("PRAGMA busy_timeout=25; BEGIN");
        const placeholders = chatTypes.map(() => "?").join(",");
        const rewrites = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'transcript_rewrite_watermarks'").get();
        const sessions = db.prepare(`SELECT w.session_id AS sessionId, w.session_key AS sessionKey,
        ${rewrites ? "COALESCE(r.generation, '')" : "''"} AS rewriteGeneration
      FROM session_windows w
      LEFT JOIN conversations c ON c.conversation_id = w.primary_conversation_id
      ${rewrites ? "LEFT JOIN transcript_rewrite_watermarks r ON r.session_id = w.session_id" : ""}
      WHERE w.chat_type IN (${placeholders}) AND (c.kind IS NULL OR c.kind IN (${placeholders}))`)
            .iterate(...chatTypes, ...chatTypes);
        // The page reader's exact owed-activity rule: hot active rows, a stale index's unindexed rows, or a cold archive.
        const owed = owedActivityProbe(db);
        const listed = new Set();
        for (const { sessionId, sessionKey, rewriteGeneration } of sessions) {
            const id = String(sessionId);
            listed.add(id);
            const first = options.generations.get(id);
            if (first !== undefined && first !== String(rewriteGeneration)) {
                changed.add(id);
                continue;
            }
            if (options.automation.test(String(sessionKey)) || isCronSessionKey(String(sessionKey), options.syntheticInput))
                continue;
            const seen = Object.hasOwn(options.consumed, id) ? options.consumed[id] : UNSEEN_SEQUENCE;
            if (owed(id, seen, options.from, options.to))
                changed.add(id);
        }
        for (const id of options.generations.keys())
            if (!listed.has(id))
                changed.add(id);
        return changed;
    }
    catch (error) {
        if (isSqliteBusy(error) || !statSync(options.databasePath, { throwIfNoEntry: false }))
            return undefined;
        throw error;
    }
    finally {
        db?.close();
    }
}
const job = workerData;
try {
    const env_1 = { stack: [], error: void 0, hasError: false };
    try {
        const descriptor = job.input.transcriptSource;
        const ooda = __addDisposableResource(env_1, descriptor?.kind === "ooda" ? await OodaTranscriptSource.open(descriptor) : undefined, false);
        const value = job.pass === "sweep-snapshot" ? ooda ? readActiveSessionWindows({
            ...job.input, cursor: job.input.consumed, agentId: descriptor.agentId,
        }, undefined, (windows, _reader, generations) => {
            const changed = new Set(windows.filter(window => !job.input.automation.test(window.sessionKey) &&
                !isCronSessionKey(window.sessionKey, job.input.syntheticInput)).map(window => window.sessionId));
            for (const [id, generation] of job.input.generations)
                if (generations.get(id) !== generation)
                    changed.add(id);
            return changed;
        }, undefined, ooda) : scanSweepSnapshot(job) : job.pass === "captains-log"
            ? (await import("./steward-captains-log.js")).readCaptainsLogExcerpts(job.input, ooda)
            : (await import("./steward-expectations.js")).readExpectationExcerpts(job.input, ooda);
        parentPort.postMessage({ ok: true, value });
    }
    catch (e_1) {
        env_1.error = e_1;
        env_1.hasError = true;
    }
    finally {
        __disposeResources(env_1);
    }
}
catch (error) {
    parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
