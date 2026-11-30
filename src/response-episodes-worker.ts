/**
 * `worker_threads` entry for `ResponseTranscriptSource`: one Response Audit transcript request (candidate discovery
 * or one session's streamed episode read) on its own read-only SQLite connection, off the gateway event loop. Posts one
 * `{ ok, value | error }` message, then exits.
 */
import { parentPort, workerData } from "node:worker_threads";
import { runResponseTranscriptRequest, type ResponseTranscriptWorkerData } from "./response-episodes.js";

const port = parentPort!;
try {
  port.postMessage({ ok: true, value: await runResponseTranscriptRequest(workerData as ResponseTranscriptWorkerData) });
} catch (error) {
  port.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
