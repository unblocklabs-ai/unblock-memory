import { DEFAULTS } from "./defaults.js";
import { createReadStream, existsSync, lstatSync, readFileSync, readdirSync, type Stats } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createZstdDecompress, zstdDecompressSync } from "node:zlib";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AgentTranscriptReader, inspectTranscriptColumns, type TranscriptReadLimits } from "./agent-transcript.js";
import { detachString, record } from "./guards.js";
import { jsonHash } from "./json-hash.js";
import { readTransaction } from "./memory-database.js";
import { messageText } from "./whisperer-context.js";
import type { InsideOutTranscriptRequest, InsideOutTranscriptReply } from "./inside-out-transcript-worker.js";
import type { SyntheticInputFilterConfig } from "./synthetic-input.js";
import { openWorkerReader, resolveWorkerSpec } from "./worker-threads.js";
import { OodaTranscriptSource, oodaTranscriptEvent, visibleOodaEvent } from "./ooda-transcript-reader.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";

/**
 * Marks a streamed live user turn whose `message.content` is already grading's visible text (a {@link UserTurnDecision}
 * `keep`). A symbol, never a JSON field: raw file/archive JSONL can never carry it, so those turns are always classified.
 */
export const INSIDE_OUT_PRECLASSIFIED: unique symbol = Symbol("insideOutPreclassified");

type InsideOutEvent = {
  type: string; seq: number; id?: string; parentId?: string | null; targetId?: string | null; timestamp?: string;
  [INSIDE_OUT_PRECLASSIFIED]?: true;
  message?: { role: string; content?: unknown; timestamp?: number; channel?: string; provider?: string; model?: string;
    sourceChannel?: string; senderId?: string;
    openclawDeliveryMirror?: unknown; openclawMessageToolMirror?: unknown;
    provenance?: { kind?: string }; __openclaw?: { senderId?: string; senderIsOwner?: boolean;
      senderIdentity?: { id?: string; senderKind?: string; type?: string; pluginId?: string; accountId?: string };
      transport?: { channel?: string; threadId?: string | number } } };
};
/** A live transcript row as Inside Out grades it: parsed, sequenced, and timestamped from the row when the event has none. */
function liveTranscriptEvent(row: { eventJson: string; seq: number; createdAt: number }): InsideOutEvent {
  const event = JSON.parse(row.eventJson) as InsideOutEvent;
  event.seq = row.seq;
  event.timestamp ??= new Date(row.createdAt).toISOString();
  return event;
}

/**
 * The message identity Inside Out stores as `message_id` for a live transcript row: the event id, or the hash of the
 * event exactly as {@link liveTranscriptEvent} builds it. Captain's Log joins grades on this, so ID-less events match.
 */
export function liveTranscriptMessageId(row: { eventJson: string; seq: number; createdAt: number }): string {
  const event = liveTranscriptEvent(row);
  return event.id ?? jsonHash(event);
}

/** Copies only primitive leaves named by `keys`, detaching strings so no decoded row stays pinned. */
function pick(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  const source = record(value);
  if (!source) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const v = source[key];
    if (typeof v === "string") out[key] = detachString(v);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[key] = v;
  }
  return out;
}

/**
 * The exclusions where grading skips an event without touching history, so dropping it while streaming is exact.
 * `provenance: false` leaves out the host-provenance carrier check: a user turn is first decided by grading's
 * {@link UserTurnClassifier} (which reads `message.provenance` too, so a cron carrier resets history exactly as it does
 * via `inputProvenance`), and only a turn it keeps is then dropped as a provenance carrier.
 */
export function ungraded(m: NonNullable<InsideOutEvent["message"]>, provenance = true): boolean {
  const identity = m.__openclaw?.senderIdentity;
  return (provenance && ["inter_session", "internal_system"].includes(m.provenance?.kind ?? "")) ||
    identity?.senderKind === "bot" || identity?.type === "agent" || m.channel === "analysis" ||
    !!m.openclawDeliveryMirror || !!m.openclawMessageToolMirror ||
    (m.provider === "openclaw" && ["delivery-mirror", "gateway-injected"].includes(m.model ?? ""));
}

/**
 * Grading's decision for a user turn, shared by Inside Out's grader and the streaming visitor so both agree exactly:
 * `skip` leaves history untouched (a bare control reply); `reset` clears history without reading the body (synthetic
 * input under the configured policy, including `extraPrefixes`, any provenance/`display: false` carrier, or a decorated
 * prompt with no visible human text); `keep` grades only the returned visible text. A `threaded` reset is reached after
 * grading has tracked the turn's transport thread.
 */
export type UserTurnDecision = { action: "skip" } | { action: "reset"; threaded: boolean } | { action: "keep"; text: string };
/** Grading's user-turn classifier (`userTurnClassifier` in `inside-out.ts`), passed in so this reader stays SDK-free. */
export type UserTurnClassifier = (message: Record<string, unknown>, event: Record<string, unknown>, text: string) => UserTurnDecision;

/** Timestamp for chronological sorting: user `message.timestamp` takes precedence over `event.timestamp`. */
export function eventTimestamp(event: Pick<InsideOutEvent, "timestamp" | "message">): number {
  return event.message?.role === "user" && typeof event.message.timestamp === "number"
    ? event.message.timestamp
    : Date.parse(event.timestamp ?? "");
}

/**
 * Resolves a user turn using `classify` (or the preclassified text for streamed live turns) and applies
 * the post-classification provenance-carrier exclusion (`ungraded(m)`), returning `{ action: "skip" }` if excluded.
 */
export function resolveUserTurn(
  m: NonNullable<InsideOutEvent["message"]>,
  event: InsideOutEvent,
  text: string,
  classify: UserTurnClassifier,
): UserTurnDecision {
  const turn: UserTurnDecision = event[INSIDE_OUT_PRECLASSIFIED]
    ? { action: "keep", text: String(m.content) }
    : classify(m as Record<string, unknown>, event as Record<string, unknown>, text);
  if (turn.action === "keep" && ungraded(m)) return { action: "skip" };
  return turn;
}

/** Untimed events keep a payload-free stub so they still veto chronological sorting; timed ones are dropped outright. */
function dropped(event: InsideOutEvent, base: InsideOutEvent) {
  return Number.isFinite(eventTimestamp(event)) ? undefined : base;
}

/**
 * Only what Inside Out grades, so a streamed live transcript keeps text turns, not raw tool/image payloads or metadata
 * blobs (e.g. `__openclaw.upstreamUserText`). Every user turn is decided by grading's own classifier as it is visited:
 * `skip` retains nothing, `reset` only a timestamped reset marker, `keep` only its visible text (marked
 * {@link INSIDE_OUT_PRECLASSIFIED}, so grading never re-classifies it). The stored `id` is computed from the full event first, so ID-less events keep their
 * {@link liveTranscriptMessageId}. Everything retained is detached from the decoded row.
 */
function compactLiveEvent(event: InsideOutEvent, classify: UserTurnClassifier): InsideOutEvent | undefined {
  const id = event.id ?? jsonHash(event);
  const base: InsideOutEvent = { type: event.type, seq: event.seq, id: typeof id === "string" ? detachString(id) : id,
    ...(event.timestamp !== undefined ? { timestamp: typeof event.timestamp === "string" ? detachString(event.timestamp) : event.timestamp } : {}) };
  if (event.type === "reset") return base;
  if (event.type !== "message") return undefined;
  const parsed = messageText(event.message);
  if (!parsed) return undefined;
  const m = event.message as NonNullable<InsideOutEvent["message"]> & Record<string, unknown>;
  if (ungraded(m, parsed.role !== "user")) return dropped(event, base);
  const meta = record(m.__openclaw);
  const transport = pick(meta?.transport, ["channel", "threadId"]);
  let content = parsed.text;
  if (parsed.role === "user") {
    const turn = resolveUserTurn(m, event, parsed.text, classify);
    if (turn.action === "skip") return dropped(event, base);
    if (turn.action === "reset") {
      // Sorts exactly where the user turn would (`message.timestamp` wins over the event timestamp) and carries the
      // transport thread when grading tracks it before resetting.
      const thread = turn.threaded && transport?.threadId !== undefined ? { __openclaw: { transport: { threadId: transport.threadId } } } : {};
      const timestamp = typeof m.timestamp === "number" ? { timestamp: m.timestamp } : {};
      return { ...base, type: "reset", ...(Object.keys({ ...timestamp, ...thread }).length
        ? { message: { role: "user", ...timestamp, ...thread } as InsideOutEvent["message"] } : {}) };
    }
    content = turn.text;
  }
  const message: Record<string, unknown> = { ...pick(m, ["role", "timestamp", "channel", "provider", "model", "sourceChannel", "senderId"]),
    content: detachString(content) };
  if (meta) {
    const identity = pick(meta.senderIdentity, ["id", "senderKind", "type", "pluginId", "accountId"]);
    message.__openclaw = { ...pick(meta, ["senderId", "senderIsOwner"]), ...(identity ? { senderIdentity: identity } : {}),
      ...(transport ? { transport } : {}) };
  }
  return { ...base, ...(parsed.role === "user" ? { [INSIDE_OUT_PRECLASSIFIED]: true as const } : {}),
    message: message as InsideOutEvent["message"] };
}

/** `lastSeq`: the highest source sequence read (live sources retain only gradeable events, so it can exceed theirs). */
export type InsideOutSource = { sessionId: string; channel: string; account: string; source: string; events: InsideOutEvent[];
  lastSeq?: number };
type SourceReader = InsideOutSourceRef & { read: () => InsideOutSource };
export type InsideOutSourceRef = { source: string; sessionId?: string; signature: string; revision: string; filePath?: string };
type Paths = {
  agentId: string; databasePath: string; sessionsDir?: string; sessionId?: string;
  transcriptSource?: TranscriptSourceDescriptor;
  reasoningModule?: string;
  /** Live-transcript read limits; `0`/omitted = unlimited, so long sessions are graded rather than skipped. */
  limits?: Omit<TranscriptReadLimits, "maxSeq">;
  /** Grading's exact user-turn classifier: every live user turn is decided by it while streaming. */
  classifyUserTurn: UserTurnClassifier;
};
export type InsideOutSourcePaths = Omit<Paths, "classifyUserTurn"> & { syntheticInput?: SyntheticInputFilterConfig };

export class InsideOutTranscriptUnavailable extends Error {
  constructor(readonly reason: "cold" | "oversized" | "unreadable" | "stale") { super(`Transcript unavailable: ${reason}`); }
}

export function openInsideOutTranscriptReader(paths: InsideOutSourcePaths, storePath: string, signal?: AbortSignal) {
  const reader = openWorkerReader<InsideOutTranscriptRequest, InsideOutTranscriptReply>(
    resolveWorkerSpec(new URL("./inside-out-transcript-worker.ts", import.meta.url)), {
      signal, workerData: { paths, storePath },
      sdkImports: paths.reasoningModule ? [paths.reasoningModule] : undefined,
    });
  return {
    ...reader,
    async *sources(errors: string[], unavailable?: { unreadable: number }) {
      for (;;) {
        const result = await reader.request({ op: "next_source" });
        if (result.kind !== "source") throw new Error("Invalid Inside Out source response");
        // Enumeration errors are failed file inspections; load failures carry a separate reason.
        if (unavailable) unavailable.unreadable += result.errors.length;
        errors.push(...result.errors);
        if (!result.source) return;
        yield result.source;
      }
    },
  };
}

/** Files contain branch trees; keep the selected leaf, not abandoned sibling conversations. */
function selectedBranch(events: InsideOutEvent[]): InsideOutEvent[] {
  const nodes = new Map(events.filter(e => e.id).map(e => [e.id!, e]));
  const leaf = events.findLast(e => e.type === "leaf");
  let id = leaf ? leaf.targetId : events.findLast(e => e.id && e.type !== "session")?.id;
  if (!events.some(e => e.parentId !== undefined)) return events;
  const path = new Set<string>();
  while (id && !path.has(id)) { path.add(id); id = nodes.get(id)?.parentId; }
  return events.filter(e => e.id && path.has(e.id));
}

function decode(bytes: Uint8Array, compressed: boolean) {
  return (compressed ? zstdDecompressSync(bytes) : Buffer.from(bytes)).toString("utf8");
}

function parseLines(text: string): InsideOutEvent[] {
  return text.split("\n").filter(line => line.trim()).map((line, i) => ({ ...JSON.parse(line) as InsideOutEvent, seq: i + 1 }));
}

const fileSignature = (stat: Stats) => JSON.stringify([stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);

function isTranscriptFilename(name: string): boolean {
  const suffix = name.indexOf(".jsonl");
  if (suffix < 1) return false;
  const stem = name.slice(0, suffix);
  const ext = name.slice(suffix);
  // Reject trajectory/compaction/checkpoint stems (e.g. "a.trajectory.jsonl", "checkpoint.1.jsonl")
  // without blocking ordinary session IDs like "project.bakery.jsonl" or "project.trajectory-planning.jsonl".
  if (/(?:^|\.)(?:trajectory|compaction|checkpoint)(?:\.|$)/.test(stem)) return false;
  // Positive whitelist for supported transcript extensions only (rejects .codex-app-server.json*, .lock, .tmp, .bak*, .corrupt).
  return /^\.jsonl(?:\.(?:reset|deleted)\.[\w-]+(?:\.\d{3}Z)?(?:\.[\da-fA-F]+)?)?(?:\.zst)?$/.test(ext);
}

export function matchesInsideOutFileSignature(path: string, signature: string): boolean {
  try { const stat = lstatSync(path); return stat.isFile() && fileSignature(stat) === signature; }
  catch { return false; }
}

/** Legacy filenames may differ from the session ID; inspect only their header for scoped runs. */
async function fileSessionId(path: string, fallback: string) {
  const file = createReadStream(path);
  const input = new PassThrough();
  // Pipeline owns every stream's errors and teardown, including cancellation after the header.
  const copying = (path.endsWith(".zst") ? pipeline(file, createZstdDecompress(), input) : pipeline(file, input)).catch(() => {});
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const header = JSON.parse(line) as InsideOutEvent;
      return header.type === "session" ? header.id ?? fallback : fallback;
    }
  } catch { /* Unidentifiable files use their filename; selected files report errors when loaded. */ }
  finally {
    lines.close(); input.destroy();
    await copying;
  }
  return fallback;
}

/** No age cutoff. Visit live sessions, then archives, then files, newest first within each tier. */
export async function* readInsideOutSources(paths: Paths, errors: string[]): AsyncGenerator<SourceReader> {
  if (paths.transcriptSource?.kind === "ooda") {
    using ooda = await OodaTranscriptSource.open(paths.transcriptSource);
    for (const entry of ooda.listSessions()) {
      if (paths.sessionId && entry.sessionId !== paths.sessionId) continue;
      const branch = ooda.branchMetadata(entry.sessionId);
      if (!branch) continue;
      const { sessionId } = entry, source = `ooda:${sessionId}`, revision = branch.rewriteGeneration;
      yield { source, sessionId, revision, signature: JSON.stringify([revision, branch.maxSeq, entry.status]),
        read: () => {
          if (entry.status === "archived") throw new InsideOutTranscriptUnavailable("cold");
          const events: InsideOutEvent[] = [];
          const status = ooda.scanBranch(branch, event => {
            if (event.kind === "compaction") { events.push({ type: "reset", seq: event.seq, timestamp: new Date(event.occurredAt).toISOString() }); return; }
            if (!visibleOodaEvent(event)) return;
            const compact = compactLiveEvent(oodaTranscriptEvent(event, branch.conversation), paths.classifyUserTurn);
            if (compact) events.push(compact);
          }, paths.limits);
          if (status !== "ready") throw new InsideOutTranscriptUnavailable(status);
          return { sessionId, source, events, lastSeq: branch.maxSeq,
            channel: branch.conversation.medium, account: branch.conversation.accountId ?? "" };
        } };
    }
    return;
  }
  const metadata = new Map<string, { channel: string; account: string }>();
  const published = new Set<string>();
  if (existsSync(paths.databasePath)) {
    const db = new DatabaseSync(paths.databasePath, { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout=${DEFAULTS.sqlite.readerBusyTimeoutMs}`);
      const columns = inspectTranscriptColumns(db);
      const transcripts = new AgentTranscriptReader(db, paths.agentId, undefined, columns);
      const windows = columns("session_windows");
      // Some host appends advance the transcript clock without touching the session entry.
      const clocks = ["updated_at", "transcript_updated_at"].filter(clock => windows.has(clock));
      const activity = clocks.length
        ? `MAX(${clocks.map(clock => `COALESCE(w.${clock},0)`).join(",")},COALESCE(w.started_at,0))`
        : "COALESCE((SELECT e.created_at FROM transcript_events e WHERE e.session_id=w.session_id ORDER BY e.seq DESC LIMIT 1),w.started_at)";
      const sessions = db.prepare(`SELECT w.session_id sessionId, COALESCE(w.channel,c.channel,'local') channel,
        COALESCE(w.account_id,c.account_id,'') account, COALESCE(r.generation,'') revision,
        COALESCE((SELECT MAX(seq) FROM transcript_events WHERE session_id=w.session_id),0) tail,
        ${transcripts.coldSql("w.session_id")} cold FROM session_windows w
        LEFT JOIN conversations c ON c.conversation_id=w.primary_conversation_id
        LEFT JOIN transcript_rewrite_watermarks r ON r.session_id=w.session_id
        WHERE (? IS NULL OR w.session_id=?) ORDER BY ${activity} DESC,w.session_id DESC`)
        .all(paths.sessionId ?? null, paths.sessionId ?? null);
      for (const s of sessions) metadata.set(String(s.sessionId), { channel: String(s.channel), account: String(s.account) });
      for (const s of sessions) {
        const sessionId = String(s.sessionId), source = `live:${sessionId}`;
        yield { source, sessionId, revision: String(s.revision), signature: JSON.stringify([s.revision, s.tail, s.cold]), read: () => readTransaction(db, () => {
          // Stream: each row is parsed, reduced to its gradeable text turn (or dropped), and discarded at once,
          // so a ~100 MB transcript of tool payloads never becomes resident.
          const events: InsideOutEvent[] = [];
          let lastSeq = 0;
          const snapshot = transcripts.forEachActiveEvent(sessionId, row => {
            lastSeq = Math.max(lastSeq, row.seq);
            const event = compactLiveEvent(liveTranscriptEvent(row), paths.classifyUserTurn);
            if (event) events.push(event);
          }, { ...paths.limits, maxSeq: Number(s.tail) });
          if (snapshot.kind !== "ready") throw new InsideOutTranscriptUnavailable(snapshot.kind);
          return { sessionId, source, events, lastSeq, ...metadata.get(sessionId)! };
        }) };
      }
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='session_transcript_archives'").get()) {
        for (const archive of db.prepare(`SELECT session_id,session_key,generation,archive_name,created_at,length(archive_blob) bytes
          FROM session_transcript_archives WHERE (? IS NULL OR session_id=?)
          ORDER BY created_at DESC,session_id DESC,generation DESC`).all(paths.sessionId ?? null, paths.sessionId ?? null)) {
          const sessionId = String(archive.session_id), source = `archive:${sessionId}:${archive.generation}`;
          published.add(String(archive.archive_name));
          const signature = JSON.stringify(archive);
          yield { source, sessionId, signature, revision: signature, read: () => {
            const row = db.prepare("SELECT archive_blob,encoding FROM session_transcript_archives WHERE session_id=? AND generation=?")
              .get(sessionId, archive.generation)!;
            const events = selectedBranch(parseLines(decode(row.archive_blob as Uint8Array, row.encoding === "zstd")));
            return { sessionId, source, events, ...metadata.get(sessionId) ?? { channel: String(archive.session_key).split(":")[2] || "local", account: "" } };
          } };
        }
      }
    } finally { db.close(); }
  }
  if (paths.sessionsDir && existsSync(paths.sessionsDir)) {
    const files: { name: string; path: string; sessionId: string; stat: Stats }[] = [];
    for (const name of readdirSync(paths.sessionsDir)) {
      if (!isTranscriptFilename(name) || published.has(name)) continue;
      try {
        const path = join(paths.sessionsDir, name), filenameId = name.split(".jsonl")[0]!;
        if (paths.sessionId && filenameId !== paths.sessionId &&
          /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(filenameId)) continue;
        const stat = lstatSync(path);
        if (!stat.isFile()) continue;
        const sessionId = paths.sessionId && filenameId !== paths.sessionId ? await fileSessionId(path, filenameId) : filenameId;
        if (paths.sessionId && sessionId !== paths.sessionId) continue;
        files.push({ name, path, sessionId, stat });
      } catch { errors.push(`file:${name}: unreadable transcript`); }
    }
    files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || (a.path < b.path ? 1 : a.path > b.path ? -1 : 0));
    for (const { name, path, sessionId, stat } of files) {
      const source = `file:${name}`, signature = fileSignature(stat);
      yield { source, filePath: path, sessionId: paths.sessionId ? sessionId : undefined, signature, revision: signature, read: () => {
        if (!matchesInsideOutFileSignature(path, signature)) throw new InsideOutTranscriptUnavailable("stale");
        const events = parseLines(decode(readFileSync(path), name.endsWith(".zst")));
        if (!matchesInsideOutFileSignature(path, signature)) throw new InsideOutTranscriptUnavailable("stale");
        const sessionId = events.find(e => e.type === "session")?.id ?? name.split(".jsonl")[0]!;
        return { sessionId, source, events: selectedBranch(events), ...metadata.get(sessionId) ?? { channel: "local", account: "" } };
      } };
    }
  }
}
