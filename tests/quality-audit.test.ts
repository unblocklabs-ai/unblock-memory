import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createStore } from "@unblocklabs/qmd";
import { resolveConfig } from "../src/config.js";
import { CurationStore } from "../src/curation.js";
import { auditQualityPage, qualityStructure } from "../src/quality-audit.js";
import { resolveSource } from "../src/sources.js";
import { DEFAULTS } from "../src/defaults.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "unblock-quality-"));
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const curation = new CurationStore(join(root, "curation.sqlite"));
  const source = resolveSource(root, "memory/**/*.md", "memory");
  mkdirSync(source.root, { recursive: true });
  const db = store.internal.db;
  let count = 0;
  const insert = (text: string, collection = source.collection, path?: string) => {
    const hash = `hash-${++count}`;
    if (!path?.includes("..")) writeFileSync(join(source.root, path ?? `${hash}.md`), text);
    db.prepare("INSERT INTO content(hash, doc, created_at) VALUES (?, ?, 'now')").run(hash, text);
    db.prepare(`INSERT INTO documents(collection, path, title, hash, created_at, modified_at, active)
      VALUES (?, ?, 'Memory', ?, 'now', 'now', 1)`).run(collection, path ?? `${hash}.md`, hash);
    db.prepare(`INSERT INTO content_vectors(hash, seq, pos, chunk_len, model, embedded_at)
      VALUES (?, 0, 0, ?, 'model', 'now')`).run(hash, text.length);
    return hash;
  };
  return { db, curation, source, insert,
    params: { db, curation, sources: [source], apiKey: "fake", timeoutMs: 1000,
      minNoise: 0.9, signal: new AbortController().signal, isActive: () => true },
    close: async () => { curation.close(); await store.close(); await rm(root, { recursive: true, force: true }); },
  };
}

type QualityRequest = { state: [{ chunks: { text: string }[] }] };
function qualityResponse(request: QualityRequest, noise: number, evidence: number) {
  return Response.json({ answers: Object.fromEntries(request.state[0].chunks.flatMap((_, index) => [
    [`noise_${index}`, { type: "noul", noul: noise }],
    [`evidence_${index}`, { type: "noul", noul: evidence }],
  ])) });
}

test("quality audit requires explicit known corpus approval", () => {
  assert.deepEqual(resolveConfig({}).qualityAudit, { enabled: false, corpora: [], minNoise: 0.8 });
  assert.deepEqual(resolveConfig({ qualityAudit: { enabled: true, corpora: ["memory", "memory"] } }).qualityAudit.corpora, ["memory"]);
  for (const qualityAudit of [true, [], { enabled: true }, { corpora: ["unknown"] },
    { corpora: ["skills"] }, { corpora: "memory" }, { enabled: "yes" }, { minNoise: NaN },
    { minNoise: -0.1 }, { minNoise: 1.1 }, { extra: true }]) {
    assert.throws(() => resolveConfig({ qualityAudit }), /qualityAudit/);
  }
});

test("structure checks distinguish message envelopes from useful JSON without judging value", () => {
  assert.equal(qualityStructure("  "), "empty");
  assert.equal(qualityStructure('{"role":"user","content":"important"}'), "serialized_message");
  assert.equal(qualityStructure(JSON.stringify('{"role":"user","content":"important"}')), "encoded_message");
  assert.equal(qualityStructure(JSON.stringify('{"retryCount":3}')), "plain_or_structured");
  assert.equal(qualityStructure('{"retryCount":3}'), "plain_or_structured");
  assert.equal(qualityStructure("{broken"), "plain_or_structured");
});

test("double-encoded messages are encoding indicators even when the content is useful", async t => {
  const f = await fixture(); t.after(f.close);
  f.insert(JSON.stringify(JSON.stringify({ role: "user", content: "Deploy only with approval" })));
  f.insert(JSON.stringify({ role: "user", content: "Deploy only with approval" }));
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof fetch>) =>
    qualityResponse(JSON.parse(String(init?.body)), 0.1, 0.95));
  const result = await auditQualityPage(f.params);
  assert.equal(result.flagged, 1);
  assert.equal(result.groups[0].reason, "possible_double_encoded_message");
  const detail = JSON.parse(result.groups[0].examples[0].detail!);
  assert.equal(detail.indicator, "deterministic_encoding");
  assert.equal(detail.evidence, 0.95);
});

test("bounded pages cache judgments, respect scope and preserve dismissed versions", async t => {
  const f = await fixture(); t.after(f.close);
  f.insert("wrapper with evidence");
  f.insert("wrapper with evidence");
  f.insert("legitimate JSON configuration");
  f.insert("private source", "private");
  f.insert("outside pattern", f.source.collection, "../outside.md");
  let evaluated = 0;
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof fetch>) => {
    const request = JSON.parse(String(init?.body));
    const [state] = request.state;
    assert.equal(JSON.stringify(request).includes("private source"), false);
    assert.equal(JSON.stringify(request).includes("outside pattern"), false);
    assert.equal(state.chunks.length, 1);
    evaluated += state.chunks.length;
    return Response.json({ answers: Object.fromEntries(state.chunks.flatMap((chunk: { text: string }, i: number) => [
      [`noise_${i}`, { type: "noul", noul: chunk.text.includes("wrapper") ? 0.97 : 0.1 }],
      [`evidence_${i}`, { type: "noul", noul: 0.98 }],
    ])) });
  });
  const first = await auditQualityPage({ ...f.params, limit: 2 });
  assert.equal(first.done, false);
  assert.equal(first.flagged, 2);
  assert.equal(first.groups[0].pending, 2);
  assert.equal(evaluated, 1); // identical content evaluated once, occurrences remain separate
  const task = first.groups[0].examples[0];
  assert.equal(JSON.parse(task.detail!).evidence, 0.98);
  f.curation.updateTask({ id: task.id, status: "irrelevant" });
  const second = await auditQualityPage({ ...f.params, after: first.next });
  assert.equal(second.done, true);
  assert.equal(second.flagged, 0);
  assert.equal(second.skippedStale, 1);
  const rescan = await auditQualityPage(f.params);
  assert.equal(evaluated, 2);
  assert.equal(rescan.cached, 3);
  assert.equal(rescan.groups[0].pending, 1);
  assert.equal(f.curation.listTasks({ status: "irrelevant" })[0].id, task.id);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM documents WHERE active = 1").get<{ n: number }>()!.n, 5);
});

test("multi-chunk pages preserve UTF-16 slices without repeatedly materializing document bodies", async t => {
  const f = await fixture(); t.after(f.close);
  const chunks = Array.from({ length: 25 }, (_, index) => `🚀 ${index} ${"x".repeat(1000)}\n`);
  const body = chunks.join("");
  const hash = f.insert(body);
  f.db.prepare("DELETE FROM content_vectors WHERE hash = ?").run(hash);
  const insert = f.db.prepare("INSERT INTO content_vectors(hash, seq, pos, chunk_len, model, embedded_at) VALUES (?, ?, ?, ?, 'model', 'now')");
  let pos = 0;
  chunks.forEach((text, seq) => { insert.run(hash, seq, pos, text.length); pos += text.length; });
  const requested: string[] = [];
  const packSizes: number[] = [];
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof fetch>) => {
    const request: QualityRequest = JSON.parse(String(init?.body));
    requested.push(...request.state[0].chunks.map(chunk => chunk.text));
    packSizes.push(request.state[0].chunks.length);
    return qualityResponse(request, 0.1, 0.95);
  });
  let materializedChars = 0;
  const countBody = (row: unknown) => {
    if (row && typeof row === "object" && "doc" in row && typeof row.doc === "string") {
      materializedChars += row.doc.length;
    }
  };
  const prepare = f.db.prepare.bind(f.db);
  t.mock.method(f.db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    return {
      run: statement.run.bind(statement),
      iterate: statement.iterate.bind(statement),
      get<T>(...params: Parameters<typeof statement.get>) {
        const row = statement.get<T>(...params); countBody(row); return row;
      },
      all<T>(...params: Parameters<typeof statement.all>) {
        const rows = statement.all<T>(...params); rows.forEach(countBody); return rows;
      },
    };
  });
  const first = await auditQualityPage({ ...f.params, limit: 20 });
  assert.equal(first.scanned, 20);
  assert.equal(first.done, false);
  assert.deepEqual(requested, chunks.slice(0, 20));
  assert.deepEqual(packSizes, [6, 6, 6, 2], "20 chunks use four count-bounded fetches");
  assert.ok(materializedChars <= 2 * body.length, `materialized ${materializedChars} characters for one document`);
  const second = await auditQualityPage({ ...f.params, after: first.next, limit: 20 });
  assert.equal(second.done, true);
  assert.deepEqual(requested, chunks);
  const unlimited = await auditQualityPage({ ...f.params, limit: 0 });
  assert.equal(unlimited.done, true);
  assert.equal(unlimited.scanned, 25);
  assert.equal(unlimited.cached, 25);
  assert.deepEqual(packSizes, [6, 6, 6, 2, 5]);
});

test("failure, cancellation and changed index content cannot produce stale findings", async t => {
  const f = await fixture(); t.after(f.close);
  const hash = f.insert("suspected noise");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("secret provider text", { status: 529 }));
  const failed = await auditQualityPage(f.params);
  assert.equal(failed.status, "partial");
  assert.equal(failed.next, undefined);
  assert.equal(f.curation.listTasks().length, 0);
  assert.equal(JSON.stringify(failed).includes("secret provider text"), false);
  fetch.mock.mockImplementation(async () => {
    f.db.prepare("UPDATE documents SET active = 0 WHERE hash = ?").run(hash);
    return Response.json({ answers: { noise_0: { type: "noul", noul: 1 }, evidence_0: { type: "noul", noul: 0 } } });
  });
  assert.equal((await auditQualityPage(f.params)).skippedStale, 1);
  assert.equal(f.curation.listTasks().length, 0);
  f.db.prepare("UPDATE documents SET active = 1 WHERE hash = ?").run(hash);
  const controller = new AbortController();
  fetch.mock.mockImplementation(async () => {
    controller.abort();
    return Response.json({ answers: { noise_0: { type: "noul", noul: 1 }, evidence_0: { type: "noul", noul: 0 } } });
  });
  assert.equal((await auditQualityPage({ ...f.params, signal: controller.signal })).status, "partial");
  assert.equal(f.curation.listTasks().length, 0);
});

test("oversized chunks are reported, never silently truncated; empty content needs no API call", async t => {
  const f = await fixture(); t.after(f.close);
  f.insert("x".repeat(6001));
  f.insert(`escaped ${"\u0001".repeat(3100)}`);
  f.insert("   ");
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected"); });
  const result = await auditQualityPage(f.params);
  assert.equal(result.done, true);
  assert.equal(result.skippedOversized, 2);
  assert.equal(result.flagged, 1);
  assert.equal(result.groups[0].reason, "empty_content");
  assert.equal(fetch.mock.callCount(), 0);
});

test("byte-bounded packs preserve later cache writes when the cursor stops at a failed pack", async t => {
  const f = await fixture(); t.after(f.close);
  for (let i = 0; i < 7; i++) f.insert(`noise ${i} ${"🚀".repeat(1700)}`);
  const packs: string[][] = [];
  let fail = true;
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
    const request: QualityRequest = JSON.parse(String(init?.body));
    assert.ok(Buffer.byteLength(JSON.stringify(request.state)) <= DEFAULTS.quality.judgeBatchMaxStateBytes);
    const captions = request.state[0].chunks.map(chunk => chunk.text.slice(0, 7));
    packs.push(captions);
    if (fail && captions[0] === "noise 2") return new Response("failure", { status: 529 });
    return qualityResponse(request, 0.98, 0.05);
  });
  const first = await auditQualityPage(f.params);
  assert.equal(first.status, "partial");
  assert.equal(first.scanned, 3);
  assert.equal(first.judged, 5);
  assert.equal(first.next?.documentId, 2);
  assert.equal(f.curation.listTasks({ limit: 10 }).length, 2);
  assert.deepEqual(packs, [["noise 0", "noise 1"], ["noise 2", "noise 3"], ["noise 4", "noise 5"], ["noise 6"]]);
  fail = false;
  const resumed = await auditQualityPage({ ...f.params, after: first.next });
  assert.equal(resumed.done, true);
  assert.equal(resumed.cached, 3);
  assert.deepEqual(packs.slice(4), [["noise 2", "noise 3"]]);
  assert.equal(f.curation.listTasks({ limit: 10 }).length, 7);
  const task = f.curation.listTasks({ limit: 10 }).find(item => item.path === "hash-1.md")!;
  f.curation.updateTask({ id: task.id, status: "irrelevant" });
  f.db.prepare("UPDATE documents SET active = 0 WHERE hash = 'hash-1'").run();
  f.insert("changed noise", f.source.collection, "changed.md");
  await auditQualityPage(f.params);
  assert.deepEqual(packs.slice(5), [["changed"]]);
  assert.equal(f.curation.listTasks({ limit: 10 }).length, 7);
});

test("an inbox write failure never advances past unfinished work", async t => {
  const f = await fixture(); t.after(f.close);
  f.insert("noise one"); f.insert("noise two");
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof fetch>) =>
    qualityResponse(JSON.parse(String(init?.body)), 1, 0));
  const original = f.curation.addTask.bind(f.curation);
  let calls = 0;
  t.mock.method(f.curation, "addTask", (candidate: Parameters<CurationStore["addTask"]>[0]) => {
    if (++calls === 2) throw new Error("inbox unavailable");
    return original(candidate);
  });
  const first = await auditQualityPage(f.params);
  assert.equal(first.status, "partial");
  assert.equal(first.next?.documentId, 1);
  const resumed = await auditQualityPage({ ...f.params, after: first.next });
  assert.equal(resumed.done, true);
  assert.equal(f.curation.listTasks().length, 2);
});
