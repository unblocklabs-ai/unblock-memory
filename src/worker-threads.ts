import { Worker, type WorkerOptions } from "node:worker_threads";

// Loaded by plain-Node worker graphs (session sync, response audit): keep this module free of `openclaw`.

/** One runtime's worker threads of one kind, each tracked from spawn until its thread has actually exited. */
export type WorkerTracker = ReturnType<typeof createWorkerTracker>;

export function createWorkerTracker() {
  const live = new Set<Promise<void>>();
  let fenced: string | undefined;
  return {
    /** Throws once fenced; spawn sites call it synchronously right before spawning, so no thread outlives a drain. */
    admit(): void { if (fenced !== undefined) throw new Error(fenced); },
    /** Rejects every later admission (a retiring reload or shutdown) until `unfence()`. */
    fence(reason: string): void { fenced = reason; },
    /** Reopens admission: only a rolled-back reload (or a standalone close-all that did not shut down) calls it. */
    unfence(): void { fenced = undefined; },
    track(exited: Promise<void>): void {
      live.add(exited);
      void exited.then(() => live.delete(exited));
    },
    /** Workers spawned and not yet exited (diagnostics and tests). */
    get size(): number { return live.size; },
    /**
     * Resolves once every worker tracked so far, including ones still terminating after an abort, has exited. Runtime
     * shutdown awaits its own trackers so "stopped" means none of its threads still holds a database open.
     */
    async drain(): Promise<void> { while (live.size) await Promise.allSettled([...live]); },
  };
}

const QUIET_SQLITE = "--disable-warning=ExperimentalWarning";

/** Node 22 warns "SQLite is an experimental feature" in every new thread: silence it when the gateway's flags allow. */
export function spawnQuietWorker(file: URL, options: Omit<WorkerOptions, "execArgv">): Worker {
  if (process.execArgv.includes(QUIET_SQLITE)) return new Worker(file, options);
  try {
    return new Worker(file, { ...options, execArgv: [...process.execArgv, QUIET_SQLITE] });
  } catch (error) {
    // Per-process flags (e.g. `--max-old-space-size`) are invalid in an explicit worker execArgv; inherit them instead.
    if ((error as NodeJS.ErrnoException).code !== "ERR_WORKER_INVALID_EXEC_ARGV") throw error;
    return new Worker(file, options);
  }
}
