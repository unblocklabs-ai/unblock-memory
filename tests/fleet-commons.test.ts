import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { createStore, type QMDStore } from "@unblocklabs/qmd";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { purgeCapable } from "./helpers/purge-capable.js";
import {
  FleetCommonsReader, feedOrigin, fleetCitationsActive, fleetCommonsDocument, fleetCommonsHit, fleetCommonsPath, fleetCommonsUri,
  getFleetCommonsEntry, readFleetCommonsEntries,
  resolveFleetCommonsConfig, summarizeFleetCommons, syncFleetCommons, validateFleetCommonsEntry,
  type FleetCommonsEntry,
} from "../src/fleet-commons.js";

const entry: FleetCommonsEntry = {
  id: "task-run", revision: 1, category: "tool_pitfall", severity: "warn",
  title: "Retry after deployment", body: "Retry transient failures with backoff.\nHonor the retry header.",
  tags: ["deployment"], updatedAt: 1_800_000_000_000,
};
const workaround: FleetCommonsEntry = {
  ...entry, id: "poll-after-create", category: "api_workaround", title: "Poll for readiness",
  body: "Poll the /users/{id}/status API route until it returns success.",
};
const outage: FleetCommonsEntry = {
  ...entry, id: "queue-outage", category: "platform_outage", severity: "critical", title: "Queue outage",
  body: "On 2026-11-27, requests returned status 503. Pause retries while the queue recovers.",
};
const endpoint = "https://fleet.example.test/commons";
const fixture = () => mkdtempDisposable(join(tmpdir(), "fleet-commons-test-"));
const projectionResult = { upserted: 0, unchanged: 0, retracted: 0, embedded: 0, generation: 0 };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("accepts clean operational entries in all supported categories", () => {
  for (const candidate of [entry, workaround, outage, { ...entry, category: "procedure", expiresAt: null }]) {
    assert.deepEqual(validateFleetCommonsEntry(candidate), { ok: true, entry: candidate });
  }
});

test("rejects client identifiers, contact information, credentials, and paths across all text fields", () => {
  const options = { forbiddenTerms: ["example tenant"] };
  for (const [candidate, reason] of [
    [{ body: "xoxb-fake-sample" }, /credential/],
    [{ title: "sk-fakeProviderKey0123456789" }, /credential/],
    [{ source: "ghp_fakeSample" }, /credential/],
    [{ body: "AKIAIOSFODNN7EXAMPLE" }, /credential/],
    [{ body: "Authorization: Bearer abc123def456ghi789" }, /credential/],
    [{ body: "export token=ghx9Q2mZ81" }, /credential/],
    [{ body: "password: 'correcthorsebattery'" }, /credential/],
    [{ body: "Call +1-555-123-4567" }, /phone number/],
    [{ body: "Call 555-123-4567" }, /phone number/],
    [{ body: "-----BEGIN OPENSSH PRIVATE KEY-----" }, /credential/],
    [{ tags: ["hello@example.test"] }, /email address/],
    [{ body: "Call +1 (202) 555-0123" }, /phone number/],
    [{ title: "C0AK9PLCPQF" }, /Slack ID/],
    [{ source: "slack://user?team=public&id=U0AAV2LB402" }, /Slack ID/],
    [{ id: "b0aav2lb402" }, /Slack ID/],
    [{ body: "See /Users/fictional/workspace" }, /local filesystem path/],
    [{ body: "See /home/fictional/workspace" }, /local filesystem path/],
    [{ body: "See C:\\Users\\fictional\\workspace" }, /local filesystem path/],
    [{ body: "See %2FUsers%2Ffictional%2Fworkspace" }, /local filesystem path/],
    [{ title: "EXAMPLE TENANT procedure" }, /forbidden term/],
    [{ id: "example_tenant-procedure" }, /forbidden term/],
    [{ body: "Client name: Example" }, /personal identifier/],
  ] as const) {
    const result = validateFleetCommonsEntry({ ...entry, ...candidate }, options);
    assert.equal(result.ok, false, reason.source);
    if (!result.ok) assert.match(result.reasons.join(" "), reason);
  }
});

test("rejects malformed entry schema and path traversal slugs", () => {
  for (const [candidate, reason] of [
    [{ id: "../escape" }, /id/], [{ id: ".." }, /id/], [{ id: "escape\n" }, /id/],
    [{ revision: 0 }, /revision/], [{ revision: 1.5 }, /revision/], [{ category: "client_note" }, /category/],
    [{ severity: "urgent" }, /severity/], [{ title: " " }, /title/], [{ title: "Retry\nnow" }, /title/],
    [{ title: "Retry\rnow" }, /title/], [{ body: "" }, /body/],
    [{ tags: [3] }, /tags/], [{ updatedAt: Infinity }, /updatedAt/], [{ expiresAt: "tomorrow" }, /expiresAt/],
    [{ source: {} }, /source/], [{ privateMetadata: "ignored?" }, /unknown/],
  ] as const) {
    const result = validateFleetCommonsEntry({ ...entry, ...candidate });
    assert.equal(result.ok, false, reason.source);
    if (!result.ok) assert.match(result.reasons.join(" "), reason);
  }
});

test("config defaults off and validates source, policy, and scheduling fields", () => {
  assert.deepEqual(resolveFleetCommonsConfig(undefined), {
    enabled: false, syncIntervalMinutes: 15, timeoutMs: 10_000, maxEntries: 0, maxFeedBytes: 5 * 1024 * 1024, allowExpired: false,
  });
  assert.deepEqual(resolveFleetCommonsConfig({ enabled: true, endpoint, allowExpired: true, maxEntries: 100_000,
    syncIntervalMinutes: 2, timeoutMs: 120_000, maxFeedBytes: 0, maxTitleChars: 1024, maxBodyChars: 0 }), {
    enabled: true, endpoint, allowExpired: true, maxEntries: 100_000, syncIntervalMinutes: 2, timeoutMs: 120_000, maxFeedBytes: 0,
    maxTitleChars: 1024, maxBodyChars: 0,
  });
  // `@` may appear in the path; only the authority is credential-free.
  assert.equal(resolveFleetCommonsConfig({ endpoint: "https://fleet.example.test/@team/commons" }).endpoint,
    "https://fleet.example.test/@team/commons");
  assert.equal(resolveFleetCommonsConfig({ enabled: true, feedPath: join(tmpdir(), "feed.json") }).enabled, true);
  for (const [candidate, reason] of [
    [{ enabled: true }, /requires endpoint or feedPath/], [{ enabled: "true" }, /enabled/],
    [{ endpoint: "file:///feed.json" }, /endpoint/], [{ feedPath: "feed.json" }, /feedPath/],
    [{ maxEntries: -1 }, /maxEntries/], [{ timeoutMs: -1 }, /timeoutMs/],
    [{ maxFeedBytes: -1 }, /maxFeedBytes/], [{ maxFeedBytes: 1.5 }, /maxFeedBytes/],
    [{ endpoint: "https://user@fleet.example.test/commons" }, /endpoint/], [{ endpoint: "https://fleet.example.test/a b" }, /endpoint/],
    [{ syncIntervalMinutes: Infinity }, /syncIntervalMinutes/], [{ allowExpired: "true" }, /allowExpired/],
    [{ unexpected: true }, /Unknown/],
  ] as const) assert.throws(() => resolveFleetCommonsConfig(candidate), reason);
});

test("the host schema and runtime require credential-free HTTPS or literal loopback HTTP", async () => {
  const { validateJsonSchemaValue } = await import(import.meta.resolve("openclaw/plugin-sdk/json-schema-runtime")) as {
    validateJsonSchemaValue: (options: { schema: Record<string, unknown>; cacheKey: string; value: unknown }) => { ok: boolean };
  };
  const validate = (value: unknown) => validateJsonSchemaValue({
    schema: manifest.configSchema, cacheKey: "fleet-commons-test", value,
  }).ok;
  for (const endpoint of ["https://fleet.test/@team/feed", "HTTP://LOCALHOST:12/feed", "http://127.0.0.1:8787/", "http://[::1]/feed"]) {
    assert.equal(validate({ fleetCommons: { endpoint } }), true, endpoint);
    assert.equal(resolveFleetCommonsConfig({ endpoint }).endpoint, endpoint);
  }
  for (const endpoint of ["http://fleet.test/", "http://localhost.fleet.test/", "http://127.0.0.2/", "http://127.1/",
    "http://localhost@fleet.test/", "https://@fleet.test/"]) {
    assert.equal(validate({ fleetCommons: { endpoint } }), false, endpoint);
    assert.throws(() => resolveFleetCommonsConfig({ endpoint }), /loopback HTTP/u, endpoint);
  }
  assert.equal(validate({ fleetCommons: { maxEntries: Number.MAX_SAFE_INTEGER } }), true);
  assert.equal(validate({ fleetCommons: { maxEntries: Number.MAX_SAFE_INTEGER + 1 } }), false);
  assert.throws(() => resolveFleetCommonsConfig({ maxEntries: Number.MAX_SAFE_INTEGER + 1 }), /maxEntries/u);
  assert.equal(validate({ memoryWhisperer: { corpora: ["fleet", "fleet"] } }), false);
});

test("lookups do not initialize a missing or unrelated memory database", async () => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite");
  function lookups() {
    assert.deepEqual(readFleetCommonsEntries(storePath), []);
    assert.equal(getFleetCommonsEntry(storePath, entry.id), undefined);
    assert.deepEqual(summarizeFleetCommons(storePath), { count: 0 });
  }
  lookups();
  assert.equal(existsSync(storePath), false);
  using db = new DatabaseSync(storePath);
  db.exec("CREATE TABLE unrelated (value TEXT)");
  lookups();
  assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_schema").get()?.count, 1);
});

test("HTTP sync uses bearer credentials and ETag, and prunes expired entries on 304", async t => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), apiKeyFile = join(dir.path, "token");
  await writeFile(apiKeyFile, "fixture-secret\n");
  const config = resolveFleetCommonsConfig({ enabled: true, endpoint, apiKeyFile });
  const clock = t.mock.method(Date, "now", () => 100);
  const permanent = { ...entry, source: "Operator runbook" };
  const temporary = { ...outage, expiresAt: 200 };
  const fetchImpl = t.mock.fn<typeof fetch>(async (url, init) => {
    assert.equal(url, endpoint);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer fixture-secret");
    if (headers.has("if-none-match")) {
      assert.equal(headers.get("if-none-match"), '"commons-v1"');
      return new Response(null, { status: 304 });
    }
    return Response.json({ entries: [{ ...permanent, expiresAt: null }, temporary, { ...entry, id: "fixture-secret" }] },
      { headers: { ETag: '"commons-v1"' } });
  });
  const store = await purgeCapable({ syncProjectedCollection: t.mock.fn<QMDStore["syncProjectedCollection"]>(async () => projectionResult) });
  const options = { storePath, store, config, fetchImpl };
  assert.deepEqual(await syncFleetCommons(options), {
    status: "synced", changed: true, count: 2, rejected: [{ id: "#3", reasons: ["id: forbidden term"] }],
  });
  assert.deepEqual(await syncFleetCommons(options), { status: "not_modified", changed: false, count: 2, rejected: [] });
  clock.mock.mockImplementation(() => 200);
  assert.deepEqual(await syncFleetCommons(options), { status: "not_modified", changed: true, count: 1, rejected: [] });
  assert.equal(fetchImpl.mock.callCount(), 3);
  assert.equal(store.syncProjectedCollection.mock.callCount(), 2);
  assert.deepEqual(readFleetCommonsEntries(storePath), [permanent]);
  assert.equal(summarizeFleetCommons(storePath).lastSyncAt, 200);
});

test("local feed projects only clean entries into QMD, skips unchanged sets, and retracts stale revisions", async t => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json");
  const qmd = await createStore({ dbPath: join(dir.path, "index.sqlite"), config: { collections: { "unblock-fleet": { projected: true } } } });
  try {
    // Use the real projected collection without downloading an embedding model.
    const store = { internal: qmd.internal, syncProjectedCollection: t.mock.fn<QMDStore["syncProjectedCollection"]>((name, docs, options) =>
      qmd.syncProjectedCollection(name, docs, { ...options, embed: false })) };
    const config = resolveFleetCommonsConfig({ enabled: true, endpoint, feedPath });
    const fetchImpl: typeof fetch = async () => assert.fail("offline feed should not fetch");
    const options = { storePath, store, config, fetchImpl, embed: false };
    const unsafe = { ...entry, id: "c0ak9plcpqf", body: "Email hello@example.test" };
    await writeFile(feedPath, JSON.stringify([entry, unsafe, workaround, { ...outage, body: unsafe.body }]));
    const first = await syncFleetCommons(options);
    assert.deepEqual(first, { status: "synced", changed: true, count: 2, rejected: [
      { id: "#2", reasons: ["id: Slack ID", "body: email address"] }, { id: "queue-outage", reasons: ["body: email address"] },
    ] });
    assert.equal(store.syncProjectedCollection.mock.calls[0]?.arguments[0], "unblock-fleet");
    assert.deepEqual(store.syncProjectedCollection.mock.calls[0]?.arguments[2], { embed: false, chunkStrategy: "semantic", cleanup: true });
    assert.deepEqual(readFleetCommonsEntries(storePath), [workaround, entry]);
    assert.equal(await qmd.getDocumentBody("qmd://unblock-fleet/task-run/1"), entry.body);
    assert.equal(await qmd.getDocumentBody("qmd://unblock-fleet/c0ak9plcpqf/1"), null);
    const digest = summarizeFleetCommons(storePath).feedDigest;
    assert.match(digest ?? "", /^[a-f0-9]{64}$/);
    await writeFile(feedPath, JSON.stringify({ entries: [workaround, entry] }));
    assert.deepEqual(await syncFleetCommons(options), { status: "synced", changed: false, count: 2, rejected: [] });
    assert.equal(store.syncProjectedCollection.mock.callCount(), 1);
    assert.equal(summarizeFleetCommons(storePath).feedDigest, digest);
    const revised = { ...entry, revision: 2, body: "Use jitter in the retry delay." };
    await writeFile(feedPath, JSON.stringify([revised]));
    assert.deepEqual(await syncFleetCommons(options), { status: "synced", changed: true, count: 1, rejected: [] });
    assert.equal(getFleetCommonsEntry(storePath, "task-run", 1), undefined);
    assert.deepEqual(getFleetCommonsEntry(storePath, "task-run", 2), revised);
    assert.equal(await qmd.getDocumentBody("qmd://unblock-fleet/task-run/1"), null);
    assert.equal(await qmd.getDocumentBody("qmd://unblock-fleet/poll-after-create/1"), null);
    assert.equal(await qmd.getDocumentBody("qmd://unblock-fleet/task-run/2"), revised.body);
  } finally { await qmd.close(); }
});

test("maxEntries limits eligible entries only; zero is unlimited and allowExpired opts out of pruning", async () => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  const expired = { ...outage, expiresAt: 0 };
  await writeFile(feedPath, JSON.stringify([expired, entry, { ...workaround, revision: 0 }, workaround]));
  const config = resolveFleetCommonsConfig({ enabled: true, feedPath });
  await syncFleetCommons({ storePath, store, config: { ...config, maxEntries: 1 } });
  // Equal severity and age: the id breaks the tie, never feed order.
  assert.deepEqual(readFleetCommonsEntries(storePath), [workaround]);
  await syncFleetCommons({ storePath, store, config });
  assert.deepEqual(readFleetCommonsEntries(storePath), [workaround, entry]);
  await syncFleetCommons({ storePath, store, config: { ...config, allowExpired: true } });
  assert.deepEqual(readFleetCommonsEntries(storePath), [workaround, expired, entry]);
});

test("a failed QMD projection is retried on a 304 for the same feed", async t => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite");
  const config = resolveFleetCommonsConfig({ enabled: true, endpoint });
  const fetchImpl: typeof fetch = async (_url, init) => new Headers(init?.headers).has("if-none-match") ?
    new Response(null, { status: 304 }) : Response.json([entry], { headers: { ETag: '"commons-v1"' } });
  const store = await purgeCapable({ syncProjectedCollection: t.mock.fn<QMDStore["syncProjectedCollection"]>(async () => projectionResult) });
  store.syncProjectedCollection.mock.mockImplementationOnce(async () => { throw new Error("Projection unavailable"); });
  const options = { storePath, store, config, fetchImpl };
  await assert.rejects(syncFleetCommons(options), /Projection unavailable/);
  assert.deepEqual(readFleetCommonsEntries(storePath), [entry]);
  assert.deepEqual(summarizeFleetCommons(storePath), { count: 1 });
  assert.deepEqual(await syncFleetCommons(options), { status: "not_modified", changed: true, count: 1, rejected: [] });
  assert.equal(store.syncProjectedCollection.mock.callCount(), 2);
  assert.ok(summarizeFleetCommons(storePath).feedDigest);
});

test("an unchanged Fleet feed repays embedding debt when embeddings are re-enabled", async t => {
  await using dir = await fixture();
  const store = await createStore({ dbPath: join(dir.path, "index.sqlite"),
    config: { collections: { "unblock-fleet": { projected: true } } } });
  const llm = store.internal.llm!;
  const model = llm.embedModelName;
  t.mock.method(llm, "withEmbeddingPool", async (operation: () => Promise<unknown>) => operation());
  t.mock.method(llm, "tokenize", async () => [1, 2, 3]);
  t.mock.method(llm, "embed", async () => ({ embedding: [1, 0], model }));
  t.mock.method(llm, "embedBatch", async (texts: string[]) => texts.map(() => ({ embedding: [1, 0], model })));
  const fetchImpl: typeof fetch = async (_url, init) => new Headers(init?.headers).has("if-none-match")
    ? new Response(null, { status: 304 }) : Response.json([entry], { headers: { ETag: '"embed-v1"' } });
  const options = { store, storePath: join(dir.path, "cache.sqlite"), fetchImpl,
    config: resolveFleetCommonsConfig({ enabled: true, endpoint }) };
  try {
    await syncFleetCommons({ ...options, embed: false });
    assert.equal((await store.getStatus()).needsEmbedding, 1);
    assert.deepEqual(await syncFleetCommons({ ...options, embed: true }),
      { status: "not_modified", changed: true, count: 1, rejected: [] });
    assert.equal((await store.getStatus()).needsEmbedding, 0);
    assert.deepEqual(await syncFleetCommons({ ...options, embed: true }),
      { status: "not_modified", changed: false, count: 1, rejected: [] });
  } finally { await store.close(); }
});

test("an HTTP deadline cancels a stalled response body without replacing the last good snapshot", async () => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  const config = resolveFleetCommonsConfig({ enabled: true, endpoint, timeoutMs: 10 });
  await syncFleetCommons({ storePath, store, config, fetchImpl: async () => Response.json([entry]) });
  // AbortSignal.timeout uses an unref'ed timer. A ref'ed guard keeps this isolated test alive.
  const guard = setTimeout(() => assert.fail("deadline did not fire"), 1_000);
  try {
    await assert.rejects(syncFleetCommons({ storePath, store, config,
      fetchImpl: async () => new Response(new ReadableStream()) }), { name: "TimeoutError" });
    assert.deepEqual(readFleetCommonsEntries(storePath), [entry]);
  } finally { clearTimeout(guard); }
});

test("fleet hit uses revision-qualified citations, native QMD paths, and memory_get document line numbers", () => {
  const record = { ...entry, revision: 4 };
  assert.equal(fleetCommonsPath(record), "task-run/4");
  assert.equal(fleetCommonsUri(record), "qmd://unblock-fleet/task-run/4");
  // The body starts on line 3 of the read document (title, blank line, body).
  assert.deepEqual(fleetCommonsDocument(record).split("\n").slice(2, 4).join("\n"), entry.body);
  assert.deepEqual(fleetCommonsHit(record, 0.9), {
    path: "qmd://unblock-fleet/task-run/4", startLine: 3, endLine: 4, score: 0.9,
    snippet: entry.body, corpus: "fleet", source: "memory", citation: "fleet:task-run@r4",
  });
});

test("hygiene passes operational prose that only looks like identifiers, and still blocks real ones", () => {
  for (const body of [
    "Retry on 500 502 503 with backoff.", "Fixed in release 2026.11.28.1.", "Send Authorization: Bearer <token> on each call.",
    "The access token: must be refreshed hourly.", "Use Bearer authentication for the hub.", "token=${FLEET_TOKEN} from the env.",
    "Upstream returned UNAVAILABLE.", "Sockets fail with CONNECTION_RESET when idle.", "WORKSPACE scoped retries.",
    "Pinned to commit b0a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9.", "Digest DEADBEEF00112233 matched.", "Build c0ffee1234 is bad.",
    "Recorded at 1800000000000 ms.", "On 2026-11-27 the queue stalled.", "Install @types/node first.",
    "Import @example/sk-utilities/dist and retry.", "Use sk-utilities or sk-learn-style-helpers.", "BASE64ENCODE and GPT4TURBO are supported.",
    "Read https://docs.example.test/home/start/tmp/next/root/page/workspace/index first.",
    "Read api_key=<placeholder> and secret=$SECRET from your environment.",
  ]) assert.deepEqual(validateFleetCommonsEntry({ ...entry, body }), { ok: true, entry: { ...entry, body } }, body);
  for (const [body, reason] of [
    ["xoxb-1234-abcd", /credential/], ["sk-proj-fakeProviderKey0123456789", /credential/], ["Call +1-555-123-4567", /phone number/],
    // Anthropic API / setup / admin keys and OpenAI admin / sk-None / hyphenated legacy keys (all fake).
    ["Use sk-ant-api03-Fake_Key-0123456789abcdefGHIJ", /credential/], ["Setup token sk-ant-oat01-FakeSetup_Token-abcdefghijklmn", /credential/],
    ["sk-ant-admin01-FakeAdmin-Key_abcdefghijklmnop", /credential/], ["sk-admin-FakeAdminKey_abcdefghijklmnop", /credential/],
    ["sk-None-FakeNoneProjectKey_abcdefghijk", /credential/], ["sk-fake_key-with-1-digit-abcdefgh", /credential/],
    ["https://hooks.slack.com/services/TTEST/BTEST/fake", /credential/],
    ["password=hunter", /credential/], ["secret=🔑opaque", /credential/], ["api_key=simple", /credential/],
    ["Mail ops@example.test", /email address/], ["See /Users/someone/notes", /local filesystem path/],
    ["Ping C0AK9PLCPQF", /Slack ID/], ["Ping U0AAV2LB402", /Slack ID/],
  ] as const) {
    const result = validateFleetCommonsEntry({ ...entry, body });
    assert.equal(result.ok, false, body);
    if (!result.ok) assert.match(result.reasons.join(" "), reason);
  }
});

test("entry limits reject oversized fields, can be disabled, and long text still detects a trailing email", { timeout: 3000 }, () => {
  assert.match(JSON.stringify(validateFleetCommonsEntry(entry, { maxTitleChars: 4 })), /maxTitleChars/u);
  assert.match(JSON.stringify(validateFleetCommonsEntry(entry, { maxBodyChars: 4 })), /maxBodyChars/u);
  const title = "A".repeat(1025), body = "a".repeat(280_000);
  assert.equal(validateFleetCommonsEntry({ ...entry, body }).ok, false);
  assert.equal(validateFleetCommonsEntry({ ...entry, title, body }, { maxTitleChars: 0, maxBodyChars: 0 }).ok, true);
  assert.match(JSON.stringify(validateFleetCommonsEntry({ ...entry, body: body + " ops@example.test" }, { maxBodyChars: 0 })), /email address/u);
});

test("maxFeedBytes rejects an oversized HTTP or file feed while streaming and keeps the last good cache; 0 is unlimited", async t => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  await writeFile(feedPath, JSON.stringify([entry]));
  await syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath }) });
  await writeFile(feedPath, JSON.stringify([entry, workaround]));
  await assert.rejects(syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath, maxFeedBytes: 64 }) }),
    /maxFeedBytes \(64\)/u);
  assert.deepEqual(readFleetCommonsEntries(storePath), [entry]);

  // An endless body is cut off at the limit instead of being buffered.
  const httpStorePath = join(dir.path, "http-cache.sqlite");
  let pulls = 0, cancelled = false;
  const endless = () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { pulls += 1; controller.enqueue(new Uint8Array(1024).fill(0x20)); },
    cancel() { cancelled = true; },
  }));
  const config = resolveFleetCommonsConfig({ enabled: true, endpoint, maxFeedBytes: 4096 });
  await syncFleetCommons({ storePath: httpStorePath, store, config, fetchImpl: async () => Response.json([entry]) });
  await assert.rejects(syncFleetCommons({ storePath: httpStorePath, store, config, fetchImpl: async () => endless() }), /maxFeedBytes/u);
  assert.ok(pulls <= 6 && cancelled, `stream stopped after ${pulls} chunks`);
  // A declared Content-Length over the limit fails before the body is read.
  const declared = t.mock.fn(async () => new Response("[]", { headers: { "Content-Length": "999999" } }));
  await assert.rejects(syncFleetCommons({ storePath: httpStorePath, store, config, fetchImpl: declared }), /maxFeedBytes/u);
  assert.deepEqual(readFleetCommonsEntries(httpStorePath), [entry]);
  const big = { ...workaround, body: "Poll again. ".repeat(1_000) };
  await writeFile(feedPath, JSON.stringify([entry, big]));
  await syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath, maxFeedBytes: 0 }) });
  assert.deepEqual(readFleetCommonsEntries(storePath), [big, entry]);
});

test("maxEntries keeps the most severe, then newest entries regardless of feed order", async () => {
  await using dir = await fixture();
  const feedPath = join(dir.path, "feed.json");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  const info = { ...entry, id: "a-info", severity: "info" as const, updatedAt: entry.updatedAt + 10 };
  const older = { ...entry, id: "z-old-warn", updatedAt: entry.updatedAt - 10 };
  const feed = [info, older, entry, outage];
  const kept: string[][] = [];
  for (const [index, order] of [feed, [...feed].reverse()].entries()) {
    const storePath = join(dir.path, `cache-${index}.sqlite`);
    await writeFile(feedPath, JSON.stringify(order));
    await syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath, maxEntries: 2 }) });
    kept.push(readFleetCommonsEntries(storePath).map(found => found.id));
  }
  assert.deepEqual(kept, [["queue-outage", "task-run"], ["queue-outage", "task-run"]]);
});

test("a missing or emptied unblock-fleet projection is re-projected on 304 and on an unchanged feed", async t => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json");
  let qmd = await createStore({ dbPath: join(dir.path, "index.sqlite"), config: { collections: { "unblock-fleet": { projected: true } } } });
  try {
    let failEmbedding = false;
    const sync = t.mock.fn<QMDStore["syncProjectedCollection"]>(async (name, docs, options) => {
      assert.equal(options?.embed, false);
      const projected = await qmd.syncProjectedCollection(name, docs, { ...options, embed: false });
      if (failEmbedding) throw new Error("embedding failed after documents committed");
      return projected;
    });
    // `qmd` is rebuilt below: the purge always targets the current index.
    const store = { get internal() { return qmd.internal; }, syncProjectedCollection: sync, listCollections: () => qmd.listCollections(),
      addCollection: (name: string, opts: Parameters<QMDStore["addCollection"]>[1]) => qmd.addCollection(name, opts) };
    await writeFile(feedPath, JSON.stringify([entry, workaround]));
    const options = { storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath }), embed: false };
    await syncFleetCommons(options);
    assert.partialDeepStrictEqual(await syncFleetCommons(options), { changed: false });
    assert.equal(sync.mock.callCount(), 1);
    // A rebuilt index has no collection registration and the cache still acknowledges the original projection.
    const original = qmd;
    qmd = await createStore({ dbPath: join(dir.path, "rebuilt.sqlite"), config: { collections: {} } });
    await original.close();
    assert.equal((await qmd.listCollections()).some(item => item.name === "unblock-fleet"), false);
    assert.equal(await qmd.getDocumentBody("qmd://unblock-fleet/task-run/1"), null);
    failEmbedding = true;
    await assert.rejects(syncFleetCommons(options), /embedding failed/u);
    assert.equal(await qmd.getDocumentBody("qmd://unblock-fleet/task-run/1"), entry.body);
    assert.equal(summarizeFleetCommons(storePath).feedDigest, undefined);
    failEmbedding = false;
    assert.deepEqual(await syncFleetCommons(options), { status: "synced", changed: true, count: 2, rejected: [] });
    assert.ok(summarizeFleetCommons(storePath).feedDigest);
  } finally { await qmd.close(); }

  // Same on a 304: the cached rows are re-projected without a new feed body.
  const httpPath = join(dir.path, "http.sqlite");
  let active = 0;
  const projected = t.mock.fn<QMDStore["syncProjectedCollection"]>(async (_name, docs) => {
    active = [...docs].length;
    return projectionResult;
  });
  const fake = await purgeCapable({ syncProjectedCollection: projected,
    listCollections: async () => [{ name: "unblock-fleet", active_count: active }] as Awaited<ReturnType<QMDStore["listCollections"]>>  });
  const fetchImpl: typeof fetch = async (_url, init) => new Headers(init?.headers).has("if-none-match") ?
    new Response(null, { status: 304 }) : Response.json([entry], { headers: { ETag: '"v1"' } });
  const http = { storePath: httpPath, store: fake, fetchImpl, config: resolveFleetCommonsConfig({ enabled: true, endpoint }) };
  await syncFleetCommons(http);
  assert.deepEqual(await syncFleetCommons(http), { status: "not_modified", changed: false, count: 1, rejected: [] });
  active = 0;
  assert.deepEqual(await syncFleetCommons(http), { status: "not_modified", changed: true, count: 1, rejected: [] });
  assert.equal(projected.mock.callCount(), 2);
});

test("a stale in-flight fetch cannot overwrite a newer sync committed by another process", { timeout: 10_000 }, async () => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), indexPath = join(dir.path, "index.sqlite"), feedPath = join(dir.path, "feed.json");
  const qmd = await createStore({ dbPath: indexPath, config: { collections: { "unblock-fleet": { projected: true } } } });
  try {
    const newer = { ...entry, revision: 2, body: "Leave the worker running." };
    await writeFile(feedPath, JSON.stringify([newer]));
    const requested = deferred<void>(), fetched = deferred<Response>();
    const syncing = syncFleetCommons({ storePath, config: resolveFleetCommonsConfig({ enabled: true, endpoint }),
      fetchImpl: () => { requested.resolve(); return fetched.promise; },
      store: { internal: qmd.internal, syncProjectedCollection: (name, docs, options) => qmd.syncProjectedCollection(name, docs, { ...options, embed: false }) },
    });
    try {
      await requested.promise;
      await promisify(execFile)(process.execPath, ["--import", "tsx", "--eval", `
        import { createStore } from "@unblocklabs/qmd";
        import { resolveFleetCommonsConfig, syncFleetCommons } from "./src/fleet-commons.ts";
        const [storePath, indexPath, feedPath] = process.argv.slice(1);
        const qmd = await createStore({ dbPath: indexPath, config: { collections: { "unblock-fleet": { projected: true } } } });
        try {
          await syncFleetCommons({ storePath, config: resolveFleetCommonsConfig({ enabled: true, feedPath }),
            store: { internal: qmd.internal, syncProjectedCollection: (name, docs, options) => qmd.syncProjectedCollection(name, docs, { ...options, embed: false }) } });
        } finally { await qmd.close(); }
      `, storePath, indexPath, feedPath], { cwd: join(import.meta.dirname, ".."), timeout: 8000 });
    } finally {
      fetched.resolve(Response.json([entry]));
      await syncing;
    }
    assert.deepEqual(readFleetCommonsEntries(storePath), [newer]);
    assert.equal(await qmd.getDocumentBody("qmd://unblock-fleet/task-run/1"), null);
    assert.equal(await qmd.getDocumentBody("qmd://unblock-fleet/task-run/2"), newer.body);
  } finally { await qmd.close(); }
});

test("commit runs only after the feed is fetched and validated", async () => {
  await using dir = await fixture();
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetchImpl: typeof fetch = async () => { events.push("fetch"); await gate; events.push("fetched"); return Response.json([entry]); };
  const pending = syncFleetCommons({
    storePath: join(dir.path, "cache.sqlite"), fetchImpl, config: resolveFleetCommonsConfig({ enabled: true, endpoint }),
    commit: async apply => { events.push("commit"); return apply(await purgeCapable({ syncProjectedCollection: async () => projectionResult })); },
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(events, ["fetch"]);
  release();
  assert.partialDeepStrictEqual(await pending, { status: "synced", count: 1 });
  assert.deepEqual(events, ["fetch", "fetched", "commit"]);
});

test("a long entry yields its matched passage bounded to the budget, with lines into the memory_get document", () => {
  const body = ["Intro line.", "x".repeat(1_300), "Retry with jitter after a 503.", "Then poll status.", "Outro."].join("\n");
  const long = { ...entry, body };
  const lines = fleetCommonsDocument(long).split("\n");
  const passage = "Retry with jitter after a 503.\nThen poll status.";
  const hit = fleetCommonsHit(long, 0.8, 1_200, { text: passage, start: body.indexOf(passage) });
  assert.equal(hit.snippet, passage);
  assert.deepEqual([hit.startLine, hit.endLine], [5, 6]);
  assert.equal(lines.slice(hit.startLine - 1, hit.endLine).join("\n"), passage);
  // A stale chunk offset is relocated; a passage over the budget is clipped, never dropped.
  assert.equal(fleetCommonsHit(long, 0.8, 1_200, { text: passage, start: 0 }).startLine, 5);
  const clipped = fleetCommonsHit(long, 0.8, 20, { text: passage, start: body.indexOf(passage) });
  assert.equal(clipped.snippet, passage.slice(0, 20));
  assert.deepEqual([clipped.startLine, clipped.endLine], [5, 5]);
  assert.equal(fleetCommonsHit(long, 0.8, 1_200).snippet, body.slice(0, 1_200));
  assert.equal(fleetCommonsHit(long, 0.8).snippet, body, "no budget returns the whole body");
});

test("FleetCommonsReader re-reads rows only after a commit and checks expiry in memory", async t => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  const reader = new FleetCommonsReader(storePath);
  t.after(() => reader.close());
  assert.deepEqual(reader.current(false), []);
  const temporary = { ...outage, expiresAt: Date.now() + 60_000 };
  await writeFile(feedPath, JSON.stringify([entry, temporary]));
  await syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath }) });
  assert.deepEqual(reader.current(false), [temporary, entry]);
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  for (let read = 0; read < 3; read++) assert.deepEqual(reader.current(false), [temporary, entry]);
  assert.equal(reader.current(false, temporary.expiresAt).length, 1, "expiry is applied without a query");
  assert.equal(reader.current(true, temporary.expiresAt).length, 2);
  assert.equal(prepare.mock.callCount(), 0, "unchanged cache: no reopen and no re-query");
  await writeFile(feedPath, JSON.stringify([workaround]));
  await syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath }) });
  const beforeRead = prepare.mock.callCount();
  assert.ok(beforeRead > 0, "the spy observes statement preparation");
  assert.deepEqual(reader.current(false), [workaround]);
  assert.ok(prepare.mock.callCount() > beforeRead, "a commit by another connection triggers one re-read");
});

test("the consumer treats cached revisions as immutable: rollbacks and same-revision rewrites are rejected", async () => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  const options = { storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath }) };
  const second = { ...entry, revision: 2, body: "Use jitter in the retry delay." };
  await writeFile(feedPath, JSON.stringify([entry, workaround]));
  await syncFleetCommons(options);
  await writeFile(feedPath, JSON.stringify([second, workaround]));
  await syncFleetCommons(options);
  await writeFile(feedPath, JSON.stringify([entry, { ...workaround, body: "Never poll; wait for the webhook." }]));
  const rejected = await syncFleetCommons(options);
  assert.ok(rejected.status === "synced" && !rejected.changed && rejected.count === 2);
  assert.match(rejected.rejected.find(item => item.id === "task-run")?.reasons.join() ?? "", /revision rollback/u);
  assert.match(rejected.rejected.find(item => item.id === "poll-after-create")?.reasons.join() ?? "", /conflicting content/u);
  assert.deepEqual(readFleetCommonsEntries(storePath), [workaround, second], "cached revisions are kept");
  // Timestamp-only republication, a new revision, and omission are all still accepted.
  await writeFile(feedPath, JSON.stringify([{ ...second, updatedAt: entry.updatedAt + 1 }, { ...workaround, revision: 2, body: "Wait." }]));
  const accepted = await syncFleetCommons(options);
  assert.deepEqual(accepted.status === "synced" && accepted.rejected, []);
  await writeFile(feedPath, JSON.stringify([]));
  await syncFleetCommons(options);
  assert.deepEqual(readFleetCommonsEntries(storePath), []);
  await writeFile(feedPath, JSON.stringify([entry]));
  const rollback = await syncFleetCommons(options);
  assert.equal(getFleetCommonsEntry(storePath, entry.id), undefined, "a previously accepted r1 cannot resurrect after r2 is withdrawn");
  assert.ok(rollback.status === "synced" && rollback.count === 0);
});

test("revision identity survives capacity eviction, expiry and omission, but is scoped to the original feed", async () => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json"), otherPath = join(dir.path, "other.json");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  const sync = async (items: FleetCommonsEntry[], path = feedPath, maxEntries = 0) => {
    await writeFile(path, JSON.stringify(items));
    return syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath: path, maxEntries }) });
  };
  const rewrite = { ...entry, body: "Use an alternate retry strategy." };
  for (const removal of [[outage, entry], [{ ...entry, expiresAt: Date.now() - 1 }], []]) {
    await sync([entry]);
    await sync(removal, feedPath, 1);
    assert.equal(getFleetCommonsEntry(storePath, entry.id), undefined);
    const result = await sync([rewrite]);
    assert.equal(result.status === "synced" && result.rejected[0]?.id, entry.id);
    assert.equal(getFleetCommonsEntry(storePath, entry.id), undefined);
  }
  assert.deepEqual(await sync([rewrite], otherPath), { status: "synced", count: 1, changed: true, rejected: [] });
  assert.equal(getFleetCommonsEntry(storePath, entry.id)?.body, rewrite.body);
  await sync([rewrite]);
  assert.equal(getFleetCommonsEntry(storePath, entry.id), undefined, "switching back cannot retain the other origin's body");
});

test("tightening hygiene hides cached entries before the fetch completes and cannot retain them on revision conflict", async t => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  const config = resolveFleetCommonsConfig({ enabled: true, endpoint });
  const reader = new FleetCommonsReader(storePath);
  t.after(() => reader.close());
  const nowForbidden = { ...entry, body: "Use the internal rollout marker." };
  await syncFleetCommons({ storePath, store, config, fetchImpl: async () => Response.json([nowForbidden, workaround]) });
  assert.equal(reader.current(false).length, 2);
  const requested = deferred<void>(), response = deferred<Response>();
  const sync = syncFleetCommons({ storePath, store, config, forbiddenTerms: ["internal rollout marker"],
    fetchImpl: () => { requested.resolve(); return response.promise; } });
  await requested.promise;
  const whileFetching = reader.current(false);
  response.resolve(Response.json([entry, workaround]));
  const result = await sync;
  assert.deepEqual(whileFetching, [workaround]);
  assert.equal(result.status === "synced" && result.rejected[0]?.id, entry.id);
  assert.deepEqual(reader.current(false), [workaround]);
  assert.equal(getFleetCommonsEntry(storePath, entry.id), undefined);
});

test("FleetCommonsReader ignores People writes but revokes entries deleted by a legacy writer", async t => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  await writeFile(feedPath, JSON.stringify([entry]));
  await syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath }) });
  const reader = new FleetCommonsReader(storePath);
  t.after(() => reader.close());
  assert.deepEqual(reader.current(false), [entry]);
  using writer = new DatabaseSync(storePath);
  writer.exec("CREATE TABLE people (id TEXT); INSERT INTO people VALUES ('slack-person')");
  const statement = Object.getPrototypeOf(writer.prepare("SELECT 1"));
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare"), all = t.mock.method(statement, "all");
  assert.deepEqual(reader.current(false), [entry]);
  assert.equal(prepare.mock.callCount() + all.mock.callCount(), 0, "an unrelated commit does not re-decode Commons rows");
  writer.exec("DELETE FROM fleet_commons_entries"); // Previous versions did not advance the generation on retraction.
  assert.deepEqual(reader.current(false), []);
});

test("fleetCitationsActive invalidates citations of expired or retired entries", async () => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  const now = Date.now();
  const temporary = { ...outage, expiresAt: now + 60_000 };
  await writeFile(feedPath, JSON.stringify([entry, temporary]));
  await syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath }) });
  using db = new DatabaseSync(storePath, { readOnly: true });
  assert.equal(fleetCitationsActive(db, ["qmd://memory/notes.md", "person:ada"], now), true);
  assert.equal(fleetCitationsActive(db, ["fleet:task-run@r1", "qmd://unblock-fleet/queue-outage/1#L3-L3"], now), true);
  assert.equal(fleetCitationsActive(db, ["qmd://unblock-fleet/queue-outage/1"], temporary.expiresAt), false, "expired");
  assert.equal(fleetCitationsActive(db, ["fleet:task-run@r2"], now), false, "superseded revision");
  assert.equal(fleetCitationsActive(db, ["fleet:retired@r1"], now), false, "retired");
  await syncFleetCommons({ storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath, allowExpired: true }) });
  assert.equal(fleetCitationsActive(db, ["fleet:queue-outage@r1"], temporary.expiresAt), true, "allowExpired keeps serving it");
});

test("FleetCommonsReader refuses entries synced from another configured feed origin, and legacy upgrade never poisons a new feed", async t => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedA = join(dir.path, "feed-a.json"), feedB = join(dir.path, "feed-b.json");
  const store = await purgeCapable({ syncProjectedCollection: async () => projectionResult });
  const cfgA = resolveFleetCommonsConfig({ enabled: true, feedPath: feedA });
  const cfgB = resolveFleetCommonsConfig({ enabled: true, feedPath: feedB });
  const bodyB = { ...entry, body: "Completely separate feed B guidance for r1." };
  await writeFile(feedA, JSON.stringify([entry]));
  await writeFile(feedB, JSON.stringify([bodyB]));
  await syncFleetCommons({ storePath, store, config: cfgA });
  const readerA = new FleetCommonsReader(storePath, feedOrigin(cfgA));
  t.after(() => readerA.close());
  assert.deepEqual(readerA.current(false), [entry]);
  // Another caller syncs feed B into the same DB: readerA must NOT serve feed B's body.
  await syncFleetCommons({ storePath, store, config: cfgB });
  assert.deepEqual(readerA.current(false), []);
  // Simulate a legacy cache (no feed_origin meta row, no fleet_commons_revisions): feed-bound reader refuses unproven
  // origin-less rows before upgrade, and first upgraded sync to feed B succeeds without legacy revision poisoning!
  using raw = new DatabaseSync(storePath);
  raw.exec("DELETE FROM fleet_commons_meta WHERE key = 'feed_origin'; DELETE FROM fleet_commons_revisions;");
  raw.prepare("UPDATE fleet_commons_entries SET body = ?, content_sha256 = ? WHERE id = ?").run("Legacy feed A text", "legacysha", entry.id);
  const readerB = new FleetCommonsReader(storePath, feedOrigin(cfgB));
  t.after(() => readerB.close());
  assert.deepEqual(readerB.current(false), [], "feed-bound reader refuses unproven origin-less legacy rows");
  const upgraded = await syncFleetCommons({ storePath, store, config: cfgB });
  assert.equal(upgraded.status === "synced", true);
  assert.deepEqual(upgraded.status === "synced" && upgraded.rejected, []);
  assert.equal(getFleetCommonsEntry(storePath, entry.id)?.body, bodyB.body);
  assert.deepEqual(readerB.current(false), [bodyB]);
});

test("a withdrawn Fleet Commons entry owes and runs the removed purge before feed_digest acknowledges it: no FTS block residue", async () => {
  await using dir = await fixture();
  const storePath = join(dir.path, "cache.sqlite"), feedPath = join(dir.path, "feed.json");
  const qmd = await createStore({ dbPath: join(dir.path, "index.sqlite"), config: { collections: { "unblock-fleet": { projected: true } } } });
  const { db } = qmd.internal;
  const residue = () => Number((db.prepare("SELECT COUNT(*) n FROM documents_fts_data WHERE instr(block, CAST('zqxwithdrawnfleetplaintext' AS BLOB)) > 0")
    .get() as { n: number }).n);
  try {
    const store = { internal: qmd.internal, syncProjectedCollection: ((name, docs, options) =>
      qmd.syncProjectedCollection(name, docs, { ...options, embed: false })) as QMDStore["syncProjectedCollection"] };
    const options = { storePath, store, config: resolveFleetCommonsConfig({ enabled: true, feedPath }),
      fetchImpl: (async () => assert.fail("offline feed should not fetch")) as typeof fetch };
    await writeFile(feedPath, JSON.stringify([{ ...entry, body: "zqxwithdrawnfleetplaintext retry with backoff" }]));
    assert.equal((await syncFleetCommons(options)).status, "synced");
    assert.ok(residue() > 0, "the entry's plaintext is indexed");
    await writeFile(feedPath, JSON.stringify([]));
    assert.deepEqual(await syncFleetCommons(options), { status: "synced", changed: true, count: 0, rejected: [] });
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM documents").get() as { n: number }).n), 0);
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM unblock_memory_purge_debt").get() as { n: number }).n), 0);
    assert.equal(residue(), 0, "no withdrawn plaintext survives in FTS blocks");
  } finally { await qmd.close(); }
});
