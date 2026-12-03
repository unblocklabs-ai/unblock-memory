import { createHash } from "node:crypto";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { CanonicalEvent, ChatType, ConversationRecord, EventVisibility, OodaTranscriptReader, SessionRecord } from "@unblocklabs/ooda-sdk";
import { record } from "./guards.js";

export interface OodaSession {
  sessionId: string;
  sessionKey: string;
  conversationId: string;
  medium: string;
  channel: string;
  accountId: string | null;
  chatType: ChatType;
  nativeChannelId: string | null;
  nativePeerId: string | null;
  threadId: string | null;
  rewriteGeneration: string;
  activeLeafEventId: string | null;
  createdAt: number;
  updatedAt: number;
}

export type OodaSessionSnapshot = OodaSession & { maxSeq: number };

export type OodaTranscriptEntry = Pick<CanonicalEvent,
  "eventId" | "seq" | "role" | "senderId" | "senderName" | "occurredAt" | "observedAt" | "visibility"
> & { kind: CanonicalEvent["kind"]; text: string };

export interface OodaVisibleDelta {
  status: "ok" | "reset" | "missing" | "unavailable";
  rewriteGeneration?: string;
  cursor: string | null;
  hasMore: boolean;
  entries: OodaTranscriptEntry[];
}

type Row = Record<string, SQLOutputValue>;
const SESSIONS = `SELECT s.*, c.medium, c.account_id, c.chat_type, c.native_channel_id, c.native_peer_id, c.thread_id
  FROM sessions s JOIN conversations c ON c.conversation_id = s.conversation_id`;

function normalize(session: SessionRecord, conversation: ConversationRecord): OodaSession {
  const { sessionId, sessionKey, conversationId, rewriteGeneration, activeLeafEventId, createdAt, updatedAt } = session;
  const { medium, accountId, chatType, nativeChannelId, nativePeerId, threadId } = conversation;
  if (conversationId !== conversation.conversationId) throw new Error("OODA transcript conversation mismatch");
  return { sessionId, sessionKey, conversationId, medium, channel: medium, accountId, chatType,
    nativeChannelId, nativePeerId, threadId, rewriteGeneration, activeLeafEventId, createdAt, updatedAt };
}

function nullable(value: SQLOutputValue): string | null {
  return value == null ? null : String(value);
}

function sqlSession(row: Row): OodaSession {
  const medium = String(row.medium);
  return {
    sessionId: String(row.session_id), sessionKey: String(row.session_key), conversationId: String(row.conversation_id),
    medium, channel: medium, accountId: nullable(row.account_id), chatType: row.chat_type as ChatType,
    nativeChannelId: nullable(row.native_channel_id), nativePeerId: nullable(row.native_peer_id),
    threadId: nullable(row.thread_id), rewriteGeneration: String(row.rewrite_generation),
    activeLeafEventId: nullable(row.active_leaf_event_id), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

function decodeObject(value: SQLOutputValue, field: string): Record<string, unknown> {
  const decoded = typeof value === "string" && record(JSON.parse(value));
  if (!decoded) throw new Error(`Invalid OODA event ${field}`);
  return decoded;
}

function entry(e: Omit<CanonicalEvent, "sessionId" | "parentEventId" | "runId" | "trustTier" | "idempotencyKey">): OodaTranscriptEntry {
  const { eventId, seq, kind, role, senderId, senderName, occurredAt, observedAt, visibility, payload } = e;
  const display = typeof payload.displayText === "string" ? payload.displayText : payload.text;
  return { eventId, seq, kind, role, senderId, senderName, occurredAt, observedAt, visibility,
    text: typeof display === "string" ? display : "" };
}

function sqlEntry(row: Row): OodaTranscriptEntry {
  return entry({
    eventId: String(row.event_id), seq: Number(row.seq), kind: row.kind as CanonicalEvent["kind"],
    role: row.role as CanonicalEvent["role"], senderId: nullable(row.sender_id), senderName: nullable(row.sender_name),
    occurredAt: Number(row.occurred_at), observedAt: Number(row.observed_at),
    visibility: decodeObject(row.visibility_json, "visibility") as EventVisibility,
    payload: decodeObject(row.payload_json, "payload"),
  });
}

export function isVisibleOodaMessage(e: OodaTranscriptEntry): boolean {
  return (e.role === "user" || e.role === "assistant") && e.kind === e.role &&
    !e.visibility.isHidden && !e.visibility.isSynthetic && !e.visibility.deliveryMirror && !!e.text.trim();
}

export function projectOodaSession(session: OodaSession, entries: readonly OodaTranscriptEntry[]) {
  const key = createHash("sha256").update(JSON.stringify([
    session.sessionId, session.conversationId, session.rewriteGeneration,
  ])).digest("hex");
  return entries.filter(isVisibleOodaMessage).map(e => {
    const citation = `${session.sessionId}:${e.seq}`;
    const createdAt = new Date(e.occurredAt).toISOString();
    const modifiedAt = new Date(e.observedAt).toISOString();
    const content = `# OODA ${e.role} message\n\nSession: ${citation}\nOccurred: ${createdAt}\nObserved: ${modifiedAt}\n\n${e.text}\n`;
    const digest = createHash("sha256").update(e.eventId).update("\0").update(content).digest("hex");
    return {
      path: `${key}/${e.seq}-${digest}.md`, citation, seq: e.seq, createdAt, modifiedAt,
      title: `OODA ${e.role} message`,
      content,
    };
  });
}

/** Borrows a host reader or owns a dedicated read-only SQLite handle. Never mutates the event log. */
export class OodaSqliteTranscriptAdapter {
  #db?: DatabaseSync;
  #closed = false;

  constructor(private readonly source: string | OodaTranscriptReader) {}

  #database(path: string): DatabaseSync {
    if (!this.#db) {
      const db = new DatabaseSync(path, { readOnly: true });
      try { db.exec("PRAGMA query_only = ON"); }
      catch (error) { db.close(); throw error; }
      this.#db = db;
    }
    return this.#db;
  }

  listSessions(): OodaSession[] {
    if (this.#closed) throw new Error("OODA transcript adapter is closed");
    const source = this.source;
    if (typeof source === "string") {
      return this.#database(source).prepare(`${SESSIONS} ORDER BY s.updated_at DESC, s.session_id`).all().map(sqlSession);
    }
    return source.listSessions({ limit: Number.MAX_SAFE_INTEGER }).map(session => {
      const conversation = source.getConversation(session.conversationId);
      if (!conversation) throw new Error("OODA transcript conversation unavailable");
      return normalize(session, conversation);
    });
  }

  /** A same-generation append leaves the indexed prefix valid. */
  isCurrent(snapshot: OodaSessionSnapshot): boolean {
    if (this.#closed) return false;
    const source = this.source;
    if (typeof source === "string") {
      const live = this.#database(source).prepare(`SELECT s.conversation_id, s.rewrite_generation, s.status, COALESCE(e.seq, 0) AS max_seq
        FROM sessions s LEFT JOIN events e ON e.event_id = s.active_leaf_event_id AND e.session_id = s.session_id
        WHERE s.session_id = ?`).get(snapshot.sessionId);
      return !!live && live.conversation_id === snapshot.conversationId && live.status !== "archived" &&
        String(live.rewrite_generation) === snapshot.rewriteGeneration && Number(live.max_seq) >= snapshot.maxSeq;
    }
    const live = source.readActiveBranch(snapshot.sessionId, { fromSeq: snapshot.maxSeq, limit: 1 });
    return !!live && live.session.conversationId === snapshot.conversationId && live.session.status !== "archived" &&
      live.rewriteGeneration === snapshot.rewriteGeneration && live.maxSeq >= snapshot.maxSeq;
  }

  #sqlSnapshot<T>(db: DatabaseSync, sessionId: string,
    read: (session: OodaSession, order: string[], load: (id: string) => OodaTranscriptEntry) => T): T | null {
    db.exec("BEGIN");
    try {
      const row = db.prepare(`${SESSIONS} WHERE s.session_id = ?`).get(sessionId);
      if (!row) return null;
      const session = sqlSession(row);
      const leaf = session.activeLeafEventId;
      const order: string[] = [];
      if (leaf !== null) {
        // UNION deduplicates IDs even if corruption introduces a cycle. Load only linkage here;
        // a bounded delta should not pull every historical payload into JavaScript.
        const rows = db.prepare(`WITH RECURSIVE branch(event_id) AS (
          SELECT ?
          UNION
          SELECT e.parent_event_id FROM branch b JOIN events e ON e.event_id = b.event_id
            WHERE e.session_id = ? AND e.parent_event_id IS NOT NULL
        ) SELECT e.event_id, e.parent_event_id FROM branch b JOIN events e ON e.event_id = b.event_id
          WHERE e.session_id = ?`).all(leaf, sessionId, sessionId);
        const byId = new Map(rows.map(e => [e.event_id, nullable(e.parent_event_id)]));
        for (let id: string | null = leaf; id !== null;) {
          const parent = byId.get(id);
          if (parent === undefined) throw new Error("Incomplete or cyclic OODA active branch");
          byId.delete(id);
          order.push(id);
          id = parent;
        }
        order.reverse();
      }
      const event = db.prepare("SELECT * FROM events WHERE event_id = ? AND session_id = ?");
      return read(session, order, id => {
        const eventRow = event.get(id, sessionId);
        if (!eventRow) throw new Error("OODA active event unavailable");
        return sqlEntry(eventRow);
      });
    } finally {
      db.exec("ROLLBACK");
    }
  }

  readActiveBranch(sessionId: string): { session: OodaSessionSnapshot; entries: OodaTranscriptEntry[] } | null {
    if (this.#closed) throw new Error("OODA transcript adapter is closed");
    if (typeof this.source === "string") {
      return this.#sqlSnapshot(this.#database(this.source), sessionId, (session, order, load) => {
        const entries = order.map(load);
        return { session: { ...session, maxSeq: entries.at(-1)?.seq ?? 0 }, entries };
      });
    }
    const snapshot = this.source.readActiveBranch(sessionId);
    return snapshot && {
      session: { ...normalize(snapshot.session, snapshot.conversation),
        rewriteGeneration: snapshot.rewriteGeneration, maxSeq: snapshot.maxSeq },
      entries: snapshot.events.map(entry),
    };
  }

  /** maxBytes bounds UTF-8 text bytes. An indivisible oversized message can be retried with a larger budget. */
  readVisibleDelta({ sessionId, cursor, maxMessages = 100, maxBytes = 256_000 }:
    Parameters<OodaTranscriptReader["readVisibleDelta"]>[0]): OodaVisibleDelta {
    const empty = { cursor: null, hasMore: false, entries: [] };
    if (![maxMessages, maxBytes].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError("OODA delta limits must be positive safe integers");
    }
    if (this.#closed) return { ...empty, status: "unavailable" };
    try {
      if (typeof this.source !== "string") {
        const { events, ...page } = this.source.readVisibleDelta({ sessionId, cursor, maxBytes, maxMessages });
        const entries = page.status === "ok" ? events.map(entry).filter(isVisibleOodaMessage) : [];
        if (entries.length > maxMessages || entries.reduce((bytes, e) => bytes + Buffer.byteLength(e.text), 0) > maxBytes) {
          return { ...empty, status: "unavailable", rewriteGeneration: page.rewriteGeneration };
        }
        return { ...page, entries };
      }
      const page = this.#sqlSnapshot<OodaVisibleDelta>(this.#database(this.source), sessionId, (session, order, load) => {
        const { rewriteGeneration } = session;
        const encode = (id: string | null) => JSON.stringify([sessionId, rewriteGeneration, id]);
        let start = 0;
        if (cursor != null && cursor !== encode(null)) {
          const index = order.findIndex(id => cursor === encode(id));
          if (index < 0) return { ...empty, status: "reset", rewriteGeneration };
          start = index + 1;
        }
        const entries: OodaTranscriptEntry[] = [];
        let bytes = 0;
        for (let i = start; i < order.length; i++) {
          const next = load(order[i]!);
          if (!isVisibleOodaMessage(next)) continue;
          const size = Buffer.byteLength(next.text);
          if (entries.length === maxMessages || bytes + size > maxBytes) {
            return { status: entries.length ? "ok" : "unavailable", rewriteGeneration,
              cursor: encode(entries.at(-1)?.eventId ?? order[start - 1] ?? null), hasMore: true, entries };
          }
          entries.push(next);
          bytes += size;
        }
        return { status: "ok", rewriteGeneration, cursor: encode(order.at(-1) ?? null), hasMore: false, entries };
      });
      return page ?? { ...empty, status: "missing" };
    } catch { return { ...empty, status: "unavailable" }; }
  }

  close(): void {
    this.#closed = true;
    this.#db?.close();
    this.#db = undefined;
  }
}
