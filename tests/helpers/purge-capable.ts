import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, type QMDStore } from "@unblocklabs/qmd";

let shared: Promise<QMDStore> | undefined;

/**
 * Gives a projection test double QMD's real purge capability (`internal`), backed by one empty file-backed QMD index per
 * test process: `syncProjectedOwingPurge` rejects any store it cannot purge, so a double must never silently skip it.
 * A double reporting no change leaves the shared index untouched and never spawns the purge worker.
 */
export async function purgeCapable<T extends object>(adapter: T): Promise<T & Pick<QMDStore, "internal">> {
  shared ??= mkdtemp(join(tmpdir(), "unblock-memory-purge-capable-"))
    .then(root => createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } }));
  return Object.assign(adapter, { internal: (await shared).internal });
}
