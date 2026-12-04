import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempDisposable, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { registerResponseAudit } from "../src/response-runtime.js";
import { resolveConfig } from "../src/config.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { ResponseAuditStore } from "../src/response-store.js";
import { responseCohort } from "../src/response-audit.js";
import { agentStateDir } from "../src/agent-paths.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { DatabaseSync } from "node:sqlite";
import { tempDir } from "./helpers/temp-dir.js";

test("response audit registers operator CLI even in metadata mode but schedules only with full opt-in", () => {
  for (const mode of ["cli-metadata", undefined] as const) {
    for (const enabled of [false, true]) {
      const hooks: string[] = [];
      let cli = 0;
      const api = { registrationMode: mode, registerCli() { cli++; }, on(name: string) { hooks.push(name); } } as unknown as OpenClawPluginApi;
      registerResponseAudit(api, resolveConfig({ responseAudit: { enabled, senderIds: ["owner"] } }));
      assert.equal(cli, 1);
      assert.deepEqual(hooks, mode !== "cli-metadata" && enabled ? ["gateway_start", "gateway_stop"] : []);
    }
  }
});

test("decision model opt-out and zero interval prevent response scheduling", () => {
  for (const overrides of [{ decisionModel: { enabled: false } }, { responseAudit: { enabled: true, senderIds: ["owner"], intervalMinutes: 0 } }]) {
    const api = { registerCli() {}, on() { assert.fail("must not schedule"); } } as unknown as OpenClawPluginApi;
    registerResponseAudit(api, resolveConfig({ responseAudit: { enabled: true, senderIds: ["owner"] }, ...overrides }));
  }
});

test("the report CLI sees legacy-only results, including old episodes when lookbackDays is zero", async t => {
  await using root = await mkdtempDisposable(join(tmpdir(), "response-report-"));
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = root.path;
  t.after(() => { if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = previous; });
  const config = resolveConfig({ responseAudit: { enabled: true, senderIds: ["owner"], lookbackDays: 0, intervalMinutes: 0 } });
  const storePath = join(agentStateDir("main"), MEMORY_DATABASE);
  await mkdir(dirname(storePath), { recursive: true });
  const legacyPath = join(dirname(storePath), "response-audit.sqlite");
  new ResponseAuditStore(legacyPath).close();
  const cohort = responseCohort(config.responseAudit, config.decisionModel.model, config.decisionModel.endpoint);
  {
    using db = new DatabaseSync(legacyPath);
    db.exec("DROP TABLE memory_schema"); // Match the legacy on-disk layout.
    db.prepare(`INSERT INTO response_results (cohort,id,session_id,input_hash,episode_at,active,status)
      VALUES (?, 'old', 's', 'hash', ?, 1, 'pending')`).run(cohort, Date.UTC(2020, 0, 1));
  }

  const commander = createRequire(import.meta.resolve("openclaw/plugin-sdk/session-store-runtime")).resolve("commander");
  const { Command } = await import(pathToFileURL(commander).href) as { Command: new () => { parseAsync(args: string[]): Promise<unknown> } };
  const program = new Command();
  const api = { registerCli(register: (context: unknown) => void) {
    register({ program, config: { agents: { entries: { main: { agentDir: root.path, workspace: root.path } } } } });
  } } as unknown as OpenClawPluginApi;
  const log = t.mock.method(console, "log", () => {});
  registerResponseAudit(api, config);
  await program.parseAsync(["node", "openclaw", "memory-responses", "report", "--episode", "old"]);
  const report = JSON.parse(String(log.mock.calls[0]?.arguments[0]));
  assert.equal(report.episode?.id, "old");
});

test("scheduler waits for its interval, prevents overlap, and cancels in-flight inference on stop", { timeout: 5000 }, async t => {
  const root = await tempDir(t, "response-runtime-");
  const agentDir = join(root, "agents/main/agent"); await mkdir(agentDir, { recursive: true });
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = previous; });
  const db = createAgentDatabase(join(agentDir, "openclaw-agent.sqlite")); t.after(() => db.close());
  insertSession(db, { sessionId: "s", chatType: "direct" });
  for (const [i, text] of ["Question", "Answer", "Thanks", "Welcome"].entries()) {
    const user = i % 2 === 0;
    const message = { role: user ? "user" : "assistant", content: text, stopReason: "stop",
      ...(user ? { __openclaw: { senderId: "owner", senderIdentity: { senderKind: "human" },
        transport: { channel: "slack", conversationRef: "conversation-s" } } } : {}) };
    db.prepare("INSERT INTO transcript_events VALUES(?,?,?,?)").run("s", i, JSON.stringify({ type: "message", message }), Date.now());
    db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?)").run("s", i, i, i);
  }
  const hooks = new Map<string, () => void | Promise<void>>();
  const api = { config: { agents: { entries: { main: { agentDir, workspace: root } } } }, registerCli() {},
    on(name: string, fn: () => void | Promise<void>) { hooks.set(name, fn); }, logger: { warn() {} } } as unknown as OpenClawPluginApi;
  let started!: () => void;
  const signals: (AbortSignal | null | undefined)[] = [];
  const ready = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
    signals.push(init.signal);
    if (signals.length === 3) started();
    return new Promise<Response>(() => {});
  });
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  registerResponseAudit(api, resolveConfig({ decisionModel: { apiKey: "fake" },
    responseAudit: { enabled: true, senderIds: ["owner"], intervalMinutes: 1 } }));
  await hooks.get("gateway_start")!();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(signals.length, 0);
  t.mock.timers.tick(60_000); await ready;
  t.mock.timers.tick(60_000); await Promise.resolve();
  assert.equal(signals.length, 3);
  await hooks.get("gateway_stop")!();
  assert.ok(signals.every(signal => signal?.aborted));
  t.mock.timers.tick(600_000); await Promise.resolve();
  assert.equal(signals.length, 3);
});

test("durable schedule survives reopen, claims once, catches up once and applies cadence changes", async t => {
  const root = await tempDir(t, "response-schedule-");
  const path = join(root, "audit.sqlite");
  let store = new ResponseAuditStore(path);
  assert.equal(store.claimScheduled(1000, 720_000), false);
  store.close();
  store = new ResponseAuditStore(path);
  try {
    assert.equal(store.claimScheduled(720_999, 720_000), false);
    assert.equal(store.claimScheduled(721_000, 720_000), true);
    const other = new ResponseAuditStore(path);
    try { assert.equal(other.claimScheduled(721_000, 720_000), false); }
    finally { other.close(); }
    assert.equal(store.claimScheduled(10_000_000, 720_000), true);
    assert.equal(store.claimScheduled(10_000_000, 720_000), false);
    // Shortening uses the last attempt, not now + the new interval.
    assert.equal(store.claimScheduled(10_060_000, 60_000), true);
    assert.equal(store.claimScheduled(10_120_000, 720_000), false);
    assert.equal(store.claimScheduled(10_780_000, 720_000), true);
  } finally { store.close(); }
});

test("Gateway restart catches up safely without credentials; absent, empty and unreadable keys never fetch", { timeout: 5000 }, async t => {
  const root = await tempDir(t, "response-no-key-");
  const previous = process.env.OPENCLAW_STATE_DIR;
  const previousKey = process.env.CODEX_LB_API_KEY;
  process.env.OPENCLAW_STATE_DIR = root;
  delete process.env.CODEX_LB_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = previous;
    if (previousKey === undefined) delete process.env.CODEX_LB_API_KEY; else process.env.CODEX_LB_API_KEY = previousKey;
  });
  const empty = join(root, "empty.env"); await writeFile(empty, "# no credentials\n");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("unexpected inference"); });
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const interval = 12 * 60 * 60_000;
  for (const [index, apiKeyFile] of [undefined, join(root, "missing.env"), empty, root].entries()) {
    const id = `agent${index}`;
    const path = join(root, "agents", id, "unblock-memory/unblock-memory.sqlite");
    const hooks = new Map<string, () => void | Promise<void>>();
    let warnings = 0;
    let warned!: () => void;
    const warning = new Promise<void>(resolve => { warned = resolve; });
    const api = { config: { agents: { entries: { [id]: { workspace: root } } } }, registerCli() {},
      on(name: string, fn: () => void | Promise<void>) { hooks.set(name, fn); },
      logger: { warn() { warnings++; warned(); } } } as unknown as OpenClawPluginApi;
    registerResponseAudit(api, resolveConfig({ decisionModel: { apiKeyFile },
      responseAudit: { enabled: true, senderIds: ["owner"], intervalMinutes: 720 } }));
    await hooks.get("gateway_start")!();
    await hooks.get("gateway_stop")!();
    const db = new DatabaseSync(path);
    try {
      const due = Number(db.prepare("SELECT next_due FROM response_schedule").get()!.next_due);
      t.mock.timers.tick(interval - 60_000);
      await hooks.get("gateway_start")!();
      await hooks.get("gateway_stop")!();
      assert.equal(Number(db.prepare("SELECT next_due FROM response_schedule").get()!.next_due), due);
      assert.equal(warnings, 0);
      // A long downtime still yields only one attempt; no source DB is needed without a key.
      t.mock.timers.tick(interval * 3);
      await hooks.get("gateway_start")!();
      await warning;
      assert.equal(warnings, 1);
      assert.equal(Number(db.prepare("SELECT next_due FROM response_schedule").get()!.next_due), Date.now() + interval);
      assert.equal(Number(db.prepare("SELECT COUNT(*) n FROM response_results").get()!.n), 0);
      assert.equal(calls, 0);
      await hooks.get("gateway_stop")!();
      await hooks.get("gateway_start")!();
      await hooks.get("gateway_stop")!();
      assert.equal(warnings, 1);
    } finally { db.close(); await hooks.get("gateway_stop")!(); }
  }
});

test("an unwritable audit store cannot fail Gateway start/stop or starve other agents", async t => {
  const root = await tempDir(t, "response-schedule-error-");
  await mkdir(join(root, "agents/broken"), { recursive: true });
  await writeFile(join(root, "agents/broken/unblock-memory"), "not a directory");
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = previous; });
  const hooks = new Map<string, () => void | Promise<void>>();
  let warnings = 0;
  const api = { config: { agents: { entries: { broken: {}, healthy: {} } } }, registerCli() {},
    on(name: string, fn: () => void | Promise<void>) { hooks.set(name, fn); },
    logger: { warn() { warnings++; } } } as unknown as OpenClawPluginApi;
  registerResponseAudit(api, resolveConfig({ responseAudit: { enabled: true, senderIds: ["owner"] } }));
  await hooks.get("gateway_start")!();
  await hooks.get("gateway_stop")!();
  assert.equal(warnings, 1);
  const db = new DatabaseSync(join(root, "agents/healthy/unblock-memory/unblock-memory.sqlite"));
  try { assert.equal(db.prepare("SELECT COUNT(*) n FROM response_schedule").get()!.n, 1); }
  finally { db.close(); }
});
