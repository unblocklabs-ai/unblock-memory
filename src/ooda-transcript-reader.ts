import type { ActiveBranchSnapshot, CanonicalEvent, PublicOodaTranscriptReader } from "@unblocklabs/ooda-sdk";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DEFAULTS } from "./defaults.js";
import { record } from "./guards.js";
import { openMemoryPreview } from "./memory-database.js";
import type { OodaTranscriptSourceDescriptor } from "./transcript-source.js";

export type OodaBranch = Omit<ActiveBranchSnapshot, "events">;
const pages = DEFAULTS.transcripts;

// Core 0.0.4 exposes no time-filtered full-event cursor. Walk only the captured
// branch's metadata here, using the same parent/sequence rule as Core. Never
// sort payloads or assume occurred_at increases with sequence (late ingress).
const activeMetadata = `WITH RECURSIVE branch(event_id, parent_event_id, seq, occurred_at) AS (
  SELECT event_id, parent_event_id, seq, occurred_at FROM events WHERE session_id=? AND event_id=?
  UNION ALL
  SELECT e.event_id, e.parent_event_id, e.seq, e.occurred_at
  FROM branch b JOIN events e ON e.event_id=b.parent_event_id
  WHERE e.seq < b.seq AND e.seq > ?
)`;

export class OodaTranscriptSource {
  private constructor(readonly reader: PublicOodaTranscriptReader, private readonly dbPath: string) {}

  static async open({ moduleUrl, dbPath }: OodaTranscriptSourceDescriptor): Promise<OodaTranscriptSource> {
    const module = await import(moduleUrl) as {
      openOodaTranscriptReader(options: { dbPath: string }): PublicOodaTranscriptReader;
    };
    return new OodaTranscriptSource(module.openOodaTranscriptReader({ dbPath }), dbPath);
  }

  listSessions() { return this.reader.listSessions({ limit: 0 }); }

  branchMetadata(sessionId: string): OodaBranch | null {
    // Public readBranch is the only worker API that includes the conversation.
    return this.reader.readBranch(sessionId, { fromSeq: Number.MAX_SAFE_INTEGER, limit: 1 });
  }

  isCurrent(branch: OodaBranch, allowArchived = false) {
    const live = this.reader.getSessionMeta(branch.session.sessionId);
    return !!live && (allowArchived ? live.archived === (branch.session.status === "archived") : !live.archived) &&
      live.rewriteGeneration === branch.rewriteGeneration && live.maxSeq >= branch.maxSeq;
  }

  /** Full active prefix, including tool calls and compactions omitted from readVisibleDelta. */
  scanBranch(branch: OodaBranch, visit: (event: CanonicalEvent) => void | false,
    { maxBytes = 0, maxEvents = 0, signal, afterSeq = 0, allowArchived = false }:
    { maxBytes?: number; maxEvents?: number; signal?: AbortSignal; afterSeq?: number; allowArchived?: boolean } = {}) {
    let seq = Math.max(0, afterSeq), count = 0, bytes = 0;
    scan: while (seq < branch.maxSeq) {
      signal?.throwIfAborted();
      const remaining = maxEvents ? Math.min(Number.MAX_SAFE_INTEGER, maxEvents - count + 1) : 0;
      const page = this.reader.readBranch(branch.session.sessionId, {
        fromSeq: seq + 1, limit: Math.min(remaining || Infinity, pages.oodaPageEvents),
      });
      if (!page || (!allowArchived && page.session.status === "archived") || page.rewriteGeneration !== branch.rewriteGeneration) return "stale";
      if (!page.events.length) return "unreadable";
      for (const event of page.events) {
        if (event.seq > branch.maxSeq) break;
        if (event.seq <= seq) return "unreadable";
        seq = event.seq;
        if ((maxEvents && ++count > maxEvents) || (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes)) return "oversized";
        if (visit(event) === false) break scan;
      }
      if (page.events.at(-1)!.seq >= branch.maxSeq) break;
    }
    return this.isCurrent(branch, allowArchived) ? "ready" : "stale";
  }

  /** Exact owed activity without reading any payload, including archived branches. */
  windowActivity(branch: OodaBranch, afterSeq: number, from: number, through: number) {
    using db = openMemoryPreview(this.dbPath);
    if (!db) return null;
    const row = db.prepare(`${activeMetadata}
      SELECT MAX(seq) latestSeq, MIN(occurred_at) earliestAt, MAX(occurred_at) latestAt
      FROM branch WHERE seq > ? AND occurred_at BETWEEN ? AND ?`)
      .get(branch.session.sessionId, branch.session.activeLeafEventId, afterSeq, afterSeq, from, through);
    if (typeof row?.latestSeq === "number") return {
      latestSeq: row.latestSeq, earliestAt: Number(row.earliestAt), latestAt: Number(row.latestAt),
    };
  }

  /** One active metadata traversal; hydrate one matching event at a time (including an oversized single event). */
  scanWindow(branch: OodaBranch, visit: (event: CanonicalEvent) => void | false,
    { from, through, maxSeq = branch.maxSeq, keepUserContext = false, maxBytes = 0, maxEvents = 0, signal }:
    { from: number; through: number; maxSeq?: number; keepUserContext?: boolean; maxBytes?: number; maxEvents?: number; signal?: AbortSignal }) {
    using db = openMemoryPreview(this.dbPath);
    if (!db) return "unreadable";
    db.exec("BEGIN");
    const payload = db.prepare(`SELECT event_id, session_id, seq, parent_event_id, run_id, kind, role, sender_id,
      sender_name, trust_tier, visibility_json, payload_json, occurred_at, observed_at, idempotency_key FROM events WHERE event_id=?`);
    const entries = db.prepare(`${activeMetadata}
      SELECT b.event_id FROM branch b WHERE b.seq <= ? AND (b.occurred_at BETWEEN ? AND ?
        ${keepUserContext ? "OR EXISTS (SELECT 1 FROM events e WHERE e.event_id=b.event_id AND e.role='user')" : ""}) ORDER BY b.seq`)
      .iterate(branch.session.sessionId, branch.session.activeLeafEventId, 0, maxSeq, from, through);
    let count = 0, bytes = 0;
    for (const { event_id } of entries) {
      signal?.throwIfAborted();
      if (maxEvents && count++ >= maxEvents) return "oversized";
      if (typeof event_id !== "string") return "unreadable";
      const row = payload.get(event_id);
      if (!row) return "unreadable";
      const event: CanonicalEvent = {
        eventId: String(row.event_id), sessionId: String(row.session_id), seq: Number(row.seq),
        parentEventId: row.parent_event_id == null ? null : String(row.parent_event_id),
        runId: row.run_id == null ? null : String(row.run_id), kind: row.kind as CanonicalEvent["kind"],
        role: row.role as CanonicalEvent["role"], senderId: row.sender_id == null ? null : String(row.sender_id),
        senderName: row.sender_name == null ? null : String(row.sender_name), trustTier: row.trust_tier as CanonicalEvent["trustTier"],
        visibility: JSON.parse(String(row.visibility_json)), payload: JSON.parse(String(row.payload_json)),
        occurredAt: Number(row.occurred_at), observedAt: Number(row.observed_at),
        idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
      };
      if (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes) return "oversized";
      if (visit(event) === false) break;
    }
    return this.isCurrent(branch) ? "ready" : "stale";
  }

  /** Stream only visible messages within the captured prefix. A forward append does not invalidate that prefix. */
  async scanVisible(branch: OodaBranch, visit: (event: CanonicalEvent) => void,
    { maxBytes = 0, maxEvents = 0, signal }: { maxBytes?: number; maxEvents?: number; signal?: AbortSignal } = {}) {
    const sessionId = branch.session.sessionId;
    let cursor: string | null = null;
    let events = 0, bytes = 0;
    while (branch.maxSeq > 0) {
      signal?.throwIfAborted();
      const remaining = maxBytes ? maxBytes - bytes : Infinity;
      const maxPageBytes = Math.min(pages.oodaPageBytes, remaining || 1);
      const page = this.reader.readVisibleDelta({ sessionId, cursor, skipOversized: true, maxBytes: maxPageBytes,
        maxMessages: maxEvents ? Math.min(pages.oodaPageEvents, maxEvents - events + 1) : pages.oodaPageEvents });
      if (page.status === "unavailable") return "unreadable";
      if (page.status !== "ok" || page.rewriteGeneration !== branch.rewriteGeneration) return "stale";
      let batch = page.events;
      if (page.truncated) {
        const seq = page.truncatedSeq;
        if (seq === undefined) return "unreadable";
        if (seq > branch.maxSeq) break;
        if (remaining <= maxPageBytes || (maxEvents && events >= maxEvents)) return "oversized";
        // A page budget is not a per-event limit. The SDK explicitly supports retrieving a skipped event by sequence.
        const single = this.reader.readBranch(sessionId, { fromSeq: seq, limit: 1 });
        if (single?.rewriteGeneration !== branch.rewriteGeneration || single.session.status === "archived") return "stale";
        const event = single.events[0];
        if (event?.seq !== seq || event.eventId !== page.truncatedEventId) return "stale";
        batch = [...batch, event];
      }
      for (const event of batch) {
        signal?.throwIfAborted();
        if (event.seq > branch.maxSeq) break;
        if ((maxEvents && events >= maxEvents) || (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes)) {
          return "oversized";
        }
        events++;
        visit(event);
      }
      if (!page.hasMore || batch.some(event => event.seq >= branch.maxSeq)) break;
      if (!page.cursor || page.cursor === cursor) return "unreadable";
      cursor = page.cursor;
      await nextTurn(undefined, { signal });
    }
    return this.isCurrent(branch) ? "ready" : "stale";
  }

  [Symbol.dispose]() { this.reader.close(); }
}

export function visibleOodaEvent(event: CanonicalEvent): boolean {
  const visibility = event.visibility;
  return !visibility.isHidden && !visibility.isSynthetic && !visibility.deliveryMirror;
}

/** Normalize Pi and text-only runner messages; never let payload role/identity override the canonical envelope. */
export function oodaMessage(event: CanonicalEvent) {
  const { payload, kind, role, senderId, senderName, occurredAt, visibility } = event;
  const pi = record(payload.message);
  let content: unknown = pi?.content ?? payload.text ?? "";
  if (typeof payload.displayText === "string") {
    content = [{ type: "text", text: payload.displayText }];
  }
  if (typeof content !== "string" && !Array.isArray(content)) content = "";
  if (kind === "assistant" && Array.isArray(content)) {
    content = content.filter(block => record(block)?.type !== "toolCall");
  }
  if (kind === "tool_call") {
    content = [{ type: "toolCall", id: payload.toolCallId, name: payload.toolName ?? visibility.sourceTool, arguments: payload.args }];
  }
  const chatRole = kind === "tool_result" ? "toolResult" : kind === "tool_call" ? "assistant" : role;
  return {
    ...pi, content, role: chatRole, timestamp: occurredAt, senderId, senderName,
    ...(kind === "tool_result" ? { toolName: payload.toolName ?? visibility.sourceTool ?? pi?.toolName,
      toolCallId: payload.toolCallId ?? pi?.toolCallId } : {}),
    ...(visibility.provenanceKind ? { provenance: { kind: visibility.provenanceKind, sourceTool: visibility.sourceTool } } : {}),
    __openclaw: role === "user" && visibility.isBot === false && senderId
      ? { senderId, senderName, senderIdentity: { id: senderId, senderKind: "human" } } : undefined,
  };
}

export function oodaMessageEvent(event: CanonicalEvent) {
  return {
    type: "message", id: event.eventId, seq: event.seq, timestamp: event.occurredAt, observedAt: event.observedAt,
    runId: event.runId, kind: event.kind, message: oodaMessage(event),
  };
}

/** Supply transport fields from the durable conversation, not from model-authored content. */
export function oodaTranscriptEvent(event: CanonicalEvent, conversation: OodaBranch["conversation"]) {
  const message = oodaMessage(event);
  const { medium, conversationId, threadId } = conversation;
  const human = message.__openclaw;
  return { ...oodaMessageEvent(event), type: event.kind === "compaction" ? "compaction" : "message",
    timestamp: new Date(event.occurredAt).toISOString(), message: {
      ...message, senderId: message.senderId ?? undefined,
      channel: typeof record(event.payload.message)?.channel === "string" ? String(record(event.payload.message)?.channel) : undefined,
      model: typeof record(event.payload.message)?.model === "string" ? String(record(event.payload.message)?.model)
        : typeof event.payload.model === "string" ? event.payload.model : undefined,
      ...(event.kind === "assistant" && !record(event.payload.message) ? {
        stopReason: event.payload.aborted === true ? "aborted" : "stop",
      } : {}),
      __openclaw: {
        ...human,
        ...(event.kind === "user" && !human ? { senderIdentity: { senderKind: "bot" } } : {}),
        transport: { channel: medium, conversationRef: conversationId, threadId: threadId ?? undefined },
        ...(event.kind === "assistant" && event.payload.final === true ? { runTerminal: true } : {}),
      },
    } };
}
