import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { humanIdentity, interactionInputHash, interactions, userTurnClassifier } from "./inside-out.js";
import { InsideOutTranscriptUnavailable, readInsideOutSources } from "./inside-out-sources.js";
import { PURGED_GRADE, purgedMessageReader } from "./emotion-baselines.js";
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
    const purged = purgedMessageReader(db);
    // Verify the rewritten branch across rubrics, but do not judge already verified same-revision
    // grades from another rubric using this rubric's context budget.
    const grades = request.reconcile ? db.prepare(`SELECT g.interaction_id,g.rubric,g.input_hash FROM inside_out g
    LEFT JOIN inside_out_checkpoints c ON c.source=g.source AND c.rubric=g.rubric
    WHERE g.source=? AND g.error IS NOT ? AND (g.rubric=? OR c.revision IS NOT ? OR g.input_hash IS NULL)
    `).all(source.source, PURGED_GRADE, request.rubric, source.revision) : [];
    const hashes = new Map(grades.map(row => [String(row.interaction_id), undefined]));
    if (hashes.size) {
        for (const interaction of interactions(transcript, request.budget, id => !hashes.has(id), 0, paths.syntheticInput, purged, strip)) {
            hashes.set(interaction.id, interactionInputHash(interaction));
        }
    }
    const staleGrades = grades.flatMap(({ interaction_id, rubric, input_hash }) => hashes.get(String(interaction_id)) === input_hash ? [] : [[String(interaction_id), String(rubric)]]);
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
    nextInteraction = interactions(transcript, request.budget, skip, request.after, paths.syntheticInput, purged, strip);
    return { kind: "loaded", sessionId: transcript.sessionId, staleGrades,
        lastSeq: transcript.lastSeq ?? transcript.events.reduce((last, event) => Math.max(last, event.seq), 0) };
});
