import assert from "node:assert/strict";
import test from "node:test";
import { createStewardRunner } from "../src/steward-runner.js";
import { resolveStewardConfig } from "../src/steward-config.js";
import { fixture, noEvidence, START } from "../tests/helpers/steward-expectations.js";

test("a staged extraction retry records HTTP status and upstream code, not the response body or credential", async t => {
  const f = fixture(t, { extract: () => Response.json({ error: { code: "bad_gateway", message: "private prompt sk-secret" } },
    { status: 502 }) });
  f.seed("work", "We will ship the release tomorrow.");
  const result = await f.run({ sweep: false });
  assert.equal(result.status, "failed");
  assert.equal(f.item()?.lastError, "provider_error(extraction, backend=responses_api, transient_provider, http=502, code=bad_gateway)");
});

test("a host exception reaches the sweep retry receipt with its status, code, and error class — never raw body text", async t => {
  const f = fixture(t);
  f.expect({ dueAtMs: START });
  f.seed("work", "We shipped the fix.");
  const runner = createStewardRunner({ config: resolveStewardConfig(undefined), resolveApiKey: async () => undefined,
    useHostLlm: true, hostLlmComplete: async () => {
      throw Object.assign(new Error("Upstream refused Bearer privatecredential echoed prompt text\nprivate trace"), { status: 503, code: "EUPSTREAM" });
    } });
  const result = await f.run({ runner, extract: false });
  assert.equal(result.status, "failed");
  assert.equal(f.item()?.lastError, "provider_error(sweep, backend=host_llm, http=503, code=EUPSTREAM, type=Error)");
});

test("expectations sweep batches items and evidence chars, commits completed batches on 524, and backs off exponentially", async t => {
  let calls = 0;
  const f = fixture(t, { sweep: prompt => {
    calls++;
    if (calls === 1) {
      const s = prompt.sessions[0]!;
      return { judgments: prompt.expectations.map(e => ({ ref: e.ref, verdict: "kept", surpriseScore: 0,
        resolutionNote: "Done.", sessionRefs: [s.ref], evidenceTimestamp: s.messages[0]!.at })) };
    }
    return new Response("Cloudflare timeout", { status: 524 });
  } });
  const e1 = f.expect({ dedupKey: "k1", summary: "Item 1", dueAtMs: START - 30_000 });
  const e2 = f.expect({ dedupKey: "k2", summary: "Item 2", dueAtMs: START - 20_000 });
  const e3 = f.expect({ dedupKey: "k3", summary: "Item 3", dueAtMs: START - 10_000 });
  f.seed("ops", "Shipped all items.", "channel", START - 5_000);

  // Batch size 2: batch 1 (e1, e2) succeeds and commits; batch 2 (e3) fails fast on 524 with zero inner retries.
  const first = await f.run({ extract: false, sweepBatchSize: 2, maxSweepEvidenceChars: 100_000 });
  assert.equal(first.status, "failed");
  assert.equal(calls, 2, "batch 2 fails fast on HTTP 524 without back-to-back inner retries");
  assert.equal(first.resolved, 2, "completed batch 1 verdicts commit even when batch 2 fails");
  assert.equal(f.rows().find(r => r.id === e1.id)?.status, "kept");
  assert.equal(f.rows().find(r => r.id === e2.id)?.status, "kept");
  assert.equal(f.rows().find(r => r.id === e3.id)?.status, "open");
  assert.equal(f.item()?.strikes, 0, "pass made forward progress so strikes stayed 0");
  assert.equal(f.item()?.lastError, "provider_error(sweep, backend=responses_api, gateway_timeout, http=524)");

  // Subsequent passes where extraction runs with 0 yield and e3 keeps hitting 524 still preserve & escalate strikes.
  const delays: number[] = [];
  let nowMs = START;
  for (let expectedStrike = 1; expectedStrike <= 3; expectedStrike++) {
    f.advance(60 * 60_000);
    nowMs += 60 * 60_000;
    f.seed("ops", `Chatter ${expectedStrike}`, "channel", nowMs - 1_000, expectedStrike + 10);
    const fail = await f.run({ sweepBatchSize: 2, maxSweepEvidenceChars: 100_000, ignoreDueAt: true });
    assert.equal(fail.status, "failed");
    assert.equal(f.item()?.strikes, expectedStrike);
    delays.push((fail.nextDueAt ?? 0) - nowMs);
  }
  assert.deepEqual(delays, [15 * 60_000, 30 * 60_000, 60 * 60_000], "retry delay doubles on consecutive 524 strikes");
});

test("expectations sweep chunks large session evidence by maxSweepEvidenceChars", async t => {
  const f = fixture(t, { sweep: noEvidence });
  f.expect({ dedupKey: "big", summary: "Check release", dueAtMs: START - 30_000 });
  f.seed("ops", "A".repeat(80), "channel", START - 20_000, 1);
  f.seed("ops", "B".repeat(80), "channel", START - 10_000, 2);
  const res = await f.run({ extract: false, sweepBatchSize: 25, maxSweepEvidenceChars: 100 });
  assert.equal(res.status, "completed");
  const sweeps = f.prompts.filter(p => p.kind === "sweep");
  assert.equal(sweeps.length, 2, "two 80-char messages split across two <=100-char sweep calls");
});

test("multi-batch sweep runs chunk-outer / batch-inner with byte-identical cached prefix, prompt_cache_key, and session_id header", async t => {
  const f = fixture(t, { sweep: noEvidence });
  // Staggered creation times + 2 evidence chunks ensure chunk 0 runs all batches back-to-back before chunk 1.
  f.expect({ dedupKey: "b1", summary: "Batch 1 item A", nowMs: START - 3 * 60_000, dueAtMs: START - 30_000 });
  f.expect({ dedupKey: "b2", summary: "Batch 1 item B", nowMs: START - 2 * 60_000, dueAtMs: START - 20_000 });
  f.expect({ dedupKey: "b3", summary: "Batch 2 item C", nowMs: START - 3 * 60_000, dueAtMs: START - 10_000 });
  f.seed("ops", "A".repeat(80), "channel", START - 2 * 60_000 - 1_000, 1);
  f.seed("ops", "B".repeat(80), "channel", START - 5_000, 2);
  const res = await f.run({ extract: false, sweepBatchSize: 2, maxSweepEvidenceChars: 100 });
  assert.equal(res.status, "completed");
  assert.equal(f.requests.length, 4);
  const [c0b1, c0b2, c1b1, c1b2] = f.requests;
  for (const [first, second] of [[c0b1!, c0b2!], [c1b1!, c1b2!]] as const) {
    assert.equal(first.body.input.length, 2);
    assert.equal(second.body.input.length, 2);
    assert.equal(first.body.input[0]!.content, second.body.input[0]!.content, "consecutive batches on the same chunk share an identical sessions prefix");
    assert.notEqual(first.body.input[1]!.content, second.body.input[1]!.content, "expectations message varies per batch");
    assert.match(first.body.prompt_cache_key ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    assert.equal(first.body.prompt_cache_key, second.body.prompt_cache_key);
    assert.equal(first.headers["session_id"], first.body.prompt_cache_key);
    assert.equal(second.headers["session_id"], second.body.prompt_cache_key);
  }
  assert.notEqual(c0b1!.body.prompt_cache_key, c1b1!.body.prompt_cache_key, "distinct chunks use distinct cache keys");
});

test("large multi-batch sweep chunk (>=4k chars) sends a 1-message prefix cache seed before batch 1", async t => {
  const f = fixture(t, { sweep: noEvidence });
  f.expect({ dedupKey: "s1", summary: "Batch 1 A", nowMs: START - 3 * 60_000, dueAtMs: START - 30_000 });
  f.expect({ dedupKey: "s2", summary: "Batch 1 B", nowMs: START - 2 * 60_000, dueAtMs: START - 20_000 });
  f.expect({ dedupKey: "s3", summary: "Batch 2 C", nowMs: START - 3 * 60_000, dueAtMs: START - 10_000 });
  f.seed("ops", "Z".repeat(4_500), "channel", START - 60_000, 1);
  const res = await f.run({ extract: false, sweepBatchSize: 2, maxSweepEvidenceChars: 100_000 });
  assert.equal(res.status, "completed");
  assert.equal(f.requests.length, 3, "1 prefix seed + 2 expectation batches");
  const [seed, b1, b2] = f.requests;
  assert.equal(seed!.body.input.length, 1, "seed sends only the leading sessions prefix message");
  assert.equal(b1!.body.input.length, 2);
  assert.equal(b2!.body.input.length, 2);
  assert.equal(seed!.body.input[0]!.content, b1!.body.input[0]!.content);
  assert.equal(seed!.body.input[0]!.content, b2!.body.input[0]!.content);
  assert.equal(seed!.body.prompt_cache_key, b1!.body.prompt_cache_key);
  assert.equal(seed!.body.prompt_cache_key, b2!.body.prompt_cache_key);
  assert.equal(seed!.headers["session_id"], seed!.body.prompt_cache_key);
});
