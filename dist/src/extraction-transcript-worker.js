import { parentPort, workerData } from "node:worker_threads";
import { prepareExtractionChunk } from "./extraction-chunk.js";
import { extractionSessions, readExtractionPage } from "./extraction-source.js";
import { serveWorkerReader } from "./worker-threads.js";
const host = workerData.host;
const readDelta = params => new Promise((resolve, reject) => {
    host.once("message", (reply) => reply.ok ? resolve(reply.value) : reject(reply.error));
    host.postMessage(params);
});
serveWorkerReader(parentPort, async (request) => {
    if (request.op === "catalog")
        return extractionSessions(...request.args);
    const fetchPage = (cursor) => readExtractionPage(request.agentId, request.agentName, request.session, cursor, readDelta, undefined, request.syntheticInput, { maxEntryBytes: request.maxEntryBytes, decoded: true });
    if (request.op === "chunk")
        return prepareExtractionChunk(request.input, fetchPage);
    const page = await fetchPage(request.cursor);
    return { kind: page.kind, ...("cursor" in page ? { cursor: page.cursor } : {}) };
});
