// Steward expectations, part 1 of 2: extraction, the due sweep, sweep scoping and the post-Captain's-Log d1.2 resolver.
// Part 2 (paged sweep window, source availability, rewrite and publication-boundary races) lives in
// tests/steward-expectations-sweep-window.test.ts; both share tests/helpers/steward-expectations.ts.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ExpectationsStore } from "../src/expectations-store.js";
import {
  resolveExpectationsFromCaptainsLog, type CaptainsLogDecide, type CaptainsLogDecisionState, type CaptainsLogResolveEntry,
  type ExpectationsPassOptions, type ResolvedExpectation, type ResolveFromCaptainsLogOptions,
} from "../src/steward-expectations.js";
import type { WorkStore } from "../src/work-store.js";
import { fixture, INTERVAL, MINUTE, noEvidence, START } from "./helpers/steward-expectations.js";

const LOG_AUDIENCE = "channel:slack:workspace:native-public";
const logKey = (topic: string) => `captains_log_topic:${JSON.stringify([LOG_AUDIENCE, topic])}`;

function addCaptainsLogBlocker(db: DatabaseSync, id: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS captains_log_entries (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, day TEXT NOT NULL, captured_at_ms INTEGER NOT NULL, section_hash TEXT NOT NULL,
    ordinal INTEGER NOT NULL, topic TEXT NOT NULL, summary TEXT NOT NULL, blocked INTEGER NOT NULL CHECK(blocked IN (0, 1)),
    resolved_at_ms INTEGER, resolution_note TEXT, channels_json TEXT NOT NULL CHECK(json_valid(channels_json)),
    session_refs_json TEXT NOT NULL CHECK(json_valid(session_refs_json)), audience_key TEXT NOT NULL DEFAULT 'workspace') STRICT;
    CREATE TABLE IF NOT EXISTS people_todos (
    id TEXT PRIMARY KEY, deduplication_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, context_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'overflow')),
    occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count > 0), first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
    resolved_at TEXT, resolution_note TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, status TEXT NOT NULL, injection_enabled INTEGER NOT NULL) STRICT;
    INSERT OR IGNORE INTO people VALUES ('person-1', 'active', 1);`);
  db.prepare("INSERT INTO captains_log_entries VALUES (?, 'main', '2026-11-27', ?, 'h', 0, 'Shopify quota', 'Acme sync blocked', 1, NULL, NULL, ?, '[]', ?)")
    .run(id, START - MINUTE, JSON.stringify(["#acme-ops"]), LOG_AUDIENCE);
  db.prepare("INSERT INTO people_todos VALUES ('todo-1', 'k1', 'missing_dossier', ?, 'open', 1, 'x', 'x', NULL, NULL)")
    .run(JSON.stringify({ personId: "person-1" }));
}

test("a failed Expectations audience retries without replaying successful extraction or sweeps", async t => {
  let failing = true;
  const f = fixture(t, {
    extract: prompt => {
      if (failing && JSON.stringify(prompt).includes("PRIVATE_B")) return new Response("bad", { status: 400 });
      return { expectations: [{ kind: "commitment", summary: "Send the weekly update", expectedState: "Update sent",
        sessionRefs: [prompt.sessions[0]!.ref] }] };
    },
    sweep: prompt => {
      assert.ok(!failing || !JSON.stringify(prompt).includes("PRIVATE_B"), "failed extraction must never reach the sweep");
      return noEvidence(prompt);
    },
  });
  f.seed("a", "PRIVATE_A We will send the weekly update.");
  f.seed("b", "PRIVATE_B We will send the weekly update.");
  f.expect({ dedupKey: "a-open", summary: "A earlier item", audienceKey: "channel:slack:workspace:native-a", chatType: "channel" });
  f.expect({ dedupKey: "b-open", summary: "B earlier item", audienceKey: "channel:slack:workspace:native-b", chatType: "channel" });
  const first = await f.run();
  assert.equal(first.status, "failed");
  assert.equal(first.extracted, 1, "the healthy audience commits despite the failed one");
  assert.ok(!f.prompts.some(p => p.kind === "sweep" && JSON.stringify(p).includes("PRIVATE_B")));
  const afterFirst = f.prompts.length;
  failing = false;
  f.advance(INTERVAL);
  assert.equal((await f.run()).status, "completed");
  const retry = f.prompts.slice(afterFirst);
  assert.deepEqual(retry.map(({ kind }) => kind), ["extract", "sweep"]);
  assert.match(JSON.stringify(retry), /PRIVATE_B/u);
  assert.doesNotMatch(JSON.stringify(retry), /PRIVATE_A/u);
  assert.equal(f.rows().filter(item => item.summary === "Send the weekly update").length, 2);
});

test("a kept commitment reopens only when a cited message grounds a newer occurrence", async t => {
  const f = fixture(t, {
    extract: prompt => ({ expectations: [{ kind: "commitment", summary: "Send the weekly update", expectedState: "Update sent", sessionRefs: ["s1"],
      evidenceTimestamp: prompt.sessions[0]!.messages.find(message => message.text.startsWith("New week"))?.at }] }),
  });
  f.seed("ops", "I will send the weekly update.");
  await f.run({ sweep: false });
  const store = new ExpectationsStore(f.workStore.db);
  const first = f.rows()[0]!;
  assert.ok(store.resolveExpectation({ id: first.id, agentId: "main", status: "kept", resolvedAtMs: START + MINUTE }));
  f.seed("ops", "Unrelated chatter.", "channel", START + 5 * MINUTE, 2);
  f.advance(INTERVAL);
  await f.run({ sweep: false });
  assert.equal(f.rows()[0]?.status, "kept", "the newest session message is not itself evidence of recurrence");
  f.seed("ops", "New week: I will send the weekly update.", "channel", START + INTERVAL + 5 * MINUTE, 3);
  f.advance(INTERVAL);
  await f.run({ sweep: false });
  const reopened = f.rows()[0]!;
  assert.equal(reopened.status, "open");
  assert.equal(reopened.resolvedAtMs, null);
  assert.equal(reopened.createdAtMs, START + INTERVAL + 5 * MINUTE);
});

test("a pooled DM window is never attributed to its primary peer and missing identity holds the earliest unread time", async t => {
  const f = fixture(t);
  f.seed("mixed", "Alice's confidential commitment.", "direct", START - 3 * MINUTE);
  f.seed("mixed", "Bob's distinct commitment.", "direct", START - MINUTE, 2);
  f.database().exec(`UPDATE session_windows SET session_key='agent:main:main' WHERE session_id='mixed';
    CREATE TABLE session_conversations(session_id TEXT, conversation_id TEXT, role TEXT);
    INSERT INTO session_conversations VALUES ('mixed', 'conversation-mixed', 'primary'), ('mixed', 'conversation-bob', 'participant')`);
  f.seed("waiting", "This evidence needs an identity.", "direct", START - 8 * MINUTE);
  f.database().exec("UPDATE conversations SET native_direct_user_id=NULL, peer_id=NULL WHERE conversation_id='conversation-waiting'");

  await f.run({ excludeChatTypes: [], lookbackMinutes: 10, sweep: false });
  assert.equal(f.prompts.length, 0, "neither message can be attributed to Alice just because she is primary");
  assert.equal(JSON.parse(f.item()!.artifactJson!).resumeAtMs, START - 8 * MINUTE);
  f.database().exec("UPDATE conversations SET native_direct_user_id='known-peer' WHERE conversation_id='conversation-waiting'");
  f.advance(INTERVAL);
  await f.run({ excludeChatTypes: [], lookbackMinutes: 10, sweep: false });
  assert.match(f.promptText(), /This evidence needs an identity/u, "an identity arriving after lookback still gets its unread evidence");
  assert.doesNotMatch(f.promptText(), /confidential commitment|distinct commitment/u);
});

test("re-extracting unchanged evidence does not invalidate the same pass's sweep", async t => {
  const f = fixture(t, {
    extract: () => ({ expectations: [{ kind: "commitment", summary: "Send the weekly update", expectedState: "Update sent", sessionRefs: ["s1"] }] }),
    sweep: prompt => ({ judgments: prompt.expectations.map(item => ({ ref: item.ref, verdict: "kept", surpriseScore: 0,
      resolutionNote: "Sent", sessionRefs: ["s1"], evidenceTimestamp: prompt.sessions[0]!.messages[0]!.at })) }),
  });
  f.seed("ops", "I will send the weekly update.");
  await f.run({ sweep: false });
  f.seed("ops", "The weekly update was sent.", "channel", START + MINUTE, 2);
  f.advance(INTERVAL);
  assert.equal((await f.run()).resolved, 1);
  assert.equal(f.rows()[0]?.status, "kept");
});

test("a sweep cannot resolve a row changed and reopened during inference, even in the same millisecond", async t => {
  const f = fixture(t, { sweep: prompt => {
    const store = new ExpectationsStore(f.workStore.db);
    const item = f.rows()[0]!;
    store.resolveExpectation({ id: item.id, agentId: "main", status: "broken", resolvedAtMs: item.updatedAtMs });
    store.upsertExpectation({ ...item, reopen: true, nowMs: item.updatedAtMs });
    return { judgments: prompt.expectations.map(expectation => ({ ref: expectation.ref, verdict: "kept", surpriseScore: 0,
      resolutionNote: "Done", sessionRefs: ["s1"] })) };
  } });
  f.expect({ summary: "The weekly update is sent" });
  f.seed("ops", "The weekly update went out.");
  const verdict = await f.run({ extract: false });
  assert.equal(verdict.resolved, 0);
  assert.equal(f.rows()[0]?.status, "open", "a resolve/reopen during inference invalidates the verdict even when the status is open again");
});

test("deterministic-only pass runs with no runner, no model cost, and survives a model outage", async t => {
  const f = fixture(t, { extract: () => new Response("boom", { status: 400 }) });
  addCaptainsLogBlocker(f.workStore.db, "blocker-1");
  const result = await f.run({ runner: undefined });
  assert.equal(result.status, "deterministic_only");
  assert.equal(result.nextDueAt, START + INTERVAL);
  assert.equal(result.deterministic?.captainsLog.upserted, 1);
  assert.equal(result.deterministic?.peopleTodos.upserted, 1);
  assert.deepEqual(f.rows().map(row => row.dedupKey).sort(), [logKey("shopify quota"), "people_todo:todo-1"]);
  assert.equal(f.prompts.length, 0);
  assert.equal((await f.run({ runner: undefined })).status, "not_due");

  f.workStore.db.exec("UPDATE captains_log_entries SET resolved_at_ms=1, resolution_note='Quota raised'");
  f.seed("public", "We will ship the Acme fix today.");
  f.advance(INTERVAL);
  const failed = await f.run();
  assert.equal(failed.status, "failed");
  assert.equal(failed.deterministic?.captainsLog.resolved, 1, "deterministic writes commit before the model call");
  assert.equal(f.rows().find(row => row.dedupKey === logKey("shopify quota"))?.status, "kept");
  assert.equal(f.item()?.strikes, 1, "persistent provider_error increments strike for exponential backoff");
  assert.equal(JSON.parse(f.item()?.artifactJson ?? "{}").lastCapturedAtMs, 0, "capture time does not advance on failure");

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
  const f = fixture(t, { sweep: prompt => prompt.expectations.length === 1 ? noEvidence(prompt) : ({ judgments: [
    { ref: "e1", verdict: "kept", surpriseScore: 0.1, resolutionNote: "Fix shipped and confirmed in #acme.", sessionRefs: ["s1"] },
    { ref: "e2", verdict: "broken", surpriseScore: 0.9, resolutionNote: "Deadline missed; vendor never replied.", sessionRefs: ["s1", "s42"] },
    { ref: "e3", verdict: "kept", surpriseScore: 0.3, resolutionNote: "Traffic doubled as predicted.", sessionRefs: ["s1"] },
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
  await f.run();
  const checks = f.prompts.flatMap(p => p.kind === "sweep" ? [p.prompt.expectations.map(item => item.summary)] : []);
  assert.deepEqual(checks.slice(1), [[ungrounded.summary]], "only the unjudged item retries without fresh evidence");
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
  assert.ok(f.rows().some(row => row.dedupKey === logKey("shopify quota")), "the fenced deterministic step had already committed");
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
    'Still blocked', 1, NULL, NULL, '[]', '[]', ?)`).run(START, LOG_AUDIENCE);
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
  const f = fixture(t, { sweep: noEvidence });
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
  db.prepare("INSERT INTO captains_log_entries VALUES (?, 'main', '2026-11-27', ?, ?, 0, ?, ?, ?, NULL, NULL, ?, '[]', ?)")
    .run(entry.id, entry.at, `h-${entry.id}`, entry.topic, entry.summary, Number(entry.blocked), JSON.stringify(entry.channels ?? []), LOG_AUDIENCE);
}

/** Greg must approve Fred's order: a conversation-scoped [BLOCKED] Captain's Log entry. */
async function fredBlocker(f: ReturnType<typeof fixture>) {
  addCaptainsLogBlocker(f.workStore.db, "shopify-1");
  insertEntry(f.workStore.db, { id: "fred-1", topic: "Fred order approval", summary: "Fred's FIPL order is waiting on Greg's approval",
    blocked: true, at: START - 30 * MINUTE, channels: ["#fipl-customer-alerts"] });
  assert.equal((await f.run({ runner: undefined })).status, "deterministic_only");
  const blocker = f.rows().find(row => row.dedupKey === logKey("fred order approval"))!;
  assert.equal(blocker.status, "open");
  return blocker;
}

const APPROVED: CaptainsLogResolveEntry = { id: "cl-approved", topic: "Fred order approved", summary: "Greg approved Fred's FIPL order in #fipl-customer-alerts; it ships today.",
  blocked: false, audienceKey: LOG_AUDIENCE, channels: ["#fipl-customer-alerts"], capturedAtMs: START + 3 * INTERVAL };

function resolveWith(f: ReturnType<typeof fixture>, decide: CaptainsLogDecide, overrides: Partial<ResolveFromCaptainsLogOptions> = {}) {
  return resolveExpectationsFromCaptainsLog({ db: f.workStore.db, agentId: "main", newEntries: [APPROVED], decisionModel: DECISION_MODEL,
    nowMs: START + 3 * INTERVAL, decide, ...overrides });
}

test("d1.2 Captain's Log check closes the #fipl-customer-alerts blocker on Greg's approval and writes back to its ledger entries", async t => {
  const f = fixture(t);
  const blocker = await fredBlocker(f);
  const prediction = f.expect({ dedupKey: "prediction", kind: "prediction", summary: "Acme renews before Friday", expectedState: "Acme signs the renewal",
    channel: "#acme" });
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
  // Calibrated surprise = 1 - p(resolved): 0.07 for a confident kept, 0.95 for a confident break (p(resolved) = 0.05).
  assert.deepEqual([closed.status, closed.surpriseScore?.toFixed(2), closed.resolutionNote], ["kept", "0.07", "d1.2 Captain's Log check: resolved (p=0.93)"]);
  assert.deepEqual(closed.resolutionEvidence, { source: "captains_log_decision", verdict: "resolved", probability: 0.93,
    captainsLogEntryIds: ["cl-approved"] });
  assert.deepEqual([byId.get(prediction.id)?.status, byId.get(prediction.id)?.surpriseScore?.toFixed(2)], ["wrong", "0.95"],
    "predictions map to right/wrong");
  assert.equal(f.rows().find(row => row.dedupKey === logKey("shopify quota"))?.status, "open", "still_open answers change nothing");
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
  const onlyFred = decider(summary => summary === blocker.summary ? ["resolved", 1] : undefined);
  const delayed = await resolveWith(f, onlyFred.decide, { nowMs: START + 7 * INTERVAL });
  assert.equal(delayed.resolved, 0);
  assert.equal(f.rows().find(row => row.id === blocker.id)?.status, "open", "a delayed receipt predating reopening cannot close the new incarnation");
});

test("sweep resolutions are reported after commit; mirrorSelfWork=false keeps the agent's own work out of extraction", async t => {
  const judged = (mirrorSelfWork?: boolean) => {
    const f = fixture(t, { extract: () => ({ expectations: [] }), sweep: prompt => ({ judgments: prompt.expectations.map(item => ({
      ref: item.ref, verdict: "broken", surpriseScore: 0.7, resolutionNote: "Missed the release.", sessionRefs: ["s1"] })) }) });
    const item = f.expect({ dueAtMs: START - 10 * MINUTE });
    f.seed("ops", "The Acme invoice fix missed the release.");
    const reported: [string, string, number, string | undefined][] = [];
    const onResolved = (resolved: readonly ResolvedExpectation[]) => {
      for (const { item: { id }, status, surprise } of resolved) reported.push([id, status, surprise, f.rows()[0]?.status]);
    };
    return f.run({ mirrorSelfWork, onResolved }).then(() => ({ item, reported, systems: f.systems.join("\n") }));
  };
  const ooda = await judged(false);
  assert.deepEqual(ooda.reported, [[ooda.item.id, "broken", 0.7, "broken"]], "reported once, after the row committed");
  assert.match(ooda.systems, /Skip the assistant's own commitments, todos and blockers/u);
  assert.doesNotMatch((await judged(undefined)).systems, /Skip the assistant's own/u, "OpenClaw's extraction prompt is unchanged");
});

test("decisionBatchSize splits d1.2 calls and 0 judges every candidate in one call", async t => {
  const f = fixture(t);
  for (const n of [1, 2, 3]) f.expect({ dedupKey: `batch-${n}`, summary: `Batch item ${n}` });
  const sizes = async (batchSize: number) => {
    const { decide, calls } = decider();
    assert.equal((await resolveWith(f, decide, { batchSize })).checked, 3);
    return calls.map(call => call.refs.length);
  };
  assert.deepEqual(await sizes(2), [2, 1]);
  assert.deepEqual(await sizes(0), [3]);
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
  assert.deepEqual(await resolveWith(f, everything.decide, { newEntries: [{ ...APPROVED, audienceKey: channel.audienceKey }] }),
    { checked: 1, resolved: 1 });
  assert.ok(!/GROUP_MARKER|DM_MARKER/u.test(JSON.stringify(everything.calls)), "private expectations stay excluded by default");
  let byId = new Map(f.rows().map(row => [row.id, row.status]));
  assert.deepEqual([byId.get(group.id), byId.get(dm.id), byId.get(channel.id)], ["open", "open", "kept"]);

  // Explicit opt-in only applies to entries from that same audience.
  for (const item of [group, dm]) {
    assert.deepEqual(await resolveWith(f, everything.decide, { newEntries: [{ ...APPROVED, audienceKey: item.audienceKey }] }),
      { checked: 0, resolved: 0 });
    assert.deepEqual(await resolveWith(f, everything.decide, { newEntries: [{ ...APPROVED, audienceKey: item.audienceKey }],
      chatTypes: ["workspace", "channel", "group", "direct"] }), { checked: 1, resolved: 1 });
  }
  byId = new Map(f.rows().map(row => [row.id, row.status]));
  assert.deepEqual([byId.get(group.id), byId.get(dm.id), byId.get(channel.id)], ["kept", "kept", "kept"]);
});

test("a re-captured [BLOCKED] entry, the entries' own blockers and later items are never judged; no entries means no call", async t => {
  const f = fixture(t);
  const blocker = await fredBlocker(f);
  const all = decider(() => ["resolved", 0.99]);
  // Same topic, still blocked in this very capture (case, punctuation and the [BLOCKED] prefix are ignored).
  const recaptured: CaptainsLogResolveEntry = { id: "fred-recapture", topic: "[BLOCKED] Fred order approval!", summary: "Still waiting on Greg",
    blocked: true, audienceKey: LOG_AUDIENCE, channels: [], capturedAtMs: START + INTERVAL };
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
