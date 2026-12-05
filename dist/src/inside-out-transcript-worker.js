import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { humanIdentity, interactions, userTurnClassifier } from "./inside-out.js";
import { InsideOutTranscriptUnavailable, readInsideOutSources } from "./inside-out-sources.js";
import { purgedMessageReader } from "./emotion-baselines.js";
import { DEFAULTS } from "./defaults.js";
import { serveWorkerReader } from "./worker-threads.js";
const { paths, storePath } = workerData;
const errors = [];
const strip = paths.reasoningModule
    ? (await import(paths.reasoningModule)).stripReasoningTagsFromText : undefined;
const options = { ...paths, classifyUserTurn: userTurnClassifier(paths.syntheticInput, strip) };
let sources = readInsideOutSources(options, errors);
let source;
let nextInteraction;
let cached = 0;
let db;
serveWorkerReader(parentPort, async (request) => {
    if (request.op === "next_source") {
        nextInteraction = undefined;
        const next = await sources.next();
        if (next.done) {
            source = undefined;
            sources = readInsideOutSources(options, errors);
            return { kind: "source", errors: errors.splice(0) };
        }
        source = next.value;
        const { read: _, ...ref } = source;
        return { kind: "source", source: ref, errors: errors.splice(0) };
    }
    if (request.op === "next_interaction") {
        if (!nextInteraction)
            throw new Error("Inside Out source isn't loaded");
        const next = nextInteraction.next();
        const skipped = cached;
        cached = 0;
        return { kind: "interaction", cached: skipped, value: next.done ? undefined : next.value };
    }
    if (!source)
        throw new Error("No Inside Out source selected");
    let transcript;
    try {
        transcript = source.read();
    }
    catch (error) {
        return { kind: "unavailable", reason: error instanceof InsideOutTranscriptUnavailable ? error.reason : "unreadable" };
    }
    if (request.op === "identities") {
        const values = transcript.events.flatMap(event => event.id && event.message && request.ids.has(event.id)
            ? [{ messageId: event.id, ...humanIdentity(transcript, event.message) }] : []);
        return { kind: "identities", values };
    }
    if (!db) {
        db = new DatabaseSync(storePath, { readOnly: true });
        db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${DEFAULTS.sqlite.readerBusyTimeoutMs}`);
    }
    const existing = db.prepare("SELECT 1 FROM inside_out WHERE interaction_id=? AND rubric=?");
    const skip = (id) => {
        if (request.retryIds)
            return !request.retryIds.has(id);
        if (!existing.get(id, request.rubric))
            return false;
        cached++;
        return true;
    };
    cached = 0;
    nextInteraction = interactions(transcript, request.budget, skip, request.after, paths.syntheticInput, purgedMessageReader(db), strip);
    return { kind: "loaded", sessionId: transcript.sessionId,
        lastSeq: transcript.lastSeq ?? transcript.events.reduce((last, event) => Math.max(last, event.seq), 0) };
});
