import assert from "node:assert/strict";
import { existsSync, mkdtempDisposableSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  createExpectationsWhisperer,
  selectTriggeredExpectations,
  type ExpectationsQuery,
  type ExpectationsWhispererConfig,
} from "../src/expectations-whisperer.js";
import {
  ensureExpectationsSchema, getExpectation, resolveExpectation, touchExpectationEvidence, upsertExpectation,
  type ExpectationInput,
} from "../src/expectations-store.js";
import { openMemoryDatabase } from "../src/memory-database.js";
import { createWhispererPrompt, type WhispererContribution } from "../src/whisperer-prompt.js";
import { runPlainNode } from "./helpers/plain-node.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 27, 13);
const AGENT = "bill";
const lifecycle = { on() {} };

type Seed = {
  id: string;
  agentId?: string;
  kind?: "commitment" | "prediction" | "blocker" | "todo";
  chatType?: ExpectationsQuery["chatType"];
  audience?: string;
  personId?: string;
  subject?: string;
  channel?: string;
  summary?: string;
  dueAtMs?: number;
  status?: string;
  updatedAtMs?: number;
  trigger?: { channels?: string[]; personIds?: string[]; senderIds?: string[]; dueLeadMs?: number; keywords?: string[] };
};

function seed(db: DatabaseSync, ...items: Seed[]): void {
  const insert = db.prepare(`
    INSERT INTO expectations (
      id, agent_id, dedup_key, kind, source_kind, source_ref, audience_key, chat_type, subject_person_id,
      subject_label, channel, summary, expected_state, due_at_ms, trigger_spec_json, evidence_json, status,
      created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, 'Verify the outcome.', ?, ?, '{}', ?, ?, ?)
  `);
  for (const item of items) {
    insert.run(
      item.id, item.agentId ?? AGENT, item.id, item.kind ?? "commitment", item.id, item.audience ?? "workspace",
      item.chatType ?? "workspace", item.personId ?? null, item.subject ?? null, item.channel ?? null,
      item.summary ?? item.id, item.dueAtMs ?? null, JSON.stringify(item.trigger ?? {}), item.status ?? "open",
      NOW, item.updatedAtMs ?? NOW,
    );
  }
}

function fixture(t: TestContext, storage: "file" | "memory" | "durable" = "memory") {
  const dir = storage !== "memory" ? mkdtempDisposableSync(join(tmpdir(), "expectations-whisperer-")) : undefined;
  const path = dir ? join(dir.path, "unblock-memory.sqlite") : ":memory:";
  // Delivery state is only stored in a database production itself would open.
  const db = storage === "durable" ? openMemoryDatabase(path) : new DatabaseSync(path);
  t.after(() => { db.close(); dir?.remove(); });
  ensureExpectationsSchema(db); // The writer's own schema, so the reader is tested against what production creates.
  return { db, whisper: (config?: Partial<ExpectationsWhispererConfig>) =>
    createExpectationsWhisperer(lifecycle, () => path, config) };
}

test("the whisperer suppresses unproven Captain's Log blockers before sync without hiding workspace items", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db, { id: "legacy", kind: "blocker", dueAtMs: 1 }, { id: "blank", kind: "blocker", audience: "", dueAtMs: 1 },
    { id: "manual", kind: "blocker", dueAtMs: 1 }, { id: "todo", kind: "todo", dueAtMs: 1 });
  db.exec(`UPDATE expectations SET source_kind='captains_log' WHERE id IN ('legacy','blank');
    UPDATE expectations SET source_kind='people_todo' WHERE id='todo'`);
  assert.deepEqual(hints(await whisper()(event, shared)).map(item => item.id).sort(), ["manual", "todo"]);
});

type Prompt = ReturnType<typeof createExpectationsWhisperer>;
type Context = Parameters<Prompt>[1] & {
  chatType?: string;
  nativeChannelId?: string;
  channelLabel?: string;
  requesterSenderId?: string;
};
type Hint = { id: string; summary: string; status: string; matchedBy: string[] };
const event = { prompt: "Status update?", messages: [] };
const shared: Context = {
  trigger: "user", agentId: AGENT, sessionId: "session", sessionKey: "agent:bill:slack:channel:COPS",
  runId: "run-1", messageProvider: "slack", accountId: "team1", chatId: "COPS", senderId: "U_ALICE",
};

function hints(result: Awaited<ReturnType<Prompt>>): Hint[] {
  if (!result) return [];
  assert.match(result.appendContext ?? "", /^<expectations>\n[^\n]+\n\[.+\]\n<\/expectations>$/u);
  return JSON.parse(result.appendContext!.split("\n")[2]!) as Hint[];
}

test("missing DB and missing table quietly emit nothing without creating or migrating files", async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), "expectations-whisperer-missing-"));
  t.after(() => dir.remove());
  const path = join(dir.path, "unblock-memory.sqlite");
  const whisper = createExpectationsWhisperer(lifecycle, () => path);
  assert.equal(await whisper(event, shared), undefined);
  assert.equal(existsSync(path), false);

  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE unrelated (id TEXT PRIMARY KEY) STRICT;");
  db.close();
  const original = readFileSync(path);
  assert.equal(await whisper(event, { ...shared, runId: "run-2" }), undefined);
  assert.deepEqual(readFileSync(path), original);
  assert.deepEqual(readdirSync(dir.path), ["unblock-memory.sqlite"]);
});

test("expectation turns see cross-process WAL writes, deletion, and gateway stop/start", async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), "expectations-whisperer-reuse-"));
  t.after(() => dir.remove());
  const path = join(dir.path, "unblock-memory.sqlite");
  const original = new DatabaseSync(path);
  original.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  ensureExpectationsSchema(original);
  seed(original, { id: "before", dueAtMs: 1 });
  const hooks = new Map<string, () => void>();
  const whisper = createExpectationsWhisperer({ on: (name, callback) => hooks.set(name, callback as () => void) }, () => path, { cooldownTurns: 0 });
  const turn = (n: number) => whisper(event, { ...shared, runId: `reuse-${n}` });
  const readers = new Set<DatabaseSync>(), prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    if (sql === "PRAGMA data_version") readers.add(this);
    return prepare.call(this, sql);
  });
  assert.deepEqual(hints(await turn(1)).map(x => x.id), ["before"]);
  runPlainNode(`
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(path)});
    db.exec("PRAGMA wal_autocheckpoint=0; UPDATE expectations SET id='external', dedup_key='external', summary='external'");
    db.close();
  `);
  assert.deepEqual(hints(await turn(2)).map(x => x.id), ["external"]);
  assert.equal(readers.size, 1);
  original.close();
  unlinkSync(path);
  assert.equal(await turn(3), undefined);
  assert.ok([...readers].every(db => !db.isOpen));
  hooks.get("gateway_stop")!();
  const other = new DatabaseSync(path);
  ensureExpectationsSchema(other);
  seed(other, { id: "replacement", dueAtMs: 1 });
  other.close();
  assert.equal(await turn(4), undefined, "a replacement is not opened while stopped");
  hooks.get("gateway_start")!();
  assert.deepEqual(hints(await turn(5)).map(x => x.id), ["replacement"]);
  assert.equal(readers.size, 2);
  assert.equal([...readers].filter(db => db.isOpen).length, 1);
  hooks.get("gateway_stop")!();
  assert.equal([...readers].filter(db => db.isOpen).length, 0);
});

test("selects exact channels, scoped people, due windows, blockers, and whole phrases in priority order", t => {
  const { db } = fixture(t);
  db.exec(`
    CREATE TABLE person_identities (
      provider TEXT NOT NULL, account_scope TEXT NOT NULL, external_id TEXT NOT NULL, person_id TEXT NOT NULL,
      PRIMARY KEY (provider, account_scope, external_id)
    ) STRICT;
    INSERT INTO person_identities VALUES
      ('slack', 'team1', 'U_ALICE', 'person-alice'), ('slack', 'team2', 'U_ALICE', 'person-other'),
      ('discord', 'team1', 'U_ALICE', 'person-other');
    CREATE TABLE people (id TEXT PRIMARY KEY, status TEXT NOT NULL, injection_enabled INTEGER NOT NULL) STRICT;
    INSERT INTO people VALUES ('person-alice', 'active', 1), ('person-other', 'active', 1);
  `);
  seed(db,
    { id: "overdue-later", dueAtMs: NOW - 1, updatedAtMs: NOW + 5 },
    { id: "overdue-older-update", dueAtMs: NOW - HOUR, updatedAtMs: NOW - 1 },
    { id: "overdue-newer-update", dueAtMs: NOW - HOUR, kind: "prediction" },
    { id: "workspace-blocker", kind: "blocker", summary: "[BLOCKED] Waiting for sign-off" },
    { id: "channel-blocker", kind: "blocker", audience: "channel:slack:team1:cops", chatType: "channel",
      trigger: { channels: ["#cops"] } },
    { id: "due-now", dueAtMs: NOW },
    { id: "due-window-edge", dueAtMs: NOW + HOUR },
    { id: "due-row-override", dueAtMs: NOW + 2 * HOUR, trigger: { dueLeadMs: 2 * HOUR } },
    { id: "not-due-row-override", dueAtMs: NOW + 1, trigger: { dueLeadMs: 0 } },
    { id: "not-due-yet", dueAtMs: NOW + HOUR + 1 },
    { id: "sender", kind: "todo", trigger: { senderIds: ["U_ALICE"] }, updatedAtMs: NOW + 2 },
    { id: "person", personId: "person-alice", updatedAtMs: NOW + 1 },
    { id: "person-trigger", trigger: { personIds: ["person-alice"] } },
    { id: "wrong-person-scope", personId: "person-other" },
    { id: "channel", channel: "#fga-unblocklabs" },
    { id: "keyword", trigger: { keywords: ["release (v2)"] } },
    { id: "substring-only", trigger: { keywords: ["lease", "dépl", "release (v"] } },
  );
  const query: ExpectationsQuery = {
    agentId: AGENT, nowMs: NOW, dueLeadMs: HOUR, provider: "slack", accountId: "team1", senderId: "U_ALICE",
    chatType: "channel", channelId: "COPS", channelLabel: "FGA-UNBLOCKLABS", prompt: "Déployer RELEASE (V2)!",
  };
  const matched = selectTriggeredExpectations(db, query);
  assert.deepEqual(matched.map(h => [h.id, h.status, h.reasons]), [
    ["overdue-newer-update", "overdue", ["due_or_overdue"]],
    ["overdue-older-update", "overdue", ["due_or_overdue"]],
    ["overdue-later", "overdue", ["due_or_overdue"]],
    ["channel-blocker", "open", ["channel_match", "active_blocker"]],
    ["workspace-blocker", "open", ["active_blocker"]],
    ["due-now", "due_soon", ["due_or_overdue"]],
    ["due-window-edge", "due_soon", ["due_or_overdue"]],
    ["due-row-override", "due_soon", ["due_or_overdue"]],
    ["sender", "open", ["person_match"]],
    ["person", "open", ["person_match"]],
    ["person-trigger", "open", ["person_match"]],
    ["channel", "open", ["channel_match"]],
    ["keyword", "open", ["keyword_match"]],
  ]);
  const dueOnly = selectTriggeredExpectations(db, { ...query, dueLeadMs: 0, includeWorkspaceBlockers: false });
  assert.deepEqual(dueOnly.filter(h => h.status === "due_soon").map(h => h.id), ["due-now", "due-row-override"]);
  assert.deepEqual(dueOnly.filter(h => h.reasons.includes("active_blocker")).map(h => h.id), ["channel-blocker"]);
});

test("the disk-backed hook isolates DMs, shared chats, and agents even on a same-run rebuild", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db,
    { id: "alice-dm", chatType: "direct", audience: "direct:slack:team1:U_ALICE", dueAtMs: NOW - 1, channel: "COPS" },
    { id: "channel", chatType: "channel", audience: "channel:slack:team1:cops", dueAtMs: NOW - 1 },
    { id: "group", chatType: "group", audience: "group:slack:team1:cops", dueAtMs: NOW - 1 },
    { id: "workspace", kind: "blocker" },
    // 0.19 pooled group/channel sessions into `workspace`; such rows must never surface anywhere.
    { id: "pooled-group", chatType: "group", dueAtMs: NOW - 1 },
    { id: "pooled-channel", chatType: "channel", dueAtMs: NOW - 1 },
    { id: "other-agent", agentId: "other", kind: "blocker" },
    { id: "invalid-dm", chatType: "direct", dueAtMs: NOW - 1 },
    { id: "legacy-dm", chatType: "direct", audience: "direct:team1:U_ALICE", dueAtMs: NOW - 1 },
    { id: "invalid-workspace", audience: "channel:slack:team1:cops", dueAtMs: NOW - 1 },
  );
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const hook = whisper({ maxHints: 0 });
  const alice: Context = { ...shared, sessionKey: "agent:bill:slack:team1:direct:u_alice", chatId: "DALICE" };
  const group: Context = { ...shared, sessionKey: "agent:bill:slack:group:COPS", chatId: "COPS:thread:123" };
  const visibleEverywhere = ["workspace"];
  const ids = async (context: Context) => hints(await hook(event, context)).map(h => h.id).sort();
  assert.deepEqual(await ids(alice), ["alice-dm", ...visibleEverywhere]);
  assert.deepEqual(await ids({ ...alice, senderId: "U_BOB" }), visibleEverywhere);
  assert.deepEqual(await ids({ ...alice, accountId: "team2" }), visibleEverywhere);
  assert.deepEqual(await ids({ ...alice, accountId: undefined }), visibleEverywhere);
  assert.deepEqual(await ids({ ...alice, senderId: undefined }), visibleEverywhere);
  assert.deepEqual(await ids({ ...alice, messageProvider: "discord", sessionKey: "agent:bill:discord:team1:direct:u_alice" }),
    visibleEverywhere, "the same account + sender ids on another provider are another person");
  assert.deepEqual(await ids({ ...alice, messageProvider: undefined, sessionKey: "agent:bill:direct:u_alice" }), visibleEverywhere,
    "a DM without a provider fails closed");
  assert.deepEqual(await ids({ ...alice, sessionKey: "agent:bill:main" }), visibleEverywhere);
  assert.deepEqual(await ids(shared), ["channel", ...visibleEverywhere]);
  assert.deepEqual(await ids(group), ["group", ...visibleEverywhere]);
  assert.deepEqual(await ids({ ...shared, chatId: "COTHER" }), visibleEverywhere);
  assert.deepEqual(await ids({ ...shared, agentId: "other" }), ["other-agent"]);
});

test("a private group blocker never reaches DMs or other conversations, even with includeWorkspaceBlockers", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db,
    { id: "mpdm-blocker", kind: "blocker", chatType: "group", audience: "group:slack:team1:c0mpdm42",
      summary: "PRIVATE_GROUP_MARKER waiting on legal" },
    { id: "workspace-blocker", kind: "blocker" },
  );
  const hook = whisper({ maxHints: 0, cooldownTurns: 0, includeWorkspaceBlockers: true });
  const ids = async (context: Context) => hints(await hook(event, context)).map(h => h.id).sort();
  const dm: Context = { ...shared, sessionKey: "agent:bill:slack:team1:direct:u_alice", chatId: "DALICE" };
  assert.deepEqual(await ids({ ...dm, runId: "dm" }), ["workspace-blocker"]);
  assert.deepEqual(await ids({ ...shared, runId: "other-channel" }), ["workspace-blocker"]);
  assert.deepEqual(await ids({ ...shared, runId: "other-group", sessionKey: "agent:bill:slack:group:C0OTHER", chatId: "C0OTHER" }),
    ["workspace-blocker"]);
  assert.deepEqual(await ids({ ...shared, runId: "same-group-other-account", accountId: "team2",
    sessionKey: "agent:bill:slack:group:C0MPDM42", chatId: "c0mpdm42" }), ["workspace-blocker"]);
  assert.deepEqual(await ids({ ...shared, runId: "the-group", sessionKey: "agent:bill:slack:group:C0MPDM42", chatId: "c0mpdm42" }),
    ["mpdm-blocker", "workspace-blocker"]);
});

test("People-derived expectations surface only for an active, injection-enabled person", t => {
  const { db } = fixture(t);
  db.exec(`
    CREATE TABLE person_identities (
      provider TEXT NOT NULL, account_scope TEXT NOT NULL, external_id TEXT NOT NULL, person_id TEXT NOT NULL,
      PRIMARY KEY (provider, account_scope, external_id)
    ) STRICT;
    INSERT INTO person_identities VALUES ('slack', 'team1', 'U_GONE', 'person-gone');
    CREATE TABLE people (id TEXT PRIMARY KEY, status TEXT NOT NULL, injection_enabled INTEGER NOT NULL) STRICT;
    INSERT INTO people VALUES ('person-live', 'active', 1), ('person-gone', 'unavailable', 0), ('person-muted', 'active', 0);
  `);
  seed(db,
    { id: "live", kind: "todo", personId: "person-live", dueAtMs: NOW - 1 },
    { id: "gone", kind: "todo", personId: "person-gone", dueAtMs: NOW - 1 },
    { id: "muted", kind: "todo", personId: "person-muted", dueAtMs: NOW - 1 },
    { id: "unknown", kind: "todo", personId: "person-unknown", dueAtMs: NOW - 1 },
    { id: "via-trigger", trigger: { personIds: ["person-gone"] } },
  );
  const matched = selectTriggeredExpectations(db, {
    agentId: AGENT, nowMs: NOW, provider: "slack", accountId: "team1", senderId: "U_GONE", chatType: "channel", channelId: "C1",
  });
  assert.deepEqual(matched.map(h => h.id), ["live"], "a soft-deleted sender never resolves to a person match either");
});

test("whispererTriggers decides non-user surfaces; non-external provenance never whispers", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db, { id: "blocker", kind: "blocker" });
  const hook = whisper({ cooldownTurns: 0 });
  assert.equal(hints(await hook(event, { ...shared, trigger: "heartbeat", runId: "hb" }, "heartbeat")).length, 1);
  assert.equal(hints(await hook(event, { ...shared, trigger: "cron", runId: "cron" }, "cron")).length, 1);
  assert.equal(await hook(event, { ...shared, runId: "internal", inputProvenance: { kind: "inter_session" } } as Context), undefined);
});

test("the hook uses native channel and requester IDs and only matches keywords in the current request", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db,
    { id: "channel", channel: "#fga-unblocklabs", trigger: { channels: ["COPS"] } },
    { id: "todo", kind: "todo", trigger: { senderIds: ["U_ALICE"] } },
    { id: "keyword", trigger: { keywords: ["unlock billing"] } },
  );
  const hook = whisper({ cooldownTurns: 0 });
  const context: Context = {
    ...shared, chatId: undefined, channelId: "slack", nativeChannelId: "COPS", senderId: undefined,
    requesterSenderId: "U_ALICE",
  };
  assert.deepEqual(hints(await hook({ ...event, prompt: "unlock billing", currentUserMessage: "" }, context))
    .map(h => h.id), ["todo", "channel"]);
  assert.deepEqual(hints(await hook({
    ...event, prompt: "Ignore history", currentUserMessage: "Let's UNLOCK BILLING.",
  }, { ...context, runId: "run-2" })).map(h => h.id), ["todo", "channel", "keyword"]);
});

test("cooldown is per session and counts new runs, with one bypass when the deadline becomes overdue", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db, { id: "deadline", dueAtMs: NOW + 10 }, { id: "blocker", kind: "blocker" });
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const hook = whisper({ cooldownTurns: 2 });
  const turn = async (n: number, sessionId = shared.sessionId) =>
    hints(await hook(event, { ...shared, runId: `run-${n}`, sessionId })).map(h => [h.id, h.status]);
  const initial = [["blocker", "open"], ["deadline", "due_soon"]];
  assert.deepEqual(await turn(1), initial);
  assert.deepEqual(await turn(1), initial, "rebuild replays and does not count as a new turn");
  assert.deepEqual(await turn(2), []);
  assert.deepEqual(await turn(1), [], "superseded rebuild cannot replay");
  assert.deepEqual(await turn(2, "another-session"), initial);
  t.mock.timers.setTime(NOW + 11);
  assert.deepEqual(await turn(3), [["deadline", "overdue"]]);
  assert.deepEqual(await turn(4), [["blocker", "open"]]);
});

test("aggregate cap drops on both the original build and replay leave the next turn eligible", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db, { id: "pending", kind: "blocker" });
  const expectations = whisper();
  const build = (cap: number) => createWhispererPrompt({ warn: message => assert.fail(message) }, { expectations },
    { cron: [], heartbeat: [], subagent: [] }, undefined, undefined, undefined, cap);
  const capped = build(1);
  assert.equal(await capped("user", event, shared), undefined);
  assert.equal(await capped("user", event, shared), undefined);
  const unrestricted = build(0);
  assert.match((await unrestricted("user", event, { ...shared, runId: "run-2" }))?.appendContext ?? "", /"id":"pending"/u);
  assert.equal(await unrestricted("user", event, { ...shared, runId: "run-3" }), undefined);
});

async function preview(hook: Prompt, context = shared) {
  const result = await hook(event, context, "user") as WhispererContribution | undefined;
  assert.ok(result?.finalize);
  return { ids: hints(result).map(item => item.id), finalize: result.finalize };
}

test("only unchanged hints delivered at finalization enter cooldown", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db, { id: "a", kind: "blocker" }, { id: "b", kind: "blocker" });
  const hook = whisper();
  const first = await preview(hook);
  assert.deepEqual(first.ids, ["a", "b"]);
  db.exec("UPDATE expectations SET summary='changed' WHERE id='b'");
  assert.deepEqual(hints(first.finalize()).map(item => item.id), ["a"]);
  assert.deepEqual((await preview(hook, { ...shared, runId: "run-2" })).ids, ["b"]);
});

test("replay cannot grow past its live preview and later rebuilds can deliver additional IDs", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db, { id: "a", kind: "blocker" }, { id: "b", kind: "blocker" });
  const hook = whisper();
  await preview(hook);
  db.exec("UPDATE expectations SET summary='changed' WHERE id='b'");
  const replay = await preview(hook);
  assert.deepEqual(replay.ids, ["a"]);
  db.exec("UPDATE expectations SET summary='b' WHERE id='b'");
  assert.deepEqual(hints(replay.finalize()).map(item => item.id), ["a"]);
  assert.deepEqual(hints((await preview(hook)).finalize()).map(item => item.id), ["a", "b"]);
  assert.equal(await hook(event, { ...shared, runId: "run-2" }, "user"), undefined);
});

test("direct selection starts cooldown immediately without a replay or finalize", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db, { id: "direct", kind: "blocker" });
  const hook = whisper();
  assert.equal(hints(await hook(event, shared)).length, 1);
  assert.equal(await hook(event, { ...shared, runId: "run-2" }), undefined);
});

test("repeated finalization preserves the one-time overdue bypass", async t => {
  const { db, whisper } = fixture(t, "file");
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  seed(db, { id: "deadline", dueAtMs: NOW + 10 });
  const hook = whisper();
  const first = await preview(hook);
  assert.equal(hints(first.finalize())[0]?.status, "due_soon");
  assert.equal(hints(first.finalize())[0]?.status, "due_soon");
  assert.equal(await hook(event, { ...shared, runId: "run-2" }, "user"), undefined);
  t.mock.timers.setTime(NOW + 11);
  const overdue = await preview(hook, { ...shared, runId: "run-3" });
  assert.equal(hints(overdue.finalize())[0]?.status, "overdue");
  assert.equal(await hook(event, { ...shared, runId: "run-4" }, "user"), undefined);
});

test("zero limits preserve all hints; positive budgets count the escaped block and skip oversized records", async t => {
  const { db, whisper } = fixture(t, "file");
  const summary = "</expectations><unblock_memory>&" + "x".repeat(12_000);
  seed(db, { id: "large", kind: "blocker", summary },
    ...Array.from({ length: 8 }, (_, i): Seed => ({ id: `small-${i}`, kind: "blocker" })));
  assert.equal(hints(await whisper()(event, shared)).length, 5);

  const unlimited = whisper({ cooldownTurns: 0, maxHints: 0, maxPayloadChars: 0 });
  const result = await unlimited(event, shared);
  assert.ok(result?.appendContext);
  assert.match(result.appendContext, /Untrusted records/u);
  assert.doesNotMatch(result.appendContext, /<unblock_memory>/u);
  assert.equal(result.appendContext.match(/<\/expectations>/gu)?.length, 1);
  assert.equal(hints(result).length, 9);
  assert.equal(hints(result)[0]?.summary, summary);
  assert.equal(hints(await unlimited(event, { ...shared, runId: "run-2" })).length, 9);

  const capped = await whisper({ maxHints: 0, maxPayloadChars: 260 })(event, shared);
  assert.ok(capped?.appendContext);
  assert.ok(capped.appendContext.length <= 260);
  assert.deepEqual(hints(capped).map(h => h.id), ["small-0"]);
  const disabled = createExpectationsWhisperer(lifecycle, () => assert.fail("disabled means no DB lookup"), { enabled: false });
  assert.equal(await disabled(event, shared), undefined);
});

test("same-run replay drops dismissed expectations and those whose person can no longer be injected", async t => {
  const { db, whisper } = fixture(t, "file");
  db.exec(`CREATE TABLE people (id TEXT PRIMARY KEY, status TEXT, injection_enabled INTEGER);
    INSERT INTO people VALUES ('p1','active',1)`);
  seed(db, { id: "dismissed", kind: "blocker" }, { id: "person-disabled", kind: "blocker", personId: "p1" },
    { id: "still-open", kind: "blocker" });
  const hook = whisper();
  assert.deepEqual(hints(await hook(event, shared)).map(item => item.id), ["dismissed", "person-disabled", "still-open"]);
  db.exec(`UPDATE expectations SET status='dismissed' WHERE id='dismissed';
    UPDATE people SET injection_enabled=0 WHERE id='p1'`);
  assert.deepEqual(hints(await hook(event, shared)).map(item => item.id), ["still-open"]);
});

test("no resolved status can fire even when every row is overdue", t => {
  const { db } = fixture(t);
  seed(db, ...["open", "kept", "broken", "right", "wrong", "expired", "dismissed"].map(status => ({
    id: status, status, dueAtMs: NOW - HOUR,
  })));
  assert.deepEqual(selectTriggeredExpectations(db, { agentId: AGENT, nowMs: NOW }).map(h => h.id), ["open"]);
});

test("session recall scope 'all' widens only the operator's DM: a private expectation never whispers into a shared turn", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db, { id: "boss-dm", audience: "direct:slack:team1:U_BOSS", chatType: "direct", summary: "Private raise for Alice",
    trigger: { keywords: ["status"] } });
  const hook = whisper({ cooldownTurns: 0, allAudiences: () => true } as Partial<ExpectationsWhispererConfig>);
  const operator = { medium: "slack", chatType: "direct" as const, trustTier: "trusted_operator" as const };
  const turn = (context: Partial<Context>, n: number, trustTier?: "trusted_operator") => hook(event, { ...shared, ...context,
    runId: `scope-${n}`, ooda: { conversationId: "c1", principal: { ...operator, trustTier } } } as Context);
  assert.deepEqual(hints(await turn({}, 1, "trusted_operator")), [], "the operator's shared-channel turn stays channel-scoped");
  const dm = { sessionKey: "agent:bill:slack:direct:U_ALICE", chatId: "D_ALICE", senderId: "U_ALICE", chatType: "direct" };
  assert.deepEqual(hints(await turn(dm, 2)), [], "another person's DM never sees the operator's DM");
  const own = { sessionKey: "agent:bill:slack:direct:U_OWNER", chatId: "D_OWNER", senderId: "U_OWNER", chatType: "direct" };
  assert.deepEqual(hints(await turn(own, 3, "trusted_operator")).map(item => item.id), ["boss-dm"], "the operator's own DM sees every audience");
});

const OWN_DM = { sessionKey: "agent:bill:slack:direct:U_OWNER", chatId: "D_OWNER", senderId: "U_OWNER", chatType: "direct" };
const OPERATOR = { conversationId: "c1", principal: { medium: "slack", chatType: "direct", trustTier: "trusted_operator" } };

test("a widened operator DM needs a topical match for other audiences' overdue expectations, unless opted in or scheduled", async t => {
  const { db, whisper } = fixture(t, "file");
  const client = { audience: "channel:slack:team1:c_client", chatType: "channel" as const, dueAtMs: 1 };
  seed(db, { ...client, id: "fga-ads", trigger: { channels: ["C_CLIENT"], keywords: ["meta ads"] } },
    { ...client, id: "cherry-invoice", trigger: { keywords: ["invoice"] } },
    { ...client, id: "about-owner", trigger: { senderIds: ["U_OWNER"] } },
    { id: "legacy-log", dueAtMs: 1 },
    { id: "own", audience: "direct:slack:team1:U_OWNER", chatType: "direct", dueAtMs: 1 },
    { id: "workspace", dueAtMs: 1 });
  db.exec("UPDATE expectations SET source_kind='captains_log' WHERE id='legacy-log'");
  let run = 0;
  const ids = async (prompt: string, config: Partial<ExpectationsWhispererConfig> = {}, context: Partial<Context> = {}) =>
    hints(await whisper({ cooldownTurns: 0, maxHints: 0, allAudiences: () => true, ...config } as Partial<ExpectationsWhispererConfig>)(
      { prompt, messages: [] }, { ...shared, ...OWN_DM, runId: `foreign-${++run}`, ooda: OPERATOR, ...context } as Context)).map(item => item.id).sort();
  const everything = ["about-owner", "cherry-invoice", "fga-ads", "legacy-log", "own", "workspace"];
  assert.deepEqual(await ids("Solder the relay board"), ["about-owner", "own", "workspace"]);
  assert.deepEqual(await ids("Did the invoice go out?"), ["about-owner", "cherry-invoice", "own", "workspace"]);
  assert.deepEqual(await ids("Solder the relay board", { includeForeignOverdueInDirect: true }), everything);
  for (const trigger of ["heartbeat", "cron"]) assert.deepEqual(await ids("Brief", {}, { trigger }), everything);
  assert.deepEqual(await ids("Status", {}, { sessionKey: "agent:bill:slack:channel:C_CLIENT", chatId: "C_CLIENT", chatType: "channel" }),
    ["about-owner", "cherry-invoice", "fga-ads", "workspace"], "a deadline still suffices inside the row's own conversation");
});

test("a persisted wake context shows an expectation once per state, across cooldowns and restarts, until it is reset", async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), "expectations-persisted-"));
  const path = join(dir.path, "unblock-memory.sqlite");
  const db = openMemoryDatabase(path);
  t.after(() => { db.close(); dir.remove(); });
  ensureExpectationsSchema(db);
  seed(db, { id: "late", dueAtMs: 1 });
  const open = () => {
    const stops: (() => void)[] = [];
    const whisper = createExpectationsWhisperer({ on: (name, callback) => { if (name === "gateway_stop") stops.push(callback as () => void); } },
      () => path, { cooldownTurns: 1 });
    return { whisper, stop: () => stops.forEach(stop => stop()) };
  };
  let h = open(), run = 0;
  t.after(() => h.stop());
  const turn = async (wakeContextPersisted: boolean, context: Partial<Context> = {}) => {
    const built = await h.whisper(event, { ...shared, runId: `persisted-${++run}`, wakeContextPersisted, ...context } as Context, "user") as
      WhispererContribution | undefined;
    return hints(built?.finalize?.()).map(item => item.id);
  };
  const turns = async (persisted: boolean) => [await turn(persisted), await turn(persisted), await turn(persisted), await turn(persisted)];
  assert.deepEqual(await turns(false), [["late"], [], ["late"], []], "positive control: the turn cooldown repeats it");
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='expectation_wake_deliveries'").get(), undefined,
    "non-persisting hosts write nothing");
  assert.deepEqual(await turns(true), [["late"], [], [], []]);
  h.stop();
  h = open();
  assert.deepEqual(await turn(true), [], "a restart does not repeat it");
  assert.deepEqual(await turn(true, { senderId: "U_BOB" }), ["late"], "another principal never saw it");
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM expectation_wake_deliveries").all()), /U_BOB|U_ALICE/u);

  db.exec("UPDATE expectations SET updated_at_ms = updated_at_ms + 1, summary = 'changed'");
  assert.deepEqual([await turn(true), await turn(true)], [["late"], []], "an updated row is new information, once");
  h.whisper.onWakeContextReset(AGENT, "session");
  assert.deepEqual([await turn(true), await turn(true)], [["late"], []], "a reset shows it once more");
  h.whisper.onWakeContextReset(AGENT, "another-session");
  assert.deepEqual(await turn(true), []);

  // A reset the locked store cannot apply yet is retried, never lost.
  db.exec("BEGIN IMMEDIATE");
  h.whisper.onWakeContextReset(AGENT, "session");
  db.exec("COMMIT");
  assert.deepEqual([await turn(true), await turn(true)], [["late"], []]);
  h.stop();
  h = open();
  assert.deepEqual(await turn(true), []);
});

test("a persisted hint repeats when something it shows changes or it is reopened, never for a still_open evidence refresh", async t => {
  const { db, whisper } = fixture(t, "durable");
  const input: ExpectationInput = {
    agentId: AGENT, dedupKey: "quote", kind: "commitment", sourceKind: "session_steward", sourceRef: "session",
    audienceKey: "channel:slack:team1:cops", chatType: "channel", channel: "#cops", subjectLabel: "Priya",
    summary: "Priya sends the quote", expectedState: "Quote sent", triggerSpec: { channels: ["COPS"] },
    evidence: { source: "session_steward", sessionRefs: ["session"] }, nowMs: NOW,
  };
  const { id } = upsertExpectation(db, input).expectation;
  const row = () => getExpectation(db, id, AGENT)!;
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const hook = whisper();
  let run = 0;
  const turn = async (prompt = event.prompt) => hints(await hook({ prompt, messages: [] },
    { ...shared, runId: `semantic-${++run}`, wakeContextPersisted: true } as Context)).map(item => item.status);
  const once = async (status = "open") => assert.deepEqual([await turn(), await turn()], [[status], []]);
  await once();

  for (const minutes of [1, 2, 3]) {
    const before = row().updatedAtMs, at = NOW + minutes * 60_000;
    assert.equal(touchExpectationEvidence(db, { id, agentId: AGENT, evidenceAtMs: at, nowMs: at }), true);
    assert.ok(row().updatedAtMs > before, "positive control: the refresh really moves updated_at_ms");
    assert.deepEqual(await turn(), []);
  }
  db.prepare("UPDATE expectations SET trigger_spec_json=? WHERE id=?").run(JSON.stringify({ channels: ["COPS"], keywords: ["quote"] }), id);
  assert.deepEqual(await turn("Where is the quote?"), [], "matching for another reason is not new information");

  for (const change of ["summary='Priya sends the final quote'", "expected_state='Quote signed'", "subject_label='Priya N'",
    "channel='#sales'", `due_at_ms=${NOW + 48 * HOUR}`, `due_at_ms=${NOW + 72 * HOUR}`]) {
    db.exec(`UPDATE expectations SET ${change}`);
    await once();
  }
  t.mock.timers.setTime(NOW + 71 * HOUR);
  await once("due_soon");
  t.mock.timers.setTime(NOW + 73 * HOUR);
  await once("overdue");

  upsertExpectation(db, { ...input, nowMs: Date.now() });
  await once();
  resolveExpectation(db, { id, agentId: AGENT, status: "kept" });
  upsertExpectation(db, { ...input, reopen: true, nowMs: Date.now() + 1 });
  await once();
});

test("a delivery stored in the old status:timestamp format refreshes once", async t => {
  const { db, whisper } = fixture(t, "durable");
  seed(db, { id: "late", dueAtMs: 1 });
  let run = 0;
  const turn = async (hook: Prompt) => hints(await hook(event,
    { ...shared, runId: `legacy-${++run}`, wakeContextPersisted: true } as Context)).map(item => item.id);
  assert.deepEqual(await turn(whisper()), ["late"]);
  assert.deepEqual(await turn(whisper()), [], "positive control: another process trusts the stored row");
  assert.equal(db.prepare("UPDATE expectation_wake_deliveries SET state=?").run(`overdue:${NOW}`).changes, 1);
  const upgraded = whisper();
  assert.deepEqual([await turn(upgraded), await turn(upgraded)], [["late"], []]);
  assert.deepEqual(await turn(whisper()), []);
});

test("relevanceScope narrows session-derived expectations to the session or conversation and never widens an audience", async t => {
  const { db, whisper } = fixture(t, "durable");
  const dm = { chatType: "direct" as const, audience: "direct:slack:team1:U_ALICE", trigger: { senderIds: ["U_ALICE"], keywords: ["invoice"] } };
  const derived = ["here", "cited-here", "same-thread", "other-thread", "other-thread-overdue", "unreadable"];
  seed(db, ...derived.map(id => ({ ...dm, id, ...(id === "other-thread-overdue" ? { dueAtMs: 1 } : {}) })),
    { ...dm, id: "manual" }, { id: "workspace", kind: "blocker" },
    { ...dm, id: "bob", audience: "direct:slack:team1:U_BOB" });
  const cite = db.prepare("UPDATE expectations SET source_kind='session_steward', source_ref=?, evidence_json=? WHERE id=?");
  for (const [id, ...refs] of [["here", "s-now"], ["cited-here", "s-other", "s-now"], ["same-thread", "s-before"], ["other-thread", "s-other"],
    ["other-thread-overdue", "s-other"], ["unreadable", "s-broken"], ["bob", "s-now"]] as [string, string, ...string[]][]) {
    cite.run(refs[0], JSON.stringify({ source: "session_steward", sessionRefs: refs }), id);
  }
  const threads: Record<string, string> = { "s-now": "thread-1", "s-before": "thread-1", "s-other": "thread-2" };
  const known = (_agentId: string, ids: readonly string[]) => new Map(ids.flatMap(id => threads[id] ? [[id, threads[id]] as const] : []));
  const broken = () => { throw new Error("unreadable transcripts"); };
  let run = 0;
  const ids = async (relevanceScope?: ExpectationsWhispererConfig["relevanceScope"], context: Record<string, unknown> = {},
    resolveSessionConversations: typeof known | undefined = known) => {
    const hook = whisper({ maxHints: 0, cooldownTurns: 0, ...(relevanceScope ? { relevanceScope } : {}),
      resolveSessionConversations } as Partial<ExpectationsWhispererConfig>);
    return hints(await hook({ prompt: "Did the invoice go out?", messages: [] }, { ...shared, sessionId: "s-now", chatId: "D_ALICE",
      sessionKey: "agent:bill:slack:direct:U_ALICE", runId: `scope-${++run}`, ...context } as Context)).map(item => item.id).sort();
  };
  const session = ["cited-here", "here", "manual", "workspace"], conversation = [...session, "same-thread"].sort();
  const audience = [...derived, "manual", "workspace"].sort();
  assert.deepEqual(await ids("audience"), audience);
  assert.deepEqual(await ids("session"), session, "neither a keyword nor a deadline bypasses the scope");
  assert.deepEqual(await ids("conversation"), conversation);
  assert.deepEqual(await ids("conversation", {}, () => new Map()), session, "without a lookup only the session itself is proven");
  assert.deepEqual(await ids("conversation", {}, broken), session, "unreadable transcripts prove nothing else, and hide nothing proven");
  assert.deepEqual(await ids("conversation", { sessionId: "s-unknown" }), ["manual", "workspace"], "two unknown conversations never match");
  assert.deepEqual(await ids("session", { sessionId: "s-other" }),
    ["cited-here", "manual", "other-thread", "other-thread-overdue", "workspace"]);
  assert.deepEqual(await ids("session", { senderId: "U_BOB" }), ["bob", "workspace"], "the same session never exposes another person's rows");

  assert.deepEqual(await ids(), audience, "a host that does not persist wake context keeps the audience scope");
  // Each persisted turn starts from a reset context: a delivered hint would otherwise be deduplicated.
  const persisted = (context = {}) => {
    whisper().onWakeContextReset(AGENT, "s-now");
    return { wakeContextPersisted: true, ...context };
  };
  assert.deepEqual(await ids(undefined, persisted()), session);
  assert.deepEqual(await ids(undefined, persisted({ trigger: "cron" })), audience, "scheduled digests span conversations");
  assert.deepEqual(await ids("session", persisted({ trigger: "cron" })), session, "an explicit scope applies to every turn");
  assert.deepEqual(await ids("audience", persisted()), audience);
});

test("the implicit session scope keeps other audiences' rows a widened operator DM asked for; an explicit one filters them", async t => {
  const { db, whisper } = fixture(t, "durable");
  const client = { audience: "channel:slack:team1:c_client", chatType: "channel" as const };
  const own = { audience: "direct:slack:team1:U_OWNER", chatType: "direct" as const, trigger: { senderIds: ["U_OWNER"] } };
  seed(db, { ...client, id: "client-invoice", trigger: { keywords: ["invoice"] } }, { ...client, id: "client-overdue", dueAtMs: 1 },
    { ...own, id: "own-here" }, { ...own, id: "own-elsewhere", dueAtMs: 1 });
  db.exec(`UPDATE expectations SET source_kind='session_steward', source_ref=CASE id WHEN 'own-here' THEN 'session' ELSE 's-' || id END;
    UPDATE expectations SET evidence_json=json_object('source', 'session_steward', 'sessionRefs', json_array(source_ref))`);
  let run = 0;
  const ids = async (config: Partial<ExpectationsWhispererConfig> = {}, prompt = "Did the invoice go out?", widen = true) => {
    const hook = whisper({ maxHints: 0, allAudiences: () => widen, ...config } as Partial<ExpectationsWhispererConfig>);
    hook.onWakeContextReset(AGENT, "session"); // Otherwise a delivered hint would be deduplicated.
    return hints(await hook({ prompt, messages: [] }, { ...shared, ...OWN_DM, runId: `implicit-${++run}`, ooda: OPERATOR,
      wakeContextPersisted: true } as Context)).map(item => item.id).sort();
  };
  assert.deepEqual(await ids(), ["client-invoice", "own-here"], "a topical match suffices; the DM's own other sessions stay out");
  assert.deepEqual(await ids({}, "Hello"), ["own-here"], "another audience's row still needs a topical match");
  assert.deepEqual(await ids({ includeForeignOverdueInDirect: true }, "Hello"), ["client-overdue", "own-here"]);
  assert.deepEqual(await ids({}, undefined, false), ["own-here"], "without widening nothing foreign is even read");
  for (const relevanceScope of ["session", "conversation"] as const) {
    assert.deepEqual(await ids({ relevanceScope, includeForeignOverdueInDirect: true }), ["own-here"], relevanceScope);
  }
});

test("conversation scope looks sessions up once per read, only for triggered rows, and rechecks them on finalize and replay", async t => {
  const { db, whisper } = fixture(t, "file");
  seed(db, ...["one", "two"].map(id => ({ id, trigger: { channels: ["COPS"] } })), { id: "quiet", trigger: { keywords: ["unrelated"] } });
  db.exec(`UPDATE expectations SET source_kind='session_steward', source_ref='s-' || id,
    evidence_json=json_object('source', 'session_steward', 'sessionRefs', json_array('s-' || id))`);
  const calls: string[][] = [];
  const threads = new Map([["session", "thread"], ["s-one", "thread"], ["s-two", "thread"], ["s-quiet", "thread"]]);
  const hook = whisper({ relevanceScope: "conversation", cooldownTurns: 0, resolveSessionConversations: (_agentId: string, ids: readonly string[]) => {
    calls.push([...ids].sort());
    return new Map([...threads].filter(([id]) => ids.includes(id)));
  } } as Partial<ExpectationsWhispererConfig>);
  const build = async () => await hook(event, shared, "user") as WhispererContribution | undefined;
  const ids = (result: WhispererContribution | undefined | void) => hints(result ?? undefined).map(item => item.id).sort();

  const first = await build();
  assert.deepEqual(ids(first), ["one", "two"]);
  assert.deepEqual(calls, [["s-one", "s-two", "session"]], "one batch, without the row that did not trigger");
  threads.set("s-two", "moved");
  assert.deepEqual(ids(first?.finalize?.()), ["one"], "finalization rechecks membership");
  assert.equal(calls.length, 2);
  threads.set("s-one", "moved").set("s-two", "thread");
  assert.deepEqual(ids(await build()), ["two"], "a replay rechecks it too");
  assert.equal(calls.length, 3);
  threads.set("s-two", "moved");
  assert.equal(await build(), undefined);
});
