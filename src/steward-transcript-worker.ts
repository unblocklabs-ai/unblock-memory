/**
 * `worker_threads` entry for `runStewardExcerptRead`: one pass's read-only transcript read and excerpt extraction on
 * its own SQLite connection, off the gateway event loop. Posts `{ ok, value | error }` once, then exits.
 */
import { parentPort, workerData } from "node:worker_threads";
import type { StewardExcerptInput, StewardExcerptPass } from "./steward-transcript.js";

const { pass, input } = workerData as { pass: StewardExcerptPass; input: StewardExcerptInput };
try {
  const value = pass === "captains-log"
    ? (await import("./steward-captains-log.js")).readCaptainsLogExcerpts(input)
    : (await import("./steward-expectations.js")).readExpectationExcerpts(input);
  parentPort!.postMessage({ ok: true, value });
} catch (error) {
  parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
