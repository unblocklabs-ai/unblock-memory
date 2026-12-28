import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { markdownWatcher } from "../src/markdown-watcher.js";
import { createStore } from "@unblocklabs/qmd";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { QmdMemoryManager } from "../src/manager.js";
import { QmdMemoryRuntime } from "../src/runtime.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { SessionSyncState } from "../src/session-sync-state.js";
import { WorkFenceLostError, WorkStore } from "../src/work-store.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { listFiles } from "./helpers/session-index.js";
import { tempDir } from "./helpers/temp-dir.js";

const SESSION_SYNC_KIND = "session_sync";

function stateDirFor(stateRoot: string): string {
  return join(stateRoot, "agents", "main", "unblock-memory");
}

function withWork<T>(stateDir: string, fn: (work: WorkStore, state: SessionSyncState) => T): T {
  const work = new WorkStore(join(stateDir, MEMORY_DATABASE));
  try { return fn(work, new SessionSyncState(work.db, "main")); } finally { work.close(); }
}

/** Another process's session sync: claimed lease (optionally already expired) plus its running receipt. */
function seedForeignRun(stateDir: string, options: {
  owner: string; startedAt: string; phase: "queued" | "projecting" | "indexing"; expired?: boolean;
}) {
  return withWork(stateDir, (work, state) => {
    work.enqueue({ kind: SESSION_SYNC_KIND, scope: "main", mode: "run" });
    const claim = work.claim({ kind: SESSION_SYNC_KIND, scope: "main", mode: "run", owner: options.owner,
      leaseMs: 60_000, ignoreDueAt: true });
    assert.ok(claim, "seeded claim");
    // A crashed owner: the lease lapsed without any graceful release.
    if (options.expired) work.db.prepare("UPDATE work_items SET lease_until=1 WHERE kind=? AND scope='main'").run(SESSION_SYNC_KIND);
    state.writeReceipt({ status: "running", phase: options.phase, startedAt: options.startedAt, attempt: claim.attempt });
    return claim;
  });
}

function sessionSyncRow(stateDir: string) {
  return withWork(stateDir, work => work.get(SESSION_SYNC_KIND, "main"));
}

const emptyResult = () => ({
  scanned: 0, unchanged: 0, updated: 0, removed: 0, skipped: 0, failed: 0, embedded: 0, lastSuccessfulSyncAt: Date.now(),
});

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(5);
  }
}

const active = { cfg: {} as OpenClawConfig, agentId: "main" };
const sessionCorpora = [{
  name: "sessions",
  kind: "sessions",
  chatTypes: ["channel", "group"],
  maxExpandedTokens: 500,
  syncIntervalMinutes: 15,
}] as const;

test("session sync uses explicit agent paths without changing another agent's defaults", async t => {
  const root = await tempDir(t, "unblock-memory-agent-env-");
  const stateDir = join(root, "explicit-state");
  const indexPath = join(root, "indexes", "custom.sqlite");
  const dbPath = join(root, "databases", "custom.sqlite");
  const transcriptPath = join(root, "transcript.sqlite");
  await mkdir(stateDir);
  const transcript = createAgentDatabase(transcriptPath);
  try { insertSession(transcript, { sessionId: "from-override", chatType: "channel" }); }
  finally { transcript.close(); }

  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot: root, agentEnv: {
    host: "openclaw", agentId: "main", workspaceDir: root, stateDir, indexPath, dbPath, timezone: "UTC",
    transcriptSource: { kind: "openclaw", agentId: "main", dbPath: transcriptPath },
  } });
  try {
    assert.equal((await runtime.startSessionSync(active, true)).status, "started");
    let receipt = await runtime.sessionSyncStatus("main");
    await waitFor(async () => {
      receipt = await runtime.sessionSyncStatus("main");
      return receipt.status === "completed" || receipt.status === "failed";
    }, "explicit agent session sync");
    assert.equal(receipt.status, "completed", JSON.stringify(receipt));
    assert.equal(receipt.scanned, 1);
    assert.equal(existsSync(indexPath), true);
    assert.equal(existsSync(dbPath), true);
    assert.equal(existsSync(stateDirFor(root)), false);
    assert.equal(runtime.memoryDatabasePath("other"), join(root, "agents", "other", "unblock-memory", MEMORY_DATABASE));
  } finally { await runtime.close(); }
});

test("cold skill search embeds the catalog without creating the memory index", async t => {
  const root = await tempDir(t, "unblock-memory-cold-skill-");
  const path = join(root, "skills", "deploy", "SKILL.md");
  await mkdir(join(root, "skills", "deploy"), { recursive: true });
  await writeFile(path, "---\nname: deploy\ndescription: Deploy a release.\n---\n");
  await writeFile(join(root, "MEMORY.md"), "An unindexed memory.");
  const qmd = await createStore({ dbPath: ":memory:" });
  const prototype = Object.getPrototypeOf(qmd.internal.llm);
  await qmd.close();
  const embedding = { embedding: [1, 0], model: "test" };
  t.mock.method(prototype, "embedBatch", async (texts: string[]) => texts.map(() => embedding));
  t.mock.method(prototype, "embed", async () => embedding);
  const runtime = new QmdMemoryRuntime([
    { name: "memory", kind: "files", paths: ["MEMORY.md"] },
    { name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] },
  ], { stateRoot: root });
  try {
    const params = { cfg: { agents: { defaults: { workspace: root } } }, agentId: "main" };
    assert.equal(await runtime.committedCollectionGenerations(params, ["memory"]), undefined);
    const matches = await runtime.searchSkills(params, "Deploy this release", 0.9, 1);
    assert.deepEqual(matches.map(skill => skill.name), ["deploy"]);
    assert.equal(existsSync(join(stateDirFor(root), "index.sqlite")), false);
  } finally { await runtime.close(); }
});

test("closes failed startup attempts before retrying and preserves the startup error", async t => {
  const root = await tempDir(t, "unblock-memory-startup-");
  const runtime = new QmdMemoryRuntime([
    { name: "memory", kind: "files", paths: ["memory/**/*.md"] },
  ], { stateRoot: root });
  const params = { cfg: { agents: { defaults: { workspace: root } } }, agentId: "main" };
  const originalClose = QmdMemoryManager.prototype.close;
  const watch = markdownWatcher.watch;
  let watchersClosed = 0;
  t.mock.method(markdownWatcher, "watch", (...args: Parameters<typeof watch>) => {
    const watcher = watch(...args);
    const close = watcher.close.bind(watcher);
    watcher.close = () => { watchersClosed++; return close(); };
    return watcher;
  });
  const closed: QmdMemoryManager[] = [];
  let attempts = 0;
  t.mock.method(QmdMemoryManager.prototype, "sync", async () => {
    if (++attempts <= 2) throw new Error("initial sync failed");
  });
  t.mock.method(QmdMemoryManager.prototype, "close", async function (this: QmdMemoryManager) {
    closed.push(this);
    await originalClose.call(this);
  });
  t.after(() => runtime.closeAllMemorySearchManagers());

  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.deepEqual(await runtime.getMemorySearchManager(params), { manager: null, error: "initial sync failed" });
    assert.equal(closed.length, attempt);
    assert.equal(watchersClosed, attempt);
  }
  const { manager } = await runtime.getMemorySearchManager(params);
  assert.ok(manager);
  assert.equal((await runtime.getMemorySearchManager(params)).manager, manager);
  await runtime.closeAllMemorySearchManagers();
  assert.equal(new Set(closed).size, 3);
  assert.equal(closed.length, 3);
  assert.equal(watchersClosed, 3);
});

test("failed startup publishes a closing slot and cannot replace a manager whose cleanup failed", async t => {
  const root = await tempDir(t, "unblock-memory-startup-cleanup-");
  const runtime = new QmdMemoryRuntime([], { stateRoot: root });
  const startup = t.mock.method(QmdMemoryManager.prototype, "start", async () => { throw new Error("startup failed"); });
  const cleanup = new Error("startup cleanup failed");
  const entered = latch(), release = latch();
  const close = t.mock.method(QmdMemoryManager.prototype, "close", async () => {
    entered.resolve();
    await release.promise;
    throw cleanup;
  });
  t.after(async () => { release.resolve(); await runtime.close().catch(() => undefined); });

  const lookup = runtime.getMemorySearchManager(active);
  await entered.promise;
  const concurrent = runtime.getMemorySearchManager(active);
  const explicitClose = assert.rejects(runtime.closeMemorySearchManager(active), error => error === cleanup);
  release.resolve();
  assert.deepEqual(await lookup, { manager: null, error: "startup cleanup failed" });
  await explicitClose;
  const blocked = { manager: null, error: "memory manager close failed: startup cleanup failed" };
  assert.deepEqual(await concurrent, blocked);
  assert.deepEqual(await runtime.getMemorySearchManager(active), blocked);
  await assert.rejects(runtime.closeAllMemorySearchManagers(), error => error === cleanup);
  assert.equal(startup.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});

test("a failed old startup does not evict its replacement after close", async t => {
  let failStartup!: (error: Error) => void;
  const startup = new Promise<void>((_, reject) => { failStartup = reject; });
  let attempts = 0;
  t.mock.method(QmdMemoryManager.prototype, "start", async () => {
    if (++attempts === 1) await startup;
  });
  t.mock.method(QmdMemoryManager.prototype, "close", async () => {});
  const runtime = new QmdMemoryRuntime([]);
  t.after(() => runtime.closeAllMemorySearchManagers());

  const oldLookup = runtime.getMemorySearchManager(active);
  const oldClose = runtime.closeMemorySearchManager(active).catch(() => undefined);
  const replacementLookup = runtime.getMemorySearchManager(active);
  await Promise.resolve();
  assert.equal(attempts, 1, "replacement must wait for the closing fence before starting");
  failStartup(new Error("old startup failed"));
  assert.deepEqual(await oldLookup, { manager: null, error: "memory manager is closing" });
  await oldClose;
  const replacement = await replacementLookup;
  assert.ok(replacement.manager);
  assert.equal((await runtime.getMemorySearchManager(active)).manager, replacement.manager);
});

test("per-agent close settles when an admitted sync loses its manager immediately after readiness", async t => {
  const root = await tempDir(t, "unblock-memory-withdraw-ready-");
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot: root });
  const ready = latch();
  t.mock.method(QmdMemoryManager.prototype, "start", () => ready.promise);
  t.mock.method(QmdMemoryManager.prototype, "syncSessions", async () => assert.fail("a withdrawn manager cannot sync"));
  t.after(() => runtime.close());

  assert.equal((await runtime.startSessionSync(active, true)).status, "started");
  ready.resolve();
  // Let manager.start(), the readiness race, and abortable() settle, then withdraw before #getManager resumes.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const closing = runtime.closeMemorySearchManager(active);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([closing, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("close waited on a sync that was waiting on close")), 1_000);
    })]);
    const status = await runtime.sessionSyncStatus(active.agentId);
    assert.equal(status.status, "failed");
    assert.match(status.error, /memory manager is closing/);
  } finally { clearTimeout(timer); }
});

for (const retirement of ["stop", "reload"] as const) test(`${retirement} releases a session sync waiting for watcher readiness`, async t => {
  const root = await tempDir(t, "unblock-memory-watcher-stop-");
  const runtime = new QmdMemoryRuntime([...sessionCorpora, { name: "memory", kind: "files", paths: ["MEMORY.md"] }],
    { stateRoot: root });
  const params = { cfg: { agents: { defaults: { workspace: root } } }, agentId: "main" };
  // Withhold readiness, but let the real watcher close and remove its listeners.
  const watch = markdownWatcher.watch;
  t.mock.method(markdownWatcher, "watch", (...args: Parameters<typeof watch>) => {
    const watcher = watch(...args);
    t.mock.method(watcher, "emit", () => false);
    return watcher;
  });
  t.mock.method(QmdMemoryManager.prototype, "sync", async () => {});

  assert.equal((await runtime.startSessionSync(params, true)).status, "started");
  const startup = runtime.getMemorySearchManager(params);
  await new Promise<void>(resolve => setImmediate(resolve));
  const stopped = retirement === "stop" ? runtime.close() : runtime.prepareReload({ retireRuntime: true, retiringEmbeddingProviders: [] })
    .drain().then(result => assert.deepEqual(result?.errors, []));
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([stopped, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("retirement did not settle")), 1000);
    })]);
  } finally { clearTimeout(timeout); }
  assert.equal((await startup).manager, null, "a closing generation must never publish readiness");
});

test("schedules configured agents after the interval, retries failures, and stops cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const runtime = new QmdMemoryRuntime(sessionCorpora);
  const calls: string[] = [];
  const errors: unknown[] = [];
  t.mock.method(runtime, "startSessionSync", async ({ agentId }: { agentId: string }) => {
    calls.push(agentId);
    if (agentId === "first") throw new Error("cannot start");
    return { status: "already_running", startedAt: "now" };
  });
  const cfg = { agents: { entries: { first: {}, second: {} } } };
  runtime.startSessionSyncSchedule(cfg, (error) => errors.push(error));
  runtime.startSessionSyncSchedule(cfg, (error) => errors.push(error));
  t.mock.timers.tick(15 * 60_000 - 1);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(calls, ["first", "second"]);
  assert.equal(errors.length, 1);
  t.mock.timers.tick(15 * 60_000);
  await Promise.resolve();
  assert.equal(calls.length, 4);
  runtime.stopSessionSyncSchedule();
  t.mock.timers.tick(15 * 60_000);
  assert.equal(calls.length, 4);
});

test("does not schedule absent or manual-only sessions", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  for (const corpora of [[], [{ ...sessionCorpora[0], syncIntervalMinutes: 0 }]]) {
    const runtime = new QmdMemoryRuntime(corpora);
    const start = t.mock.method(runtime, "startSessionSync");
    runtime.startSessionSyncSchedule({}, (error) => assert.fail(String(error)));
    t.mock.timers.tick(24 * 60 * 60_000);
    assert.equal(start.mock.callCount(), 0);
  }
});

test("classifies only canonical workspace memory as trusted", async t => {
  const workspaceDir = await tempDir(t, "unblock-memory-provenance-");
  const outsideDir = await tempDir(t, "unblock-memory-provenance-outside-");
  await mkdir(join(workspaceDir, "memory", "dreaming"), { recursive: true });
  await writeFile(join(workspaceDir, "MEMORY.md"), "root memory\n");
  await writeFile(join(workspaceDir, "notes.md"), "ordinary notes\n");
  await writeFile(join(workspaceDir, "memory", "today.md"), "daily memory\n");
  await writeFile(join(workspaceDir, "memory", "dreaming", "report.md"), "dream\n");
  const outsidePath = join(outsideDir, "outside.md");
  await writeFile(outsidePath, "outside\n");
  await symlink(outsidePath, join(workspaceDir, "memory", "linked.md"));

  const runtime = new QmdMemoryRuntime([]);
  const results = await runtime.classifyWorkspaceMemoryPaths({
    cfg: {} as OpenClawConfig,
    agentId: "main",
    workspaceDir,
    relativePaths: [
      "MEMORY.md",
      "notes.md",
      "memory/today.md",
      "memory/dreaming/report.md",
      "memory/linked.md",
      "missing.md",
    ],
  });

  assert.deepEqual(results, [
    { relativePath: "MEMORY.md", originClass: "agent" },
    { relativePath: "notes.md", originClass: "untrusted" },
    { relativePath: "memory/today.md", originClass: "agent" },
    { relativePath: "memory/dreaming/report.md", originClass: "system" },
    { relativePath: "memory/linked.md", originClass: "untrusted" },
    { relativePath: "missing.md", originClass: "untrusted" },
  ]);
  const missingWorkspace = { cfg: {}, agentId: "main", workspaceDir: join(workspaceDir, "missing") };
  assert.deepEqual(await runtime.classifyWorkspaceMemoryPaths({ ...missingWorkspace, relativePaths: [] }), []);
  assert.deepEqual(await runtime.classifyWorkspaceMemoryPaths({
    ...missingWorkspace, relativePaths: ["MEMORY.md", "notes.md"],
  }), [
    { relativePath: "MEMORY.md", originClass: "untrusted" },
    { relativePath: "notes.md", originClass: "untrusted" },
  ]);
});

test("reports session sync unavailable when sessions are not configured", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-unavailable-");
  const runtime = new QmdMemoryRuntime([], { stateRoot });
  t.after(() => runtime.close());
  assert.deepEqual(await runtime.startSessionSync(active), {
    status: "unavailable",
    error: 'memory session sync requires a configured "sessions" corpus',
  });
  assert.deepEqual(await runtime.sessionSyncStatus(active.agentId), { status: "idle" });
});

test("shares running and completed session sync status across runtime instances", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-status-");
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  const reloadedRuntime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => Promise.all([runtime.close(), reloadedRuntime.close()]));
  let releaseManager = () => {};
  const managerGate = new Promise<void>((resolve) => { releaseManager = resolve; });
  let releaseSync = () => {};
  const syncGate = new Promise<void>((resolve) => { releaseSync = resolve; });
  const result = {
    scanned: 1,
    unchanged: 0,
    updated: 1,
    removed: 0,
    skipped: 0,
    failed: 0,
    embedded: 2,
    lastSuccessfulSyncAt: Date.now(),
  };
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => {
      await managerGate;
      return {
        manager: {
          async syncSessions(
            force: boolean,
            onPhase: (phase: "projecting" | "indexing") => void,
          ) {
            assert.equal(force, true);
            onPhase("projecting");
            onPhase("indexing");
            await syncGate;
            return result;
          },
        },
      };
    },
  });

  const started = await runtime.startSessionSync(active, true);
  assert.equal(started.status, "started");
  assert.deepEqual(await reloadedRuntime.sessionSyncStatus(active.agentId), {
    status: "running",
    phase: "queued",
    startedAt: started.status === "started" ? started.startedAt : "",
  });
  assert.deepEqual(await reloadedRuntime.startSessionSync(active), {
    status: "already_running",
    startedAt: started.status === "started" ? started.startedAt : "",
  });

  releaseManager();
  await waitFor(async () => {
    const status = await reloadedRuntime.sessionSyncStatus(active.agentId);
    return status.status === "running" && status.phase === "indexing";
  }, "session sync indexing");
  releaseSync();
  await waitFor(
    async () => (await reloadedRuntime.sessionSyncStatus(active.agentId)).status === "completed",
    "session sync completion",
  );
  const completed = await reloadedRuntime.sessionSyncStatus(active.agentId);
  assert.equal(completed.status, "completed");
  if (completed.status === "completed") {
    assert.equal(completed.startedAt, started.status === "started" ? started.startedAt : "");
    assert.match(completed.completedAt, /^\d{4}-\d{2}-\d{2}T/u);
    assert.deepEqual({
      scanned: completed.scanned,
      unchanged: completed.unchanged,
      updated: completed.updated,
      removed: completed.removed,
      skipped: completed.skipped,
      failed: completed.failed,
      embedded: completed.embedded,
      lastSuccessfulSyncAt: completed.lastSuccessfulSyncAt,
    }, result);
  }
});

test("shares failed session sync status and allows a retry from a new runtime", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-failure-");
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  const reloadedRuntime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => Promise.all([runtime.close(), reloadedRuntime.close()]));
  let releaseManager = () => {};
  const managerGate = new Promise<void>((resolve) => { releaseManager = resolve; });
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => {
      await managerGate;
      return {
        manager: {
          async syncSessions(
            _force: boolean,
            onPhase: (phase: "projecting" | "indexing") => void,
          ) {
            onPhase("indexing");
            throw new Error("session index failed");
          },
        },
      };
    },
  });

  assert.equal((await runtime.startSessionSync(active)).status, "started");
  assert.equal((await reloadedRuntime.sessionSyncStatus(active.agentId)).status, "running");
  releaseManager();
  await waitFor(
    async () => (await reloadedRuntime.sessionSyncStatus(active.agentId)).status === "failed",
    "session sync failure",
  );
  const failed = await reloadedRuntime.sessionSyncStatus(active.agentId);
  assert.equal(failed.status, "failed");
  if (failed.status === "failed") assert.equal(failed.error, "session index failed");

  Object.defineProperty(reloadedRuntime, "getMemorySearchManager", {
    value: async () => ({
      manager: {
        async syncSessions() {
          return {
            scanned: 0,
            unchanged: 0,
            updated: 0,
            removed: 0,
            skipped: 0,
            failed: 0,
            embedded: 0,
            lastSuccessfulSyncAt: Date.now(),
          };
        },
      },
    }),
  });
  assert.equal((await reloadedRuntime.startSessionSync(active)).status, "started");
  await waitFor(
    async () => (await runtime.sessionSyncStatus(active.agentId)).status === "completed",
    "retried session sync completion",
  );
});
test("marks a legacy running status interrupted after a Gateway restart", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-stale-");
  const stateDir = stateDirFor(stateRoot);
  const startedAt = "2026-08-26T12:00:00.000Z";
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "session-sync-status.json"), JSON.stringify({
    status: "running",
    phase: "indexing",
    pid: 99_999_999,
    startedAt,
  }));
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close());

  const failed = await runtime.sessionSyncStatus(active.agentId);
  assert.equal(failed.status, "failed");
  if (failed.status === "failed") {
    assert.equal(failed.startedAt, startedAt);
    assert.equal(failed.error, "session sync interrupted by Gateway restart");
  }
});

test("imports a legacy completed status receipt with the same public shape", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-legacy-status-");
  const stateDir = stateDirFor(stateRoot);
  await mkdir(stateDir, { recursive: true });
  const completed = { status: "completed" as const, startedAt: "2026-08-26T12:00:00.000Z",
    completedAt: "2026-08-26T12:01:00.000Z", ...emptyResult() };
  await writeFile(join(stateDir, "session-sync-status.json"), JSON.stringify({ ...completed, pid: 42 }));
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close());
  assert.deepEqual(await runtime.sessionSyncStatus(active.agentId), completed);
});

test("an expired WorkStore lease reports its attempt interrupted once and persists the receipt", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-expired-");
  const stateDir = stateDirFor(stateRoot);
  const startedAt = "2026-11-24T12:00:00.000Z";
  seedForeignRun(stateDir, { owner: "session-sync:dead:owner", startedAt, phase: "indexing", expired: true });
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close());
  const failed = await runtime.sessionSyncStatus(active.agentId);
  assert.equal(failed.status, "failed");
  if (failed.status !== "failed") return;
  assert.equal(failed.startedAt, startedAt);
  assert.equal(failed.error, "session sync interrupted by Gateway restart");
  assert.deepEqual(await runtime.sessionSyncStatus(active.agentId), failed, "stable across reads");
  assert.deepEqual(withWork(stateDir, (_work, state) => state.readReceipt()), failed);
});

test("interrupting a dead attempt never clobbers a receipt that superseded it", async t => {
  const root = await tempDir(t, "unblock-memory-runtime-recovery-race-");
  const completed = { status: "completed" as const, startedAt: "2026-08-26T12:00:00.000Z",
    completedAt: "2026-08-26T12:01:00.000Z", ...emptyResult() };
  withWork(root, (_work, state) => {
    state.writeReceipt({ status: "running", phase: "indexing", startedAt: completed.startedAt, attempt: 1 });
    // The owner completed between a reader's first look and its recovery write.
    state.writeReceipt(completed);
    assert.deepEqual(state.interruptReceipt(1, new Date().toISOString()), completed);
    // A newer live attempt is not the dead one either.
    state.writeReceipt({ status: "running", phase: "queued", startedAt: "later", attempt: 2 });
    assert.equal(state.interruptReceipt(1, new Date().toISOString())?.status, "running");
  });
});

test("a crashed later attempt is recovered with that attempt's start time", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-second-crash-");
  const stateDir = stateDirFor(stateRoot);
  seedForeignRun(stateDir, { owner: "first", startedAt: "2026-11-24T12:00:00.000Z", phase: "projecting", expired: true });
  // A second process reclaimed the expired lease, then crashed too.
  const secondStartedAt = "2026-11-24T12:05:00.000Z";
  const second = seedForeignRun(stateDir, { owner: "second", startedAt: secondStartedAt, phase: "indexing", expired: true });
  assert.equal(second.attempt, 2);
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close());
  const recovered = await runtime.sessionSyncStatus(active.agentId);
  assert.equal(recovered.status, "failed");
  if (recovered.status === "failed") {
    assert.equal(recovered.startedAt, secondStartedAt);
    assert.equal(recovered.error, "session sync interrupted by Gateway restart");
  }
});

test("clears the active registry when the initial status write fails", async t => {
  const root = await tempDir(t, "unblock-memory-runtime-write-failure-");
  const stateRoot = join(root, "state");
  await writeFile(stateRoot, "not a directory");
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close());
  await assert.rejects(runtime.startSessionSync(active), /ENOTDIR/);

  await unlink(stateRoot);
  await mkdir(stateRoot);
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => ({ manager: { async syncSessions() { return emptyResult(); } } }),
  });
  assert.equal((await runtime.startSessionSync(active)).status, "started");
  await waitFor(
    async () => (await runtime.sessionSyncStatus(active.agentId)).status === "completed",
    "session sync after initial status failure",
  );
});

test("a live WorkStore lease blocks duplicates across processes; a crashed owner's lease is reclaimed", async (t) => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-xproc-lease-");
  const stateDir = stateDirFor(stateRoot);
  const startedAt = "2026-11-24T12:00:00.000Z";
  seedForeignRun(stateDir, { owner: "session-sync:other-process", startedAt, phase: "indexing" });

  const processB = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => processB.close());
  assert.deepEqual(await processB.sessionSyncStatus(active.agentId), { status: "running", phase: "indexing", startedAt });
  assert.deepEqual(await processB.startSessionSync(active), { status: "already_running", startedAt });
  assert.equal(sessionSyncRow(stateDir)?.owner, "session-sync:other-process", "a live lease is never stolen");

  // Process A crashes: its lease lapses without a graceful release.
  withWork(stateDir, work => work.db.prepare("UPDATE work_items SET lease_until=1 WHERE kind=?").run(SESSION_SYNC_KIND));
  const recovered = await processB.sessionSyncStatus(active.agentId);
  assert.equal(recovered.status, "failed");
  if (recovered.status === "failed") assert.equal(recovered.error, "session sync interrupted by Gateway restart");

  let rowDuringRun: ReturnType<typeof sessionSyncRow>;
  Object.defineProperty(processB, "getMemorySearchManager", {
    value: async () => ({
      manager: {
        async syncSessions() {
          rowDuringRun = sessionSyncRow(stateDir);
          return emptyResult();
        },
      },
    }),
  });
  assert.equal((await processB.startSessionSync(active)).status, "started");
  await waitFor(
    async () => (await processB.sessionSyncStatus(active.agentId)).status === "completed",
    "reclaimed session sync completion",
  );
  assert.equal(rowDuringRun?.status, "running");
  assert.match(rowDuringRun?.owner ?? "", new RegExp(`^session-sync:${process.pid}:`));
  assert.ok((rowDuringRun?.leaseUntil ?? 0) > Date.now());
  const settled = sessionSyncRow(stateDir);
  assert.deepEqual({ status: settled?.status, owner: settled?.owner, strikes: settled?.strikes, mode: settled?.mode },
    { status: "pending", owner: null, strikes: 0, mode: "run" });
  assert.equal(lstatSync(join(stateDir, "session-sync.lock.sqlite"), { throwIfNoEntry: false }), undefined);
});

test("concurrent contenders reclaiming an expired WorkStore lease admit strictly one owner", async (t) => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-lease-race-");
  const stateDir = stateDirFor(stateRoot);
  seedForeignRun(stateDir, { owner: "session-sync:dead", startedAt: "2026-11-24T12:00:00.000Z", phase: "indexing", expired: true });

  const runtimeModuleUrl = new URL("../src/runtime.ts", import.meta.url).href;
  const contenderScript = `
    import { createInterface } from "node:readline";
    import { QmdMemoryRuntime } from ${JSON.stringify(runtimeModuleUrl)};
    const runtime = new QmdMemoryRuntime([{
      name: "sessions",
      kind: "sessions",
      chatTypes: ["channel", "group"],
      maxExpandedTokens: 500,
      syncIntervalMinutes: 15,
    }], { stateRoot: ${JSON.stringify(stateRoot)} });
    let releaseSync;
    const syncGate = new Promise((resolve) => { releaseSync = resolve; });
    Object.defineProperty(runtime, "getMemorySearchManager", {
      value: async () => ({
        manager: {
          async syncSessions() {
            await syncGate;
            return { scanned: 1, unchanged: 0, updated: 1, removed: 0, skipped: 0, failed: 0, embedded: 0,
              lastSuccessfulSyncAt: Date.now() };
          },
        },
      }),
    });
    const rl = createInterface({ input: process.stdin });
    let go;
    const goGate = new Promise((resolve) => { go = resolve; });
    rl.on("line", (line) => {
      if (line === "GO") go();
      if (line === "RELEASE") releaseSync();
    });
    process.stdout.write("READY\\n");
    await goGate;
    const result = await runtime.startSessionSync({ cfg: {}, agentId: "main" }, true);
    process.stdout.write(JSON.stringify({ pid: process.pid, result }) + "\\n");
    if (result.status === "started") {
      await syncGate;
      while ((await runtime.sessionSyncStatus("main")).status === "running") await new Promise(r => setTimeout(r, 5));
      await runtime.close();
    }
    rl.close();
  `;

  const spawnContender = () => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", contenderScript], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TSX_DISABLE_CACHE: "1" },
    });
    // Subscribe to `exit` synchronously, before any event-loop turn: EventEmitter never replays a missed exit, and
    // the loser may exit long before the parent awaits it.
    const exited = new Promise<number | null>((resolve) => { child.once("exit", (code) => resolve(code)); });
    // Kill a contender still running when the test ends, and wait for it to exit before the stateRoot is removed.
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    let buffer = "";
    const lines: string[] = [];
    const waiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
    // `close` fires only after the child exited and its stdio drained, so no line can arrive after it.
    let closed: Error | undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline === -1) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(line);
        else lines.push(line);
      }
    });
    child.once("close", (code, signal) => {
      closed = new Error(`contender closed its output (code=${code}, signal=${signal}): ${stderr}`);
      for (const waiter of waiters.splice(0)) waiter.reject(closed);
    });
    const nextLine = (): Promise<string> => {
      const buffered = lines.shift();
      if (buffered !== undefined) return Promise.resolve(buffered);
      if (closed) return Promise.reject(closed);
      return new Promise((resolve, reject) => { waiters.push({ resolve, reject }); });
    };
    return { child, exited, nextLine, getStderr: () => stderr };
  };

  const contenderA = spawnContender();
  const contenderB = spawnContender();
  assert.deepEqual(await Promise.all([contenderA.nextLine(), contenderB.nextLine()]), ["READY", "READY"]);

  contenderA.child.stdin.write("GO\n");
  contenderB.child.stdin.write("GO\n");

  const outcomes = (await Promise.all([contenderA.nextLine(), contenderB.nextLine()])).map(
    (line) => JSON.parse(line) as { pid: number; result: { status: string; startedAt?: string } },
  );
  const winners = outcomes.filter((outcome) => outcome.result.status === "started");
  const losers = outcomes.filter((outcome) => outcome.result.status === "already_running");
  assert.equal(winners.length, 1, `expected strictly 1 started contender, got ${JSON.stringify(outcomes)}`);
  assert.equal(losers.length, 1, `expected strictly 1 already_running contender, got ${JSON.stringify(outcomes)}`);
  assert.equal(losers[0]!.result.startedAt, winners[0]!.result.startedAt);
  const activeLease = sessionSyncRow(stateDir);
  assert.equal(activeLease?.status, "running");
  assert.match(activeLease?.owner ?? "", new RegExp(`^session-sync:${winners[0]!.pid}:`));

  contenderA.child.stdin.write("RELEASE\n");
  contenderB.child.stdin.write("RELEASE\n");
  const [exitA, exitB] = await Promise.all([contenderA.exited, contenderB.exited]);
  assert.equal(exitA, 0, contenderA.getStderr());
  assert.equal(exitB, 0, contenderB.getStderr());

  assert.equal(sessionSyncRow(stateDir)?.owner, null);
  const observer = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => observer.close());
  assert.equal((await observer.sessionSyncStatus(active.agentId)).status, "completed");
});

test("gateway_stop fences publication immediately and releases the drained session-sync lease with zero strikes", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-drain-");
  const stateDir = stateDirFor(stateRoot);
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  const events: string[] = [];
  let releaseSync!: () => void;
  const syncGate = new Promise<void>((resolve) => { releaseSync = resolve; });
  let syncStarted!: () => void;
  const syncEntered = new Promise<void>((resolve) => { syncStarted = resolve; });
  let persistError: unknown;
  let signalAborted: boolean | undefined;

  const originalCreate = QmdMemoryManager.prototype.start;
  const originalSync = QmdMemoryManager.prototype.syncSessions;
  const originalClose = QmdMemoryManager.prototype.close;
  QmdMemoryManager.prototype.start = async () => {};
  QmdMemoryManager.prototype.syncSessions = async (_force, _onPhase, options) => {
    events.push("sync:start");
    syncStarted();
    await syncGate;
    signalAborted = options?.signal?.aborted;
    try { options?.persist?.({ version: 1, sessions: {} }); } catch (error) { persistError = error; }
    events.push("sync:end");
    return emptyResult();
  };
  QmdMemoryManager.prototype.close = async () => {
    events.push("manager:close");
  };
  try {
    const started = await runtime.startSessionSync(active, true);
    assert.equal(started.status, "started");
    await syncEntered;
    assert.equal(sessionSyncRow(stateDir)?.status, "running");

    let closeDone = false;
    const closing = runtime.close().then(() => { closeDone = true; });
    const draining = sessionSyncRow(stateDir);
    assert.equal(draining?.status, "running");
    assert.ok(draining.owner && draining.leaseUntil > Date.now(), "the draining embed still owns the lease");
    await delay(20);
    assert.equal(closeDone, false, "runtime.close() still drains the owned session sync");
    assert.deepEqual(events, ["sync:start"]);

    releaseSync();
    await closing;
    const released = sessionSyncRow(stateDir);
    assert.deepEqual({ status: released?.status, owner: released?.owner, leaseUntil: released?.leaseUntil, strikes: released?.strikes },
      { status: "pending", owner: null, leaseUntil: 0, strikes: 0 });
    assert.deepEqual(events, ["sync:start", "sync:end", "manager:close"]);
    assert.equal(signalAborted, true);
    assert.match(String(persistError), /memory runtime is closing/, "a cancelled attempt cannot publish while draining");
    const status = await runtime.sessionSyncStatus(active.agentId);
    assert.equal(status.status, "failed");
    if (status.status === "failed") assert.equal(status.error, "session sync interrupted by Gateway restart");
    assert.equal(withWork(stateDir, (_work, state) => state.revision()), 0);

    assert.deepEqual(await runtime.getMemorySearchManager(active), { manager: null, error: "memory runtime is closing" });
    assert.deepEqual(await runtime.startSessionSync(active), { status: "unavailable", error: "memory runtime is closing" });
  } finally {
    releaseSync();
    await runtime.close();
    QmdMemoryManager.prototype.start = originalCreate;
    QmdMemoryManager.prototype.syncSessions = originalSync;
    QmdMemoryManager.prototype.close = originalClose;
  }

  // A restarted Gateway picks the released row straight back up (no lease expiry wait).
  const restarted = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  Object.defineProperty(restarted, "getMemorySearchManager", {
    value: async () => ({ manager: { async syncSessions() { return emptyResult(); } } }),
  });
  try {
    assert.equal((await restarted.startSessionSync(active)).status, "started");
    await waitFor(async () => (await restarted.sessionSyncStatus(active.agentId)).status === "completed", "restart sync");
  } finally { await restarted.close(); }
});

test("per-agent close withdraws admission before draining an accepted session sync", async (t) => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-agent-close-");
  const events: string[] = [];
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  let closeStarted!: () => void;
  const closeEntered = new Promise<void>((resolve) => { closeStarted = resolve; });
  let instanceCount = 0;
  let releaseSync!: () => void;
  const syncGate = new Promise<void>(resolve => { releaseSync = resolve; });
  let syncStarted!: () => void;
  const syncEntered = new Promise<void>(resolve => { syncStarted = resolve; });

  t.mock.method(QmdMemoryManager.prototype, "start", async () => {
    events.push(`start:${++instanceCount}`);
  });
  t.mock.method(QmdMemoryManager.prototype, "syncSessions", async () => {
    events.push("sync:start");
    syncStarted();
    await syncGate;
    events.push("sync:end");
    return emptyResult();
  });
  t.mock.method(QmdMemoryManager.prototype, "close", async () => {
    const id = instanceCount;
    events.push(`close:start:${id}`);
    if (id === 1) {
      closeStarted();
      await closeGate;
    }
    events.push(`close:end:${id}`);
  });

  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(async () => { releaseSync(); releaseClose(); await runtime.close(); });

  const first = await runtime.getMemorySearchManager(active);
  assert.ok(first.manager);
  assert.equal((await runtime.startSessionSync(active, true)).status, "started");
  await syncEntered;
  const closing = runtime.closeMemorySearchManager(active);
  const replacementLookup = runtime.getMemorySearchManager(active);
  let admitted = false;
  void replacementLookup.then(() => { admitted = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(admitted, false, "cannot admit the draining manager or a replacement");
  assert.deepEqual(await runtime.startSessionSync(active, true), { status: "unavailable", error: "memory manager is closing" });
  assert.deepEqual(events, ["start:1", "sync:start"]);
  releaseSync();
  await closeEntered;
  assert.equal(admitted, false, "admission remains withdrawn until manager cleanup finishes");

  releaseClose();
  await closing;
  const second = await replacementLookup;
  assert.ok(second.manager);
  assert.notEqual(second.manager, first.manager);
  assert.deepEqual(events, ["start:1", "sync:start", "sync:end", "close:start:1", "close:end:1", "start:2"]);
  assert.equal((await runtime.getMemorySearchManager(active)).manager, second.manager);
});

test("a fenced-out attempt (lease taken over) never publishes and the next sync recovers without restart", async (t) => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-fence-lost-");
  const stateDir = stateDirFor(stateRoot);
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close());
  let releaseSync!: () => void;
  const syncGate = new Promise<void>((resolve) => { releaseSync = resolve; });
  let persistError: unknown;
  let runs = 0;
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => ({
      manager: {
        async syncSessions(_force: boolean, _onPhase: unknown, options: { persist(manifest: unknown): void }) {
          runs += 1;
          if (runs === 1) {
            await syncGate;
            try { options.persist({ version: 1, sessions: {} }); } catch (error) { persistError = error; throw error; }
          } else {
            options.persist({ version: 1, sessions: {}, generation: 0 });
          }
          return emptyResult();
        },
      },
    }),
  });

  const first = await runtime.beginSessionSync(active, true);
  assert.equal(first.status, "started");
  await waitFor(() => runs === 1, "first run entered");
  // Another process interrupts and supersedes this attempt (bumps the fencing attempt).
  const owner = sessionSyncRow(stateDir)!.owner!;
  withWork(stateDir, work => work.interruptOwner(owner));
  releaseSync();
  assert.equal(await first.completion, "interrupted");
  assert.equal((await runtime.sessionSyncStatus(active.agentId)).status, "failed");
  assert.ok(persistError instanceof WorkFenceLostError);
  assert.equal(withWork(stateDir, (_work, state) => state.revision()), 0, "no manifest from the fenced attempt");

  const recovered = await runtime.beginSessionSync(active, true);
  assert.equal(recovered.status, "started");
  assert.equal(await recovered.completion, "completed");
  assert.equal(withWork(stateDir, (_work, state) => state.revision()), 1);
});

test("retires legacy Markdown, manifest, lock and status sidecars after the first SQLite-backed sync", async (t) => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-legacy-retire-");
  const stateDir = stateDirFor(stateRoot);
  await mkdir(join(stateDir, "sessions", "slack", "channel"), { recursive: true });
  await writeFile(join(stateDir, "sessions", "slack", "channel", "old.md"), "# Transcript\n\nplaintext\n");
  await writeFile(join(stateDir, "sessions-manifest.json"), JSON.stringify({ version: 1, sessions: {} }));
  await writeFile(join(stateDir, "session-sync-status.json"), JSON.stringify({ status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:01.000Z", ...emptyResult() }));
  await writeFile(join(stateDir, "session-sync.lock"), JSON.stringify({ pid: 1, token: "t", startedAt: "x" }));
  const legacyLock = new DatabaseSync(join(stateDir, "session-sync.lock.sqlite"));
  legacyLock.exec("CREATE TABLE session_sync_lease (id INTEGER PRIMARY KEY, pid INTEGER, token TEXT, started_at TEXT)");
  legacyLock.close();

  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close());
  assert.equal((await runtime.sessionSyncStatus(active.agentId)).status, "completed", "legacy receipt visible before upgrade");
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => ({
      manager: {
        async syncSessions(_force: boolean, _onPhase: unknown, options: { persist(manifest: unknown): void }) {
          options.persist({ version: 1, sessions: {}, generation: 0 });
          return emptyResult();
        },
      },
    }),
  });
  assert.equal((await runtime.startSessionSync(active, true)).status, "started");
  await waitFor(async () => (await runtime.sessionSyncStatus(active.agentId)).status === "completed", "upgrade sync");
  assert.deepEqual(listFiles(stateDir).filter(file => !file.startsWith(MEMORY_DATABASE)), []);
});

test("a fence lost mid-sync aborts the signal at the very next QMD write probe, before any heartbeat", async (t) => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-fence-probe-");
  const stateDir = stateDirFor(stateRoot);
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close());
  let observed: { before: boolean; after: boolean; reason: unknown } | undefined;
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => ({
      manager: {
        async syncSessions(_force: boolean, _onPhase: unknown, options: { signal: AbortSignal; beforeWrite(): void }) {
          options.beforeWrite();
          const before = options.signal.aborted;
          // Another process supersedes this attempt between two QMD writes.
          withWork(stateDir, work => work.interruptOwner(sessionSyncRow(stateDir)!.owner!));
          options.beforeWrite();
          observed = { before, after: options.signal.aborted, reason: options.signal.reason };
          options.signal.throwIfAborted();
          return emptyResult();
        },
      },
    }),
  });
  assert.equal((await runtime.startSessionSync(active, true)).status, "started");
  await waitFor(() => observed !== undefined, "probed sync");
  assert.equal(observed!.before, false, "a live fence never aborts");
  assert.equal(observed!.after, true, "fence loss aborts immediately");
  assert.ok(observed!.reason instanceof WorkFenceLostError);
});

test("legacy sidecars retire after a certified partial sync unless a failing window still has its disk projection", async (t) => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-legacy-partial-");
  const stateDir = stateDirFor(stateRoot);
  const projection = join(stateDir, "sessions", "slack", "channel", "frozen.md");
  await mkdir(join(stateDir, "sessions", "slack", "channel"), { recursive: true });
  await writeFile(projection, "# Transcript\n\nonly copy\n");
  await writeFile(join(stateDir, "sessions-manifest.json"), JSON.stringify({ version: 1, sessions: {} }));
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close());
  const frozen = { sessionId: "frozen", chatType: "channel", startedAt: 1000, sourceGeneration: "g", maxSeq: 1,
    activeEventCount: 1, sizeBytes: 1, projectionHash: "h", documentPath: "slack/channel/frozen.md", projectorVersion: 8 };
  let manifest: Record<string, unknown> = { version: 1, generation: 3, failedSessions: { frozen: "fp" }, sessions: { frozen } };
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => ({
      manager: {
        async syncSessions(_force: boolean, _onPhase: unknown, options: { persist(manifest: unknown): void }) {
          options.persist(manifest);
          return { ...emptyResult(), failed: 1 };
        },
      },
    }),
  });
  const sync = async (generation: number) => {
    assert.equal((await runtime.startSessionSync(active, true)).status, "started");
    await waitFor(async () => (await runtime.sessionSyncStatus(active.agentId)).status === "completed" &&
      withWork(stateDir, (_work, state) => state.readManifest().generation === generation), `sync ${generation}`);
  };
  await sync(3);
  assert.ok(lstatSync(projection, { throwIfNoEntry: false }), "the cold window's only plaintext copy is kept");
  assert.ok(lstatSync(join(stateDir, "sessions-manifest.json"), { throwIfNoEntry: false }));

  // The same persistent failure with no usable disk projection: the certified manifest retires every sidecar.
  await unlink(projection);
  manifest = { ...manifest, generation: 4 };
  await sync(4);
  assert.deepEqual(listFiles(stateDir).filter(file => !file.startsWith(MEMORY_DATABASE)), []);
});

test("prepareReload fences admissions, drains managers/syncs with error reporting, and resumes only if retained", async (t) => {
  const stateRoot = await tempDir(t, "unblock-memory-runtime-prepare-reload-");
  const runtime = new QmdMemoryRuntime(sessionCorpora, { stateRoot });
  t.after(() => runtime.close().catch(() => undefined));

  let starts = 0;
  let closes = 0;
  let failNextClose = false;
  t.mock.method(QmdMemoryManager.prototype, "start", async () => {
    starts += 1;
  });
  t.mock.method(QmdMemoryManager.prototype, "close", async () => {
    closes += 1;
    if (failNextClose) {
      failNextClose = false;
      throw new Error("manager close boom");
    }
  });

  const initial = await runtime.getMemorySearchManager(active);
  assert.ok(initial.manager);
  assert.equal(starts, 1);

  // Non-retiring reload (unrelated embedding providers) does not disturb QMD managers.
  const unrelated = runtime.prepareReload({ retireRuntime: false, retiringEmbeddingProviders: [] });
  assert.equal((await runtime.getMemorySearchManager(active)).manager, initial.manager);
  assert.deepEqual(await unrelated.drain(), { errors: [] });
  unrelated.resume();
  assert.equal(closes, 0);

  // Retiring reload synchronously fences manager and session sync admissions.
  failNextClose = true;
  const reload = runtime.prepareReload({ retireRuntime: true, retiringEmbeddingProviders: [] });
  assert.deepEqual(await runtime.getMemorySearchManager(active), {
    manager: null,
    error: "memory runtime is reloading",
  });
  assert.deepEqual(await runtime.startSessionSync(active, true), {
    status: "unavailable",
    error: "memory runtime is reloading",
  });
  assert.equal(starts, 1);

  const drained = await reload.drain();
  assert.equal(closes, 1);
  assert.ok(drained && drained.errors.length === 1);
  assert.match(String(drained.errors[0]), /manager close boom/);

  // Resume reopens admission only where an earlier manager's cleanup succeeded.
  reload.resume();
  reload.resume(); // Idempotent.
  const blocked = await runtime.getMemorySearchManager(active);
  assert.equal(blocked.manager, null);
  assert.match(blocked.error ?? "", /manager close boom/);
  assert.equal((await runtime.startSessionSync(active, true)).status, "unavailable");
  const resumed = await runtime.getMemorySearchManager({ ...active, agentId: "other" });
  assert.ok(resumed.manager);
  assert.notEqual(resumed.manager, initial.manager);
  assert.equal(starts, 2);

  // Permanent close() prevents a later resume() from reopening admission.
  const secondReload = runtime.prepareReload({ retireRuntime: true, retiringEmbeddingProviders: [] });
  await assert.rejects(runtime.close(), /manager close boom/);
  secondReload.resume();
  assert.deepEqual(await runtime.getMemorySearchManager(active), {
    manager: null,
    error: "memory runtime is closing",
  });
  assert.deepEqual(await runtime.startSessionSync(active), {
    status: "unavailable",
    error: "memory runtime is closing",
  });
});

test("closeAllMemorySearchManagers fences concurrent getMemorySearchManager attempts while draining", async (t) => {
  const events: string[] = [];
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  let closeStarted!: () => void;
  const closeEntered = new Promise<void>((resolve) => { closeStarted = resolve; });
  let starts = 0;

  t.mock.method(QmdMemoryManager.prototype, "start", async () => {
    events.push(`start:${++starts}`);
  });
  t.mock.method(QmdMemoryManager.prototype, "close", async () => {
    events.push("close:start");
    closeStarted();
    await closeGate;
    events.push("close:end");
  });

  const runtime = new QmdMemoryRuntime([]);
  t.after(() => runtime.close());

  const first = await runtime.getMemorySearchManager(active);
  assert.ok(first.manager);

  const closeAllPromise = runtime.closeAllMemorySearchManagers();
  await closeEntered;

  // Concurrent manager acquisitions (same agent and different agent) are fenced out while draining.
  assert.deepEqual(await runtime.getMemorySearchManager(active), {
    manager: null,
    error: "memory runtime is closing",
  });
  assert.deepEqual(await runtime.getMemorySearchManager({ cfg: {} as OpenClawConfig, agentId: "other" }), {
    manager: null,
    error: "memory runtime is closing",
  });
  assert.equal(starts, 1, "no new manager may be opened during closeAllMemorySearchManagers");

  releaseClose();
  await closeAllPromise;
  assert.deepEqual(events, ["start:1", "close:start", "close:end"]);

  // Because close() was not called, admission reopens after closeAllMemorySearchManagers finishes.
  const reopened = await runtime.getMemorySearchManager(active);
  assert.ok(reopened.manager);
  assert.notEqual(reopened.manager, first.manager);
  assert.equal(starts, 2);
});
