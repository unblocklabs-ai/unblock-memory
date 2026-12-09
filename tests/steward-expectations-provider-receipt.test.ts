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
