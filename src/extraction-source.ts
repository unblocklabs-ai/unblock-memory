import { DEFAULTS } from "./defaults.js";
import { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { abortable } from "./abortable.js";
import { record } from "./guards.js";
import { hostSessionCatalog } from "./agent-transcript.js";
import type { ChatType } from "./session-chat-type.js";
import type { ExtractionSession } from "./extraction-store.js";
import type { ExtractionMessage } from "./extraction-model.js";
import { projectDecodedMessage, projectMessage, type SessionProjectionInput } from "./session-projector.js";
import { OodaTranscriptSource, oodaMessage, visibleOodaEvent } from "./ooda-transcript-reader.js";
import type { CanonicalEvent } from "@unblocklabs/ooda-sdk";

export function extractionSessions(databasePath: string, agentId: string, chatTypes: ChatType[]): ExtractionSession[] {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${DEFAULTS.sqlite.mainBusyTimeoutMs}`);
    if (db.prepare("SELECT agent_id FROM schema_meta WHERE meta_key='primary'").get()?.agent_id !== agentId) {
      throw new Error("Wrong extraction source agent");
    }
    return db.prepare(`SELECT w.session_id,w.session_key,w.chat_type,${hostSessionCatalog.provider} AS provider,
      ${hostSessionCatalog.accountId} AS account_id,COALESCE(c.native_channel_id,c.native_direct_user_id,c.peer_id,w.primary_conversation_id) AS conversation_id,
      COALESCE(w.started_at,w.created_at) AS started_at, COALESCE(w.transcript_updated_at,w.updated_at,w.created_at) AS changed_at,
      r.generation,(SELECT MAX(seq) FROM transcript_events WHERE session_id=w.session_id) AS tail
      ${hostSessionCatalog.from}
      LEFT JOIN transcript_rewrite_watermarks r ON r.session_id=w.session_id
      WHERE w.chat_type IN (${chatTypes.map(() => "?").join(",")})
        -- Fail closed (as Steward transcripts do): a conversation whose kind disagrees with its window is never read.
        AND (c.kind IS NULL OR c.kind=w.chat_type) ORDER BY w.created_at,w.session_id`)
      .all(...chatTypes).map(r => ({ sessionId: String(r.session_id), sessionKey: String(r.session_key),
        chatType: r.chat_type as ExtractionSession["chatType"], provider: r.provider === null ? undefined : String(r.provider),
        accountId: r.account_id === null ? undefined : String(r.account_id),
        conversationId: r.conversation_id === null ? undefined : String(r.conversation_id), startedAt: Number(r.started_at), changedAt: Number(r.changed_at),
        // The host uses this append-stable watermark for transcript cache validation.
        sourceRevision: r.generation === null ? undefined : JSON.stringify([r.generation, r.tail]) }));
  } finally { db.close(); }
}

export function oodaExtractionSessions(source: OodaTranscriptSource, chatTypes: ChatType[]): ExtractionSession[] {
  return source.listSessions().flatMap(session => {
    if (session.status === "archived") return [];
    const branch = source.branchMetadata(session.sessionId);
    if (!branch || branch.conversation.chatType === "internal" || !chatTypes.includes(branch.conversation.chatType)) return [];
    const { medium, accountId, nativeChannelId, nativePeerId, conversationId, chatType } = branch.conversation;
    return [{ sessionId: session.sessionId, sessionKey: session.sessionKey, chatType,
      provider: medium, accountId: accountId ?? undefined, conversationId: nativeChannelId ?? nativePeerId ?? conversationId,
      startedAt: session.createdAt, changedAt: session.updatedAt, sourceRevision: JSON.stringify([branch.rewriteGeneration, branch.maxSeq]) }];
  });
}

export function readOodaExtractionPage(source: OodaTranscriptSource, agentName: string, session: ExtractionSession,
  cursor: string | null, syntheticInput?: SessionProjectionInput["syntheticInput"], maxEntryBytes = 0): ExtractionPage {
  const sessionId = session.sessionId;
  const meta = source.reader.getSessionMeta(sessionId);
  if (!meta || meta.archived) return { kind: "missing" };
  const maxBytes = Math.min(1_000_000, maxEntryBytes || Infinity);
  const page = source.reader.readVisibleDelta({ sessionId, cursor, maxMessages: 40, maxBytes, skipOversized: true });
  if (page.status === "missing" || page.status === "unavailable") return { kind: page.status };
  if (!page.cursor) return { kind: "unavailable" };
  if (page.status === "reset") return { kind: "reset", cursor: page.cursor };
  let events: CanonicalEvent[] = page.events;
  if (page.truncated) {
    const single = source.reader.readBranch(sessionId, { fromSeq: page.truncatedSeq, limit: 1 });
    const event = single?.events[0];
    if (!event || single?.rewriteGeneration !== page.rewriteGeneration || event.eventId !== page.truncatedEventId) {
      return { kind: "unavailable" };
    }
    if (maxEntryBytes && Buffer.byteLength(JSON.stringify(event)) > maxEntryBytes) throw new Error("Transcript entry exceeds configured byte limit");
    events = [...events, event];
  }
  const messages = events.flatMap(event => {
    if (!visibleOodaEvent(event)) return [];
    const projected = projectDecodedMessage(oodaMessage(event), { createdAt: event.occurredAt }, { ...session, agentName, syntheticInput });
    return projected?.text ? [{ id: event.eventId, speaker: projected.speaker, role: projected.role, text: projected.text, timestamp: projected.timestamp }] : [];
  });
  return { kind: "page", cursor: page.cursor, hasMore: page.hasMore, messages, entryCount: events.length };
}

const pageSchema = Type.Object({ kind: Type.Literal("page"), cursor: Type.String(), hasMore: Type.Boolean(),
  requiredBytes: Type.Optional(Type.Number()), entries: Type.Array(Type.Object({ entryId: Type.String(),
    message: Type.Unknown(), createdAt: Type.Optional(Type.String()) })) });
const resetSchema = Type.Object({ kind: Type.Literal("reset"), cursor: Type.String() });
const missingSchema = Type.Object({ kind: Type.Union([Type.Literal("missing"), Type.Literal("unavailable")]) });
const HOST_DELTA_CAP_BYTES = 64 * 1024 * 1024;

class ExtractionHostCapacityError extends Error {
  constructor(requiredBytes: number, cause: unknown) {
    super(`Transcript entry requires ${requiredBytes} bytes, exceeding the OpenClaw SDK's 64 MiB read capacity`, { cause });
  }
}

type VisibleDeltaRequest = { agentId: string; sessionId: string; sessionKey: string;
  cursor?: string; maxMessages: number; maxBytes: number };

export type ReadVisibleDelta = (params: VisibleDeltaRequest) => Promise<unknown>;

export type ExtractionPage = { kind: "page"; cursor: string; hasMore: boolean; messages: ExtractionMessage[]; entryCount: number } |
  { kind: "reset"; cursor: string } | { kind: "missing" } | { kind: "unavailable" };

export function bindExtractionPageReader({ agentId, agentName, session, signal, readPage }: {
  agentId: string; agentName: string; session: ExtractionSession; signal: AbortSignal; readPage?: typeof readExtractionPage;
}) {
  const read = readPage ?? readExtractionPage;
  return async (cursor: string | null) => {
    signal.throwIfAborted();
    const page = await abortable(read(agentId, agentName, session, cursor, undefined, signal), signal);
    signal.throwIfAborted();
    return page;
  };
}

export async function readExtractionPage(agentId: string, agentName: string, session: ExtractionSession,
  cursor: string | null, read?: (params: { agentId: string; sessionId: string; sessionKey: string;
    cursor?: string; maxMessages: number; maxBytes: number }) => Promise<unknown>,
  signal?: AbortSignal, syntheticInput?: SessionProjectionInput["syntheticInput"],
  { maxEntryBytes = 0, decoded = !read }: { maxEntryBytes?: number; decoded?: boolean } = {}): Promise<ExtractionPage> {
  signal?.throwIfAborted();
  if (!read) throw new Error("Host visible transcript API unavailable");
  const entryLimit = maxEntryBytes || Infinity;
  let maxBytes = Math.min(1_000_000, entryLimit);
  let result: unknown;
  for (;;) {
    signal?.throwIfAborted();
    try {
      result = await abortable(read({ agentId, sessionId: session.sessionId,
        sessionKey: session.sessionKey, ...(cursor ? { cursor } : {}), maxMessages: 40, maxBytes }), signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (maxBytes > HOST_DELTA_CAP_BYTES && error instanceof RangeError &&
          error.message === `maxBytes must be an integer between 1 and ${HOST_DELTA_CAP_BYTES}`) {
        throw new ExtractionHostCapacityError(maxBytes, error);
      }
      throw error;
    }
    signal?.throwIfAborted();
    if (!Value.Check(pageSchema, result)) break;
    if (!result.entries.length && result.requiredBytes) {
      if (!Number.isSafeInteger(result.requiredBytes) || result.requiredBytes <= maxBytes) {
        throw new Error("Transcript entry exceeds host read capacity");
      }
      if (result.requiredBytes > entryLimit) throw new Error("Transcript entry exceeds configured byte limit");
      maxBytes = result.requiredBytes;
      continue;
    }
    const messages = result.entries.flatMap(entry => {
      // Non-conversation SDK events (tool, system, compaction) carry nothing to extract and may lack a date.
      const role = record(entry.message)?.role;
      if (role !== "user" && role !== "assistant") return [];
      const parsed = Date.parse(entry.createdAt ?? ""), dated = Number.isFinite(parsed), createdAt = dated ? parsed : 0;
      // Injected readers retain the JSON boundary; SDK entries are already decoded from the transcript.
      const projected = !decoded
        ? projectMessage({ eventJson: JSON.stringify({ type: "message", timestamp: entry.createdAt, message: entry.message }), createdAt },
          { ...session, agentName, timezone: "UTC", events: [], syntheticInput })
        : projectDecodedMessage(entry.message, { createdAt }, { ...session, agentName, syntheticInput });
      if (!projected?.text) return [];
      // Only visible, extractable text needs a date for evidence; an undated one still fails closed.
      if (!dated) throw new Error("Extraction message has no source date");
      return [{ id: entry.entryId, speaker: projected.speaker, role: projected.role, text: projected.text, timestamp: projected.timestamp }];
    });
    return { kind: "page", cursor: result.cursor, hasMore: result.hasMore, messages, entryCount: result.entries.length };
  }
  if (Value.Check(resetSchema, result)) return { kind: "reset", cursor: result.cursor };
  if (Value.Check(missingSchema, result)) return { kind: result.kind };
  throw new Error("Invalid host transcript page");
}
