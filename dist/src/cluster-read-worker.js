import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { ensureTemporalTable, inspectCluster } from "./analysis.js";
import { DEFAULTS } from "./defaults.js";
import { serveWorkerReader } from "./worker-threads.js";
// Use the SQLite driver belonging to QMD, including when it isn't hoisted beside the plugin.
const requireQmd = createRequire(import.meta.resolve("@unblocklabs/qmd"));
const Database = requireQmd("better-sqlite3");
const readOnly = { readonly: true, timeout: DEFAULTS.sqlite.readerBusyTimeoutMs };
const { dbPath } = workerData;
serveWorkerReader(parentPort, (request) => {
    const db = new Database(dbPath, readOnly);
    try {
        // A read-only main database still permits the connection-private chronology projection.
        ensureTemporalTable(db);
        return inspectCluster(db, request, request.annotations);
    }
    finally {
        db.close();
    }
});
