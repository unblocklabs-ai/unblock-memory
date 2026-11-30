import { Worker, type WorkerOptions } from "node:worker_threads";
/** One runtime's worker threads of one kind, each tracked from spawn until its thread has actually exited. */
export type WorkerTracker = ReturnType<typeof createWorkerTracker>;
export declare function createWorkerTracker(): {
    /** Throws once fenced; spawn sites call it synchronously right before spawning, so no thread outlives a drain. */
    admit(): void;
    /** Rejects every later admission (a retiring reload or shutdown) until `unfence()`. */
    fence(reason: string): void;
    /** Reopens admission: only a rolled-back reload (or a standalone close-all that did not shut down) calls it. */
    unfence(): void;
    track(exited: Promise<void>): void;
    /** Workers spawned and not yet exited (diagnostics and tests). */
    readonly size: number;
    /**
     * Resolves once every worker tracked so far, including ones still terminating after an abort, has exited. Runtime
     * shutdown awaits its own trackers so "stopped" means none of its threads still holds a database open.
     */
    drain(): Promise<void>;
};
/** Node 22 warns "SQLite is an experimental feature" in every new thread: silence it when the gateway's flags allow. */
export declare function spawnQuietWorker(file: URL, options: Omit<WorkerOptions, "execArgv">): Worker;
