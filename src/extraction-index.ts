import type { QMDStore } from "@unblocklabs/qmd";
import type { CorpusMemorySearchResult } from "./contracts.js";
import { syncProjectedOwingPurge } from "./qmd-purge-debt.js";
import { readExtractedKeys, readExtractedRecords, type ExtractedKey, type ExtractedRecord } from "./extraction-store.js";

export const EXTRACTED_COLLECTION = "unblock-extracted";
export const EXTRACTED_PREFIX = `qmd://${EXTRACTED_COLLECTION}/`;
export function extractedPath(record: Pick<ExtractedRecord, "id" | "revision">): string { return `${record.id}/${record.revision}`; }
export function extractedUri(record: ExtractedRecord): string { return `${EXTRACTED_PREFIX}${extractedPath(record)}`; }
/** Read-only (search hot path): never opens the production database writable. */
export function extractedRecords(storePath: string, paths?: readonly string[]): ExtractedRecord[] {
  if (paths?.length === 0) return [];
  return readExtractedRecords(storePath, paths ? { paths } : {});
}
/** Narrow allowlist lookup (`id`, `revision`, session metadata) for search scoping. */
export function extractedKeys(storePath: string): ExtractedKey[] {
  return readExtractedKeys(storePath);
}
export function extractedHit(record: ExtractedRecord, score: number): CorpusMemorySearchResult {
  return { path: extractedUri(record), startLine: 1, endLine: 1, score,
    snippet: record.text, corpus: "extracted", source: "memory", session: record.metadata,
    extracted: { id: record.id, revision: record.revision, observedAt: new Date(record.observedAt).toISOString() },
    citation: `session:${record.sessionId}#${record.evidence.map(e => e.messageId).join(",")}` };
}

/**
 * Single adapter for QMD's projected-collection API: no Markdown and no private SQL writes. The complete
 * published set replaces the collection atomically; retracted plaintext and vectors are cleaned up, then
 * the collection is embedded (incremental, and repairs interruptions between publication and embedding). Every update
 * or withdrawal owes `removed` purge debt and is securely purged (FTS blocks included) before this resolves.
 */
export async function syncExtractedIndex(store: Parameters<typeof syncProjectedOwingPurge>[0], records: ExtractedRecord[]) {
  const documents = records.map(record => {
    const date = new Date(record.observedAt).toISOString();
    return { path: extractedPath(record), content: record.text, createdAt: date, modifiedAt: date };
  });
  return syncProjectedOwingPurge(store, EXTRACTED_COLLECTION, documents, { embed: true, chunkStrategy: "semantic", cleanup: true });
}
