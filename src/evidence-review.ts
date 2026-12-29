import { DEFAULTS } from "./defaults.js";
import { createHash } from "node:crypto";
import type { QMDStore } from "@unblocklabs/qmd";
import { parseSafeVirtualPath, type ResolvedSource } from "./sources.js";
import { decisionModelScope, DEFAULT_DECISION_MODEL, type DecisionReviewOptions } from "./decision-client.js";
import { reviewClaim } from "./decision-review.js";

/** Resolved `evidenceReview` settings. */
export type EvidenceReviewConfig = { enabled: boolean; corpora: readonly string[] };
export type EvidenceCitation = { path: string; from: number; lines: number };

export function readActiveDocument(db: QMDStore["internal"]["db"], collection: string, path: string) {
  return db.prepare(`SELECT d.hash, c.doc FROM documents d JOIN content c ON c.hash = d.hash
    WHERE d.active = 1 AND d.collection = ? AND d.path = ?`).get<{ hash: string; doc: string }>(collection, path);
}

export async function reviewIndexedClaim(params: DecisionReviewOptions & {
  db: QMDStore["internal"]["db"]; sources: readonly ResolvedSource[];
  claim: string; citations: readonly EvidenceCitation[];
  personBackground?: { name: string; agentName: string; kind?: "interaction"; inferred?: boolean };
  read?: <T>(run: () => T) => Promise<T>;
}) {
  const { maxCitations, maxCitationPathChars: maxPathChars } = DEFAULTS.review;
  const unavailable = (reason: string) => ({ status: "unavailable" as const, verdict: "insufficient_evidence" as const, needsReview: true, reason });
  if (!params.claim.trim() || params.claim.length > DEFAULTS.review.maxClaimChars || !params.citations.length || (maxCitations > 0 && params.citations.length > maxCitations) ||
    (maxPathChars > 0 && params.citations.some(citation => citation.path.length > maxPathChars))) return unavailable("Invalid review bounds");
  params.signal.throwIfAborted();
  const sources = new Map(params.sources.filter(source => source.kind !== "skills").map(source => [source.collection, source]));
  const read = params.read ?? (async <T>(run: () => T) => run());
  const snapshot = await read(() => {
    const evidence: { path: string; from: number; lines: number; text: string; documentHash: string; excerptHash: string }[] = [];
    for (const citation of params.citations) {
      const safe = parseSafeVirtualPath(citation.path, sources);
      if (!safe || !Number.isInteger(citation.from) || citation.from < 1 || !Number.isInteger(citation.lines) || citation.lines < 1 || citation.lines > DEFAULTS.review.maxCitationLines) return unavailable("Evidence is unavailable or outside approved corpora");
      const row = readActiveDocument(params.db, safe.source.collection, safe.relativePath);
      if (!row) return unavailable("Evidence is not indexed");
      const lines = row.doc.split("\n");
      if (citation.from > lines.length) return unavailable("Evidence range is outside the indexed source");
      const text = lines.slice(citation.from - 1, citation.from - 1 + citation.lines).join("\n");
      if (!text.trim()) return unavailable("Evidence range is empty");
      evidence.push({ path: safe.normalized, from: citation.from, lines: Math.min(citation.lines, lines.length - citation.from + 1),
        text, documentHash: row.hash, excerptHash: createHash("sha256").update(text).digest("hex") });
    }
    return { status: "ready" as const, evidence };
  });
  if (snapshot.status !== "ready") return snapshot;
  const { evidence } = snapshot;
  if (evidence.reduce((sum, item) => sum + item.text.length, 0) > DEFAULTS.review.maxCombinedCitationChars) {
    return unavailable(`Evidence exceeds ${DEFAULTS.review.maxCombinedCitationChars} characters; choose a narrower complete passage`);
  };
  const judgment = await reviewClaim({ ...params, evidence: evidence.map(item => item.text) });
  params.signal.throwIfAborted();
  return read(() => {
    for (const item of evidence) {
      const safe = parseSafeVirtualPath(item.path, sources);
      if (!safe || !params.db.prepare("SELECT 1 FROM documents WHERE active = 1 AND collection = ? AND path = ? AND hash = ?")
        .get(safe.source.collection, safe.relativePath, item.documentHash)) return unavailable("Indexed evidence changed during review; retry");
    }
    return { status: "ok" as const, ...judgment,
      evidence: evidence.map(({ text: _text, ...citation }) => citation),
      policy: `${decisionModelScope(params.model ?? DEFAULT_DECISION_MODEL, params.endpoint)}:${params.personBackground?.kind === "interaction" ? "person-interaction-v1" : params.personBackground ? "person-background-v2" : "claim-v1"}`,
      scope: "Advisory support check against cited indexed excerpts only, not current truth or authorization to write. Verify original sources and identity before promotion." };
  });
}
