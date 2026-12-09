/**
 * `worker_threads` entry for `streamSnapshot`: one session-sync pass's catalog query, transcript decompression and
 * Markdown projection off the gateway event loop. Quiet checks post one summary; projections stream windows.
 */
import { parentPort, workerData } from "node:worker_threads";
import { runWorkerSnapshot, type SnapshotWorkerData } from "./session-sync.js";

const port = parentPort!;
const { request, control } = workerData as SnapshotWorkerData;
// Slot 0 holds the last window the parent consumed (`-1` = aborted).
const acknowledged = new Int32Array(control);
let posted = 0;
try {
  const result = await runWorkerSnapshot(request, window => {
    port.postMessage({ type: "window", window });
    posted += 1;
    // Backpressure: block until the parent consumed this window, so at most one projected window is ever in flight.
    Atomics.wait(acknowledged, 0, posted - 1);
    if (Atomics.load(acknowledged, 0) < 0) throw new Error("session sync aborted");
  });
  port.postMessage(result === undefined ? { type: "done", count: posted } : { type: "unchanged", result });
} catch (error) {
  port.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
}
