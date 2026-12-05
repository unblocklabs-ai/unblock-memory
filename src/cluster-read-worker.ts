import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import type { QMDStore } from "@unblocklabs/qmd";
import { ensureTemporalTable, inspectCluster, type ClusterRead } from "./analysis.js";
import type { TemporalAnnotation } from "./curation.js";
import { DEFAULTS } from "./defaults.js";
import { serveWorkerReader } from "./worker-threads.js";

// Annotations are always passed from the manager's node:sqlite connection — never open unblock-memory.sqlite
// with better-sqlite3 in this process (two SQLite libraries in one PID share a POSIX lock owner).
export type ClusterReadRequest = ClusterRead & { annotations: TemporalAnnotation[] };

// Use the SQLite driver belonging to QMD, including when it isn't hoisted beside the plugin.
const requireQmd = createRequire(import.meta.resolve("@unblocklabs/qmd"));
const Database: new (path: string, options: { readonly: true; timeout: number }) => QMDStore["internal"]["db"]
  = requireQmd("better-sqlite3");
const readOnly = { readonly: true, timeout: DEFAULTS.sqlite.readerBusyTimeoutMs } as const;
const { dbPath } = workerData as { dbPath: string };
serveWorkerReader(parentPort!, (request: ClusterReadRequest) => {
  const db = new Database(dbPath, readOnly);
  try {
    // A read-only main database still permits the connection-private chronology projection.
    ensureTemporalTable(db);
    return inspectCluster(db, request, request.annotations);
  } finally { db.close(); }
});
