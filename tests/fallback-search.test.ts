import assert from "node:assert/strict";
import test from "node:test";
import { classifyTurnSource, fallbackPreview, FallbackSearchTracker } from "../src/fallback-search.js";
import type { FallbackSearchEventRecord, RecallTurnRecord } from "../src/recall-ledger.js";

function tracker(options: { ttlMs?: number; maxEntries?: number; previewMaxChars?: number } = {}) {
  let now = 1_000;
  const turns: RecallTurnRecord[] = [], searches: FallbackSearchEventRecord[] = [], paths: string[] = [];
  const instance = new FallbackSearchTracker({
    writer: {
      recordTurn: (path, record) => { paths.push(path); turns.push(record); },
      recordFallbackSearch: (path, record) => { paths.push(path); searches.push(record); },
    },
    dbPathForAgent: agentId => `/state/${agentId}.sqlite`,
    recipeHash: "brightness:outcome_v1",
    previewMaxChars: options.previewMaxChars ?? 240,
    ttlMs: options.ttlMs ?? 60_000,
    maxEntries: options.maxEntries ?? 0,
    now: () => now,
  });
  return { instance, turns, searches, paths, advance: (ms: number) => { now += ms; } };
}

const call = (overrides: Partial<Parameters<FallbackSearchTracker["recordToolCall"]>[0]> = {}) => ({
  agentId: "bill", runId: "run-1", sessionKey: "agent:bill:main", sessionId: "s-1", tool: "memory_search" as const,
  eventKey: "tool:run-1:c1", createdAtMs: 1_000, query: "Who owns launch?", resultCount: 2, resultPaths: ["qmd://a.md", "qmd://b.md"],
  ...overrides,
});

test("classifyTurnSource uses session-key cues, host triggers and synthetic families", () => {
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:slack:channel:c1", trigger: "user" }), "interactive");
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:subagent:abc", trigger: "user" }), "subagent");
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:CRON:daily-calendar" }), "cron");
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:main", trigger: "cron" }), "cron");
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:main", trigger: "heartbeat" }), "cron");
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:main", inputFamily: "cron_wrapper" }), "cron");
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:main", inputFamily: "heartbeat_control" }), "cron");
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:main", inputFamily: "intersession_subagent" }), "subagent");
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:main", inputFamily: "human_framing" }), "interactive");
  // The host-assigned subagent key wins over a cron trigger.
  assert.equal(classifyTurnSource({ sessionKey: "agent:bill:subagent:x", trigger: "cron" }), "subagent");
  assert.equal(classifyTurnSource({}), "interactive");
});

test("fallbackPreview redacts secrets before bounding by code points; 0 = unlimited", () => {
  const secret = "use Bearer abcdefghijklmnopqrstuvwxyz0123456789 and api_key=sk-live9876543210 for   the\nAcme   call";
  const unlimited = fallbackPreview(secret, 0)!;
  assert.doesNotMatch(unlimited, /abcdefghijklmnop|sk-live|9876543210/u);
  assert.match(unlimited, /\[redacted\].*Acme call$/u);
  assert.doesNotMatch(unlimited, /\s{2,}|\n/u, "whitespace collapsed");
  // A cut inside the credential would have left a fragment the scanner misses; redaction runs on the whole text first.
  assert.equal(fallbackPreview(secret, 14), "use [redacted]");
  assert.equal(fallbackPreview("🙂🙂🙂🙂", 2), "🙂🙂", "never splits an astral code point");
  assert.equal(fallbackPreview("   ", 10), undefined);
  assert.equal(fallbackPreview(undefined, 10), undefined);
});

test("a turn joins later tool calls by run, then session key, then session id, and records once per run", () => {
  const { instance, turns, searches, paths } = tracker();
  const context = instance.observeTurn({ agentId: "bill", runId: "run-1", sessionKey: "agent:bill:main", sessionId: "s-1", trigger: "user",
    whisperer: { whispererState: "injected", injectedPaths: ["qmd://memory/alpha.md"] } });
  assert.deepEqual(context, { turnSource: "interactive", whispererState: "injected", recipeHash: "brightness:outcome_v1",
    injectedPaths: ["qmd://memory/alpha.md"] });
  // A prompt rebuild of the same run is not a new turn: the first delivered build's outcome stands.
  instance.observeTurn({ agentId: "bill", runId: "run-1", sessionKey: "agent:bill:main", sessionId: "s-1", trigger: "user",
    whisperer: { whispererState: "skipped", injectedPaths: [] } });
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.eventKey, "turn:bill:run-1");
  assert.deepEqual(paths, ["/state/bill.sqlite"]);

  instance.recordToolCall(call());
  instance.recordToolCall(call({ eventKey: "k2", runId: undefined })); // falls back to the session key
  instance.recordToolCall(call({ eventKey: "k3", runId: undefined, sessionKey: undefined })); // falls back to the session id
  for (const search of searches) {
    assert.equal(search.turnEventKey, search.runId ? turns[0]!.eventKey : undefined, search.eventKey);
    assert.equal(search.whispererState, "injected", search.eventKey);
    assert.deepEqual(search.whispererPaths, ["qmd://memory/alpha.md"]);
    assert.equal(search.recipeHash, "brightness:outcome_v1");
  }
  assert.equal(searches[1]!.runId, undefined);
  assert.equal(searches[2]!.runId, undefined);
  assert.deepEqual(searches[0], {
    eventKey: "tool:run-1:c1", createdAtMs: 1_000, agentId: "bill", sessionKey: "agent:bill:main", sessionId: "s-1", runId: "run-1",
    turnEventKey: "turn:bill:run-1",
    tool: "memory_search", turnSource: "interactive", whispererState: "injected", recipeHash: "brightness:outcome_v1",
    queryPreview: "Who owns launch?", resultCount: 2, whispererPaths: ["qmd://memory/alpha.md"], resultPaths: ["qmd://a.md", "qmd://b.md"],
  });
  // Another agent never sees this agent's turn context.
  instance.recordToolCall(call({ agentId: "other", eventKey: "k4" }));
  assert.equal(searches.at(-1)!.whispererState, "not_run");
  assert.equal(searches.at(-1)!.turnEventKey, undefined);
});

test("whisperer state is skipped when considered without output and not_run when never reported", () => {
  const { instance, turns, searches } = tracker();
  instance.observeTurn({ agentId: "bill", runId: "skip-run", sessionKey: "agent:bill:cron:daily", trigger: "cron",
    whisperer: { whispererState: "skipped", injectedPaths: [] } });
  instance.observeTurn({ agentId: "bill", runId: "plain-run", sessionKey: "agent:bill:subagent:x", trigger: "user" });
  assert.deepEqual(turns.map(turn => [turn.turnSource, turn.whispererState]), [["cron", "skipped"], ["subagent", "not_run"]]);
  // An unjoinable call is still counted: its own session cues, not_run, the active recipe.
  instance.recordToolCall(call({ runId: "never-seen", sessionKey: "agent:bill:cron:other", sessionId: undefined, tool: "memory_get",
    query: "qmd://memory/token=sk-abcdef0123456789.md", resultCount: 0, resultPaths: [] }));
  assert.deepEqual([searches[0]!.turnSource, searches[0]!.whispererState, searches[0]!.recipeHash], ["cron", "not_run", "brightness:outcome_v1"]);
  assert.doesNotMatch(searches[0]!.queryPreview!, /sk-abcdef/u);
  assert.equal(instance.observeTurn({ agentId: "", runId: "x" }), undefined, "no agent, no turn");
});

test("turn contexts expire after ttlMs and stay within maxEntries (oldest first); 0 disables each bound", () => {
  const expiring = tracker({ ttlMs: 1_000 });
  expiring.instance.observeTurn({ agentId: "bill", runId: "run-1", sessionKey: "agent:bill:main" });
  expiring.advance(999);
  assert.ok(expiring.instance.lookup({ agentId: "bill", runId: "run-1" }));
  expiring.advance(1);
  assert.equal(expiring.instance.lookup({ agentId: "bill", runId: "run-1" }), undefined);
  assert.equal(expiring.instance.size, 0, "expired entries are swept, not just hidden");

  const bounded = tracker({ maxEntries: 8, ttlMs: 0 });
  for (let i = 0; i < 100; i++) {
    bounded.instance.observeTurn({ agentId: "bill", runId: `r${i}`, sessionKey: `agent:bill:s${i}`, sessionId: `id${i}`,
      whisperer: { whispererState: "injected", injectedPaths: [] } });
    assert.ok(bounded.instance.size <= 8, String(bounded.instance.size));
  }
  assert.ok(bounded.instance.lookup({ agentId: "bill", runId: "r99" }), "the newest turn survives");
  assert.equal(bounded.instance.lookup({ agentId: "bill", runId: "r0" }), undefined, "the oldest was evicted");

  const unlimited = tracker({ maxEntries: 0, ttlMs: 0 });
  for (let i = 0; i < 50; i++) unlimited.instance.observeTurn({ agentId: "bill", runId: `r${i}` });
  unlimited.advance(10 * 365 * 86_400_000);
  assert.ok(unlimited.instance.lookup({ agentId: "bill", runId: "r0" }), "0/0 keeps every context");
});

test("a session-level join never crosses runs: an unobserved run in a shared session does not inherit a sibling's context", () => {
  const { instance, searches } = tracker();
  // Run A: a heartbeat on the shared main session, Memory Whisperer injected a path.
  instance.observeTurn({ agentId: "main", runId: "run-a", sessionKey: "agent:main:main", sessionId: "sess-a", trigger: "heartbeat",
    whisperer: { whispererState: "injected", injectedPaths: ["qmd://memory/heartbeat-a.md"] } });
  // Run B was never observed (e.g. its prompt hook did not run) and has its own run and session ids.
  instance.recordToolCall(call({ agentId: "main", runId: "run-b", sessionKey: "agent:main:main", sessionId: "sess-b", eventKey: "b1" }));
  // A conflicting run id alone (same session id) or a conflicting session id alone (no run id) also never joins.
  instance.recordToolCall(call({ agentId: "main", runId: "run-c", sessionKey: "agent:main:main", sessionId: "sess-a", eventKey: "c1" }));
  instance.recordToolCall(call({ agentId: "main", runId: undefined, sessionKey: "agent:main:main", sessionId: "sess-z", eventKey: "z1" }));
  instance.recordToolCall(call({ agentId: "main", runId: "run-a", sessionKey: "agent:main:main", sessionId: "sess-b", eventKey: "reused-run" }));
  for (const search of searches) {
    assert.deepEqual([search.turnSource, search.whispererState, search.whispererPaths], ["interactive", "not_run", []], search.eventKey);
    assert.equal(search.turnEventKey, undefined);
  }
  assert.equal(instance.lookup({ agentId: "main", runId: "run-b", sessionKey: "agent:main:main", sessionId: "sess-b" }), undefined);
  // Compatible callers still join: the same run, or a session-scoped call carrying no conflicting run / session id.
  for (const identity of [
    { runId: "run-a", sessionKey: "agent:main:main", sessionId: "sess-a" },
    { sessionKey: "agent:main:main" },
    { sessionKey: "agent:main:main", sessionId: "sess-a" },
    { sessionId: "sess-a" },
  ]) {
    assert.deepEqual(instance.lookup({ agentId: "main", ...identity })?.injectedPaths, ["qmd://memory/heartbeat-a.md"], JSON.stringify(identity));
  }
});

test("sender attribution rides along on turn and tool-call records only when the host supplied it", () => {
  const { instance, turns, searches } = tracker();
  const sender = { provider: "slack", accountId: "default", senderId: "U123" };
  instance.observeTurn({ agentId: "bill", runId: "run-1", sessionKey: "agent:bill:main", trigger: "user", ...sender });
  instance.recordToolCall(call({ ...sender }));
  instance.observeTurn({ agentId: "bill", runId: "run-2", sessionKey: "agent:bill:other", trigger: "user" });
  instance.recordToolCall(call({ runId: "run-2", sessionKey: "agent:bill:other", eventKey: "k2" }));
  assert.deepEqual([turns[0], searches[0]].map(({ provider, accountId, senderId }) => ({ provider, accountId, senderId })), [sender, sender]);
  for (const record of [turns[1]!, searches[1]!]) {
    for (const field of ["provider", "accountId", "senderId"]) assert.equal(field in record, false, field);
  }
});

test("a tool call missing part of its sender is completed from its own run's turn only when nothing conflicts", () => {
  const { instance, searches } = tracker();
  const sender = { provider: "slack", accountId: "default", senderId: "UA" };
  instance.observeTurn({ agentId: "main", runId: "run-r", sessionKey: "agent:main:main", sessionId: "s-r", trigger: "user", ...sender });
  const shared = { agentId: "main", sessionKey: "agent:main:main", sessionId: "s-r" };
  // The host omitted messageChannel (and the account) on memory_get: completed from run R's turn.
  instance.recordToolCall(call({ ...shared, runId: "run-r", eventKey: "partial", senderId: "UA" }));
  // A call with no sender at all on the same run inherits the turn's sender.
  instance.recordToolCall(call({ ...shared, runId: "run-r", eventKey: "bare" }));
  // A conflicting non-null key keeps the call's own attribution, never a mix.
  instance.recordToolCall(call({ ...shared, runId: "run-r", eventKey: "conflict", senderId: "UB" }));
  // A session-level join (no run id) never lends a sender, even with no conflict.
  instance.recordToolCall(call({ ...shared, runId: undefined, eventKey: "session-join", senderId: "UA" }));
  assert.equal(searches.find(search => search.eventKey === "session-join")?.turnEventKey, undefined);
  assert.equal(searches.find(search => search.eventKey === "bare")?.turnEventKey, "turn:main:run-r");
  const attribution = Object.fromEntries(searches.map(({ eventKey, provider, accountId, senderId }) =>
    [eventKey, { ...provider ? { provider } : {}, ...accountId ? { accountId } : {}, ...senderId ? { senderId } : {} }]));
  assert.deepEqual(attribution, {
    partial: sender,
    bare: sender,
    conflict: { senderId: "UB" },
    "session-join": { senderId: "UA" },
  });
});

test("an observed run stays observed past ttlMs only while an overlapping build pins it: a late pinned build neither re-records the turn nor re-inserts a context", () => {
  const { instance, turns, searches, advance } = tracker({ ttlMs: 50 });
  const ids = { agentId: "bill", runId: "run-a", sessionKey: "agent:bill:main", sessionId: "s-a" };
  // Build A1 starts first and stalls; overlapping build A2 of the same run delivers first.
  const releaseA1 = instance.beginTurn(ids.agentId, ids.runId);
  const releaseA2 = instance.beginTurn(ids.agentId, ids.runId);
  instance.observeTurn({ ...ids, whisperer: { whispererState: "skipped", injectedPaths: [] } });
  releaseA2();
  advance(75);
  assert.equal(instance.lookup(ids), undefined, "the recorded context expired");
  assert.equal(instance.seenRunCount, 1, "A1 still pins run A's observed marker past ttlMs");
  assert.equal(instance.observeTurn({ ...ids, whisperer: { whispererState: "injected", injectedPaths: ["qmd://memory/alpha.md"] } }),
    undefined, "the late build of an already-observed run is ignored");
  assert.deepEqual(turns.map(turn => [turn.runId, turn.whispererState, turn.injectedPaths]), [["run-a", "skipped", []]]);
  assert.equal(instance.size, 0, "no fresh context was inserted");
  releaseA1();
  assert.equal(instance.seenRunCount, 0, "A1's release swept the expired marker immediately");
  releaseA1();
  assert.equal(instance.seenRunCount, 0, "a repeated release is a no-op");
  instance.recordToolCall(call({ ...ids, tool: "memory_get", eventKey: "get:run-a:c1" }));
  assert.deepEqual(searches.map(search => [search.whispererState, search.whispererPaths]), [["not_run", []]],
    "a memory_get after expiry records not_run");

  // The observed-run set is FIFO-bounded by maxEntries, skipping pinned runs.
  const bounded = tracker({ ttlMs: 0, maxEntries: 2 });
  for (const runId of ["r0", "r1", "r2"]) bounded.instance.observeTurn({ agentId: "bill", runId });
  bounded.instance.observeTurn({ agentId: "bill", runId: "r2" });
  assert.deepEqual(bounded.turns.map(turn => turn.runId), ["r0", "r1", "r2"]);
  bounded.instance.observeTurn({ agentId: "bill", runId: "r0" });
  assert.deepEqual(bounded.turns.map(turn => turn.runId), ["r0", "r1", "r2", "r0"], "the oldest observed run was evicted first");
  const releaseR2 = bounded.instance.beginTurn("bill", "r2");
  bounded.instance.observeTurn({ agentId: "bill", runId: "r3" });
  bounded.instance.observeTurn({ agentId: "bill", runId: "r2" });
  assert.deepEqual(bounded.turns.map(turn => turn.runId), ["r0", "r1", "r2", "r0", "r3"], "the pinned r2 outlived the cap; r0 was evicted");
  releaseR2();
  assert.equal(bounded.instance.seenRunCount, 2);
});

test("TTL-only mode (maxTurnContexts 0) retains no contexts and no observed-run markers once 1,000+ completed runs expire", () => {
  const { instance, turns, advance } = tracker({ ttlMs: 50, maxEntries: 0 });
  for (let i = 0; i < 1_200; i++) {
    const ids = { agentId: "bill", runId: `run-${i}`, sessionKey: `agent:bill:s${i}`, sessionId: `id-${i}` };
    const release = instance.beginTurn(ids.agentId, ids.runId);
    instance.observeTurn(ids);
    release();
    advance(1);
  }
  assert.equal(turns.length, 1_200);
  assert.ok(instance.seenRunCount <= 50 && instance.size <= 150, `${instance.seenRunCount}/${instance.size}: bounded by ttlMs while running`);
  advance(50);
  assert.equal(instance.lookup({ agentId: "bill", runId: "run-1199" }), undefined);
  assert.equal(instance.size, 0, "every live context expired and was swept");
  assert.equal(instance.seenRunCount, 0, "every observed-run marker expired and was swept");
});
