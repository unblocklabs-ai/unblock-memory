import { parentPort, workerData } from "node:worker_threads";
import { prepareExtractionChunk } from "./extraction-chunk.js";
import { extractionSessions, oodaExtractionSessions, readExtractionPage, readOodaExtractionPage } from "./extraction-source.js";
import { serveWorkerReader } from "./worker-threads.js";
import { OodaTranscriptSource } from "./ooda-transcript-reader.js";
const { host, transcriptSource } = workerData;
const ooda = transcriptSource && await OodaTranscriptSource.open(transcriptSource);
const readDelta = params => new Promise((resolve, reject) => {
    if (!host)
        throw new Error("OpenClaw transcript bridge unavailable");
    host.once("message", (reply) => reply.ok ? resolve(reply.value) : reject(reply.error));
    host.postMessage(params);
});
serveWorkerReader(parentPort, async (request) => {
    if (request.op === "catalog")
        return extractionSessions(...request.args);
    if (request.op === "ooda-catalog")
        return oodaExtractionSessions(ooda, request.chatTypes);
    const fetchPage = async (cursor) => ooda
        ? readOodaExtractionPage(ooda, request.agentName, request.session, cursor, request.syntheticInput, request.maxEntryBytes)
        : readExtractionPage(request.agentId, request.agentName, request.session, cursor, readDelta, undefined, request.syntheticInput, { maxEntryBytes: request.maxEntryBytes, decoded: true });
    if (request.op === "chunk")
        return prepareExtractionChunk(request.input, fetchPage);
    const page = await fetchPage(request.cursor);
    return { kind: page.kind, ...("cursor" in page ? { cursor: page.cursor } : {}) };
});
