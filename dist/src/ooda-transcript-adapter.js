import { createHash } from "node:crypto";
function normalize(session, conversation) {
    const { sessionId, sessionKey, conversationId, rewriteGeneration, activeLeafEventId, createdAt, updatedAt } = session;
    const { medium, accountId, chatType, nativeChannelId, nativePeerId, threadId } = conversation;
    if (conversationId !== conversation.conversationId)
        throw new Error("OODA transcript conversation mismatch");
    return { sessionId, sessionKey, conversationId, medium, channel: medium, accountId, chatType,
        nativeChannelId, nativePeerId, threadId, rewriteGeneration, activeLeafEventId, createdAt, updatedAt };
}
function entry(e) {
    const { eventId, seq, kind, role, senderId, senderName, occurredAt, observedAt, visibility, payload } = e;
    const display = typeof payload.displayText === "string" ? payload.displayText : payload.text;
    return { eventId, seq, kind, role, senderId, senderName, occurredAt, observedAt, visibility,
        text: typeof display === "string" ? display : "" };
}
export function isVisibleOodaMessage(e) {
    return (e.role === "user" || e.role === "assistant") && e.kind === e.role &&
        !e.visibility.isHidden && !e.visibility.isSynthetic && !e.visibility.deliveryMirror && !!e.text.trim();
}
export function projectOodaSession(session, entries) {
    const key = createHash("sha256").update(JSON.stringify([
        session.sessionId, session.conversationId, session.rewriteGeneration,
    ])).digest("hex");
    return entries.filter(isVisibleOodaMessage).map(e => {
        const seq = e.seq;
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
    source;
    constructor(source) {
        this.source = source;
    }
    listSessions() {
        return this.source.listSessions({ limit: Number.MAX_SAFE_INTEGER });
    }
    /** A same-generation append leaves the indexed prefix valid. */
    isCurrent(snapshot) {
        const live = this.source.readActiveBranch(snapshot.sessionId, { fromSeq: snapshot.maxSeq, limit: 1 });
        return !!live && live.session.conversationId === snapshot.conversationId && live.session.status !== "archived" &&
            live.rewriteGeneration === snapshot.rewriteGeneration && live.maxSeq >= snapshot.maxSeq;
    }
    readActiveBranch(sessionId) {
        const snapshot = this.source.readActiveBranch(sessionId);
        return snapshot && snapshot.session.status !== "archived" ? {
            session: { ...normalize(snapshot.session, snapshot.conversation),
                rewriteGeneration: snapshot.rewriteGeneration, maxSeq: snapshot.maxSeq },
            entries: snapshot.events.map(entry),
        } : null;
    }
    readVisibleDelta(options) {
        try {
            const { events, ...page } = this.source.readVisibleDelta(options);
            return { ...page, entries: page.status === "ok" ? events.map(entry).filter(isVisibleOodaMessage) : [] };
        }
        catch {
            return { status: "unavailable", cursor: null, hasMore: false, entries: [] };
        }
    }
}
