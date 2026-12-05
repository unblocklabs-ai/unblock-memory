/** One read-only transcript job per worker. Never send a live SQLite handle across threads. */
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { isCronSessionKey, isSqliteBusy, owedActivityProbe, readActiveSessionWindows, sameSweepFile, UNSEEN_SEQUENCE, type TranscriptWorkerJob } from "./steward-transcript.js";
import { OodaTranscriptSource } from "./ooda-transcript-reader.js";

/** Apply the page reader's exact owed-activity rule and compare watched generations in one SQLite snapshot. */
function scanSweepSnapshot({ input: options, file }: Extract<TranscriptWorkerJob, { pass: "sweep-snapshot" }>): Set<string> | undefined {
  const excluded = options.excludeChatTypes ?? ["direct"];
  const chatTypes = (["channel", "group", "direct"] as const).filter(type => !excluded.includes(type));
  const changed = new Set<string>();
  if (!chatTypes.length) return new Set();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(options.databasePath, { readOnly: true });
    if (!sameSweepFile(options.databasePath, file)) return undefined;
    db.exec("PRAGMA busy_timeout=25; BEGIN");
    const placeholders = chatTypes.map(() => "?").join(",");
    const rewrites = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'transcript_rewrite_watermarks'").get();
    const sessions = db.prepare(`SELECT w.session_id AS sessionId, w.session_key AS sessionKey,
        ${rewrites ? "COALESCE(r.generation, '')" : "''"} AS rewriteGeneration
      FROM session_windows w
      LEFT JOIN conversations c ON c.conversation_id = w.primary_conversation_id
      ${rewrites ? "LEFT JOIN transcript_rewrite_watermarks r ON r.session_id = w.session_id" : ""}
      WHERE w.chat_type IN (${placeholders}) AND (c.kind IS NULL OR c.kind IN (${placeholders}))`)
      .iterate(...chatTypes, ...chatTypes);
    // The page reader's exact owed-activity rule: hot active rows, a stale index's unindexed rows, or a cold archive.
    const owed = owedActivityProbe(db);
    const listed = new Set<string>();
    for (const { sessionId, sessionKey, rewriteGeneration } of sessions) {
      const id = String(sessionId);
      listed.add(id);
      const first = options.generations.get(id);
      if (first !== undefined && first !== String(rewriteGeneration)) { changed.add(id); continue; }
      if (options.automation.test(String(sessionKey)) || isCronSessionKey(String(sessionKey), options.syntheticInput)) continue;
      const seen = Object.hasOwn(options.consumed, id) ? options.consumed[id]! : UNSEEN_SEQUENCE;
      if (owed(id, seen, options.from, options.to)) changed.add(id);
    }
    for (const id of options.generations.keys()) if (!listed.has(id)) changed.add(id);
    return changed;
  } catch (error) {
    if (isSqliteBusy(error) || !statSync(options.databasePath, { throwIfNoEntry: false })) return undefined;
    throw error;
  } finally { db?.close(); }
}

const job = workerData as TranscriptWorkerJob;
try {
  const descriptor = job.input.transcriptSource;
  using ooda = descriptor?.kind === "ooda" ? await OodaTranscriptSource.open(descriptor) : undefined;
  const value = job.pass === "sweep-snapshot" ? ooda ? readActiveSessionWindows<Set<string> | undefined>({
    ...job.input, cursor: job.input.consumed, agentId: descriptor!.agentId,
  }, undefined, (windows, _reader, generations) => {
    const changed = new Set(windows.filter(window => !job.input.automation.test(window.sessionKey) &&
      !isCronSessionKey(window.sessionKey, job.input.syntheticInput)).map(window => window.sessionId));
    for (const [id, generation] of job.input.generations) if (generations.get(id) !== generation) changed.add(id);
    return changed;
  }, undefined, ooda) : scanSweepSnapshot(job) : job.pass === "captains-log"
    ? (await import("./steward-captains-log.js")).readCaptainsLogExcerpts(job.input, ooda)
    : (await import("./steward-expectations.js")).readExpectationExcerpts(job.input, ooda);
  parentPort!.postMessage({ ok: true, value });
} catch (error) {
  parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
