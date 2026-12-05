/**
 * `worker_threads` entry for `streamSnapshot`: one session-sync pass's catalog query, transcript decompression and
 * Markdown projection on its own read-only SQLite connection, off the gateway event loop. Posts one `window` message
 * per snapshot window in order, then `done` (with the window count) or `error` once, then exits.
 */
import { parentPort, workerData } from "node:worker_threads";
import { readSnapshot, type SnapshotWorkerData } from "./session-sync.js";

const port = parentPort!;
const { request, control } = workerData as SnapshotWorkerData;
// Slot 0 holds the last window the parent consumed (`-1` = aborted).
const acknowledged = new Int32Array(control);
let posted = 0;
try {
  await readSnapshot(request, window => {
    port.postMessage({ type: "window", window });
    posted += 1;
    // Backpressure: block until the parent consumed this window, so at most one projected window is ever in flight.
    Atomics.wait(acknowledged, 0, posted - 1);
    if (Atomics.load(acknowledged, 0) < 0) throw new Error("session sync aborted");
  });
  port.postMessage({ type: "done", count: posted });
} catch (error) {
  port.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
}
