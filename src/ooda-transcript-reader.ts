import type { ActiveBranchSnapshot, CanonicalEvent, PublicOodaTranscriptReader } from "@unblocklabs/ooda-sdk";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DEFAULTS } from "./defaults.js";
import { record } from "./guards.js";
import type { OodaTranscriptSourceDescriptor } from "./transcript-source.js";

export type OodaBranch = Omit<ActiveBranchSnapshot, "events">;
const pages = DEFAULTS.transcripts;

/** The public core reader owns all OODA database access and snapshot semantics. */
export class OodaTranscriptSource {
  private constructor(readonly reader: PublicOodaTranscriptReader) {}

  static async open({ moduleUrl, dbPath }: OodaTranscriptSourceDescriptor): Promise<OodaTranscriptSource> {
    const module = await import(moduleUrl) as {
      openOodaTranscriptReader(options: { dbPath: string }): PublicOodaTranscriptReader;
    };
    return new OodaTranscriptSource(module.openOodaTranscriptReader({ dbPath }));
  }

  listSessions() { return this.reader.listSessions({ limit: 0 }); }

  branchMetadata(sessionId: string): OodaBranch | null {
    // Public readBranch is the only worker API that includes the conversation.
    return this.reader.readBranch(sessionId, { fromSeq: Number.MAX_SAFE_INTEGER, limit: 1 });
  }

  isCurrent(branch: OodaBranch) {
    const live = this.reader.getSessionMeta(branch.session.sessionId);
    return !!live && !live.archived && live.rewriteGeneration === branch.rewriteGeneration && live.maxSeq >= branch.maxSeq;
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
