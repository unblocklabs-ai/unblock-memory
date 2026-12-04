import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { prepareExtractionChunk, type ExtractionChunkInput } from "./extraction-chunk.js";
import { extractionSessions, readExtractionPage, readHostVisibleDelta } from "./extraction-source.js";
import { serveWorkerReader } from "./worker-threads.js";

type Source = { agentId: string; agentName: string; session: Parameters<typeof readExtractionPage>[2];
  syntheticInput: Parameters<typeof readExtractionPage>[6]; maxEntryBytes?: number };
export type ExtractionTranscriptRequest =
  | { op: "catalog"; args: Parameters<typeof extractionSessions> }
  | (Source & ({ op: "chunk"; input: ExtractionChunkInput } | { op: "verify"; cursor: string }));
export type ExtractionTranscriptResult = ReturnType<typeof extractionSessions> |
  Awaited<ReturnType<typeof prepareExtractionChunk>> | { kind: Awaited<ReturnType<typeof readExtractionPage>>["kind"]; cursor?: string };

const host: MessagePort = workerData.host;
const readDelta: typeof readHostVisibleDelta = params => new Promise((resolve, reject) => {
  host.once("message", (reply: { ok: true; value: unknown } | { ok: false; error: unknown }) =>
    reply.ok ? resolve(reply.value) : reject(reply.error));
  host.postMessage(params);
});
serveWorkerReader(parentPort!, async (request: ExtractionTranscriptRequest): Promise<ExtractionTranscriptResult> => {
  if (request.op === "catalog") return extractionSessions(...request.args);
  const fetchPage = (cursor: string | null) => readExtractionPage(request.agentId, request.agentName, request.session,
    cursor, readDelta, undefined, request.syntheticInput, { maxEntryBytes: request.maxEntryBytes, decoded: true });
  if (request.op === "chunk") return prepareExtractionChunk(request.input, fetchPage);
  const page = await fetchPage(request.cursor);
  return { kind: page.kind, ...("cursor" in page ? { cursor: page.cursor } : {}) };
});
