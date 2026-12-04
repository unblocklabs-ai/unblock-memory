/** One audit's ordered transcript requests on one read-only connection. */
import { lstatSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { ResponseTranscriptReader, type ResponseTranscriptRequest, type ResponseTranscriptWorkerData } from "./response-episodes.js";
import { serveWorkerReader } from "./worker-threads.js";

const { databasePath, agentId } = workerData as ResponseTranscriptWorkerData;
let reader: ResponseTranscriptReader | undefined, identity: string | undefined;
serveWorkerReader(parentPort!, (request: ResponseTranscriptRequest) => {
  const stat = lstatSync(databasePath, { bigint: true });
  if (!stat.isFile()) throw new Error("Response Audit transcript database must be a regular file, not a symlink");
  const current = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  if (!reader || identity !== current) {
    reader?.close();
    reader = undefined;
    reader = new ResponseTranscriptReader(databasePath, agentId);
    identity = current;
  }
  switch (request.op) {
    case "sessions": return reader.sessions(request.config, request.now, request.after);
    case "candidates": return reader.candidates(request.config, request.since, request.after);
    case "admit": return reader.admit(request.input, request.config, request.since, request.previousRevision);
    case "read": return reader.read(request.input, request.config, request.previousRevision);
  }
});
