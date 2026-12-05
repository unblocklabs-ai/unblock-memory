import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { prepareExtractionChunk, type ExtractionChunkInput } from "./extraction-chunk.js";
import { extractionSessions, oodaExtractionSessions, readExtractionPage, readOodaExtractionPage, type ReadVisibleDelta } from "./extraction-source.js";
import { serveWorkerReader } from "./worker-threads.js";
import { OodaTranscriptSource } from "./ooda-transcript-reader.js";
import type { OodaTranscriptSourceDescriptor } from "./transcript-source.js";

type Source = { agentId: string; agentName: string; session: Parameters<typeof readExtractionPage>[2];
  syntheticInput: Parameters<typeof readExtractionPage>[6]; maxEntryBytes?: number };
export type ExtractionTranscriptRequest =
  | { op: "catalog"; args: Parameters<typeof extractionSessions> }
  | { op: "ooda-catalog"; chatTypes: Parameters<typeof oodaExtractionSessions>[1] }
  | (Source & ({ op: "chunk"; input: ExtractionChunkInput } | { op: "verify"; cursor: string }));
export type ExtractionTranscriptResult = ReturnType<typeof extractionSessions> |
  Awaited<ReturnType<typeof prepareExtractionChunk>> | { kind: Awaited<ReturnType<typeof readExtractionPage>>["kind"]; cursor?: string };

const { host, transcriptSource } = workerData as { host?: MessagePort; transcriptSource?: OodaTranscriptSourceDescriptor };
const ooda = transcriptSource && await OodaTranscriptSource.open(transcriptSource);
const readDelta: ReadVisibleDelta = params => new Promise((resolve, reject) => {
  if (!host) throw new Error("OpenClaw transcript bridge unavailable");
  host.once("message", (reply: { ok: true; value: unknown } | { ok: false; error: unknown }) =>
    reply.ok ? resolve(reply.value) : reject(reply.error));
  host.postMessage(params);
});
serveWorkerReader(parentPort!, async (request: ExtractionTranscriptRequest): Promise<ExtractionTranscriptResult> => {
  if (request.op === "catalog") return extractionSessions(...request.args);
  if (request.op === "ooda-catalog") return oodaExtractionSessions(ooda!, request.chatTypes);
  const fetchPage = async (cursor: string | null) => ooda
    ? readOodaExtractionPage(ooda, request.agentName, request.session, cursor, request.syntheticInput, request.maxEntryBytes)
    : readExtractionPage(request.agentId, request.agentName, request.session,
      cursor, readDelta, undefined, request.syntheticInput, { maxEntryBytes: request.maxEntryBytes, decoded: true });
  if (request.op === "chunk") return prepareExtractionChunk(request.input, fetchPage);
  const page = await fetchPage(request.cursor);
  return { kind: page.kind, ...("cursor" in page ? { cursor: page.cursor } : {}) };
});
