import { DEFAULTS } from "./defaults.js";
import { readAnalysisSummary, readCluster } from "./analysis.js";
import { parseSafeVirtualPath } from "./sources.js";
import { decisionModelScope, DEFAULT_DECISION_MODEL } from "./decision-client.js";
import { reviewClusterDefects } from "./decision-review.js";
import { chunkFingerprint } from "./curation.js";
function indexedChunk(db, safe, member) {
    return db.prepare(`SELECT c.doc, v.pos, v.chunk_len FROM documents d JOIN content c ON c.hash = d.hash
    JOIN content_vectors v ON v.hash = d.hash WHERE d.active = 1 AND d.collection = ? AND d.path = ? AND d.hash = ? AND v.seq = ?`)
        .get(safe.source.collection, safe.relativePath, member.hash, member.seq);
}
/** Inspect center and edge samples; never extrapolate their labels to the rest of a cluster. */
export async function reviewClusterIngestion(params) {
    params.signal.throwIfAborted();
    const sources = new Map(params.sources.filter(source => source.kind !== "skills").map(source => [source.collection, source]));
    const read = params.read ?? (async (run) => run());
    const snapshot = await read(() => {
        // Authorize against every active alias, never the display-capped `sourcePaths`: an approved alias #6 still counts.
        const options = { includeAllSourcePaths: true };
        const center = readCluster(params.db, params.clusterId, DEFAULTS.review.clusterCenterSamples, 0, "representative", options);
        if (center.status !== "ok" || center.stale)
            return { status: "unavailable", reason: "Cluster missing or stale; refresh analysis first" };
        const edge = readCluster(params.db, params.clusterId, DEFAULTS.review.clusterEdgeSamples, 0, "score_asc", options);
        const candidates = [...new Map([...(center.members ?? []), ...(edge.members ?? [])].map(member => [`${member.hash}:${member.seq}`, member])).values()];
        const sample = candidates.flatMap(member => {
            const path = (member.allSourcePaths ?? member.sourcePaths).find(path => parseSafeVirtualPath(path, sources));
            if (!path)
                return [];
            const safe = parseSafeVirtualPath(path, sources);
            // Reload the full chunk; analysis previews may be truncated. Never judge a silently cut prefix.
            const row = indexedChunk(params.db, safe, member);
            if (!row || row.pos < 0 || row.chunk_len < 1 || row.pos + row.chunk_len > row.doc.length || row.chunk_len > DEFAULTS.review.maxClaimChars)
                return [];
            const text = row.doc.slice(row.pos, row.pos + row.chunk_len);
            return [{ path, hash: member.hash, seq: member.seq, from: row.doc.slice(0, row.pos).split("\n").length,
                    fingerprint: chunkFingerprint(text), text }];
        });
        return { status: "ready", sample, considered: candidates.length, runId: center.runId, clusterSize: center.cluster?.availableSize };
    });
    if (snapshot.status !== "ready")
        return snapshot;
    const { sample } = snapshot;
    if (!sample.length)
        return { status: "unavailable", reason: "No complete bounded members in approved corpora" };
    const judgments = await reviewClusterDefects({ ...params, excerpts: sample.map(member => member.text) });
    params.signal.throwIfAborted();
    return read(() => {
        const current = readAnalysisSummary(params.db);
        if (!current || current.stale || current.runId !== snapshot.runId)
            return { status: "unavailable", reason: "Analysis changed during review; retry" };
        for (const member of sample) {
            const safe = parseSafeVirtualPath(member.path, sources);
            if (!safe)
                return { status: "unavailable", reason: "Source scope changed; retry" };
            const row = indexedChunk(params.db, safe, member);
            if (!row || chunkFingerprint(row.doc.slice(row.pos, row.pos + row.chunk_len)) !== member.fingerprint)
                return { status: "unavailable", reason: "Sample changed during review; retry" };
        }
        const members = sample.map(({ text: _text, ...member }, index) => ({ ...member, ...judgments[index],
            flagged: judgments[index].defect !== "none_or_uncertain" && judgments[index].confidence >= DEFAULTS.review.minClusterConfidence }));
        const recurring = ["wrapper", "encoding", "boilerplate"].flatMap(defect => {
            const examples = members.filter(member => member.flagged && member.defect === defect);
            return examples.length >= DEFAULTS.review.minClusterAgreeingExamples ? [{ defect, examples: examples.map(member => ({ path: member.path, from: member.from, fingerprint: member.fingerprint })) }] : [];
        });
        return { status: "ok", runId: snapshot.runId, clusterId: params.clusterId, members, recurring,
            sampled: sample.length, considered: snapshot.considered, clusterSize: snapshot.clusterSize,
            policy: `${decisionModelScope(params.model ?? DEFAULT_DECISION_MODEL, params.endpoint)}:cluster-defects-v2-isolated`, scope: "Center/edge sample of approved complete chunks only. Recurring labels are hypotheses, not proof of a shared cause or permission to change any member. Unreviewed members remain unknown." };
    });
}
