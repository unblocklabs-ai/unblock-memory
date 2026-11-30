import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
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

/** Opt-in for source test runs: start already-built `dist/src/*-worker.js` entries instead of re-booting tsx per thread. */
export const PREBUILT_WORKERS_ENV = "UNBLOCK_MEMORY_PREBUILT_WORKERS";

/**
 * A worker entry to start. `compiled` = plain JavaScript that needs no loader, so a start failure is a real failure, never
 * a cue for a source checkout's inline fallback. `execArgv`, when set, replaces the inherited flags outright.
 */
export type WorkerSpec = { file: URL; compiled: boolean; execArgv?: readonly string[] };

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
export function resolveWorkerSpec(source: URL): WorkerSpec {
  const name = source.pathname.slice(source.pathname.lastIndexOf("/") + 1).replace(/\.ts$/u, "");
  const sibling = new URL(`./${name}.js`, source);
  if (existsSync(fileURLToPath(sibling))) return { file: sibling, compiled: true };
  if (process.env[PREBUILT_WORKERS_ENV] === "1") {
    const prebuilt = new URL(`../dist/src/${name}.js`, source);
    if (existsSync(fileURLToPath(prebuilt))) return { file: prebuilt, compiled: true, execArgv: [QUIET_SQLITE] };
  }
  return { file: source, compiled: false };
}

/** Starts `spec` with the thread's inherited flags, unless the spec carries its own (a prebuilt worker's). */
export function spawnWorker(spec: WorkerSpec, options: Omit<WorkerOptions, "execArgv">): Worker {
  return new Worker(spec.file, spec.execArgv ? { ...options, execArgv: [...spec.execArgv] } : options);
}

/** Node 22 warns "SQLite is an experimental feature" in every new thread: silence it when the gateway's flags allow. */
export function spawnQuietWorker(spec: WorkerSpec, options: Omit<WorkerOptions, "execArgv">): Worker {
  if (spec.execArgv || process.execArgv.includes(QUIET_SQLITE)) return spawnWorker(spec, options);
  try {
    return new Worker(spec.file, { ...options, execArgv: [...process.execArgv, QUIET_SQLITE] });
  } catch (error) {
    // Per-process flags (e.g. `--max-old-space-size`) are invalid in an explicit worker execArgv; inherit them instead.
    if ((error as NodeJS.ErrnoException).code !== "ERR_WORKER_INVALID_EXEC_ARGV") throw error;
    return new Worker(spec.file, options);
  }
}
