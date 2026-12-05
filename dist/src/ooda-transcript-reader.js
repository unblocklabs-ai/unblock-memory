var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { setImmediate as nextTurn } from "node:timers/promises";
import { DEFAULTS } from "./defaults.js";
import { record } from "./guards.js";
import { openMemoryPreview } from "./memory-database.js";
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
    reader;
    dbPath;
    constructor(reader, dbPath) {
        this.reader = reader;
        this.dbPath = dbPath;
    }
    static async open({ moduleUrl, dbPath }) {
        const module = await import(moduleUrl);
        return new OodaTranscriptSource(module.openOodaTranscriptReader({ dbPath }), dbPath);
    }
    listSessions() { return this.reader.listSessions({ limit: 0 }); }
    branchMetadata(sessionId) {
        // Public readBranch is the only worker API that includes the conversation.
        return this.reader.readBranch(sessionId, { fromSeq: Number.MAX_SAFE_INTEGER, limit: 1 });
    }
    isCurrent(branch, allowArchived = false) {
        const live = this.reader.getSessionMeta(branch.session.sessionId);
        return !!live && (allowArchived ? live.archived === (branch.session.status === "archived") : !live.archived) &&
            live.rewriteGeneration === branch.rewriteGeneration && live.maxSeq >= branch.maxSeq;
    }
    /** Full active prefix, including tool calls and compactions omitted from readVisibleDelta. */
    scanBranch(branch, visit, { maxBytes = 0, maxEvents = 0, signal, afterSeq = 0, allowArchived = false } = {}) {
        let seq = Math.max(0, afterSeq), count = 0, bytes = 0;
        scan: while (seq < branch.maxSeq) {
            signal?.throwIfAborted();
            const remaining = maxEvents ? Math.min(Number.MAX_SAFE_INTEGER, maxEvents - count + 1) : 0;
            const page = this.reader.readBranch(branch.session.sessionId, {
                fromSeq: seq + 1, limit: Math.min(remaining || Infinity, pages.oodaPageEvents),
            });
            if (!page || (!allowArchived && page.session.status === "archived") || page.rewriteGeneration !== branch.rewriteGeneration)
                return "stale";
            if (!page.events.length)
                return "unreadable";
            for (const event of page.events) {
                if (event.seq > branch.maxSeq)
                    break;
                if (event.seq <= seq)
                    return "unreadable";
                seq = event.seq;
                if ((maxEvents && ++count > maxEvents) || (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes))
                    return "oversized";
                if (visit(event) === false)
                    break scan;
            }
            if (page.events.at(-1).seq >= branch.maxSeq)
                break;
        }
        return this.isCurrent(branch, allowArchived) ? "ready" : "stale";
    }
    /** Exact owed activity without reading any payload, including archived branches. */
    windowActivity(branch, afterSeq, from, through) {
        const env_1 = { stack: [], error: void 0, hasError: false };
        try {
            const db = __addDisposableResource(env_1, openMemoryPreview(this.dbPath), false);
            if (!db)
                return null;
            const row = db.prepare(`${activeMetadata}
      SELECT MAX(seq) latestSeq, MIN(occurred_at) earliestAt, MAX(occurred_at) latestAt
      FROM branch WHERE seq > ? AND occurred_at BETWEEN ? AND ?`)
                .get(branch.session.sessionId, branch.session.activeLeafEventId, afterSeq, afterSeq, from, through);
            if (typeof row?.latestSeq === "number")
                return {
                    latestSeq: row.latestSeq, earliestAt: Number(row.earliestAt), latestAt: Number(row.latestAt),
                };
        }
        catch (e_1) {
            env_1.error = e_1;
            env_1.hasError = true;
        }
        finally {
            __disposeResources(env_1);
        }
    }
    /** One active metadata traversal; hydrate one matching event at a time (including an oversized single event). */
    scanWindow(branch, visit, { from, through, maxSeq = branch.maxSeq, keepUserContext = false, maxBytes = 0, maxEvents = 0, signal }) {
        const env_2 = { stack: [], error: void 0, hasError: false };
        try {
            const db = __addDisposableResource(env_2, openMemoryPreview(this.dbPath), false);
            if (!db)
                return "unreadable";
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
                if (maxEvents && count++ >= maxEvents)
                    return "oversized";
                if (typeof event_id !== "string")
                    return "unreadable";
                const row = payload.get(event_id);
                if (!row)
                    return "unreadable";
                const event = {
                    eventId: String(row.event_id), sessionId: String(row.session_id), seq: Number(row.seq),
                    parentEventId: row.parent_event_id == null ? null : String(row.parent_event_id),
                    runId: row.run_id == null ? null : String(row.run_id), kind: row.kind,
                    role: row.role, senderId: row.sender_id == null ? null : String(row.sender_id),
                    senderName: row.sender_name == null ? null : String(row.sender_name), trustTier: row.trust_tier,
                    visibility: JSON.parse(String(row.visibility_json)), payload: JSON.parse(String(row.payload_json)),
                    occurredAt: Number(row.occurred_at), observedAt: Number(row.observed_at),
                    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
                };
                if (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes)
                    return "oversized";
                if (visit(event) === false)
                    break;
            }
            return this.isCurrent(branch) ? "ready" : "stale";
        }
        catch (e_2) {
            env_2.error = e_2;
            env_2.hasError = true;
        }
        finally {
            __disposeResources(env_2);
        }
    }
    /** Stream only visible messages within the captured prefix. A forward append does not invalidate that prefix. */
    async scanVisible(branch, visit, { maxBytes = 0, maxEvents = 0, signal } = {}) {
        const sessionId = branch.session.sessionId;
        let cursor = null;
        let events = 0, bytes = 0;
        while (branch.maxSeq > 0) {
            signal?.throwIfAborted();
            const remaining = maxBytes ? maxBytes - bytes : Infinity;
            const maxPageBytes = Math.min(pages.oodaPageBytes, remaining || 1);
            const page = this.reader.readVisibleDelta({ sessionId, cursor, skipOversized: true, maxBytes: maxPageBytes,
                maxMessages: maxEvents ? Math.min(pages.oodaPageEvents, maxEvents - events + 1) : pages.oodaPageEvents });
            if (page.status === "unavailable")
                return "unreadable";
            if (page.status !== "ok" || page.rewriteGeneration !== branch.rewriteGeneration)
                return "stale";
            let batch = page.events;
            if (page.truncated) {
                const seq = page.truncatedSeq;
                if (seq === undefined)
                    return "unreadable";
                if (seq > branch.maxSeq)
                    break;
                if (remaining <= maxPageBytes || (maxEvents && events >= maxEvents))
                    return "oversized";
                // A page budget is not a per-event limit. The SDK explicitly supports retrieving a skipped event by sequence.
                const single = this.reader.readBranch(sessionId, { fromSeq: seq, limit: 1 });
                if (single?.rewriteGeneration !== branch.rewriteGeneration || single.session.status === "archived")
                    return "stale";
                const event = single.events[0];
                if (event?.seq !== seq || event.eventId !== page.truncatedEventId)
                    return "stale";
                batch = [...batch, event];
            }
            for (const event of batch) {
                signal?.throwIfAborted();
                if (event.seq > branch.maxSeq)
                    break;
                if ((maxEvents && events >= maxEvents) || (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes)) {
                    return "oversized";
                }
                events++;
                visit(event);
            }
            if (!page.hasMore || batch.some(event => event.seq >= branch.maxSeq))
                break;
            if (!page.cursor || page.cursor === cursor)
                return "unreadable";
            cursor = page.cursor;
            await nextTurn(undefined, { signal });
        }
        return this.isCurrent(branch) ? "ready" : "stale";
    }
    [Symbol.dispose]() { this.reader.close(); }
}
export function visibleOodaEvent(event) {
    const visibility = event.visibility;
    return !visibility.isHidden && !visibility.isSynthetic && !visibility.deliveryMirror;
}
/** Normalize Pi and text-only runner messages; never let payload role/identity override the canonical envelope. */
export function oodaMessage(event) {
    const { payload, kind, role, senderId, senderName, occurredAt, visibility } = event;
    const pi = record(payload.message);
    let content = pi?.content ?? payload.text ?? "";
    if (typeof payload.displayText === "string") {
        content = [{ type: "text", text: payload.displayText }];
    }
    if (typeof content !== "string" && !Array.isArray(content))
        content = "";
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
export function oodaMessageEvent(event) {
    return {
        type: "message", id: event.eventId, seq: event.seq, timestamp: event.occurredAt, observedAt: event.observedAt,
        runId: event.runId, kind: event.kind, message: oodaMessage(event),
    };
}
/** Supply transport fields from the durable conversation, not from model-authored content. */
export function oodaTranscriptEvent(event, conversation) {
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
