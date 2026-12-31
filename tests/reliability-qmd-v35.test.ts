import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createStore, EmbedError, type QMDStore } from "@unblocklabs/qmd";
import { QmdMemoryManager, readPurgeDebt, type ManagerStore } from "../src/manager.js";
import { markdownWatcher, NativeMarkdownWatcher } from "../src/markdown-watcher.js";
import { discoverLaneCandidates, type LaneCandidateOptions } from "../src/memory-candidates.js";
import { QmdMemoryRuntime } from "../src/runtime.js";

type VectorDegradedInfo = Parameters<NonNullable<LaneCandidateOptions["onDegraded"]>>[0];
import { MEMORY_PASSAGE_CHARS } from "../src/memory-passage.js";
import { searchMemory } from "../src/memory-search.js";
import { prepareOodaCollections } from "../src/qmd-legacy-import.js";
import { purgeWithDebt, syncProjectedOwingPurge } from "../src/qmd-purge-debt.js";
import { hasPendingPurgeRows, purgeQmdStore } from "../src/qmd-purge-worker.js";
import { RetrievalTelemetry } from "../src/retrieval-telemetry.js";
import type { RetrievalTimings } from "../src/retrieval-timing.js";
import { resolveSessionSource, resolveSource } from "../src/sources.js";
import { tempDir } from "./helpers/temp-dir.js";

process.env.QMD_SQLITE_BUSY_TIMEOUT = "50";

const emptyEmbed = (overrides: Partial<Awaited<ReturnType<ManagerStore["embed"]>>> = {}): Awaited<ReturnType<ManagerStore["embed"]>> => ({
  complete: true,
  stopReason: "done",
  docsProcessed: 0,
  docsEmbedded: 0,
  docsFailed: 0,
  docsRemaining: 0,
  chunksEmbedded: 0,
  chunksReused: 0,
  errors: 0,
  durationMs: 0,
  ...overrides,
});

async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(20);
  }
}

async function markerIn(dbPath: string, marker: string): Promise<boolean> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try { if ((await readFile(`${dbPath}${suffix}`)).includes(Buffer.from(marker))) return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return false;
}

/** Seed a real QMD v3.5.1 v2-ledger-only index (no legacy `vectors_vec` table) for a single active document. */
async function seedV2LedgerIndex(dbPath: string, sourceDir: string, collection: string, filename: string, body: string, vector: number[]) {
  await mkdir(sourceDir, { recursive: true });
  await writeFile(join(sourceDir, filename), body);
  const store = await createStore({
    dbPath,
    config: { collections: { [collection]: { path: sourceDir, pattern: "**/*.md" } } },
  });
  try {
    await store.update();
    const { db } = store.internal;
    const doc = db.prepare("SELECT hash FROM documents WHERE collection = ? AND path = ? AND active = 1")
      .get(collection, filename) as { hash: string };
    assert.ok(doc?.hash);
    const ledgerModule = await import(new URL("./embedding/ledger.js", import.meta.resolve("@unblocklabs/qmd")).href);
    const inputCacheModule = await import(new URL("./embedding/input-cache.js", import.meta.resolve("@unblocklabs/qmd")).href);
    const modelId = store.internal.llm!.embedModelName;
    const formatFp = inputCacheModule.computeEmbeddingSpaceFingerprint(modelId);
    const space = ledgerModule.ensureEmbedSpace(db, { modelId, formatFp, dimensions: vector.length });
    ledgerModule.commitDocumentManifest(db, {
      docHash: doc.hash,
      spaceId: space.id,
      chunkerFp: ledgerModule.computeEmbeddingFingerprint(modelId, "regex"),
      state: "complete",
      chunks: [{
        seq: 0,
        pos: 0,
        len: body.length,
        inputHash: "v2-test-chunk-0",
        embedding: new Float32Array(vector),
      }],
    });
    // Verify pure v2 ledger: no legacy vectors_vec table was created.
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vectors_vec'").get(), undefined);
    return { hash: doc.hash, modelId, spaceId: space.id as number };
  } finally {
    await store.close();
  }
}

test("C1: missing root preserves indexed documents with 0 deletions while real single-file deletion still purges", async t => {
  const root = await tempDir(t, "unblock-memory-c1-");
  const memoryDir = join(root, "memory");
  const relocatedDir = join(root, "memory-unmounted");
  await mkdir(memoryDir);
  const keepMarker = "c1keepdocumentmarker771";
  const deleteMarker = "c1singlefiledeletemarker992";
  await writeFile(join(memoryDir, "keep.md"), `# Keep\n\n${keepMarker}\n`);
  await writeFile(join(memoryDir, "delete-me.md"), `# Delete\n\n${deleteMarker}\n`);
  const source = resolveSource(memoryDir, "**/*.md", "memory");
  const dbPath = join(root, "index.sqlite");
  const warnings: string[] = [];
  const manager = new QmdMemoryManager({
    dbPath,
    workspaceDir: root,
    sources: [source],
    embeddings: false,
    onWarning: message => warnings.push(message),
  });
  t.after(() => manager.close());

  await manager.start();
  assert.equal(manager.status().files, 2);

  // Disappear the entire root directory (simulating unmounted/missing directory).
  await rename(memoryDir, relocatedDir);
  await manager.sync();
  assert.equal(manager.status().files, 2, "missing root must not wipe indexed documents");
  assert.equal(warnings.some(w => w.includes("root_missing") && w.includes("0 deletions")), true, warnings.join("\n"));
  const unavailable = (manager.status().custom as { unavailableSources?: { collection: string; reason: string }[] }).unavailableSources;
  assert.equal(unavailable?.[0]?.collection, source.collection);
  assert.equal(unavailable?.[0]?.reason, "root_missing");
  assert.equal((await manager.diagnostics()).unavailableSources?.[0]?.reason, "root_missing");

  // Both documents remain indexed and searchable via FTS while the root is unavailable (0 deletions in SQLite).
  const keptFts = await manager.searchCandidates({ lex: keepMarker, vec: keepMarker }, { corpora: ["memory"] });
  assert.equal(keptFts.length, 1);
  const ftsHits = await manager.searchCandidates({ lex: deleteMarker, vec: deleteMarker }, { corpora: ["memory"] });
  assert.equal(ftsHits.length, 1);

  // Subsequent sync while still missing also makes 0 deletions.
  await manager.sync();
  assert.equal(manager.status().files, 2);

  // Positive control: restore the root — keep.md is immediately readable BEFORE any resync (index was never wiped),
  // then delete ONE file and confirm immediate purge still runs.
  await rename(relocatedDir, memoryDir);
  const restoredRead = await manager.readFile({ relPath: `qmd://${source.collection}/keep.md` });
  assert.equal(restoredRead.status, "ok");
  assert.match(restoredRead.text, new RegExp(keepMarker));
  await unlink(join(memoryDir, "delete-me.md"));
  await manager.sync();
  assert.equal(manager.status().files, 1);
  assert.equal((manager.status().custom as { unavailableSources?: unknown }).unavailableSources, undefined);
  assert.equal((await manager.readFile({ relPath: `qmd://${source.collection}/delete-me.md` })).status, "not_found");
  assert.equal(await markerIn(dbPath, deleteMarker), false, "real single-file deletion must still purge plaintext");
  assert.equal((await manager.readFile({ relPath: `qmd://${source.collection}/keep.md` })).status, "ok");
});

test("C2: embed failure during start() keeps FTS and memory_get live, keeps recluster strict, and recovers past 1st retry", async t => {
  const root = await tempDir(t, "unblock-memory-c2-embed-");
  const memoryFile = join(root, "MEMORY.md");
  await writeFile(memoryFile, "# Memory\n\nThe zirconium compass is in locker four.\n");
  const source = resolveSource(root, "MEMORY.md", "memory");
  const dbPath = join(root, "index.sqlite");
  const backing = await createStore({
    dbPath,
    config: { collections: { [source.collection]: { path: source.root, pattern: source.pattern } } },
  });
  let embedAttempts = 0;
  const warnings: string[] = [];
  const wrapped: ManagerStore & Pick<QMDStore, "internal" | "discoverCandidates" | "embedQuery"> = {
    ...backing,
    async getStatus() {
      const status = await backing.getStatus();
      return {
        ...status,
        needsEmbedding: embedAttempts >= 3 ? 0 : 1,
        hasVectorIndex: embedAttempts >= 3,
      };
    },
    async embed() {
      embedAttempts += 1;
      // Fail BOTH initial attempt and 1st retry to prove recovery does not stall after 1 failure.
      if (embedAttempts <= 2) {
        return emptyEmbed({ complete: false, docsProcessed: 1, docsFailed: 1, docsRemaining: 1, errors: 1 });
      }
      return emptyEmbed({ docsProcessed: 1, docsEmbedded: 1, chunksEmbedded: 1 });
    },
  };
  const manager = new QmdMemoryManager({
    dbPath,
    workspaceDir: root,
    sources: [source],
    storeFactory: async () => wrapped,
    analysisExecutable: "/nonexistent-worker",
    watchRetries: 0,
    watchRetryMs: 25,
    watchRetryMaxDelayMs: 60,
    onWarning: message => warnings.push(message),
  });
  t.after(() => manager.close());

  // start() must NOT reject when embedding fails.
  await manager.start();
  assert.equal(embedAttempts, 1);
  assert.equal(manager.status().dirty, true);
  assert.equal(manager.status().vector?.available, false);
  const degraded = (manager.status().custom as { degraded?: { embedError?: string } }).degraded;
  assert.match(degraded?.embedError ?? "", /QMD failed to embed 1 chunk/);
  assert.equal((await manager.diagnostics()).embeddingReady, false);
  assert.equal(warnings.some(w => w.includes("embedding degraded")), true);

  // memory_get and FTS (lex) work immediately in degraded mode.
  const read = await manager.readFile({ relPath: `qmd://${source.collection}/MEMORY.md` });
  assert.equal(read.status, "ok");
  assert.match(read.text, /zirconium compass/);
  const lexHits = await manager.searchCandidates({ lex: "zirconium", vec: "zirconium" }, { corpora: ["memory"] });
  assert.equal(lexHits.length, 1);

  // Strict check: recluster must refuse to run while embeddings are degraded.
  await assert.rejects(manager.recluster(), /up-to-date QMD vector index/);

  // Wait for bounded-backoff retries past attempt 1 -> attempt 3 succeeds and heals degraded state.
  await waitFor(() => embedAttempts >= 3 && !manager.status().dirty, "bounded-backoff embed recovery");
  assert.equal((manager.status().custom as { degraded?: unknown }).degraded, undefined);
  assert.equal(manager.status().vector?.available, true);
});

test("C2: purge failure during start() keeps FTS and memory_get live, retains durable purge debt, and heals on retry", async t => {
  const root = await tempDir(t, "unblock-memory-c2-purge-");
  const memoryDir = join(root, "memory");
  await mkdir(memoryDir);
  const goneMarker = "c2purgefailgonemarker441";
  await writeFile(join(memoryDir, "keep.md"), "# Keep\n\nThe tourmaline relay is online.\n");
  await writeFile(join(memoryDir, "gone.md"), `# Gone\n\n${goneMarker}\n`);
  const source = resolveSource(memoryDir, "**/*.md", "memory");
  const dbPath = join(root, "index.sqlite");

  // Seed initial index, then delete gone.md before starting a new manager while a peer pins the WAL.
  const seed = await createStore({
    dbPath,
    config: { collections: { [source.collection]: { path: source.root, pattern: source.pattern } } },
  });
  await seed.update();
  await seed.close();
  await unlink(join(memoryDir, "gone.md"));

  const peer = await createStore({ dbPath, config: { collections: {} } });
  const probe = await createStore({ dbPath, config: { collections: {} } });
  peer.internal.db.exec("BEGIN");
  peer.internal.db.prepare("SELECT COUNT(*) FROM documents").get();
  let readerHeld = true;
  const releaseReader = () => {
    if (!readerHeld) return;
    readerHeld = false;
    peer.internal.db.exec("COMMIT");
  };
  t.after(async () => { releaseReader(); await peer.close(); await probe.close(); });

  const warnings: string[] = [];
  const manager = new QmdMemoryManager({
    dbPath,
    workspaceDir: root,
    sources: [source],
    embeddings: false,
    watchRetries: 0,
    watchRetryMs: 30,
    watchRetryMaxDelayMs: 60,
    onWarning: message => warnings.push(message),
  });
  t.after(() => manager.close());

  // start() must NOT reject when purge fails with wal_checkpoint_busy.
  await manager.start();
  assert.equal(manager.status().dirty, true);
  const degraded = (manager.status().custom as { degraded?: { purgeError?: string } }).degraded;
  assert.match(degraded?.purgeError ?? "", /wal_checkpoint_busy/);
  assert.equal(warnings.some(w => w.includes("purge degraded")), true);
  // Strict: durable purge debt was NOT falsely certified/cleared.
  assert.ok(readPurgeDebt(probe.internal.db), "purge debt must remain persisted until verified");

  // FTS and memory_get still serve healthy docs.
  const read = await manager.readFile({ relPath: `qmd://${source.collection}/keep.md` });
  assert.equal(read.status, "ok");
  assert.match(read.text, /tourmaline relay/);
  const hits = await manager.searchCandidates({ lex: "tourmaline", vec: "tourmaline" }, { corpora: ["memory"] });
  assert.equal(hits.length, 1);

  // Release the pinned WAL reader: background reconcile certifies and clears the debt.
  releaseReader();
  await waitFor(() => !manager.status().dirty && readPurgeDebt(probe.internal.db) === undefined, "background purge recovery");
  assert.equal((manager.status().custom as { degraded?: unknown }).degraded, undefined);
  assert.equal(await markerIn(dbPath, goneMarker), false, "deleted plaintext purged once WAL unblocked");
});

test("C2: watch sync recovers across multiple consecutive transient failures with bounded backoff (no retry-once stall)", async t => {
  const root = await tempDir(t, "unblock-memory-c2-watch-backoff-");
  const memoryFile = join(root, "MEMORY.md");
  await writeFile(memoryFile, "initial\n");
  const source = resolveSource(root, "MEMORY.md", "memory");
  let watchUpdates = 0;
  let failing = false;
  const manager = new QmdMemoryManager({
    dbPath: join(root, "index.sqlite"),
    workspaceDir: root,
    sources: [source],
    watchRetries: 0,
    watchRetryMs: 25,
    watchRetryMaxDelayMs: 60,
    storeFactory: async () => ({
      async update() {
        if (failing) {
          watchUpdates += 1;
          if (watchUpdates <= 3) throw new Error(`transient failure ${watchUpdates}`);
        }
        return { collections: 1, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 };
      },
      async embed() { return emptyEmbed(); },
      async getStatus() { return { totalDocuments: 1, needsEmbedding: 0, hasVectorIndex: true, collections: [] }; },
      async listCollections() { return []; },
      async vsearch() { return []; },
      async get(query: string) { return { error: "not_found" as const, query, similarFiles: [] }; },
      async close() {},
      async upsertDocument() { return { changed: false, hash: "", docid: "", generation: 0 }; },
      async retractDocument() { return { deactivated: false, generation: 0 }; },
      async syncProjectedCollection() { return { upserted: 0, unchanged: 0, retracted: 0, embedded: 0, generation: 0 }; },
      async getCollectionGeneration() { return 0; },
    }),
  });
  t.after(() => manager.close());

  await manager.start();
  assert.equal(manager.status().dirty, false);

  // Trigger a watch refresh that fails 3 times in a row before succeeding on attempt 4.
  failing = true;
  await writeFile(memoryFile, "updated content\n");
  await waitFor(() => watchUpdates >= 4 && !manager.status().dirty, "watch recovery after 3 failures");
  assert.equal(manager.status().dirty, false);
});

test("C2: syncProjectedOwingPurge uses onEmbedFailure=report so retractions purge even when embed fails while keeping strict callers strict", async t => {
  const root = await tempDir(t, "unblock-memory-c2-projected-");
  const dbPath = join(root, "index.sqlite");
  const secretMarker = "c2projectedsecretmarker552";
  const store = await createStore({
    dbPath,
    config: { collections: { projected: { projected: true } } },
  });
  t.after(() => store.close());
  store.internal.db.exec("PRAGMA secure_delete = ON");
  await store.syncProjectedCollection("projected", [{ path: "old.md", content: secretMarker }], { cleanup: true, embed: false });

  // Simulate QMD v3.5.1 syncProjectedCollection honoring onEmbedFailure: "report" with a failed embedResult.
  const seenOptions: Array<Parameters<QMDStore["syncProjectedCollection"]>[2]> = [];
  const wrappedStore = {
    internal: store.internal,
    async syncProjectedCollection(collection: string, docs: Parameters<QMDStore["syncProjectedCollection"]>[1],
      options?: Parameters<QMDStore["syncProjectedCollection"]>[2]) {
      seenOptions.push(options);
      const base = await store.syncProjectedCollection(collection, docs, { ...options, embed: false });
      const embedResult = emptyEmbed({ complete: false, docsProcessed: 1, docsFailed: 1, docsRemaining: 1, errors: 1 });
      if (options?.onEmbedFailure === "report") {
        return { ...base, embedResult };
      }
      throw new Error("should have used onEmbedFailure: report");
    },
  };

  // Strict caller (omitted onEmbedFailure): still throws so receipts are never falsely written, AFTER purging retracted plaintext!
  await assert.rejects(
    syncProjectedOwingPurge(wrappedStore, "projected", [{ path: "new.md", content: "fresh content" }], { cleanup: true, embed: true }),
    /failed embedding chunks/,
  );
  assert.equal(seenOptions[0]?.onEmbedFailure, "report");
  assert.equal(readPurgeDebt(store.internal.db), undefined, "retraction purge certified even though embed failed");
  assert.equal(await markerIn(dbPath, secretMarker), false, "retracted plaintext erased despite embed failure");

  // Caller opting into onEmbedFailure: "report" receives embedResult without throwing.
  const reported = await syncProjectedOwingPurge(
    wrappedStore,
    "projected",
    [{ path: "new.md", content: "fresh content v2" }],
    { cleanup: true, embed: true, onEmbedFailure: "report" },
  );
  assert.equal(reported.embedResult?.complete, false);
  assert.equal(reported.embedResult?.errors, 1);
});

test("H5: cold index (index_empty) does not fire onDegraded, while failed query embed fires onDegraded on both worker and direct paths", async t => {
  const root = await tempDir(t, "unblock-memory-h5-");
  const coldDir = join(root, "cold");
  await mkdir(coldDir);
  await writeFile(join(coldDir, "note.md"), "Cold index document about quartz lenses.\n");
  const coldSource = resolveSource(coldDir, "**/*.md", "memory");
  const coldDb = join(root, "cold.sqlite");

  // 1. Cold index (0 vectors): onDegraded must NOT fire, telemetry outcome is "empty", NOT "degraded".
  const coldManager = new QmdMemoryManager({ dbPath: coldDb, workspaceDir: root, sources: [coldSource], embeddings: false });
  await coldManager.start();
  await coldManager.close();
  const coldVecManager = new QmdMemoryManager({
    dbPath: coldDb,
    workspaceDir: root,
    sources: [coldSource],
    embeddings: true,
    onWarning: () => {},
  });
  t.after(() => coldVecManager.close());
  assert.deepEqual(await coldVecManager.search("quartz lenses"), []);
  const coldSnapshot = (await coldVecManager.diagnostics()).retrieval.operations.vector;
  assert.equal(coldSnapshot?.outcomes.empty, 1);
  assert.equal(coldSnapshot?.outcomes.degraded, undefined, "cold index must never be reported as degraded");

  const coldStore = await createStore({ dbPath: coldDb });
  t.after(() => coldStore.close());
  const coldDegraded: VectorDegradedInfo[] = [];
  assert.deepEqual(await discoverLaneCandidates(coldStore, "quartz", coldSource.collection, "vec", {
    vectorDbPath: coldDb,
    onDegraded: info => coldDegraded.push(info),
  }), []);
  assert.deepEqual(await discoverLaneCandidates(coldStore, "quartz", coldSource.collection, "vec", {
    onDegraded: info => coldDegraded.push(info),
  }), []);
  assert.equal(coldDegraded.length, 0, "cold index must never invoke onDegraded on worker or direct path");

  // 2. Populated v2-ledger-only index (no legacy vectors_vec): positive control works, then embed failure fires onDegraded.
  const vecDir = join(root, "vec");
  const vecSource = resolveSource(vecDir, "**/*.md", "memory");
  const vecDb = join(root, "v2-vec.sqlite");
  await seedV2LedgerIndex(vecDb, vecDir, vecSource.collection, "prism.md", "A sapphire prism refracts light.\n", [1, 0, 0, 0]);

  const vecStore = await createStore({ dbPath: vecDb });
  t.after(() => vecStore.close());

  // Positive control: worker vector scan succeeds against v2-ledger-only store without vectors_vec.
  let failEmbed = false;
  const llm = vecStore.internal.llm!;
  const stubEmbed = async () => {
    if (failEmbed) throw new EmbedError("backend_unavailable", "simulated embed crash");
    return { embedding: [1, 0, 0, 0], model: llm.embedModelName };
  };
  t.mock.method(llm, "embed", stubEmbed);
  t.mock.method(llm, "embedStrict", stubEmbed);
  const positiveDegraded: VectorDegradedInfo[] = [];
  const positiveHits = await discoverLaneCandidates(vecStore, "sapphire prism", vecSource.collection, "vec", {
    vectorDbPath: vecDb,
    onDegraded: info => positiveDegraded.push(info),
  });
  assert.equal(positiveHits.length, 1, "worker scan must succeed on v2-ledger-only store");
  assert.equal(positiveDegraded.length, 0);

  // Failure path: query embed fails on both worker path and direct path -> onDegraded fires!
  failEmbed = true;
  const workerDegraded: VectorDegradedInfo[] = [];
  assert.deepEqual(await discoverLaneCandidates(vecStore, "sapphire prism", vecSource.collection, "vec", {
    vectorDbPath: vecDb,
    onDegraded: info => workerDegraded.push(info),
  }), []);
  assert.equal(workerDegraded.length, 1);
  assert.equal(workerDegraded[0]?.lane, "vec");
  assert.match(workerDegraded[0]?.error.message ?? "", /simulated embed crash/);

  const directDegraded: VectorDegradedInfo[] = [];
  assert.deepEqual(await discoverLaneCandidates(vecStore, "sapphire prism", vecSource.collection, "vec", {
    onDegraded: info => directDegraded.push(info),
  }), []);
  assert.equal(directDegraded.length, 1);
  assert.equal(directDegraded[0]?.lane, "vec");

  // Manager telemetry & hybrid candidate search record vectorDegraded and degraded outcome (not masked as empty).
  const vecManager = new QmdMemoryManager({
    dbPath: vecDb,
    workspaceDir: root,
    sources: [vecSource],
    storeFactory: async () => vecStore,
    onWarning: () => {},
  });
  t.after(() => vecManager.close());
  assert.deepEqual(await vecManager.search("sapphire prism"), []);
  const vecOp = (await vecManager.diagnostics()).retrieval.operations.vector;
  assert.equal(vecOp?.outcomes.degraded, 1, "failed query embed must record degraded outcome, not empty");
  assert.equal(vecOp?.outcomes.empty, undefined);
  assert.equal(vecOp?.measurements.vectorDegraded?.total, 1);

  const timings: RetrievalTimings = {};
  const hybridHits = await vecManager.searchCandidates({ lex: "sapphire", vec: "sapphire prism" }, { corpora: ["memory"], timings });
  assert.equal(hybridHits.length, 1, "FTS lex lane still returns results when vec degrades");
  assert.equal(timings.vectorDegraded, 1);
});

test("H6: passages over 1,200 chars remain omitted (untrimmed) and increment omittedOversizePassages telemetry", async t => {
  const exact = "a".repeat(MEMORY_PASSAGE_CHARS);
  const oversize = "b".repeat(MEMORY_PASSAGE_CHARS + 1);
  const telemetry = new RetrievalTelemetry();
  const timings: RetrievalTimings = {};
  const fakeManager = {
    async searchCandidates() {
      return [
        { path: "qmd://memory/exact.md", startLine: 1, endLine: 1, score: 0.9, snippet: exact, source: "memory" as const, corpus: "memory" },
        { path: "qmd://memory/big.md", startLine: 1, endLine: 1, score: 0.95, snippet: oversize, source: "memory" as const, corpus: "memory" },
      ];
    },
  };
  const result = await searchMemory(fakeManager, { lex: "q", vec: "q" }, {
    corpora: ["memory"],
    timeoutMs: 1000,
    conversation: { history: [], currentRequest: "q" },
    allowRetrievalFallback: true,
    timings,
  });
  // Existing 1,200-char omission semantics preserved: exact kept, oversize omitted (never trimmed).
  assert.deepEqual(result.results.map(r => r.path), ["qmd://memory/exact.md"]);
  assert.equal(result.results[0]?.snippet.length, MEMORY_PASSAGE_CHARS);
  assert.equal(timings.omittedOversizePassages, 1);
  assert.equal(result.omittedOversizePassages, 1);

  telemetry.record("memorySearch", { outcome: "ok", elapsedMs: 10, ...timings });
  assert.equal(telemetry.snapshot().operations.memorySearch?.measurements.omittedOversizePassages?.total, 1);

  // Also verify QmdMemoryManager.#renderSearchHits omits >1,200-char chunks without trimming and increments telemetry.
  const mgrRoot = await tempDir(t, "unblock-memory-h6-mgr-");
  const mgrSource = resolveSource(mgrRoot, "MEMORY.md", "memory");
  const mgr = new QmdMemoryManager({
    dbPath: join(mgrRoot, "index.sqlite"),
    workspaceDir: mgrRoot,
    sources: [mgrSource],
    storeFactory: async () => ({
      async update() { return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0 }; },
      async embed() { return emptyEmbed(); },
      async getStatus() { return { totalDocuments: 1, needsEmbedding: 0, hasVectorIndex: true, collections: [] }; },
      async listCollections() { return []; },
      async vsearch() {
        return [
          {
            file: `qmd://${mgrSource.collection}/MEMORY.md`,
            displayPath: `${mgrSource.collection}/MEMORY.md`,
            title: "MEMORY",
            body: oversize,
            bestChunk: oversize,
            chunkPos: 0,
            chunkLen: oversize.length,
            score: 0.9,
            context: null,
            docid: "big",
          },
          {
            file: `qmd://${mgrSource.collection}/MEMORY.md`,
            displayPath: `${mgrSource.collection}/MEMORY.md`,
            title: "MEMORY",
            body: exact,
            bestChunk: exact,
            chunkPos: 0,
            chunkLen: exact.length,
            score: 0.85,
            context: null,
            docid: "exact",
          },
        ];
      },
      async get(query: string) { return { error: "not_found" as const, query, similarFiles: [] }; },
      async close() {},
      async upsertDocument() { return { changed: false, hash: "", docid: "", generation: 0 }; },
      async retractDocument() { return { deactivated: false, generation: 0 }; },
      async syncProjectedCollection() { return { upserted: 0, unchanged: 0, retracted: 0, embedded: 0, generation: 0 }; },
      async getCollectionGeneration() { return 0; },
    }),
  });
  t.after(() => mgr.close());
  const mgrTimings: RetrievalTimings = {};
  const mgrHits = await mgr.search("oversize", { maxSnippetChars: MEMORY_PASSAGE_CHARS, timings: mgrTimings });
  assert.equal(mgrHits.length, 1);
  assert.equal(mgrHits[0]?.snippet.length, MEMORY_PASSAGE_CHARS);
  assert.equal(mgrTimings.omittedOversizePassages, 1);
  assert.equal((await mgr.diagnostics()).retrieval.operations.vector?.measurements.omittedOversizePassages?.total, 1);
});

test("P1.1: OODA prunes stale unconfigured filesystem collections while preserving legacy-* and projected collections", async t => {
  const root = await tempDir(t, "unblock-memory-ooda-prune-");
  const memoryDir = join(root, "memory");
  const staleDir = join(root, "old-corpus");
  await mkdir(memoryDir);
  await mkdir(staleDir);
  const staleMarker = "oodastalefilesystemcorpusmarker883";
  await writeFile(join(memoryDir, "live.md"), "# Live\n\nActive workspace note.\n");
  await writeFile(join(staleDir, "stale.md"), `# Stale\n\n${staleMarker}\n`);
  const dbPath = join(root, "ooda-index.sqlite");

  const memorySource = resolveSource(memoryDir, "**/*.md", "memory");
  const sessionSource = resolveSessionSource(join(root, "sessions"), ["direct"]);

  // Pre-seed index with: stale filesystem collection, legacy-* collection, user-owned projected collection, and live memory collection.
  const seed = await createStore({ dbPath });
  try {
    await seed.addCollection("source-stale-old", { path: staleDir, pattern: "**/*.md" });
    await seed.addCollection(memorySource.collection, { path: memorySource.root, pattern: memorySource.pattern });
    await seed.addCollection("legacy-notes", { projected: true, includeByDefault: false });
    await seed.addCollection("custom", { projected: true, includeByDefault: false });
    await seed.update();
    await seed.upsertDocument("legacy-notes", "archive.md", "Archived legacy note.");
    await seed.upsertDocument("custom", "dispatch.md", "Custom projected dispatch.");
  } finally {
    await seed.close();
  }

  const manager = new QmdMemoryManager({
    dbPath,
    workspaceDir: root,
    sources: [memorySource, sessionSource],
    oodaAgentId: "bill",
    embeddings: false,
  });
  await manager.start();
  await manager.close();

  const reopened = await createStore({ dbPath });
  try {
    const names = (await reopened.listCollections()).map(c => c.name);
    assert.equal(names.includes("source-stale-old"), false, "stale unconfigured filesystem collection must be pruned");
    assert.equal(names.includes("legacy-notes"), true, "legacy-* collection must be preserved");
    assert.equal(names.includes("custom"), true, "user-owned projected collection must be preserved");
    assert.equal(names.includes(memorySource.collection), true, "configured filesystem collection must be preserved");
    assert.equal(names.includes(sessionSource.collection), true, "configured sessions collection must be preserved");
    assert.deepEqual(await reopened.searchLex(staleMarker), [], "pruned collection docs must not be searchable");
    assert.equal((await reopened.searchLex("Archived", { collection: "legacy-notes" })).length, 1);
    assert.equal((await reopened.searchLex("Custom", { collection: "custom" })).length, 1);
  } finally {
    await reopened.close();
  }
  assert.equal(await markerIn(dbPath, staleMarker), false, "pruned collection plaintext must be purged from disk");
});

test("P1.2: OODA legacy import skips permanent receipt for empty source collection and imports once populated (idempotently)", async t => {
  const root = await tempDir(t, "unblock-memory-ooda-legacy-empty-");
  const legacyPath = join(root, "legacy.sqlite");
  const destPath = join(root, "ooda.sqlite");

  // Create a legacy store with an empty `notes` collection (0 active docs).
  const legacyStore = await createStore({ dbPath: legacyPath });
  await legacyStore.addCollection("notes", { projected: true });
  await legacyStore.close();

  const runPrepare = async () => {
    const dest = await createStore({ dbPath: destPath });
    try {
      await prepareOodaCollections(dest, destPath, "bill", [], [], { indexPath: legacyPath, collections: ["notes"] }, new AbortController().signal);
      const receipts = dest.internal.db.prepare("SELECT collection, source FROM ooda_legacy_imports").all();
      const docs = dest.internal.db.prepare("SELECT path FROM documents WHERE collection = 'legacy-notes' AND active = 1").all();
      return { receipts, docs };
    } finally {
      await dest.close();
    }
  };

  // Run 1 & Run 2 while empty: zero receipt written, zero collection conflict on repeat.
  assert.deepEqual(await runPrepare(), { receipts: [], docs: [] });
  assert.deepEqual(await runPrepare(), { receipts: [], docs: [] });

  // Populate the legacy source collection and run again (Run 3): imports cleanly and writes receipt.
  const populated = await createStore({ dbPath: legacyPath });
  await populated.upsertDocument("notes", "alpha.md", "Populated legacy memory.");
  await populated.close();
  const imported = await runPrepare();
  assert.deepEqual(imported.receipts, [{ collection: "legacy-notes", source: legacyPath }]);
  assert.deepEqual(imported.docs, [{ path: "alpha.md" }]);

  // Run 4 (even with legacy source removed): receipt makes subsequent runs idempotent without re-reading source.
  await unlink(legacyPath);
  const idempotent = await runPrepare();
  assert.deepEqual(idempotent.receipts, [{ collection: "legacy-notes", source: legacyPath }]);
  assert.deepEqual(idempotent.docs, [{ path: "alpha.md" }]);
});

test("P1.3a: purge worker truncateWal fails closed when wal_checkpoint returns undefined or missing/non-finite fields", async () => {
  for (const bogusRow of [
    undefined,
    {},
    { busy: null, log: -1, checkpointed: -1 },
    { busy: Number.NaN, log: 0, checkpointed: 0 },
    { busy: "0", log: "0", checkpointed: "0" },
    { busy: 0, log: 5 },
  ]) {
    const store = await createStore({ dbPath: ":memory:", config: { collections: {} } });
    try {
      const db = store.internal.db;
      const fakeDb = Object.assign(Object.create(db), {
        prepare: (sql: string) => /wal_checkpoint/u.test(sql)
          ? { get: () => bogusRow }
          : db.prepare(sql),
      });
      const outcome = await purgeQmdStore({ internal: Object.assign(Object.create(store.internal), { db: fakeDb }) }, "superseded");
      assert.deepEqual(outcome, { cleaned: 0, completed: false, reason: "wal_checkpoint_busy" },
        `row=${JSON.stringify(bogusRow)}`);
    } finally {
      await store.close();
    }
  }
  // Positive control: real finite checkpoint fields succeed.
  const store = await createStore({ dbPath: ":memory:", config: { collections: {} } });
  try {
    assert.deepEqual(await purgeQmdStore(store, "superseded"), { cleaned: 0, completed: true });
  } finally {
    await store.close();
  }
});

test("P1.3b: purge worker detects and verifies QMD v3.5.1 v2 ledger and embedding-input orphan tables", async t => {
  const root = await tempDir(t, "unblock-memory-p13-v2-");
  const ledgerModule = await import(new URL("./embedding/ledger.js", import.meta.resolve("@unblocklabs/qmd")).href);
  const inputCacheModule = await import(new URL("./embedding/input-cache.js", import.meta.resolve("@unblocklabs/qmd")).href);

  const scenarios = [
    "doc_manifests",
    "manifest_chunks",
    "chunk_vectors",
    "document_embedding_inputs",
    "embedding_inputs",
  ] as const;

  for (const scenario of scenarios) {
    const store = await createStore({ dbPath: ":memory:", config: { collections: {} } });
    try {
      const { db } = store.internal;
      db.exec("PRAGMA secure_delete = ON");
      ledgerModule.ensureLedgerTables(db);
      inputCacheModule.ensureEmbeddingInputCacheTables(db);

      // Seed one active doc and one deleted/orphan hash.
      const now = new Date().toISOString();
      db.prepare("INSERT INTO content(hash, doc, created_at) VALUES (?, ?, ?)").run("active-hash", "active body", now);
      db.prepare("INSERT INTO documents(collection, path, title, hash, created_at, modified_at, active) VALUES ('m', 'a.md', 'a', 'active-hash', ?, ?, 1)").run(now, now);
      db.prepare("INSERT INTO content(hash, doc, created_at) VALUES (?, ?, ?)").run("orphan-hash", "orphan body", now);
      const space = ledgerModule.ensureEmbedSpace(db, { modelId: "test-model", formatFp: "v1-fp", dimensions: 4 });
      const vecBlob = new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer);

      if (scenario === "doc_manifests") {
        db.prepare(`INSERT INTO doc_manifests(doc_hash, space_id, chunker_fp, state, serving, updated_at)
          VALUES('orphan-hash', ?, 'fp', 'empty', 1, ?)`).run(space.id, now);
      } else if (scenario === "manifest_chunks") {
        const cv = db.prepare("INSERT INTO chunk_vectors(space_id, input_hash, embedding, used_at) VALUES(?, 'ih-active', ?, ?)").run(space.id, vecBlob, now);
        db.prepare("PRAGMA foreign_keys = OFF").run();
        db.prepare("INSERT INTO manifest_chunks(manifest_id, seq, pos, len, vector_id) VALUES(99999, 0, 0, 5, ?)").run(cv.lastInsertRowid);
      } else if (scenario === "chunk_vectors") {
        db.prepare("INSERT INTO chunk_vectors(space_id, input_hash, embedding, used_at) VALUES(?, 'ih-orphan', ?, ?)").run(space.id, vecBlob, now);
      } else if (scenario === "document_embedding_inputs") {
        db.prepare("INSERT INTO embedding_inputs(input_key, space_fp, dimensions, embedding, used_at) VALUES('k-orphan', 'v1-fp', 4, ?, ?)").run(vecBlob, now);
        db.prepare("INSERT INTO document_embedding_inputs(document_hash, input_key) VALUES('orphan-hash', 'k-orphan')").run();
      } else if (scenario === "embedding_inputs") {
        db.prepare("INSERT INTO embedding_inputs(input_key, space_fp, dimensions, embedding, used_at) VALUES('k-unowned', 'v1-fp', 4, ?, ?)").run(vecBlob, now);
      }

      assert.equal(hasPendingPurgeRows(db), true, `${scenario}: hasPendingPurgeRows must detect orphan`);

      // Negative control: when cleanupOrphanedVectors does nothing, verify() MUST fail closed!
      const blocked = {
        internal: Object.assign(Object.create(store.internal), {
          cleanupOrphanedVectors: () => 0,
          cleanupOrphanedContent: () => 0,
        }),
      } as Pick<QMDStore, "internal">;
      const failed = await purgeQmdStore(blocked, "superseded");
      assert.equal(failed.completed, false, `${scenario}: must fail closed when orphan remains`);
      assert.equal(failed.reason, "orphan_vectors_remain", scenario);

      // Positive control: real cleanup removes the orphan and verify() certifies completion!
      if (scenario === "manifest_chunks") {
        // Real QMD gcEmbeddingLedger checks hasAnyLedgerData (doc_manifests or chunk_vectors); our chunk_vector exists so it runs.
        const cleaned = await purgeQmdStore(store, "superseded");
        assert.equal(cleaned.completed, true, `${scenario}: real purge must clean and certify`);
      } else {
        const cleaned = await purgeQmdStore(store, "superseded");
        assert.equal(cleaned.completed, true, `${scenario}: real purge must clean and certify`);
      }
      assert.equal(hasPendingPurgeRows(db), false, `${scenario}: no pending purge rows after clean purge`);
    } finally {
      await store.close();
    }
  }
  // Ensure tempDir is used cleanly even if scenarios ran in-memory.
  assert.ok(root);
});

test("C2 open-time pruning: stale unconfigured collection + pinned WAL keeps start() live, retains debt, and clears on release", async t => {
  const root = await tempDir(t, "unblock-memory-c2-prune-wal-");
  const keepDir = join(root, "keep");
  const staleDir = join(root, "stale");
  await mkdir(keepDir);
  await mkdir(staleDir);
  const staleMarker = "c2prunewalstalemarker613";
  await writeFile(join(keepDir, "live.md"), "# Live\n\nThe obsidian beacon stays online.\n");
  await writeFile(join(staleDir, "retired.md"), `# Retired\n\n${staleMarker}\n`);
  const keepSource = resolveSource(keepDir, "**/*.md", "memory");
  const staleSource = resolveSource(staleDir, "**/*.md", "retired");
  const dbPath = join(root, "index.sqlite");

  // Pre-seed index with both `keepSource` and `staleSource`.
  const seed = await createStore({
    dbPath,
    config: {
      collections: {
        [keepSource.collection]: { path: keepSource.root, pattern: keepSource.pattern },
        [staleSource.collection]: { path: staleSource.root, pattern: staleSource.pattern },
      },
    },
  });
  await seed.update();
  await seed.close();

  // Pin WAL with a concurrent reader BEFORE starting the manager configured without `staleSource`.
  const peer = await createStore({ dbPath, config: { collections: {} } });
  const probe = await createStore({ dbPath, config: { collections: {} } });
  peer.internal.db.exec("BEGIN");
  peer.internal.db.prepare("SELECT COUNT(*) FROM documents").get();
  let readerHeld = true;
  const releaseReader = () => {
    if (!readerHeld) return;
    readerHeld = false;
    peer.internal.db.exec("COMMIT");
  };
  t.after(async () => { releaseReader(); await peer.close(); await probe.close(); });

  const warnings: string[] = [];
  const manager = new QmdMemoryManager({
    dbPath,
    workspaceDir: root,
    sources: [keepSource],
    embeddings: false,
    watchRetries: 0,
    watchRetryMs: 30,
    watchRetryMaxDelayMs: 60,
    onWarning: message => warnings.push(message),
  });
  t.after(() => manager.close());

  // start() MUST succeed even though open-time pruning's post-commit purge hits wal_checkpoint_busy.
  await manager.start();
  assert.equal(manager.status().dirty, true);
  const degraded = (manager.status().custom as { degraded?: { purgeError?: string } }).degraded;
  assert.match(degraded?.purgeError ?? "", /wal_checkpoint_busy/);
  assert.ok(readPurgeDebt(probe.internal.db), "durable purge debt must stay persisted while WAL is pinned");
  assert.equal(
    warnings.filter(w => w.includes("purge degraded")).length,
    1,
    `expected single transition warning for degraded purge, got: ${warnings.join(" | ")}`,
  );

  // FTS and memory_get remain immediately live while stale collection is already deleted from SQLite.
  const read = await manager.readFile({ relPath: `qmd://${keepSource.collection}/live.md` });
  assert.equal(read.status, "ok");
  assert.match(read.text, /obsidian beacon/);
  const hits = await manager.searchCandidates({ lex: "obsidian", vec: "obsidian" }, { corpora: ["memory"] });
  assert.equal(hits.length, 1);
  assert.deepEqual(await manager.searchCandidates({ lex: staleMarker, vec: staleMarker }, { corpora: ["memory"] }), []);

  // Release the pinned WAL reader: background reconcile certifies and clears debt, and emits recovery warning.
  releaseReader();
  await waitFor(() => !manager.status().dirty && readPurgeDebt(probe.internal.db) === undefined, "open-time prune purge recovery");
  assert.equal((manager.status().custom as { degraded?: unknown }).degraded, undefined);
  assert.equal(warnings.some(w => w.includes("purge recovered")), true, warnings.join("\n"));
  assert.equal(await markerIn(dbPath, staleMarker), false, "pruned plaintext erased once WAL unblocked");
});

test("C2 edge cases: stopReason=deadline stays non-degraded, AbortError never degrades, warning hygiene & backoff escalation work, watchError clears on recovery", async t => {
  const root = await realpath(await tempDir(t, "unblock-memory-c2-edge-"));
  const memoryFile = join(root, "MEMORY.md");
  await writeFile(memoryFile, "# Memory\n\nEdge case verification.\n");
  const source = resolveSource(root, "MEMORY.md", "memory");

  // 1. stopReason: "deadline" with errors === 0 does NOT throw or degrade; stays dirty and schedules reconcile.
  let deadlineCalls = 0;
  const deadlineWarnings: string[] = [];
  const deadlineManager = new QmdMemoryManager({
    dbPath: join(root, "deadline.sqlite"),
    workspaceDir: root,
    sources: [source],
    watchRetries: 0,
    watchRetryMs: 20,
    watchRetryMaxDelayMs: 40,
    onWarning: message => deadlineWarnings.push(message),
    storeFactory: async () => ({
      async update() { return { collections: 1, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 }; },
      async embed() {
        deadlineCalls += 1;
        if (deadlineCalls <= 2) {
          return emptyEmbed({ complete: false, stopReason: "deadline", docsProcessed: 1, docsEmbedded: 1, docsRemaining: 2, chunksEmbedded: 1, errors: 0 });
        }
        return emptyEmbed({ complete: true, stopReason: "done", docsProcessed: 2, docsEmbedded: 2, docsRemaining: 0, chunksEmbedded: 2, errors: 0 });
      },
      async getStatus() { return { totalDocuments: 3, needsEmbedding: deadlineCalls >= 3 ? 0 : 2, hasVectorIndex: true, collections: [] }; },
      async listCollections() { return []; },
      async vsearch() { return []; },
      async get(query: string) { return { error: "not_found" as const, query, similarFiles: [] }; },
      async close() {},
      async upsertDocument() { return { changed: false, hash: "", docid: "", generation: 0 }; },
      async retractDocument() { return { deactivated: false, generation: 0 }; },
      async syncProjectedCollection() { return { upserted: 0, unchanged: 0, retracted: 0, embedded: 0, generation: 0 }; },
      async getCollectionGeneration() { return 0; },
    }),
  });
  t.after(() => deadlineManager.close());
  await deadlineManager.start();
  assert.equal((deadlineManager.status().custom as { degraded?: unknown }).degraded, undefined, "deadline partial progress is not a degraded error");
  assert.equal(deadlineManager.status().dirty, true, "remains dirty while docs remain");
  await waitFor(() => deadlineCalls >= 3 && !deadlineManager.status().dirty, "deadline partial embed finishes on reconcile");
  assert.equal(
    deadlineWarnings.filter(w => w.includes("reached deadline")).length,
    1,
    `deadline notice should emit once without spamming: ${deadlineWarnings.join(" | ")}`,
  );

  // 2. AbortError during embed is rethrown cleanly without recording degraded error or warning.
  const abortWarnings: string[] = [];
  const abortManager = new QmdMemoryManager({
    dbPath: join(root, "abort.sqlite"),
    workspaceDir: root,
    sources: [source],
    onWarning: message => abortWarnings.push(message),
    storeFactory: async () => ({
      async update() { return { collections: 1, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 }; },
      async embed() { throw new DOMException("Aborted", "AbortError"); },
      async getStatus() { return { totalDocuments: 1, needsEmbedding: 1, hasVectorIndex: false, collections: [] }; },
      async listCollections() { return []; },
      async vsearch() { return []; },
      async get(query: string) { return { error: "not_found" as const, query, similarFiles: [] }; },
      async close() {},
      async upsertDocument() { return { changed: false, hash: "", docid: "", generation: 0 }; },
      async retractDocument() { return { deactivated: false, generation: 0 }; },
      async syncProjectedCollection() { return { upserted: 0, unchanged: 0, retracted: 0, embedded: 0, generation: 0 }; },
      async getCollectionGeneration() { return 0; },
    }),
  });
  t.after(() => abortManager.close());
  await assert.rejects(abortManager.start(), { name: "AbortError" });
  assert.equal((abortManager.status().custom as { degraded?: unknown }).degraded, undefined, "AbortError must never set degraded state");
  assert.deepEqual(abortWarnings, [], "AbortError must never emit degraded warnings");

  // 3. Backoff escalation + warning transition hygiene on identical consecutive failures + onDegraded search dedupe.
  let embedFails = 0;
  const failTimestamps: number[] = [];
  const hygieneWarnings: string[] = [];
  const hygieneManager = new QmdMemoryManager({
    dbPath: join(root, "hygiene.sqlite"),
    workspaceDir: root,
    sources: [source],
    watchRetries: 0,
    watchRetryMs: 20,
    watchRetryMaxDelayMs: 40,
    watchRetryEscalatedMaxDelayMs: 200,
    watchRetryEscalationThreshold: 3,
    onWarning: message => hygieneWarnings.push(message),
    storeFactory: async () => ({
      async update() { return { collections: 1, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 }; },
      async embed() {
        embedFails += 1;
        failTimestamps.push(performance.now());
        if (embedFails <= 5) throw new Error("missing sqlite-vec extension");
        return emptyEmbed({ docsProcessed: 1, docsEmbedded: 1, chunksEmbedded: 1 });
      },
      async getStatus() { return { totalDocuments: 1, needsEmbedding: embedFails > 5 ? 0 : 1, hasVectorIndex: embedFails > 5, collections: [] }; },
      async listCollections() { return []; },
      async vsearch(_q, opts) {
        if (embedFails <= 5) {
          opts?.onDegraded?.({ lane: "vec", error: new EmbedError("backend_unavailable", "query embed offline") });
        }
        return [];
      },
      async get(query: string) { return { error: "not_found" as const, query, similarFiles: [] }; },
      async close() {},
      async upsertDocument() { return { changed: false, hash: "", docid: "", generation: 0 }; },
      async retractDocument() { return { deactivated: false, generation: 0 }; },
      async syncProjectedCollection() { return { upserted: 0, unchanged: 0, retracted: 0, embedded: 0, generation: 0 }; },
      async getCollectionGeneration() { return 0; },
    }),
  });
  t.after(() => hygieneManager.close());
  await hygieneManager.start();
  // Multiple degraded searches with the identical error emit only ONE warning.
  await hygieneManager.search("first");
  await hygieneManager.search("second");
  await hygieneManager.search("third");
  assert.equal(hygieneWarnings.filter(w => w.includes("vec retrieval degraded")).length, 1);

  await waitFor(() => embedFails >= 6 && !hygieneManager.status().dirty, "escalated backoff recovery");
  // Warning emitted once for identical embed failures + once on recovery.
  assert.equal(hygieneWarnings.filter(w => w.includes("embedding degraded")).length, 1);
  assert.equal(hygieneWarnings.filter(w => w.includes("embedding recovered")).length, 1);
  // Interval after failure 4 (when escalated ceiling of 200ms applies: 20*2^3=160ms) is significantly wider than 40ms base ceiling.
  const preEscalationGap = failTimestamps[2]! - failTimestamps[1]!;
  const escalatedGap = failTimestamps[4]! - failTimestamps[3]!;
  assert.ok(escalatedGap > preEscalationGap && escalatedGap >= 100,
    `expected escalated delay >= 100ms > pre-escalation ${Math.round(preEscalationGap)}ms, got ${Math.round(escalatedGap)}ms`);
  // Successful search after recovery emits vec recovery warning once.
  await hygieneManager.search("recovered");
  assert.equal(hygieneWarnings.filter(w => w.includes("vec retrieval recovered")).length, 1);

  // 4. watchError clears when NativeMarkdownWatcher recovers.
  type WatchListener = (event: string, filename: string | null) => void;
  class FakeDirWatch extends EventEmitter {
    constructor(readonly listener: WatchListener) { super(); }
    close() {}
  }
  let watchFailOnce = true;
  t.mock.method(fs, "watch", ((_path: string, _opts: unknown, listener: WatchListener) => {
    if (watchFailOnce) {
      watchFailOnce = false;
      throw Object.assign(new Error("transient EMFILE"), { code: "EMFILE" });
    }
    return new FakeDirWatch(listener);
  }) as unknown as typeof fs.watch);
  t.mock.method(markdownWatcher, "watch", (paths: readonly string[], workspace?: string) =>
    new NativeMarkdownWatcher(paths, workspace, { retryMs: 25, maxRetryDelayMs: 50 }));

  const watchMgr = new QmdMemoryManager({
    dbPath: join(root, "watch-recover.sqlite"),
    workspaceDir: root,
    sources: [source],
    embeddings: false,
    storeFactory: async () => ({
      async update() { return { collections: 1, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 }; },
      async embed() { return emptyEmbed(); },
      async getStatus() { return { totalDocuments: 1, needsEmbedding: 0, hasVectorIndex: false, collections: [] }; },
      async listCollections() { return []; },
      async vsearch() { return []; },
      async get(query: string) { return { error: "not_found" as const, query, similarFiles: [] }; },
      async close() {},
      async upsertDocument() { return { changed: false, hash: "", docid: "", generation: 0 }; },
      async retractDocument() { return { deactivated: false, generation: 0 }; },
      async syncProjectedCollection() { return { upserted: 0, unchanged: 0, retracted: 0, embedded: 0, generation: 0 }; },
      async getCollectionGeneration() { return 0; },
    }),
  });
  t.after(() => watchMgr.close());
  await watchMgr.start();
  assert.match(String((watchMgr.status().custom as { watchError?: string }).watchError ?? ""), /transient EMFILE/);
  await waitFor(() => (watchMgr.status().custom as { watchError?: string }).watchError === undefined, "watchError clears on recovery");

  // 5. QmdMemoryRuntime routes manager warnings to onWarning instead of raw console.warn.
  const runtimeRoot = join(root, "runtime-warn");
  await mkdir(runtimeRoot);
  const missingDir = join(runtimeRoot, "vanishing");
  await mkdir(missingDir);
  await writeFile(join(missingDir, "doc.md"), "# Doc\n\nhello\n");
  const runtimeWarnings: string[] = [];
  const runtime = new QmdMemoryRuntime(
    [{ name: "memory", kind: "files", paths: ["vanishing/**/*.md"] }],
    {
      stateRoot: join(root, "runtime-state"),
      embeddings: false,
      onWarning: message => runtimeWarnings.push(message),
    },
  );
  t.after(() => runtime.close());
  const { manager: rtManager } = await runtime.getMemorySearchManager({
    cfg: { agents: { defaults: { workspace: runtimeRoot } } },
    agentId: "main",
  });
  assert.ok(rtManager);
  await rename(missingDir, join(runtimeRoot, "gone"));
  await rtManager.sync();
  assert.equal(runtimeWarnings.some(w => w.includes("root_missing")), true, runtimeWarnings.join("\n"));
});

test("P1.3c: real QMD v3.5.1 createStore + embed + retract + purgeWithDebt leaves completed:true and 0 rows across all 5 v2 ledger/input tables", async t => {
  const root = await tempDir(t, "unblock-memory-p13c-real-qmd-v351-");
  const dbPath = join(root, "real-v351.sqlite");
  const marker = "realqmd351retractedsecret908";
  const store = await createStore({
    dbPath,
    config: { collections: { projected: { projected: true } } },
  });
  t.after(() => store.close());
  const { db } = store.internal;
  db.exec("PRAGMA secure_delete = ON");

  // Lightweight deterministic embedder stub so real QMD v3.5.1 `store.embed()` populates all 5 v2 ledger/input tables.
  const llm = store.internal.llm!;
  const stubEmbed = async () => ({ embedding: [1, 0, 0, 0], model: llm.embedModelName });
  const stubEmbedBatch = async (texts: readonly string[]) => texts.map(() => ({ embedding: [1, 0, 0, 0], model: llm.embedModelName }));
  t.mock.method(llm, "tokenize", async (text: string) => Array.from(text, (_, i) => i + 1));
  t.mock.method(llm, "detokenize", async (tokens: readonly number[]) => "x".repeat(tokens.length));
  t.mock.method(llm, "embed", stubEmbed);
  t.mock.method(llm, "embedBatch", stubEmbedBatch);
  t.mock.method(llm, "embedStrict", stubEmbed);

  await store.upsertDocument("projected", "retracted.md", `# Secret\n\n${marker}\n`);
  const embedResult = await store.embed();
  assert.equal(embedResult.complete, true);
  assert.equal(embedResult.docsEmbedded, 1);

  const v2Tables = [
    "doc_manifests",
    "manifest_chunks",
    "chunk_vectors",
    "document_embedding_inputs",
    "embedding_inputs",
  ] as const;
  const rowCount = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number | bigint }).n);
  for (const table of v2Tables) {
    assert.ok(rowCount(table) >= 1, `expected real QMD v3.5.1 embed() to populate ${table}`);
  }

  // Retract the document so it becomes inactive and all 5 v2 ledger/input tables hold orphaned rows.
  const retracted = await store.retractDocument("projected", "retracted.md");
  assert.equal(retracted.deactivated, true);
  assert.equal(hasPendingPurgeRows(db), true);

  // Run real `purgeWithDebt` (which certifies `completed: true` via the real purge worker + QMD GC + `hasOrphanVectors`).
  const cleaned = await purgeWithDebt(store, "removed", 1, true);
  assert.ok(cleaned > 0, "purgeWithDebt must clean retracted document and v2 ledger/input rows");
  assert.equal(readPurgeDebt(db), undefined, "purge debt cleared only after completed: true certification");
  assert.equal(hasPendingPurgeRows(db), false, "hasOrphanVectors and pending-purge probe report 0 leftovers");
  for (const table of v2Tables) {
    assert.equal(rowCount(table), 0, `expected 0 rows remaining in ${table} after real QMD v3.5.1 purge`);
  }
  assert.deepEqual(await purgeQmdStore(store, "removed"), { cleaned: 0, completed: true });
  assert.equal(await markerIn(dbPath, marker), false, "retracted plaintext erased from index and WAL");
});
