import { Worker, type MessagePort, type WorkerOptions } from "node:worker_threads";
/** One runtime's worker threads of one kind, each tracked from spawn until its thread has actually exited. */
export type WorkerTracker = ReturnType<typeof createWorkerTracker>;
export declare function createWorkerTracker(): {
    /** Throws once fenced; spawn sites call it synchronously right before spawning, so no thread outlives a drain. */
    admit(): void;
    /** Rejects every later admission (a retiring reload or shutdown) until `unfence()`. */
    fence(reason: string): void;
    /** Reopens admission: only a rolled-back reload (or a standalone close-all that did not shut down) calls it. */
    unfence(): void;
    track(exited: Promise<void>, cancel?: (reason: Error) => void): void;
    /** Workers spawned and not yet exited (diagnostics and tests). */
    readonly size: number;
    /**
     * Resolves once every worker tracked so far, including ones still terminating after an abort, has exited. Runtime
     * shutdown awaits its own trackers so "stopped" means none of its threads still holds a database open.
     */
    drain(): Promise<void>;
};
/** Opt-in for source test runs: start already-built `dist/src/*-worker.js` entries instead of re-booting tsx per thread. */
export declare const PREBUILT_WORKERS_ENV = "UNBLOCK_MEMORY_PREBUILT_WORKERS";
/**
 * A worker entry to start. `compiled` = plain JavaScript that needs no loader, so a start failure is a real failure, never
 * a cue for a source checkout's inline fallback. `execArgv`, when set, replaces the inherited flags outright.
 */
export type WorkerSpec = {
    file: URL;
    compiled: boolean;
    execArgv?: readonly string[];
};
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
export declare function resolveWorkerSpec(source: URL): WorkerSpec;
/** Starts `spec` with the thread's inherited flags, unless the spec carries its own (a prebuilt worker's). */
export declare function spawnWorker(spec: WorkerSpec, options: Omit<WorkerOptions, "execArgv">): Worker;
/** Node 22 warns "SQLite is an experimental feature" in every new thread: silence it when the gateway's flags allow. */
export declare function spawnQuietWorker(spec: WorkerSpec, options: Omit<WorkerOptions, "execArgv">): Worker;
/** Transport failure, distinct from a read error reported by a working thread. */
export declare class ReaderWorkerFailure extends Error {
}
/** A scoped, serial reader. Abort and close retire the thread even while a synchronous read is running. */
export declare function openWorkerReader<Request, Result>(spec: WorkerSpec, { signal, tracker, closeOnFence, sdkImports, unrefWhenIdle, ...options }?: Omit<WorkerOptions, "execArgv"> & {
    signal?: AbortSignal;
    tracker?: WorkerTracker;
    closeOnFence?: boolean;
    sdkImports?: readonly string[];
    unrefWhenIdle?: boolean;
}): {
    request(request: Request): Promise<Result>;
    close: (reason?: unknown) => Promise<void>;
};
export declare function serveWorkerReader<T>(port: MessagePort, read: (request: T) => unknown): void;
