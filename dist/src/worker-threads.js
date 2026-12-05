import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
export function createWorkerTracker() {
    const live = new Set();
    const cancelOnFence = new Set();
    let fenced;
    return {
        /** Throws once fenced; spawn sites call it synchronously right before spawning, so no thread outlives a drain. */
        admit() { if (fenced !== undefined)
            throw new Error(fenced); },
        /** Rejects every later admission (a retiring reload or shutdown) until `unfence()`. */
        fence(reason) {
            fenced = reason;
            for (const cancel of cancelOnFence)
                cancel(new Error(reason));
        },
        /** Reopens admission: only a rolled-back reload (or a standalone close-all that did not shut down) calls it. */
        unfence() { fenced = undefined; },
        track(exited, cancel) {
            live.add(exited);
            if (cancel)
                cancelOnFence.add(cancel);
            void exited.then(() => {
                live.delete(exited);
                if (cancel)
                    cancelOnFence.delete(cancel);
            });
        },
        /** Workers spawned and not yet exited (diagnostics and tests). */
        get size() { return live.size; },
        /**
         * Resolves once every worker tracked so far, including ones still terminating after an abort, has exited. Runtime
         * shutdown awaits its own trackers so "stopped" means none of its threads still holds a database open.
         */
        async drain() { while (live.size)
            await Promise.allSettled([...live]); },
    };
}
const QUIET_SQLITE = "--disable-warning=ExperimentalWarning";
/** Opt-in for source test runs: start already-built `dist/src/*-worker.js` entries instead of re-booting tsx per thread. */
export const PREBUILT_WORKERS_ENV = "UNBLOCK_MEMORY_PREBUILT_WORKERS";
/**
 * Resolves a worker entry, given as its `.ts` source beside the calling module (`new URL("./x-worker.ts",
 * import.meta.url)`, a form dependency analysis follows), at spawn time:
 * - its compiled `.js` sibling whenever one exists (every published build), with the thread's inherited flags;
 * - else, only when `UNBLOCK_MEMORY_PREBUILT_WORKERS=1` and the build emitted it, the prebuilt `dist/src/x-worker.js`,
 *   started with ONLY the SQLite warning suppression (never the parent's `--import tsx`): source test runs skip booting
 *   tsx in every thread;
 * - else the `.ts` source, which a tsx checkout's threads load through the inherited loader.
 * Unset (the default), a source checkout never runs a possibly stale `dist/` after a local `src/*.ts` edit.
 */
export function resolveWorkerSpec(source) {
    const name = source.pathname.slice(source.pathname.lastIndexOf("/") + 1).replace(/\.ts$/u, "");
    const sibling = new URL(`./${name}.js`, source);
    if (existsSync(fileURLToPath(sibling)))
        return { file: sibling, compiled: true };
    if (process.env[PREBUILT_WORKERS_ENV] === "1") {
        const prebuilt = new URL(`../dist/src/${name}.js`, source);
        if (existsSync(fileURLToPath(prebuilt)))
            return { file: prebuilt, compiled: true, execArgv: [QUIET_SQLITE] };
    }
    return { file: source, compiled: false };
}
/** Starts `spec` with the thread's inherited flags, unless the spec carries its own (a prebuilt worker's). */
export function spawnWorker(spec, options) {
    return new Worker(spec.file, spec.execArgv ? { ...options, execArgv: [...spec.execArgv] } : options);
}
/** Node 22 warns "SQLite is an experimental feature" in every new thread: silence it when the gateway's flags allow. */
export function spawnQuietWorker(spec, options) {
    if (spec.execArgv || process.execArgv.includes(QUIET_SQLITE))
        return spawnWorker(spec, options);
    try {
        return new Worker(spec.file, { ...options, execArgv: [...process.execArgv, QUIET_SQLITE] });
    }
    catch (error) {
        // Per-process flags (e.g. `--max-old-space-size`) are invalid in an explicit worker execArgv; inherit them instead.
        if (error.code !== "ERR_WORKER_INVALID_EXEC_ARGV")
            throw error;
        return new Worker(spec.file, options);
    }
}
let warnedMissingHostSdk = false;
/**
 * Worker threads do not inherit OpenClaw's plugin-loader SDK aliases. Resolve explicitly from the running host
 * when available (an installed plugin need not have an OpenClaw peer beside it); checkout tests use their local SDK.
 */
function spawnReader(spec, options, sdkImports) {
    if (!sdkImports?.length)
        return spawnQuietWorker(spec, options);
    let host;
    try {
        if (process.argv[1])
            host = createRequire(realpathSync(process.argv[1]));
    }
    catch { /* no usable host entry */ }
    const local = createRequire(spec.file);
    const aliases = {};
    let resolvedHostSdk = false;
    for (const key of sdkImports) {
        let target;
        try {
            if (!host)
                break;
            target = host.resolve(key);
        }
        catch {
            continue;
        }
        resolvedHostSdk = true;
        let own;
        try {
            own = local.resolve(key);
        }
        catch { /* installed outside the host's node_modules */ }
        if (target !== own)
            aliases[key] = pathToFileURL(target).href;
    }
    if (!resolvedHostSdk && !warnedMissingHostSdk) {
        warnedMissingHostSdk = true;
        process.emitWarning("unblock-memory: no host OpenClaw SDK aliases resolved; reader workers will use local resolution.");
    }
    if (!Object.keys(aliases).length)
        return spawnQuietWorker(spec, options);
    return new Worker(`
    const { workerData } = require("node:worker_threads");
    const { createRequire, registerHooks } = require("node:module");
    if (workerData.entry.endsWith(".ts")) createRequire(workerData.entry)("tsx/esm/api").register();
    registerHooks({ resolve(specifier, context, nextResolve) {
      return Object.hasOwn(workerData.aliases, specifier)
        ? { url: workerData.aliases[specifier], shortCircuit: true } : nextResolve(specifier, context);
    } });
    import(workerData.entry);
  `, { ...options, eval: true, execArgv: [QUIET_SQLITE],
        workerData: { ...options.workerData, entry: spec.file.href, aliases } });
}
/** Transport failure, distinct from a read error reported by a working thread. */
export class ReaderWorkerFailure extends Error {
}
/** A scoped, serial reader. Abort and close retire the thread even while a synchronous read is running. */
export function openWorkerReader(spec, { signal, tracker, closeOnFence, sdkImports, unrefWhenIdle, ...options } = {}) {
    signal?.throwIfAborted();
    tracker?.admit();
    const worker = spawnReader(spec, options, sdkImports);
    if (unrefWhenIdle)
        worker.unref();
    let pending;
    let failure;
    const exited = new Promise(resolve => worker.once("exit", code => {
        fail(new ReaderWorkerFailure(`Reader worker exited (${code})`));
        signal?.removeEventListener("abort", abort);
        resolve();
    }));
    function fail(error) {
        failure ??= { error };
        const job = pending;
        pending = undefined;
        if (unrefWhenIdle)
            worker.unref();
        job?.reject(failure.error);
    }
    const close = (reason = new Error("Reader worker closed")) => {
        fail(reason);
        signal?.removeEventListener("abort", abort);
        void worker.terminate().catch(() => { });
        return exited;
    };
    const abort = () => { void close(signal.reason); };
    tracker?.track(exited, closeOnFence ? reason => { void close(reason); } : undefined);
    signal?.addEventListener("abort", abort, { once: true });
    const transportFailure = (error) => new ReaderWorkerFailure("Reader worker transport failed", { cause: error });
    worker.on("error", error => fail(transportFailure(error)));
    worker.on("messageerror", error => { void close(transportFailure(error)); });
    worker.on("message", (reply) => {
        const job = pending;
        pending = undefined;
        if (unrefWhenIdle)
            worker.unref();
        if (job) {
            if (reply.ok)
                job.resolve(reply.value);
            else
                job.reject(reply.error);
        }
    });
    return {
        request(request) {
            if (failure)
                return Promise.reject(failure.error);
            if (pending)
                return Promise.reject(new Error("Concurrent reader request"));
            return new Promise((resolve, reject) => {
                pending = { resolve, reject };
                if (unrefWhenIdle)
                    worker.ref();
                try {
                    worker.postMessage(request);
                }
                catch (error) {
                    void close(transportFailure(error));
                }
            });
        },
        close,
    };
}
export function serveWorkerReader(port, read) {
    port.on("message", async (request) => {
        try {
            port.postMessage({ ok: true, value: await read(request) });
        }
        catch (error) {
            // Do not clone arbitrary exception properties/causes across threads.
            port.postMessage({ ok: false, error: error instanceof RangeError ? new RangeError(error.message)
                    : new Error(error instanceof Error ? error.message : String(error)) });
        }
    });
}
