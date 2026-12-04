import { createHash } from "node:crypto";
import type { CanonicalEvent, ChatType, ConversationRecord, OodaTranscriptReader, SessionRecord } from "@unblocklabs/ooda-sdk";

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

function normalize(session: SessionRecord, conversation: ConversationRecord): OodaSession {
  const { sessionId, sessionKey, conversationId, rewriteGeneration, activeLeafEventId, createdAt, updatedAt } = session;
  const { medium, accountId, chatType, nativeChannelId, nativePeerId, threadId } = conversation;
  if (conversationId !== conversation.conversationId) throw new Error("OODA transcript conversation mismatch");
  return { sessionId, sessionKey, conversationId, medium, channel: medium, accountId, chatType,
    nativeChannelId, nativePeerId, threadId, rewriteGeneration, activeLeafEventId, createdAt, updatedAt };
}

function entry(e: CanonicalEvent): OodaTranscriptEntry {
  const { eventId, seq, kind, role, senderId, senderName, occurredAt, observedAt, visibility, payload } = e;
  const display = typeof payload.displayText === "string" ? payload.displayText : payload.text;
  return { eventId, seq, kind, role, senderId, senderName, occurredAt, observedAt, visibility,
    text: typeof display === "string" ? display : "" };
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
    const seq: number = e.seq;
    const citation = `${session.sessionId}:${seq}`;
    const createdAt = new Date(e.occurredAt).toISOString();
    const modifiedAt = new Date(e.observedAt).toISOString();
    const content = `# OODA ${e.role} message\n\nSession: ${citation}\nOccurred: ${createdAt}\nObserved: ${modifiedAt}\n\n${e.text}\n`;
    const digest = createHash("sha256").update(e.eventId).update("\0").update(content).digest("hex");
    return {
      path: `${key}/${seq}-${digest}.md`, citation, seq, createdAt, modifiedAt,
      title: `OODA ${e.role} message`,
      content,
    };
  });
}

/** Adapts the host's canonical reader without taking ownership of it. */
export class OodaTranscriptAdapter {
  constructor(private readonly source: OodaTranscriptReader) {}

  listSessions(): readonly SessionRecord[] {
    return this.source.listSessions({ limit: Number.MAX_SAFE_INTEGER });
  }

  /** A same-generation append leaves the indexed prefix valid. */
  isCurrent(snapshot: OodaSessionSnapshot): boolean {
    const live = this.source.readActiveBranch(snapshot.sessionId, { fromSeq: snapshot.maxSeq, limit: 1 });
    return !!live && live.session.conversationId === snapshot.conversationId && live.session.status !== "archived" &&
      live.rewriteGeneration === snapshot.rewriteGeneration && live.maxSeq >= snapshot.maxSeq;
  }

  readActiveBranch(sessionId: string): { session: OodaSessionSnapshot; entries: OodaTranscriptEntry[] } | null {
    const snapshot = this.source.readActiveBranch(sessionId);
    return snapshot && snapshot.session.status !== "archived" ? {
      session: { ...normalize(snapshot.session, snapshot.conversation),
        rewriteGeneration: snapshot.rewriteGeneration, maxSeq: snapshot.maxSeq },
      entries: snapshot.events.map(entry),
    } : null;
  }

  readVisibleDelta(options: Parameters<OodaTranscriptReader["readVisibleDelta"]>[0]): OodaVisibleDelta {
    try {
      const { events, ...page } = this.source.readVisibleDelta(options);
      return { ...page, entries: page.status === "ok" ? events.map(entry).filter(isVisibleOodaMessage) : [] };
    } catch {
      return { status: "unavailable", cursor: null, hasMore: false, entries: [] };
    }
  }
}
