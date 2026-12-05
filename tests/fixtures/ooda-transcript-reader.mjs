import { appendFileSync } from "node:fs";
import { isMainThread, threadId } from "node:worker_threads";
import { openOodaTranscriptReader as open } from "@unblocklabs/ooda-core/transcript-reader";

export function openOodaTranscriptReader({ dbPath }) {
  const reader = open({ dbPath });
  if (!isMainThread) appendFileSync(`${dbPath}.worker-reads`, `${threadId}\n`);
  return reader;
}
