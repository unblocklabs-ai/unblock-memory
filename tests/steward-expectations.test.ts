import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ExpectationsStore, listExpectations, type ExpectationInput } from "../src/expectations-store.js";
import { resolveStewardConfig } from "../src/steward-config.js";
import {
  EXPECTATIONS_KIND, resolveExpectationsFromCaptainsLog, runExpectationsPass, type CaptainsLogDecide, type CaptainsLogDecisionState,
  type CaptainsLogResolveEntry, type ExpectationExtraction, type ExpectationSweep, type ExpectationsPassOptions,
  type ResolveFromCaptainsLogOptions,
} from "../src/steward-expectations.js";
import { createStewardRunner } from "../src/steward-runner.js";
import { WorkStore } from "../src/work-store.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";

const MINUTE = 60_000;
const START = Date.parse("2026-11-27T17:00:00Z");
const INTERVAL = 60 * MINUTE;
const config = resolveStewardConfig(undefined);

type Session = { ref: string; chatType: string; channel?: string; messages: { role: string; at: string; text: string }[] };
type ExtractionPrompt = { nowIso: string; audience: string; openExpectations: unknown[]; sessions: Session[] };
type SweepPrompt = { nowIso: string; expectations: { ref: string; kind: string; summary: string }[]; sessions: Session[] };
type Prompt = { kind: "extract"; prompt: ExtractionPrompt } | { kind: "sweep"; prompt: SweepPrompt };
type Responder = {
  extract?: (prompt: ExtractionPrompt) => ExpectationExtraction | Response | Promise<ExpectationExtraction | Response>;
  sweep?: (prompt: SweepPrompt) => ExpectationSweep | Response | Promise<ExpectationSweep | Response>;
};

function provider(responder: Responder) {
  const prompts: Prompt[] = [];
  const systems: string[] = [];
  const runner = createStewardRunner({ config, resolveApiKey: async () => "test-provider-credential", fetch: async (_url, init) => {
    const request: { instructions?: string; input: [{ content: string }] } = JSON.parse(String(init?.body));
    systems.push(request.instructions ?? "");
    const parsed = JSON.parse(request.input[0].content) as Record<string, unknown>;
    let value: unknown;
    if ("expectations" in parsed) {
      prompts.push({ kind: "sweep", prompt: parsed as SweepPrompt });
      value = await (responder.sweep?.(parsed as SweepPrompt) ?? { judgments: [] });
    } else {
      prompts.push({ kind: "extract", prompt: parsed as ExtractionPrompt });
      value = await (responder.extract?.(parsed as ExtractionPrompt) ?? { expectations: [] });
    }
    if (value instanceof Response) return value;
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(value) }] }] });
  } });
  return { runner, prompts, systems };
}

function fixture(t: TestContext, responder: Responder = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "steward-expectations-"));
  const databasePath = join(root, "openclaw-agent.sqlite");
  const workStore = new WorkStore(join(root, "memory.sqlite"));
  let agentDb: DatabaseSync | undefined;
  let time = START;
  t.after(() => { agentDb?.close(); workStore.close(); rmSync(root, { recursive: true, force: true }); });
  const database = () => (agentDb ??= createAgentDatabase(databasePath));
  const { runner, prompts, systems } = provider(responder);
  const run = (overrides: Partial<ExpectationsPassOptions> = {}) => runExpectationsPass({
    agentId: "main", owner: "test-owner", workStore, runner, databasePath, timezone: "America/New_York", now: () => time, ...overrides,
  });
  const seed = (sessionId: string, text: string, chatType: "direct" | "channel" | "group" = "channel", at = START - MINUTE, seq = 1) => {
    if (seq === 1) insertSession(database(), { sessionId, chatType });
    const event = { type: "message", message: { role: "user", content: [{ type: "text", text }] } };
    database().prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)").run(sessionId, seq, JSON.stringify(event), at);
    database().prepare("INSERT INTO session_transcript_active_events VALUES (?, ?, ?, ?)").run(sessionId, seq - 1, seq, seq - 1);
  };
  const store = new ExpectationsStore(workStore.db);
  const expect = (overrides: Partial<ExpectationInput>) => store.upsertExpectation({
    agentId: "main", dedupKey: "manual:x", kind: "commitment", sourceKind: "manual", sourceRef: "operator", audienceKey: "workspace",
    chatType: "workspace", summary: "Ship the Acme invoice fix", expectedState: "Acme invoices render correctly", nowMs: START - 2 * 24 * 60 * MINUTE,
    ...overrides,
  }).expectation;
  const rows = () => listExpectations(workStore.db, { agentId: "main" });
  const item = () => workStore.get(EXPECTATIONS_KIND, "main");
  const promptText = () => JSON.stringify(prompts);
  return { root, databasePath, workStore, database, run, seed, expect, rows, item, prompts, systems, promptText,
    advance: (ms: number) => { time += ms; } };
}

function addCaptainsLogBlocker(db: DatabaseSync, id: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS captains_log_entries (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, day TEXT NOT NULL, captured_at_ms INTEGER NOT NULL, section_hash TEXT NOT NULL,
    ordinal INTEGER NOT NULL, topic TEXT NOT NULL, summary TEXT NOT NULL, blocked INTEGER NOT NULL CHECK(blocked IN (0, 1)),
    resolved_at_ms INTEGER, resolution_note TEXT, channels_json TEXT NOT NULL CHECK(json_valid(channels_json)),
    session_refs_json TEXT NOT NULL CHECK(json_valid(session_refs_json))) STRICT;
    CREATE TABLE IF NOT EXISTS people_todos (
    id TEXT PRIMARY KEY, deduplication_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, context_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'overflow')),
    occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count > 0), first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
    resolved_at TEXT, resolution_note TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, status TEXT NOT NULL, injection_enabled INTEGER NOT NULL) STRICT;
    INSERT OR IGNORE INTO people VALUES ('person-1', 'active', 1);`);
  db.prepare("INSERT INTO captains_log_entries VALUES (?, 'main', '2026-11-27', ?, 'h', 0, 'Shopify quota', 'Acme sync blocked', 1, NULL, NULL, ?, '[]')")
    .run(id, START - MINUTE, JSON.stringify(["#acme-ops"]));
  db.prepare("INSERT INTO people_todos VALUES ('todo-1', 'k1', 'missing_dossier', ?, 'open', 1, 'x', 'x', NULL, NULL)")
    .run(JSON.stringify({ personId: "person-1" }));
}

test("deterministic-only pass runs with no runner, no model cost, and survives a model outage", async t => {
  const f = fixture(t, { extract: () => new Response("boom", { status: 400 }) });
  addCaptainsLogBlocker(f.workStore.db, "blocker-1");
  const result = await f.run({ runner: undefined });
  assert.equal(result.status, "deterministic_only");
  assert.equal(result.nextDueAt, START + INTERVAL);
  assert.equal(result.deterministic?.captainsLog.upserted, 1);
  assert.equal(result.deterministic?.peopleTodos.upserted, 1);
  assert.deepEqual(f.rows().map(row => row.dedupKey).sort(), ["captains_log_topic:shopify quota", "people_todo:todo-1"]);
  assert.equal(f.prompts.length, 0);
  assert.equal((await f.run({ runner: undefined })).status, "not_due");

  f.workStore.db.exec("UPDATE captains_log_entries SET resolved_at_ms=1, resolution_note='Quota raised'");
  f.seed("public", "We will ship the Acme fix today.");
  f.advance(INTERVAL);
  const failed = await f.run();
  assert.equal(failed.status, "failed");
  assert.equal(failed.deterministic?.captainsLog.resolved, 1, "deterministic writes commit before the model call");
  assert.equal(f.rows().find(row => row.dedupKey === "captains_log_topic:shopify quota")?.status, "kept");
  assert.equal(f.item()?.strikes, 0);
  assert.equal(f.item()?.artifactJson, null, "the session watermark does not move on failure");

  f.advance(INTERVAL);
  assert.equal((await f.run({ databasePath: undefined })).status, "deterministic_only", "a runner without a database is deterministic-only");
});

test("extracts grounded commitments and predictions, dropping hallucinated refs, and never re-reads seen messages", async t => {
  // One call per conversation audience: answer from whichever conversation this call carries.
  const f = fixture(t, { extract: prompt => ({ expectations: JSON.stringify(prompt.sessions).includes("Priya") ? [
    { kind: "commitment", summary: "Priya ships the Acme invoice fix", expectedState: "Acme invoices render correctly",
      dueAt: "2026-11-28T17:00:00Z", subjectLabel: "Priya", keywords: ["invoice", "acme"], sessionRefs: ["s1", "s99"] },
    { kind: "commitment", summary: "Invented promise", expectedState: "Nothing", sessionRefs: ["s99"] },
    { kind: "blocker", summary: "Unreferenced blocker", expectedState: "Nothing", sessionRefs: [] },
  ] : [
    { kind: "prediction", summary: "Black Friday traffic doubles for Sakara", expectedState: "Sakara sessions >= 2x baseline",
      dueAt: "not a date", sessionRefs: ["s1"] },
  ] }) });
  f.seed("public", "Priya: I'll ship the Acme invoice fix by tomorrow noon. api_key=sk-live-SECRET", "channel", START - 2 * MINUTE);
  f.seed("group-chat", "Expect Sakara traffic to double on Black Friday.", "group");
  f.seed("private", "PRIVATE_DM_MARKER I promise to call you", "direct");

  const result = await f.run();
  assert.equal(result.status, "completed");
  assert.equal(result.sessions, 2);
  assert.equal(result.extracted, 2);
  assert.ok(!f.promptText().includes("PRIVATE_DM_MARKER"), "DMs are excluded by default");
  assert.ok(!f.promptText().includes("sk-live-SECRET"), "secrets are redacted before the model");
  const [commitment, prediction] = [f.rows().find(row => row.kind === "commitment")!, f.rows().find(row => row.kind === "prediction")!];
  assert.equal(f.rows().length, 2, "ungrounded items are dropped");
  assert.equal(commitment.sourceKind, "session_steward");
  assert.equal(commitment.audienceKey, "channel:slack:workspace:native-public", "each conversation is its own audience");
  assert.equal(commitment.chatType, "channel");
  assert.equal(commitment.channel, "label-public");
  assert.equal(commitment.sourceRef, "public");
  assert.equal(commitment.dueAtMs, Date.parse("2026-11-28T17:00:00Z"));
  assert.equal(commitment.subjectLabel, "Priya");
  assert.deepEqual(commitment.evidence, { source: "session_steward", sessionRefs: ["public"], extractedAtMs: START });
  assert.deepEqual(commitment.triggerSpec, { channels: ["label-public", "native-public"], keywords: ["invoice", "acme"],
    dueLeadMs: 60 * MINUTE });
  assert.equal(prediction.chatType, "group");
  assert.equal(prediction.audienceKey, "group:slack:workspace:native-group-chat", "a group is never pooled into workspace");
  assert.equal(prediction.dueAtMs, null);
  assert.deepEqual(JSON.parse(f.item()!.artifactJson!).sessionMaxSeq, { public: 1, "group-chat": 1 });

  f.advance(INTERVAL);
  const replay = await f.run();
  assert.equal(replay.status, "empty", "the watermark prevents re-reading");
  assert.equal(f.prompts.length, 2, "one extraction call per conversation audience");
  assert.ok(f.prompts.every(p => p.kind === "extract" && p.prompt.sessions.length === 1));
  f.seed("public", "Follow-up: still on track for the Acme fix.", "channel", START + INTERVAL - MINUTE, 2);
  f.advance(INTERVAL);
  assert.equal((await f.run()).status, "completed");
  assert.equal(f.prompts.at(-1)?.kind, "sweep", "the follow-up in its own channel sweeps the commitment right away");
  const second = f.prompts.filter(p => p.kind === "extract").at(-1);
  assert.equal(second?.kind, "extract");
  assert.deepEqual(second?.kind === "extract" && second.prompt.sessions.map(s => s.messages.map(m => m.text)),
    [["Follow-up: still on track for the Acme fix."]]);
  assert.equal(second?.kind === "extract" && second.prompt.openExpectations.length, 1, "only this audience's open expectations are offered");
});

test("human heartbeat commitments enter the evidence, standalone runtime wakes do not", async t => {
  const f = fixture(t);
  const human = "I will fix heartbeat alerts for /api/accounts by Friday.";
  f.seed("human", human);
  f.seed("runtime", "OpenClaw: Continue the OpenClaw runtime event.");
  await f.run();
  assert.match(f.promptText(), /I will fix heartbeat alerts for \/api\/accounts by Friday\./u);
  assert.doesNotMatch(f.promptText(), /Continue the OpenClaw runtime event/u);
});

test("due sweep resolves kept (0.1) and broken (0.9), maps prediction verdicts and leaves young items alone", async t => {
  const f = fixture(t, { sweep: prompt => ({ judgments: [
    { ref: "e1", verdict: "kept", surpriseScore: 0.1, resolutionNote: "Fix shipped and confirmed in #acme.", sessionRefs: ["s1"] },
    { ref: "e2", verdict: "broken", surpriseScore: 0.9, resolutionNote: "Deadline missed; vendor never replied.", sessionRefs: ["s1", "s42"] },
    { ref: "e3", verdict: "kept", surpriseScore: 0.3, resolutionNote: "Traffic doubled as predicted.", sessionRefs: ["s1"] },
    { ref: "e1", verdict: "broken", surpriseScore: 1, resolutionNote: "Duplicate judgment ignored", sessionRefs: ["s1"] },
    { ref: "e9", verdict: "broken", surpriseScore: 1, resolutionNote: "Hallucinated item", sessionRefs: ["s1"] },
    ...(prompt.expectations.length > 3 ? [{ ref: "e4", verdict: "broken" as const, surpriseScore: 0.5, resolutionNote: "No evidence", sessionRefs: ["s7"] }] : []),
  ] }) });
  const overdue = f.expect({ dedupKey: "overdue", dueAtMs: START - 10 * MINUTE });
  const dueSoon = f.expect({ dedupKey: "due-soon", summary: "Vendor sends the contract", dueAtMs: START + 30 * MINUTE, nowMs: START - 5 * MINUTE });
  const aging = f.expect({ dedupKey: "aging", kind: "prediction", summary: "Traffic doubles" });
  const ungrounded = f.expect({ dedupKey: "ungrounded", summary: "Ungrounded verdict", nowMs: START - 2 * 24 * 60 * MINUTE + 1 });
  const young = f.expect({ dedupKey: "young", summary: "Fresh, far-future item", dueAtMs: START + 7 * 24 * 60 * MINUTE, nowMs: START - MINUTE });
  f.seed("public", "Shipped the Acme invoice fix; vendor still silent on the contract.");

  const result = await f.run();
  assert.equal(result.status, "completed");
  assert.equal(result.swept, 4);
  assert.equal(result.resolved, 3);
  const sweep = f.prompts.find(p => p.kind === "sweep");
  assert.deepEqual(sweep?.kind === "sweep" && sweep.prompt.expectations.map(e => e.summary),
    [overdue.summary, dueSoon.summary, aging.summary, ungrounded.summary]);
  const byId = new Map(f.rows().map(row => [row.id, row]));
  assert.equal(byId.get(overdue.id)?.status, "kept");
  assert.equal(byId.get(overdue.id)?.surpriseScore, 0.1);
  assert.deepEqual(byId.get(overdue.id)?.resolutionEvidence, { source: "steward_sweep", sessionRefs: ["public"] });
  assert.equal(byId.get(dueSoon.id)?.status, "broken");
  assert.equal(byId.get(dueSoon.id)?.surpriseScore, 0.9);
  assert.equal(byId.get(dueSoon.id)?.resolutionNote, "Deadline missed; vendor never replied.");
  assert.equal(byId.get(aging.id)?.status, "right", "predictions resolve right/wrong");
  assert.equal(byId.get(ungrounded.id)?.status, "open", "verdicts without grounded refs are ignored");
  assert.equal(byId.get(young.id)?.status, "open");

  f.advance(INTERVAL);
  const quiet = await f.run();
  assert.equal(quiet.status, "empty", "no fresh evidence → no sweep call");
  assert.equal(f.prompts.filter(p => p.kind === "sweep").length, 1);
});

test("DM privacy boundary: workspace sweeps never see DMs and each DM stays in its own audience", async t => {
  const f = fixture(t, {
    extract: prompt => ({ expectations: [{ kind: "commitment", summary: `Follow up (${prompt.audience})`, expectedState: "Done",
      sessionRefs: ["s1"] }] }),
    sweep: () => ({ judgments: [] }),
  });
  f.seed("public", "PUBLIC_MARKER we will launch Monday.");
  f.seed("dm-a", "DM_A_MARKER I'll send you the deck.", "direct");
  f.seed("dm-b", "DM_B_MARKER call me tomorrow.", "direct");
  f.seed("dm-anon", "DM_ANON_MARKER no identity", "direct");
  f.database().exec("UPDATE conversations SET peer_id=NULL WHERE conversation_id='conversation-dm-anon'");
  f.expect({ dedupKey: "workspace-aging", summary: "Workspace item" });
  f.expect({ dedupKey: "dm-a-aging", summary: "DM A item", audienceKey: "direct:slack:workspace:peer-dm-a", chatType: "direct" });

  // Default: DMs excluded entirely, so the DM expectation is never swept against anything.
  await f.run();
  assert.ok(!/DM_[AB]_MARKER|DM_ANON_MARKER|DM A item/u.test(f.promptText()));
  assert.ok(f.promptText().includes("PUBLIC_MARKER"));

  // Opted in: every audience gets its own extraction and sweep call.
  f.prompts.length = 0;
  f.workStore.db.exec("DELETE FROM work_items");
  const result = await f.run({ excludeChatTypes: [] });
  assert.equal(result.status, "completed");
  assert.equal(result.sessions, 3, "a DM without sender identity is skipped, never pooled");
  assert.ok(!f.promptText().includes("DM_ANON_MARKER"));
  for (const { kind, prompt } of f.prompts) {
    const text = JSON.stringify(prompt);
    const audiences = [/PUBLIC_MARKER|Workspace item/u.test(text), /DM_A_MARKER|DM A item/u.test(text), /DM_B_MARKER/u.test(text)];
    assert.equal(audiences.filter(Boolean).length, 1, `${kind} prompt mixes audiences: ${text}`);
  }
  assert.equal(f.prompts.filter(p => p.kind === "extract").length, 3);
  const sweeps = f.prompts.filter(p => p.kind === "sweep");
  assert.equal(sweeps.length, 2, "dm-b has evidence but no candidates");
  const dmRows = f.rows().filter(row => row.sourceKind === "session_steward" && row.chatType === "direct");
  assert.deepEqual(dmRows.map(row => row.audienceKey).sort(), ["direct:slack:workspace:peer-dm-a", "direct:slack:workspace:peer-dm-b"]);
  for (const row of dmRows) {
    assert.equal(row.channel, null);
    assert.deepEqual(row.triggerSpec.senderIds, [row.audienceKey.split(":")[3]]);
  }
  const channel = f.rows().find(row => row.sourceKind === "session_steward" && row.audienceKey === "channel:slack:workspace:native-public");
  assert.equal(channel?.summary, "Follow up (channel)");
});

test("a lost fence during inference never writes extracted rows, resolutions or the watermark", async t => {
  let store: WorkStore | undefined;
  const f = fixture(t, {
    extract: () => {
      store!.interruptOwner("test-owner", START);
      return { expectations: [{ kind: "commitment", summary: "Should never persist", expectedState: "x", sessionRefs: ["s1"] }] };
    },
    sweep: () => ({ judgments: [{ ref: "e1", verdict: "kept", surpriseScore: 0, resolutionNote: "x", sessionRefs: ["s1"] }] }),
  });
  store = f.workStore;
  const aging = f.expect({ dedupKey: "aging" });
  addCaptainsLogBlocker(f.workStore.db, "blocker-1");
  f.seed("public", "We will ship it.");
  const result = await f.run({ heartbeatMs: 1 });
  assert.deepEqual([result.status, result.status === "failed" && result.reason], ["failed", "fence_lost"]);
  assert.equal(result.extracted, 0);
  assert.equal(result.resolved, 0);
  assert.ok(!f.rows().some(row => row.sourceKind === "session_steward"));
  assert.equal(f.rows().find(row => row.id === aging.id)?.status, "open");
  assert.ok(f.rows().some(row => row.dedupKey === "captains_log_topic:shopify quota"), "the fenced deterministic step had already committed");
  assert.equal(f.item()?.artifactJson, null);
  assert.equal(f.item()?.status, "pending");
});

test("zero means unlimited for sessions, characters and sweep items; explicit caps still apply", async t => {
  const f = fixture(t, { sweep: () => ({ judgments: [] }) });
  const long = "Commitment detail. ".repeat(2_000);
  for (let i = 0; i < 30; i++) f.seed(`session-${String(i).padStart(2, "0")}`, `${i}: ${long}`);
  for (let i = 0; i < 25; i++) f.expect({ dedupKey: `aging-${i}`, summary: `Aging item ${i}` });

  await f.run({ maxSessionsPerRun: 0, maxCharsPerSession: 0, maxSweepItems: 0, timeoutMs: 0 });
  const extracts = f.prompts.flatMap(p => p.kind === "extract" ? p.prompt.sessions : []);
  assert.equal(extracts.length, 30);
  assert.ok(extracts.every(s => s.messages[0]!.text.length > long.length - 10));
  const sweep = f.prompts.find(p => p.kind === "sweep");
  assert.equal(sweep?.kind === "sweep" && sweep.prompt.expectations.length, 25);

  f.prompts.length = 0;
  f.workStore.db.exec("DELETE FROM work_items");
  await f.run({ maxSessionsPerRun: 2, maxCharsPerSession: 10_000, maxSweepItems: 3 });
  const capped = f.prompts.flatMap(p => p.kind === "extract" ? p.prompt.sessions : []);
  assert.equal(capped.length, 2);
  assert.ok(capped.every(s => s.messages[0]!.text.length <= 10_000));
  const cappedSweep = f.prompts.find(p => p.kind === "sweep");
  assert.equal(cappedSweep?.kind === "sweep" && cappedSweep.prompt.expectations.length, 3);

  await assert.rejects(() => f.run({ maxSweepItems: -1 }), /maxSweepItems/);
  await assert.rejects(() => f.run({ intervalMinutes: 0 }), /intervalMinutes/);
});

test("a maxSessionsPerRun-capped pass never skips the unread sessions, even after the lookback has moved on", async t => {
  const f = fixture(t, { extract: () => ({ expectations: [] }) });
  for (const id of ["a", "b", "c"]) f.seed(`capped-${id}`, `Session ${id}: we will ship the ${id} fix.`, "channel", START - 10 * MINUTE);
  const seen: string[] = [];
  const read = () => seen.push(...f.prompts.splice(0).flatMap(p => p.kind === "extract" ? p.prompt.sessions.map(s => s.messages[0]!.text) : []));
  for (let pass = 0; pass < 3; pass++) {
    const result = await f.run({ maxSessionsPerRun: 1 });
    assert.equal(result.sessions, 1);
    read();
    f.advance(3 * INTERVAL); // Far past lookbackMinutes (70): only the held watermark keeps the old window.
  }
  assert.deepEqual(seen.sort(), ["Session a: we will ship the a fix.", "Session b: we will ship the b fix.", "Session c: we will ship the c fix."]);
  assert.equal((await f.run({ maxSessionsPerRun: 1 })).status, "empty");
  assert.ok(JSON.parse(f.item()!.artifactJson!).lastCapturedAtMs > START, "a drained window finally advances the watermark");
});

test("the sweep sees an early completion recorded before the item became due, after extraction consumed it", async t => {
  const f = fixture(t, { sweep: prompt => ({ judgments: JSON.stringify(prompt.sessions).includes("Shipped the Acme invoice fix")
    ? [{ ref: "e1", verdict: "kept", surpriseScore: 0, resolutionNote: "Shipped early.", sessionRefs: ["s1"] }] : [] }) });
  const item = f.expect({ dedupKey: "early", dueAtMs: START + 3 * INTERVAL, nowMs: START - 10 * MINUTE });
  f.seed("public", "Shipped the Acme invoice fix already.", "channel", START - 5 * MINUTE);
  const first = await f.run();
  assert.equal(first.swept, 0, "not yet due, not aging");
  assert.equal(JSON.parse(f.item()!.artifactJson!).sessionMaxSeq.public, 1, "extraction consumed the message");

  f.advance(2 * INTERVAL + 30 * MINUTE); // Now within dueLeadMinutes of its deadline.
  const second = await f.run();
  assert.equal(second.swept, 1);
  assert.equal(f.rows().find(row => row.id === item.id)?.status, "kept");
  const sweep = f.prompts.find(p => p.kind === "sweep");
  assert.equal(sweep?.kind === "sweep" && sweep.prompt.sessions[0]!.messages[0]!.at, new Date(START - 5 * MINUTE).toISOString());

  // Once swept, the next pass only reads evidence recorded after that sweep.
  const other = f.expect({ dedupKey: "still-open", summary: "Still open", dueAtMs: START + 3 * INTERVAL, nowMs: START - 10 * MINUTE });
  f.advance(INTERVAL);
  await f.run();
  const last = f.prompts.filter(p => p.kind === "sweep").at(-1);
  assert.ok(last?.kind === "sweep" && last.prompt.expectations.some(e => e.summary === other.summary));
  f.advance(INTERVAL);
  const quiet = await f.run();
  assert.equal(quiet.status, "empty", "no evidence since the last sweep → no sweep call");
});

test("a clock-only expired verdict needs an actually passed deadline; undated or future items stay open", async t => {
  const f = fixture(t, { sweep: () => ({ judgments: ["e1", "e2", "e3"].map(ref =>
    ({ ref, verdict: "expired" as const, surpriseScore: 0.2, resolutionNote: "No longer relevant.", sessionRefs: [] })) }) });
  const past = f.expect({ dedupKey: "past", summary: "Past deadline", dueAtMs: START - 10 * MINUTE });
  const soon = f.expect({ dedupKey: "soon", summary: "Due soon", dueAtMs: START + 30 * MINUTE });
  const undated = f.expect({ dedupKey: "undated", summary: "Undated aging item" });
  f.seed("public", "Unrelated chatter about lunch plans.");
  const result = await f.run();
  assert.equal(result.swept, 3);
  const byId = new Map(f.rows().map(row => [row.id, row.status]));
  assert.equal(byId.get(past.id), "expired");
  assert.equal(byId.get(soon.id), "open");
  assert.equal(byId.get(undated.id), "open");
});

test("cited sessions never expire future or undated items", async t => {
  const f = fixture(t, { sweep: prompt => ({ judgments: prompt.expectations.map(e =>
    ({ ref: e.ref, verdict: "expired" as const, surpriseScore: 0.2, resolutionNote: "Moot.", sessionRefs: ["s1"] })) }) });
  const future = f.expect({ dedupKey: "future", summary: "Future deadline", dueAtMs: START + 30 * MINUTE });
  const undated = f.expect({ dedupKey: "undated", summary: "Undated aging item" });
  f.seed("public", "We talked about the Acme launch plan again.");
  const result = await f.run();
  assert.equal(result.swept, 2);
  assert.equal(result.resolved, 0);
  const byId = new Map(f.rows().map(row => [row.id, row.status]));
  assert.equal(byId.get(future.id), "open");
  assert.equal(byId.get(undated.id), "open");
});

test("a cited session only grounds items it has evidence for after each item's own cutoff", async t => {
  const f = fixture(t, { sweep: prompt => {
    const ref = `s${prompt.sessions.findIndex(session => JSON.stringify(session).includes("Shipped the Acme")) + 1}`;
    return { judgments: prompt.expectations.map(e =>
      ({ ref: e.ref, verdict: "kept" as const, surpriseScore: 0, resolutionNote: "Shipped.", sessionRefs: [ref] })) };
  } });
  const old = f.expect({ dedupKey: "old", summary: "Old commitment" });
  const young = f.expect({ dedupKey: "young", summary: "Young commitment", dueAtMs: START + 30 * MINUTE, nowMs: START - 10 * MINUTE });
  f.seed("shipped", "Shipped the Acme invoice fix.", "channel", START - 30 * MINUTE);
  f.seed("later", "Lunch is at noon.", "channel", START - 5 * MINUTE);
  const result = await f.run();
  assert.equal(result.swept, 2, "both items share one sweep call over the group's earliest window");
  const byId = new Map(f.rows().map(row => [row.id, row.status]));
  assert.equal(byId.get(old.id), "kept");
  assert.equal(byId.get(young.id), "open", "evidence from before the item opened cannot resolve it");
});

test("a human mentioning the Captain's Log stays eligible; a cron turn naming it excludes its session", async t => {
  const f = fixture(t);
  f.seed("human", "Per the Captain's Log, I'll ship the Acme fix by Friday.");
  f.seed("cron", "[cron:nightly] Run the Steward Expectations sweep");
  f.seed("cron", "CRON_FOLLOWUP_MARKER", "channel", START - MINUTE, 2);
  await f.run();
  const extract = f.prompts.find(p => p.kind === "extract");
  assert.equal(extract?.kind === "extract" && extract.prompt.sessions.length, 1);
  assert.match(f.promptText(), /Per the Captain's Log/u);
  assert.doesNotMatch(f.promptText(), /CRON_FOLLOWUP_MARKER/u);
});

test("extraction messages carry ISO timestamps so relative deadlines anchor to when they were said", async t => {
  const said = START - 26 * INTERVAL; // Yesterday, caught up from the watermark after downtime.
  const f = fixture(t);
  f.seed("public", "I'll send the Acme contract tomorrow. Webhook: https://hooks.slack.com/services/T0AAA/B0BBB/xyzSECRET123", "channel", said);
  await f.run({ lookbackMinutes: 30 * 60 });
  const extract = f.prompts.find(p => p.kind === "extract");
  assert.equal(extract?.kind === "extract" && extract.prompt.sessions[0]!.messages[0]!.at, new Date(said).toISOString());
  assert.match(f.systems[0] ?? "", /anchor relative deadlines[^.]*"at" timestamp of the message/u);
  assert.ok(!f.promptText().includes("xyzSECRET123"), "Slack incoming webhook URLs are redacted");
  assert.ok(!f.promptText().includes("hooks.slack.com"));
});

test("lookbackMinutes 0 extracts from all history natively", async t => {
  const said = START - 400 * 24 * INTERVAL;
  const f = fixture(t);
  f.seed("public", "I'll send the Acme contract tomorrow.", "channel", said);
  await f.run({ lookbackMinutes: 0 });
  const extract = f.prompts.find(p => p.kind === "extract");
  assert.equal(extract?.kind === "extract" && extract.prompt.sessions[0]!.messages[0]!.at, new Date(said).toISOString());
  await assert.rejects(f.run({ lookbackMinutes: -1 }), /lookbackMinutes must be an integer >= 0/u);
});

test("a swept Captain's Log blocker writes back to its ledger entries; group evidence never reaches workspace items", async t => {
  const f = fixture(t, { sweep: prompt => ({ judgments: prompt.expectations.filter(e => e.summary.includes("Shopify")).map(e =>
    ({ ref: e.ref, verdict: "kept" as const, surpriseScore: 0.1, resolutionNote: "Shopify raised the Acme quota.", sessionRefs: ["s1"] })) }) });
  addCaptainsLogBlocker(f.workStore.db, "blocker-1");
  f.workStore.db.prepare(`INSERT INTO captains_log_entries VALUES ('blocker-2', 'main', '2026-11-27', ?, 'h2', 0, 'Shopify quota!',
    'Still blocked', 1, NULL, NULL, '[]', '[]')`).run(START);
  assert.equal((await f.run({ runner: undefined })).status, "deterministic_only");
  assert.equal(f.rows().filter(row => row.sourceKind === "captains_log").length, 1, "recurring captures share one row");

  f.seed("public", "Shopify raised the Acme quota; sync is running again.", "channel", START + 10 * MINUTE);
  f.seed("mpdm", "GROUP_SECRET_MARKER quota chatter", "group", START + 10 * MINUTE);
  f.advance(INTERVAL);
  const result = await f.run({ sweepAfterMinutes: 0, extract: false });
  assert.equal(result.resolved, 1);
  const sweep = f.prompts.find(p => p.kind === "sweep");
  assert.ok(sweep && !JSON.stringify(sweep.prompt).includes("GROUP_SECRET_MARKER"), "workspace items see channel evidence only");
  assert.equal(f.rows().find(row => row.sourceKind === "captains_log")?.status, "kept");
  const entries = f.workStore.db.prepare("SELECT id, resolved_at_ms, resolution_note FROM captains_log_entries ORDER BY id").all();
  assert.deepEqual(entries.map(entry => [entry.id, entry.resolved_at_ms !== null, entry.resolution_note]), [
    ["blocker-1", true, "Shopify raised the Acme quota."], ["blocker-2", true, "Shopify raised the Acme quota."],
  ]);
  f.advance(INTERVAL);
  await f.run({ runner: undefined });
  assert.equal(f.rows().find(row => row.sourceKind === "captains_log")?.status, "kept", "the next sync does not re-mirror it");
});

test("maxSweepItems counts only items with new evidence; evidence-less items are marked checked, not re-scanned", async t => {
  const f = fixture(t, { sweep: () => ({ judgments: [] }) });
  // Sorted first (overdue) but in an excluded DM audience: it can never have evidence this pass.
  const dm = f.expect({ dedupKey: "dm", summary: "DM item", dueAtMs: START - 30 * MINUTE, audienceKey: "direct:slack:workspace:peer-x",
    chatType: "direct" });
  const workspace = f.expect({ dedupKey: "ws", summary: "Workspace item" });
  f.seed("public", "Progress on the workspace item.");
  const result = await f.run({ maxSweepItems: 1 });
  assert.equal(result.swept, 1);
  const sweep = f.prompts.find(p => p.kind === "sweep");
  assert.deepEqual(sweep?.kind === "sweep" && sweep.prompt.expectations.map(e => e.summary), [workspace.summary]);
  const marks = JSON.parse(f.item()!.artifactJson!).sweptAtMs as Record<string, number>;
  assert.deepEqual(marks, { [dm.id]: START, [workspace.id]: START }, "both were looked at: neither re-scans its history");

  f.advance(INTERVAL);
  assert.equal((await f.run({ maxSweepItems: 1 })).status, "empty");
  assert.equal(JSON.parse(f.item()!.artifactJson!).sweptAtMs[dm.id], START + INTERVAL, "an empty pass still records the check");
});

/* ═════════════════════════ Post-Captain's-Log d1.2 resolver ═════════════════════════ */

type Verdict = "still_open" | "resolved" | "broken";
const DECISION_MODEL = { enabled: true, endpoint: "https://decisions.invalid/v1/decisions", model: "liquid/d1.2-ultra" };

/** Deterministic d1.2 stand-in: `pick` answers each `e<n>` ref with a verdict and the chosen option's probability. */
function decider(pick: (summary: string, state: CaptainsLogDecisionState) => [Verdict, number] | undefined = () => undefined) {
  const calls: { state: CaptainsLogDecisionState; refs: string[]; timeoutMs: number; criteria: string[][] }[] = [];
  const decide: CaptainsLogDecide = async (state, questions, { timeoutMs }) => {
    const refs = Object.keys(questions);
    calls.push({ state, refs, timeoutMs, criteria: refs.map(ref => Object.keys(questions[ref]!.criteria)) });
    return { answers: Object.fromEntries(refs.map(ref => {
      const [choice, p] = pick(state.openExpectations[ref]!.summary, state) ?? ["still_open", 0.95];
      const rest = (1 - p) / 2;
      return [ref, { type: "choice" as const, choice, confidence: p,
        probabilities: { still_open: rest, resolved: rest, broken: rest, [choice]: p } as Record<Verdict, number> }];
    })) };
  };
  return { decide, calls };
}

function insertEntry(db: DatabaseSync, entry: { id: string; topic: string; summary: string; blocked: boolean; at: number; channels?: string[] }) {
  db.prepare("INSERT INTO captains_log_entries VALUES (?, 'main', '2026-11-27', ?, ?, 0, ?, ?, ?, NULL, NULL, ?, '[]')")
    .run(entry.id, entry.at, `h-${entry.id}`, entry.topic, entry.summary, Number(entry.blocked), JSON.stringify(entry.channels ?? []));
}

/** Greg must approve Fred's order: a [BLOCKED] Captain's Log entry from #fipl-customer-alerts, mirrored as a workspace blocker. */
async function fredBlocker(f: ReturnType<typeof fixture>) {
  addCaptainsLogBlocker(f.workStore.db, "shopify-1");
  insertEntry(f.workStore.db, { id: "fred-1", topic: "Fred order approval", summary: "Fred's FIPL order is waiting on Greg's approval",
    blocked: true, at: START - 30 * MINUTE, channels: ["#fipl-customer-alerts"] });
  assert.equal((await f.run({ runner: undefined })).status, "deterministic_only");
  const blocker = f.rows().find(row => row.dedupKey === "captains_log_topic:fred order approval")!;
  assert.equal(blocker.status, "open");
  return blocker;
}

const APPROVED: CaptainsLogResolveEntry = { id: "cl-approved", topic: "Fred order approved", summary: "Greg approved Fred's FIPL order in #fipl-customer-alerts; it ships today.",
  blocked: false, channels: ["#fipl-customer-alerts"], capturedAtMs: START + 3 * INTERVAL };

function resolveWith(f: ReturnType<typeof fixture>, decide: CaptainsLogDecide, overrides: Partial<ResolveFromCaptainsLogOptions> = {}) {
  return resolveExpectationsFromCaptainsLog({ db: f.workStore.db, agentId: "main", newEntries: [APPROVED], decisionModel: DECISION_MODEL,
    nowMs: START + 3 * INTERVAL, decide, ...overrides });
}

test("d1.2 Captain's Log check closes the #fipl-customer-alerts blocker on Greg's approval and writes back to its ledger entries", async t => {
  const f = fixture(t);
  const blocker = await fredBlocker(f);
  const prediction = f.expect({ dedupKey: "prediction", kind: "prediction", summary: "Acme renews before Friday", expectedState: "Acme signs the renewal",
    audienceKey: "channel:slack:workspace:native-acme", chatType: "channel", channel: "#acme" });
  const { decide, calls } = decider(summary => summary === "Fred order approval" ? ["resolved", 0.93]
    : summary === "Acme renews before Friday" ? ["broken", 0.9] : undefined);

  const result = await resolveWith(f, decide);
  assert.deepEqual(result, { checked: 4, resolved: 2 });
  assert.equal(calls.length, 1, "one batched call");
  assert.equal(calls[0]!.timeoutMs, 15_000);
  assert.deepEqual(calls[0]!.criteria[0], ["still_open", "resolved", "broken"]);
  assert.deepEqual(calls[0]!.state.newCaptainsLogEntries, [{ topic: APPROVED.topic, summary: APPROVED.summary, blocked: false,
    channels: ["#fipl-customer-alerts"] }]);
  assert.deepEqual(Object.values(calls[0]!.state.openExpectations).find(item => item.summary === "Fred order approval"),
    { kind: "blocker", channel: "#fipl-customer-alerts", summary: "Fred order approval", expectedState: "Fred's FIPL order is waiting on Greg's approval" });

  const byId = new Map(f.rows().map(row => [row.id, row]));
  const closed = byId.get(blocker.id)!;
  assert.deepEqual([closed.status, closed.surpriseScore, closed.resolutionNote], ["kept", 0.1, "d1.2 Captain's Log check: resolved (p=0.93)"]);
  assert.deepEqual(closed.resolutionEvidence, { source: "captains_log_decision", verdict: "resolved", probability: 0.93,
    captainsLogEntryIds: ["cl-approved"] });
  assert.deepEqual([byId.get(prediction.id)?.status, byId.get(prediction.id)?.surpriseScore], ["wrong", 0.85], "predictions map to right/wrong");
  assert.equal(f.rows().find(row => row.dedupKey === "captains_log_topic:shopify quota")?.status, "open", "still_open answers change nothing");
  const ledger = f.workStore.db.prepare("SELECT resolved_at_ms, resolution_note FROM captains_log_entries WHERE id='fred-1'").get();
  assert.deepEqual({ ...ledger }, { resolved_at_ms: START + 3 * INTERVAL, resolution_note: "d1.2 Captain's Log check: resolved (p=0.93)" });

  // The next deterministic sync keeps it closed; a later [BLOCKED] re-capture of the topic reopens it.
  f.advance(INTERVAL);
  await f.run({ runner: undefined });
  assert.equal(f.rows().find(row => row.id === blocker.id)?.status, "kept");
  insertEntry(f.workStore.db, { id: "fred-2", topic: "Fred order approval", summary: "Greg revoked the approval", blocked: true, at: START + 5 * INTERVAL });
  f.advance(5 * INTERVAL);
  await f.run({ runner: undefined });
  assert.equal(f.rows().find(row => row.id === blocker.id)?.status, "open", "a d1.2 resolution is reopenable by a fresh capture");
});

test("a low-confidence d1.2 choice (< minConfidence) leaves the expectation open", async t => {
  const f = fixture(t);
  const blocker = await fredBlocker(f);
  const { decide, calls } = decider(summary => summary === "Fred order approval" ? ["resolved", 0.84] : undefined);
  assert.deepEqual(await resolveWith(f, decide), { checked: 3, resolved: 0 }, "Fred's blocker, the Shopify blocker and a people todo");
  assert.equal(calls.length, 1);
  assert.equal(f.rows().find(row => row.id === blocker.id)?.status, "open");
  assert.equal(f.workStore.db.prepare("SELECT resolved_at_ms FROM captains_log_entries WHERE id='fred-1'").get()?.resolved_at_ms, null);
  // An explicit lower bar applies the same answer.
  assert.deepEqual(await resolveWith(f, decide, { minConfidence: 0.8 }), { checked: 3, resolved: 1 });
  assert.equal(f.rows().find(row => row.id === blocker.id)?.status, "kept");
  await assert.rejects(() => resolveWith(f, decide, { minConfidence: 1.5 }), /minConfidence/u);
  await assert.rejects(() => resolveWith(f, decide, { timeoutMs: -1 }), /timeoutMs/u);
});

test("private group (MPDM) and direct (DM) expectations are excluded by default and resolved when explicitly opted in via chatTypes", async t => {
  const f = fixture(t);
  const group = f.expect({ dedupKey: "group", summary: "GROUP_MARKER Greg approves Fred's order", audienceKey: "group:slack:workspace:native-mpdm",
    chatType: "group" });
  const dm = f.expect({ dedupKey: "dm", summary: "DM_MARKER Greg approves Fred's order", audienceKey: "direct:slack:workspace:peer-greg",
    chatType: "direct" });
  const everything = decider(() => ["resolved", 0.99]);
  assert.deepEqual(await resolveWith(f, everything.decide), { checked: 0, resolved: 0 });
  assert.equal(everything.calls.length, 0, "no eligible expectations under default [workspace, channel] → no network call");

  const channel = f.expect({ dedupKey: "channel", summary: "Greg approves Fred's order", audienceKey: "channel:slack:workspace:native-fipl",
    chatType: "channel", channel: "#fipl-customer-alerts" });
  assert.deepEqual(await resolveWith(f, everything.decide), { checked: 1, resolved: 1 });
  assert.ok(!/GROUP_MARKER|DM_MARKER/u.test(JSON.stringify(everything.calls)), "private expectations stay excluded by default");
  let byId = new Map(f.rows().map(row => [row.id, row.status]));
  assert.deepEqual([byId.get(group.id), byId.get(dm.id), byId.get(channel.id)], ["open", "open", "kept"]);

  // Explicit opt-in via chatTypes resolves group and direct expectations too.
  assert.deepEqual(await resolveWith(f, everything.decide, { chatTypes: ["workspace", "channel", "group", "direct"] }),
    { checked: 2, resolved: 2 });
  byId = new Map(f.rows().map(row => [row.id, row.status]));
  assert.deepEqual([byId.get(group.id), byId.get(dm.id), byId.get(channel.id)], ["kept", "kept", "kept"]);
});

test("a re-captured [BLOCKED] entry, the entries' own blockers and later items are never judged; no entries means no call", async t => {
  const f = fixture(t);
  const blocker = await fredBlocker(f);
  const all = decider(() => ["resolved", 0.99]);
  // Same topic, still blocked in this very capture (case, punctuation and the [BLOCKED] prefix are ignored).
  const recaptured: CaptainsLogResolveEntry = { id: "fred-recapture", topic: "[BLOCKED] Fred order approval!", summary: "Still waiting on Greg",
    blocked: true, channels: [], capturedAtMs: START + INTERVAL };
  // An expectation opened after the newest capture cannot be settled by it.
  const later = f.expect({ dedupKey: "later", summary: "Opened after the capture", nowMs: START + 2 * INTERVAL });
  const result = await resolveWith(f, all.decide, { newEntries: [recaptured] });
  assert.deepEqual(result, { checked: 2, resolved: 2 });
  assert.deepEqual(Object.values(all.calls[0]!.state.openExpectations).map(item => item.summary).sort(),
    ["People todo: missing dossier (person person-1)", "Shopify quota"], "only the unrelated blocker and todo are offered");
  assert.equal(f.rows().find(row => row.id === blocker.id)?.status, "open");
  assert.equal(f.rows().find(row => row.id === later.id)?.status, "open");

  // A blocker whose linked ledger entry is one of the new entries is its own capture.
  const own = decider(() => ["resolved", 0.99]);
  assert.deepEqual(await resolveWith(f, own.decide, { newEntries: [{ ...APPROVED, id: "fred-1", capturedAtMs: START + INTERVAL }] }),
    { checked: 0, resolved: 0 });
  assert.equal(own.calls.length, 0);
  assert.deepEqual(await resolveWith(f, own.decide, { newEntries: [] }), { checked: 0, resolved: 0 });
  assert.deepEqual(await resolveWith(f, own.decide, { decisionModel: { ...DECISION_MODEL, enabled: false } }),
    { checked: 0, resolved: 0, skipped: "disabled" });
  assert.equal(own.calls.length, 0, "zero network calls");
});

test("the d1.2 deadline: 0 takes the SDK maximum, larger values are clamped to it", async t => {
  const f = fixture(t);
  await fredBlocker(f);
  const { decide, calls } = decider();
  await resolveWith(f, decide, { timeoutMs: 0 });
  await resolveWith(f, decide, { timeoutMs: 120_000 });
  await resolveWith(f, decide, { timeoutMs: 2_500 });
  assert.deepEqual(calls.map(call => call.timeoutMs), [60_000, 60_000, 2_500]);
});

test("activity-triggered sweep: a 10-minute-old undated item is swept as soon as its own channel or group gets a new message", async t => {
  const f = fixture(t, { sweep: prompt => ({ judgments: prompt.expectations.filter(e => e.summary.startsWith("Greg")).map(e =>
    ({ ref: e.ref, verdict: "kept" as const, surpriseScore: 0.1, resolutionNote: "Greg approved it.", sessionRefs: ["s1"] })) }) });
  const channel = f.expect({ dedupKey: "fipl", summary: "Greg approves Fred's order", audienceKey: "channel:slack:workspace:native-public",
    chatType: "channel", nowMs: START - 10 * MINUTE });
  const group = f.expect({ dedupKey: "mpdm", summary: "Greg confirms the MPDM shipping date", audienceKey: "group:slack:workspace:native-mpdm",
    chatType: "group", nowMs: START - 10 * MINUTE });
  const quiet = f.expect({ dedupKey: "quiet", summary: "Quiet channel item", audienceKey: "channel:slack:workspace:native-quiet",
    chatType: "channel", nowMs: START - 10 * MINUTE });
  const workspace = f.expect({ dedupKey: "ws", summary: "Young workspace item", nowMs: START - 10 * MINUTE });
  f.seed("public", "Greg: approved Fred's order, ship it.", "channel", START - 2 * MINUTE);
  f.seed("mpdm", "Greg: confirmed, we ship Tuesday.", "group", START - 2 * MINUTE);

  const result = await f.run();
  assert.equal(result.status, "completed");
  assert.equal(result.swept, 2, "only the two active conversations' items, well under sweepAfterMinutes");
  const sweeps = f.prompts.flatMap(p => p.kind === "sweep" ? [p.prompt.expectations.map(e => e.summary)] : []);
  assert.deepEqual(sweeps.sort(), [[group.summary], [channel.summary]].sort(), "one call per audience");
  const byId = new Map(f.rows().map(row => [row.id, row.status]));
  assert.deepEqual([byId.get(channel.id), byId.get(group.id), byId.get(quiet.id), byId.get(workspace.id)], ["kept", "kept", "open", "open"]);

  // No new activity anywhere: zero sweep calls.
  f.advance(INTERVAL);
  const calls = f.prompts.length;
  assert.equal((await f.run()).status, "empty");
  assert.equal(f.prompts.length, calls);
});

test("workspaceSweepChatTypes: the default sweeps workspace items against channels only; explicit types opt groups and DMs in", async t => {
  const sweepTexts = async (overrides: Partial<ExpectationsPassOptions>) => {
    const f = fixture(t, { sweep: () => ({ judgments: [] }) });
    f.seed("public", "CHANNEL_MARKER Acme invoices render correctly now.", "channel");
    f.seed("mpdm", "GROUP_MARKER the Acme invoice fix shipped.", "group");
    f.seed("dm", "DIRECT_MARKER I shipped the Acme invoice fix.", "direct");
    f.expect({ dedupKey: "workspace-invoice" });
    const result = await f.run({ extract: false, sweepAfterMinutes: 0, excludeChatTypes: [], ...overrides });
    assert.ok(result.status === "completed" || result.status === "empty", JSON.stringify(result));
    return f.prompts.filter(entry => entry.kind === "sweep").map(entry => JSON.stringify(entry.prompt)).join("\n");
  };
  const byDefault = await sweepTexts({});
  assert.match(byDefault, /CHANNEL_MARKER/u);
  assert.doesNotMatch(byDefault, /GROUP_MARKER|DIRECT_MARKER/u, "default [\"channel\"]: MPDMs and DMs never reach workspace sweeps");
  const optedIn = await sweepTexts({ workspaceSweepChatTypes: ["channel", "group", "direct"] });
  for (const marker of ["CHANNEL_MARKER", "GROUP_MARKER", "DIRECT_MARKER"]) assert.match(optedIn, new RegExp(marker, "u"));
  const directOnly = await sweepTexts({ workspaceSweepChatTypes: ["direct"] });
  assert.match(directOnly, /DIRECT_MARKER/u);
  assert.doesNotMatch(directOnly, /CHANNEL_MARKER|GROUP_MARKER/u);
  assert.equal(await sweepTexts({ workspaceSweepChatTypes: [] }), "", "[] = workspace items are never swept from sessions");
});

test("the resolution sweep pages its complete window under maxCharsPerSession before sweptAtMs advances", async t => {
  const tail = "Shipped the Acme invoice fix; invoices render correctly now.";
  const f = fixture(t);
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", `${"A".repeat(200)} unrelated preamble`, "channel", START - 30 * MINUTE);
  f.seed("ops", tail, "channel", START - 5 * MINUTE, 2);
  await f.run({ extract: false, maxCharsPerSession: 20 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.ok(sweeps.length > 1, "the window is judged in several budget-sized pages");
  for (const sweep of sweeps) {
    const chars = sweep.sessions.flatMap(session => session.messages).reduce((sum, message) => sum + message.text.length, 0);
    assert.ok(chars <= 20, `each page honors the configured budget (${chars})`);
  }
  assert.ok(sweeps.flatMap(sweep => sweep.sessions.flatMap(session => session.messages.map(m => m.text))).join("").includes(tail),
    "the tail message past the budget is still judged, page by page");
  assert.equal(JSON.parse(f.item()!.artifactJson!).sweptAtMs[item.id], START, "advanced only after the whole window was judged");
});

test("a stale session defers sweptAtMs for its own audience's items only, until its window is readable", async t => {
  const f = fixture(t);
  const ops = f.expect({ dedupKey: "ops", summary: "Ship the ops fix", dueAtMs: START - 10 * MINUTE,
    audienceKey: "channel:slack:workspace:native-ops", chatType: "channel" });
  const quiet = f.expect({ dedupKey: "quiet", summary: "Quiet item", dueAtMs: START - 10 * MINUTE,
    audienceKey: "channel:slack:workspace:native-quiet", chatType: "channel" });
  const db = f.database();
  db.exec("CREATE TABLE session_transcript_index_state (session_id TEXT PRIMARY KEY, indexed_seq INTEGER, needs_rebuild INTEGER)");
  f.seed("ops", "Shipped the ops fix.", "channel", START - 5 * MINUTE);
  db.exec("INSERT INTO session_transcript_index_state VALUES ('ops',1,1)");
  assert.equal((await f.run({ extract: false })).swept, 0);
  const marks = () => JSON.parse(f.item()!.artifactJson!).sweptAtMs as Record<string, number>;
  assert.deepEqual(marks(), { [quiet.id]: START }, "the unreadable audience's item keeps its mark");

  f.advance(INTERVAL);
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 0");
  assert.equal((await f.run({ extract: false })).swept, 1);
  const sweep = f.prompts.find(prompt => prompt.kind === "sweep");
  assert.match(JSON.stringify(sweep), /Shipped the ops fix/u, "the deferred evidence is judged once readable");
  assert.equal(marks()[ops.id], START + INTERVAL);
});

test("a negative capture time is never persisted, and one already on disk is recovered as the epoch", async t => {
  const f = fixture(t);
  f.seed("ops", "We will ship the Acme invoice fix by Friday.");
  // A lookback reaching before the epoch opens the window at 0, never at a negative time.
  const lookbackMinutes = Math.ceil(START / MINUTE) + 60 * 24 * 365;
  assert.equal((await f.run({ lookbackMinutes, maxSessionsPerRun: 1 })).status !== "failed", true);
  const persisted = JSON.parse(f.item()!.artifactJson!);
  assert.ok(persisted.lastCapturedAtMs >= 0);
  f.workStore.db.prepare("UPDATE work_items SET artifact_json=? WHERE kind=?").run(JSON.stringify({ ...persisted,
    lastCapturedAtMs: -42, sweptAtMs: { legacy: -7 } }), EXPECTATIONS_KIND);
  f.advance(INTERVAL);
  const recovered = await f.run({ lookbackMinutes, maxSessionsPerRun: 1 });
  assert.notEqual(recovered.status, "failed");
  assert.ok(JSON.parse(f.item()!.artifactJson!).lastCapturedAtMs >= 0);
});

test("a cold-archived session with zero hot rows holds capture time and its audience's sweptAtMs", async t => {
  const f = fixture(t);
  const frozen = f.expect({ dedupKey: "frozen", summary: "Ship the frozen fix", dueAtMs: START - 10 * MINUTE,
    audienceKey: "channel:slack:workspace:native-frozen", chatType: "channel" });
  const quiet = f.expect({ dedupKey: "quiet", summary: "Quiet item", dueAtMs: START - 10 * MINUTE,
    audienceKey: "channel:slack:workspace:native-quiet", chatType: "channel" });
  const db = f.database();
  // OpenClaw's cold-storage archiver moved every event of `frozen` out of the hot tables.
  db.exec("CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY, last_seq INTEGER, archived_at INTEGER)");
  insertSession(db, { sessionId: "frozen", chatType: "channel" });
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('frozen', 5, ?)").run(START - 30 * MINUTE);
  db.prepare("UPDATE session_windows SET ended_at = ? WHERE session_id = 'frozen'").run(START - 40 * MINUTE);
  f.seed("live", "Unrelated chatter.", "channel", START - 5 * MINUTE);
  const result = await f.run();
  assert.equal(result.swept, 0);
  const watermark = JSON.parse(f.item()!.artifactJson!);
  assert.equal(watermark.lastCapturedAtMs, START - 70 * MINUTE, "capture time holds at the window the archive may still owe");
  assert.deepEqual(watermark.sweptAtMs, { [quiet.id]: START }, "the cold audience's item keeps its mark");
  assert.equal(Object.hasOwn(watermark.sweptAtMs, frozen.id), false);
});

test("a configured but missing transcript DB is source-unavailable: sweptAtMs and capture time never advance", async t => {
  const f = fixture(t);
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  const first = await f.run();
  assert.equal(f.prompts.length, 0, "nothing was read, so nothing was judged");
  assert.notEqual(first.status, "failed");
  const watermark = JSON.parse(f.item()!.artifactJson!);
  assert.deepEqual(watermark.sweptAtMs, {}, "the open item is not certified as checked");
  assert.equal(watermark.lastCapturedAtMs, 0, "capture time does not advance over an unread source");
  // Once the source exists, the held window is judged.
  f.seed("public", "Shipped the Acme invoice fix.", "channel", START - 5 * MINUTE);
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.ok(f.prompts.some(prompt => prompt.kind === "sweep"));
  assert.equal(JSON.parse(f.item()!.artifactJson!).sweptAtMs[item.id], START + INTERVAL);
});

test("page verdicts stay provisional until the audience window drains: a later correction supersedes an early 'kept'", async t => {
  const f = fixture(t, { sweep: ruleJudge([[/failed/u, "broken"], [/shipped/u, "kept"]]) });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE, audienceKey: "channel:slack:workspace:native-ops", chatType: "channel" });
  f.seed("ops", "We shipped.", "channel", START - 30 * MINUTE);
  f.seed("ops", "Correction: failed.", "channel", START - 5 * MINUTE, 2);
  await f.run({ extract: false, maxCharsPerSession: 11 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.ok(sweeps.length >= 2, "the later page of the same window is judged for the same item");
  assert.equal(JSON.stringify(sweeps[0]).includes("provisionalVerdict"), false);
  assert.match(JSON.stringify(sweeps[1]), /"provisionalVerdict":\{"verdict":"kept"/u, "later pages see the provisional verdict");
  const row = f.rows().find(candidate => candidate.id === item.id)!;
  assert.equal(row.status, "broken", "the terminal verdict reflects the whole window");
});

test("a missing transcript DB persists its first missed window: restored at T+60m, a message from T-60m is still extracted", async t => {
  const f = fixture(t);
  assert.notEqual((await f.run({ sweep: false })).status, "failed");
  const held = JSON.parse(f.item()!.artifactJson!);
  assert.equal(held.lastCapturedAtMs, 0, "capture time is unchanged");
  assert.equal(held.resumeAtMs, START - 70 * MINUTE, "the first missed window start is persisted");
  // Restored at T+60m with a message from T-60m: a fresh 70-minute lookback would open at T-10m and miss it.
  f.seed("restored", "We will ship the Acme invoice fix by Friday.", "channel", START - 60 * MINUTE);
  f.advance(INTERVAL);
  await f.run({ sweep: false });
  const extraction = f.prompts.find(prompt => prompt.kind === "extract");
  assert.match(JSON.stringify(extraction), /We will ship the Acme invoice fix by Friday/u);
  const watermark = JSON.parse(f.item()!.artifactJson!);
  assert.equal(watermark.resumeAtMs, undefined, "the completed read spends the hold");
  assert.equal(watermark.lastCapturedAtMs, START + INTERVAL);
});

type JudgeVerdict = ExpectationSweep["judgments"][number]["verdict"];
/**
 * A naive page judge: the first rule whose keyword is on the page wins, citing the session and the "at" of the message
 * that holds it. With no match it repeats the provisional verdict (or still_open) without citing a message.
 */
function ruleJudge(rules: readonly (readonly [RegExp, JudgeVerdict])[]) {
  return (prompt: SweepPrompt): ExpectationSweep => {
    const prior = (prompt.expectations[0] as { provisionalVerdict?: { verdict: JudgeVerdict } }).provisionalVerdict?.verdict;
    for (const [pattern, verdict] of rules) {
      for (const session of prompt.sessions) {
        const message = session.messages.find(candidate => pattern.test(candidate.text));
        if (message) return { judgments: [{ ref: "e1", verdict, surpriseScore: 0.5, resolutionNote: `Judged ${verdict}.`,
          sessionRefs: [session.ref], evidenceTimestamp: message.at }] };
      }
    }
    const verdict = prior ?? "still_open";
    return { judgments: [{ ref: "e1", verdict, surpriseScore: 0.5, resolutionNote: `Judged ${verdict}.`, sessionRefs: ["s1"] }] };
  };
}
const keywordJudge = ruleJudge([[/Rolled back/u, "broken"], [/Shipped/u, "kept"]]);

test("paged sweep verdicts merge chronologically: an earlier-timestamped 'Shipped' on page 2 never overrides a later 'Rolled back'", async t => {
  const f = fixture(t, { sweep: keywordJudge });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  // Page 1 (12-char budget): "Plan noted." (T-50m) and "Rolled back." (T-5m); page 2: "Shipped." (T-40m).
  f.seed("ops-b", "Plan noted.", "channel", START - 50 * MINUTE);
  f.seed("ops-b", "Shipped.", "channel", START - 40 * MINUTE, 2);
  f.seed("ops-a", "Rolled back.", "channel", START - 5 * MINUTE);
  await f.run({ extract: false, maxCharsPerSession: 12 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.equal(sweeps.length, 2);
  assert.match(JSON.stringify(sweeps[0]), /Rolled back/u);
  assert.match(JSON.stringify(sweeps[1]), /Shipped/u);
  assert.deepEqual((sweeps[1]!.expectations[0] as { provisionalVerdict?: unknown }).provisionalVerdict,
    { verdict: "broken", evidenceTimestamp: new Date(START - 5 * MINUTE).toISOString(), summary: "Judged broken." },
    "later pages carry the provisional verdict's evidence time");
  assert.ok(f.systems.some(system => /decide by message "at" timestamps, never by the order sessions are supplied/u.test(system)),
    "the prompt orders evidence by message time, not page order");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the later event (T-5m) holds");
});

test("a session rewritten between sweep pages discards its audience's provisional verdicts and holds sweptAtMs", async t => {
  let rewrite: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { rewrite?.(); rewrite = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  f.seed("ops", "Unrelated chatter.", "channel", START - 5 * MINUTE, 2);
  // During page 1's judgment the host replaces seq 1 and advances the session's rewrite generation.
  rewrite = () => {
    const db = f.database();
    db.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'ops' AND seq = 1").run(JSON.stringify(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Rolled back." }] } }));
    db.prepare("INSERT OR REPLACE INTO transcript_rewrite_watermarks VALUES ('ops', 'generation-2')").run();
  };
  await f.run({ extract: false, maxCharsPerSession: 12 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.match(JSON.stringify(sweeps[0]), /Shipped/u, "page 1 judged the pre-rewrite evidence");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' on evidence that no longer exists is not committed");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  // The next pass re-reads the window from scratch and judges the rewritten evidence.
  f.advance(INTERVAL);
  await f.run({ extract: false, maxCharsPerSession: 12 });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken");
});

/** Runs a 12-char paged sweep over `seeds` (`[session, text, minutesBeforeStart, seq]`) and returns the item's status. */
async function pagedVerdict(t: TestContext, rules: readonly (readonly [RegExp, JudgeVerdict])[],
  seeds: readonly (readonly [string, string, number, number])[], pages: readonly RegExp[]) {
  const f = fixture(t, { sweep: ruleJudge(rules) });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  for (const [session, text, minutes, seq] of seeds) f.seed(session, text, "channel", START - minutes * MINUTE, seq);
  await f.run({ extract: false, maxCharsPerSession: 12 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, pages.length);
  for (const [i, page] of pages.entries()) assert.match(sweeps[i]!, page, `page ${i + 1} holds ${page}`);
  return f.rows().find(row => row.id === item.id)!.status;
}

const RULES = [[/Rolled back/u, "broken"], [/Shipped/u, "kept"], [/Pending/u, "still_open"]] as const;

test("a grounded still_open@T-5m on page 1 is never overridden by an earlier kept@T-40m on page 2", async t => {
  assert.equal(await pagedVerdict(t, RULES,
    [["ops-b", "Plan noted.", 50, 1], ["ops-b", "Shipped.", 40, 2], ["ops-a", "Pending.", 5, 1]],
    [/Pending/u, /Shipped/u]), "open", "the later still_open holds: kept is not committed");
});

test("a conflicting terminal verdict at the same evidence timestamp never overwrites the provisional one", async t => {
  assert.equal(await pagedVerdict(t, RULES,
    [["ops-b", "Plan noted.", 50, 1], ["ops-b", "Shipped.", 5, 2], ["ops-a", "Rolled back.", 5, 1]],
    [/Rolled back/u, /Shipped/u]), "broken", "a tie keeps the earlier-judged verdict");
});

test("still_open citing T-40m never erases broken@T-20m because unrelated chatter on its page is at T-5m", async t => {
  assert.equal(await pagedVerdict(t, RULES,
    [["ops-b", "Plan noted.", 50, 1], ["ops-b", "Pending.", 40, 2], ["ops-a", "Rolled back.", 20, 1], ["ops-a", "Chatter.", 5, 2]],
    [/Rolled back/u, /Pending.*Chatter|Chatter.*Pending/u]), "broken", "the cited message time decides, not the page maximum");
});

test("a rewrite landing during the final page's judgment discards its audience's verdict and holds sweptAtMs", async t => {
  let rewrite: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { rewrite?.(); rewrite = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  // The only (so final) page's model call: the host replaces the supporting message and advances the generation.
  rewrite = () => {
    const db = f.database();
    db.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'ops' AND seq = 1").run(JSON.stringify(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Rolled back." }] } }));
    db.prepare("INSERT OR REPLACE INTO transcript_rewrite_watermarks VALUES ('ops', 'generation-2')").run();
  };
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.equal(sweeps.length, 1);
  assert.match(JSON.stringify(sweeps[0]), /Shipped/u, "the final page judged the pre-rewrite evidence");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' on replaced evidence is not committed");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the rewritten evidence");
});

test("an undated same-status corroboration on a later page never overwrites the dated winner's note or score", async t => {
  const f = fixture(t, { sweep: prompt => {
    const page = prompt.sessions.flatMap((session, i) => session.messages.map(message => ({ ...message, ref: `s${i + 1}` })));
    const shipped = page.find(message => /Shipped/u.test(message.text));
    if (shipped) return { judgments: [{ ref: "e1", verdict: "kept", surpriseScore: 0, resolutionNote: "Current release shipped.",
      sessionRefs: [shipped.ref], evidenceTimestamp: shipped.at }] };
    const old = page.find(message => /Old attempt/u.test(message.text));
    return { judgments: old ? [{ ref: "e1", verdict: "kept", surpriseScore: 1, resolutionNote: "Old attempt.", sessionRefs: [old.ref] }] : [] };
  } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  // Page 1 (12-char budget): "Plan noted." (T-50m) and "Shipped." (T-5m); page 2: "Old attempt." (T-40m).
  f.seed("ops-b", "Plan noted.", "channel", START - 50 * MINUTE);
  f.seed("ops-b", "Old attempt.", "channel", START - 40 * MINUTE, 2);
  f.seed("ops-a", "Shipped.", "channel", START - 5 * MINUTE);
  await f.run({ extract: false, maxCharsPerSession: 12 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 2);
  assert.match(sweeps[0]!, /Shipped/u);
  assert.match(sweeps[1]!, /Old attempt/u);
  const row = f.rows().find(candidate => candidate.id === item.id)!;
  assert.deepEqual([row.status, row.resolutionNote, row.surpriseScore], ["kept", "Current release shipped.", 0],
    "the dated winner is one atomic record: the undated corroboration adds no note or score");
});

/** A one-page sweep whose rewrite lands after the final worker read and right before `commitWithDomain`. */
async function rewriteBeforeCommit(t: TestContext, text: string) {
  const f = fixture(t, { sweep: ruleJudge(RULES) });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", text, "channel", START - 30 * MINUTE);
  const commit = f.workStore.commitWithDomain.bind(f.workStore);
  let rewrites = 0;
  t.mock.method(f.workStore, "commitWithDomain", (...args: Parameters<typeof commit>) => {
    const db = f.database();
    db.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'ops' AND seq = 1").run(JSON.stringify(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Rolled back." }] } }));
    db.prepare("INSERT OR REPLACE INTO transcript_rewrite_watermarks VALUES ('ops', 'generation-2')").run();
    rewrites++;
    t.mock.restoreAll();
    return commit(...args);
  });
  await f.run({ extract: false });
  assert.equal(rewrites, 1, "the rewrite landed after every worker read, right before the commit");
  assert.equal(f.prompts.filter(prompt => prompt.kind === "sweep").length, 1);
  return { f, item };
}

test("a rewrite after the final worker read and right before commitWithDomain never commits 'kept' or advances sweptAtMs", async t => {
  const { f, item } = await rewriteBeforeCommit(t, "Shipped.");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' on replaced evidence is not committed");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the rewritten evidence");
});

test("a rewrite after the final worker read and right before commitWithDomain holds a still_open item's sweptAtMs", async t => {
  const { f, item } = await rewriteBeforeCommit(t, "Pending.");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
});

test("a higher-sequence in-window 'Rolled back' appended during the final model call never lets 'kept' commit", async t => {
  let append: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { append?.(); append = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  // Same generation: the host appends seq 2, timestamped after "Shipped." and within the window, mid-judgment.
  append = () => f.seed("ops", "Rolled back.", "channel", START - 5 * MINUTE, 2);
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 1);
  assert.doesNotMatch(sweeps[0]!, /Rolled back/u, "the final page was judged without the appended event");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' is not committed past unjudged evidence");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the complete evidence");
});

/**
 * Astra's Round-7 #3: the publication-boundary verifier applies the page reader's stale-index and cold-archive rules, not
 * only its hot active-index probe. `land` runs during the only (so final) page's model call.
 */
async function landsDuringFinalJudgment(t: TestContext, setup: (f: ReturnType<typeof fixture>) => void,
  land: (f: ReturnType<typeof fixture>) => void) {
  let pending: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { pending?.(); pending = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  setup(f);
  pending = () => land(f);
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 1);
  assert.match(sweeps[0]!, /Shipped/u);
  assert.doesNotMatch(sweeps[0]!, /Rolled back/u, "the final page was judged without the landed evidence");
  return { f, item };
}

test("an unindexed hot 'Rolled back' at seq 2 (active index still covers seq 1) appended during the final model call never lets 'kept' commit", async t => {
  const { f, item } = await landsDuringFinalJudgment(t, f => {
    f.database().exec(`CREATE TABLE session_transcript_index_state (session_id TEXT PRIMARY KEY, indexed_seq INTEGER, needs_rebuild INTEGER);
      INSERT INTO session_transcript_index_state VALUES ('ops', 1, 0);`);
  }, f => {
    // The host appends seq 2 to `transcript_events` before its active index catches up: no active row, indexed_seq = 1.
    f.database().prepare("INSERT INTO transcript_events VALUES ('ops', 2, ?, ?)").run(JSON.stringify(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Rolled back." }] } }), START - 5 * MINUTE);
  });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' is not committed past unindexed evidence");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  // Once the host's index catches up, the next pass judges the complete evidence.
  f.database().exec(`INSERT INTO session_transcript_active_events VALUES ('ops', 1, 2, 1);
    UPDATE session_transcript_index_state SET indexed_seq = 2 WHERE session_id = 'ops';`);
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the complete evidence");
});

test("a cold archive with an outstanding sequence arriving during the final model call never lets 'kept' commit", async t => {
  const { f, item } = await landsDuringFinalJudgment(t, f => {
    f.database().exec("CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY, last_seq INTEGER, archived_at INTEGER)");
  }, f => {
    // The host archives through seq 2 (never seen by the sweep), in the window.
    f.database().prepare("INSERT INTO session_transcript_cold_archives VALUES ('ops', 2, ?)").run(START - 2 * MINUTE);
    f.database().prepare("UPDATE session_windows SET ended_at = ? WHERE session_id = 'ops'").run(START - 3 * MINUTE);
  });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' is not committed past archived evidence");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
});

test("a cold archive the sweep already consumed past never holds the boundary", async t => {
  const { f, item } = await landsDuringFinalJudgment(t, f => {
    f.database().exec("CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY, last_seq INTEGER, archived_at INTEGER)");
    // An unrelated session archived before the window: provably nothing owed.
    insertSession(f.database(), { sessionId: "old", chatType: "channel" });
    f.database().prepare("INSERT INTO session_transcript_cold_archives VALUES ('old', 9, ?)").run(START - 10 * 24 * 60 * MINUTE);
  }, () => {});
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "kept");
});

test("a changed session whose audience was unknown when read holds every due item (Astra's channel id populated mid-judgment)", async t => {
  let pending: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { pending?.(); pending = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  // A channel session with no native channel id yet: no audience key, so the sweep consumes it unread.
  f.seed("pending-channel", "Chatter.", "channel", START - 20 * MINUTE);
  f.database().prepare("UPDATE conversations SET native_channel_id = NULL WHERE conversation_id = 'conversation-pending-channel'").run();
  pending = () => {
    f.database().prepare("UPDATE conversations SET native_channel_id = 'native-pending-channel' WHERE conversation_id = 'conversation-pending-channel'").run();
    f.seed("pending-channel", "Rolled back.", "channel", START - 5 * MINUTE, 2);
  };
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 1);
  assert.doesNotMatch(sweeps[0]!, /Rolled back|Chatter/u, "the audience-less session was never judged");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "the workspace item is not committed 'kept'");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the now-attributed evidence");
});

test("an unattributed channel's unread 'Rolled back' is never consumed: its id assigned mid-judgment (no new event) never lets 'kept' commit", async t => {
  let pending: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { pending?.(); pending = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops-a", "Shipped.", "channel", START - 30 * MINUTE);
  // Channel B's unread in-window evidence has no native channel id yet, so no audience key.
  f.seed("ops-b", "Rolled back.", "channel", START - 5 * MINUTE);
  f.database().prepare("UPDATE conversations SET native_channel_id = NULL WHERE conversation_id = 'conversation-ops-b'").run();
  // Its id is assigned during the final judgment, with no new event appended.
  pending = () => f.database().prepare("UPDATE conversations SET native_channel_id = 'native-ops-b' WHERE conversation_id = 'conversation-ops-b'").run();
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 1);
  assert.match(sweeps[0]!, /Shipped/u);
  assert.doesNotMatch(sweeps[0]!, /Rolled back/u, "the unattributed session was never judged");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' is not committed past unread evidence");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass reads B and judges the complete evidence");
});
