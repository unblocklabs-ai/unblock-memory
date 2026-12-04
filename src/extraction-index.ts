import type { QMDStore } from "@unblocklabs/qmd";
import type { CorpusMemorySearchResult } from "./contracts.js";
import { readPurgeDebt, syncProjectedOwingPurge } from "./qmd-purge-debt.js";
import { readExtractedKeys, readExtractedRecords, type ExtractedKey, type ExtractedRecord } from "./extraction-store.js";

export const EXTRACTED_COLLECTION = "unblock-extracted";
export const EXTRACTED_PREFIX = `qmd://${EXTRACTED_COLLECTION}/`;
const PUBLICATION_TABLE = "unblock_memory_extracted_publication";

export function clearExtractedPublication(db: QMDStore["internal"]["db"]): void {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(PUBLICATION_TABLE)) {
    db.exec(`DELETE FROM ${PUBLICATION_TABLE}`);
  }
}
export function extractedPath(record: Pick<ExtractedRecord, "id" | "revision">): string { return `${record.id}/${record.revision}`; }
export function extractedUri(record: ExtractedRecord): string { return `${EXTRACTED_PREFIX}${extractedPath(record)}`; }
/** Read-only (search hot path): never opens the production database writable. */
export function extractedRecords(storePath: string, paths?: readonly string[]): ExtractedRecord[] {
  if (paths?.length === 0) return [];
  return readExtractedRecords(storePath, paths ? { paths } : {});
}
/** Narrow allowlist lookup (`id`, `revision`, session metadata) for search scoping. */
export function extractedKeys(storePath: string, paths?: readonly string[]): ExtractedKey[] {
  return readExtractedKeys(storePath, { paths });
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
export async function syncExtractedIndex(store: Parameters<typeof syncProjectedOwingPurge>[0], records: ExtractedRecord[], signal?: AbortSignal) {
  const documents = records.map(record => {
    const date = new Date(record.observedAt).toISOString();
    return { path: extractedPath(record), content: record.text, createdAt: date, modifiedAt: date };
  });
  return syncProjectedOwingPurge(store, EXTRACTED_COLLECTION, documents, { embed: true, chunkStrategy: "semantic", cleanup: true, signal });
}

/** The receipt lives with the index: rebuilding it or changing its collection invalidates prior acknowledgement. */
export async function publishExtractedIndex(
  store: Parameters<typeof syncProjectedOwingPurge>[0] & Pick<QMDStore, "getCollectionGeneration">,
  revision: string | undefined, records: () => ExtractedRecord[], signal?: AbortSignal,
): Promise<boolean> {
  const db = store.internal.db;
  db.exec(`CREATE TABLE IF NOT EXISTS ${PUBLICATION_TABLE} (
    id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, generation INTEGER NOT NULL
  )`);
  const receipt = db.prepare(`SELECT revision, generation FROM ${PUBLICATION_TABLE} WHERE id=1`).get() as
    { revision: string; generation: number } | undefined;
  if (revision !== undefined && receipt?.revision === revision &&
      receipt.generation === await store.getCollectionGeneration(EXTRACTED_COLLECTION) &&
      !readPurgeDebt(db) && !hasUnembeddedExtractions(store.internal)) return false;
  signal?.throwIfAborted();
  const result = await syncExtractedIndex(store, records(), signal);
  if (revision !== undefined) {
    db.prepare(`INSERT OR REPLACE INTO ${PUBLICATION_TABLE} VALUES(1, ?, ?)`).run(revision, result.generation);
  }
  return true;
}

/** Vectors are hash-addressed across collections; inspect completeness only for extracted hashes. */
function hasUnembeddedExtractions({ db, llm }: QMDStore["internal"]): boolean {
  const model = llm?.embedModelName ?? null;
  return !!db.prepare(`
    SELECT 1 FROM documents d
    WHERE d.active = 1 AND d.collection = ?
      AND NOT EXISTS (SELECT 1 FROM content_embedding_empty e
        WHERE e.hash = d.hash AND e.model = coalesce(?, e.model))
      AND NOT EXISTS (SELECT 1 FROM content_vectors v
        WHERE v.hash = d.hash AND v.model = coalesce(?, v.model)
        GROUP BY v.model, v.embed_fingerprint HAVING count(*) >= max(v.total_chunks))
    LIMIT 1
  `).get(EXTRACTED_COLLECTION, model, model);
}
