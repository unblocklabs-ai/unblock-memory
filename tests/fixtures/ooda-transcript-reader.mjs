import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { isMainThread, threadId } from "node:worker_threads";
import { openOodaTranscriptReader as open } from "@unblocklabs/ooda-core/transcript-reader";

export function openOodaTranscriptReader({ dbPath }) {
  const reader = open({ dbPath });
  if (!isMainThread) appendFileSync(`${dbPath}.worker-reads`, `${threadId}\n`);
  // The pinned Core strips the action. Opt in to the 0.0.5 receipt shape without
  // replacing the real branch, intent, or database behavior in the fixture.
  const actionsPath = `${dbPath}.intent-actions`;
  if (existsSync(actionsPath)) {
    const actions = JSON.parse(readFileSync(actionsPath, "utf8"));
    const list = reader.listOutboundIntents;
    reader.listOutboundIntents = opts => list(opts).map(intent => Object.hasOwn(actions, intent.intentId)
      ? { ...intent, action: actions[intent.intentId] } : intent);
  }
  return reader;
}
