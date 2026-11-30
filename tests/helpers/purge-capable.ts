import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, type QMDStore } from "@unblocklabs/qmd";

let shared: Promise<QMDStore> | undefined;

/**
 * Opens the per-process index. Its lifetime is the whole test process (every test shares it), so the process owns its
 * cleanup: at `exit` the SQLite handle is closed synchronously, then the directory is removed. Only the handle needs
 * closing — the store's LLM is lazy and a purge-capability double never loads a model.
 */
function openShared(): Promise<QMDStore> {
  const root = mkdtempSync(join(tmpdir(), "unblock-memory-purge-capable-"));
  let store: QMDStore | undefined;
  process.once("exit", () => {
    try { store?.internal.close(); } catch { /* Already closed or never fully opened: the removal below still runs. */ }
    rmSync(root, { recursive: true, force: true });
  });
  return createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } }).then(opened => (store = opened));
}

/**
 * Gives a projection test double QMD's real purge capability (`internal`), backed by one empty file-backed QMD index per
 * test process: `syncProjectedOwingPurge` rejects any store it cannot purge, so a double must never silently skip it.
 * A double reporting no change leaves the shared index untouched and never spawns the purge worker.
 */
export async function purgeCapable<T extends object>(adapter: T): Promise<T & Pick<QMDStore, "internal">> {
  shared ??= openShared();
  return Object.assign(adapter, { internal: (await shared).internal });
}
