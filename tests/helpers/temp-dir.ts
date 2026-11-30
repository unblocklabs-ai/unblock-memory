import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The slice of node:test's TestContext these helpers need (also satisfied by hand-rolled `{ after }` contexts). */
export interface AfterContext { after(fn: () => unknown): void }

/**
 * Creates a private directory under `os.tmpdir()` and removes it when the test finishes, after every other
 * `t.after` hook of that test — including hooks registered later, e.g. closing SQLite handles, stores, runtimes or
 * workers that live inside the directory. node:test runs after-hooks in registration order and runs a hook
 * registered while the after-hooks are draining at the end of the queue, so deferring the registration makes the
 * removal the last hook to run.
 */
export async function tempDir(t: AfterContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => { t.after(() => rm(dir, { recursive: true, force: true })); });
  return dir;
}

/** Synchronous `tempDir` for fixtures built outside an async context; the same last-hook removal ordering applies. */
export function tempDirSync(t: AfterContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { t.after(() => rmSync(dir, { recursive: true, force: true })); });
  return dir;
}

/**
 * A private directory shared by every test of one file, for an immutable fixture built once: created by the file-level
 * `before()` and removed by its `after()`, which node:test runs only once every test of the file, with all of its own
 * after-hooks (closing stores, draining workers), has finished. Call at module top level with node:test's hooks.
 */
export function suiteTempDir(hooks: { before(fn: () => unknown): void; after(fn: () => unknown): void }, prefix: string):
  () => string {
  let dir: string | undefined;
  hooks.before(async () => { dir = await mkdtemp(join(tmpdir(), prefix)); });
  hooks.after(() => dir && rm(dir, { recursive: true, force: true }));
  return () => {
    if (dir === undefined) throw new Error(`suite temp dir ${prefix} is only available while the file's tests run`);
    return dir;
  };
}
