import assert from "node:assert/strict";
import test from "node:test";
import { afterStartupJitter, startupJitterMs } from "../src/startup-jitter.js";

test("each subsystem's first tick lands in its own slot of the jitter window", () => {
  const order = ["extraction", "responseAudit", "insideOut", "steward"] as const;
  for (const [index, subsystem] of order.entries()) {
    assert.equal(startupJitterMs(subsystem, 16_000, () => 0), index * 4000);
    const latest = startupJitterMs(subsystem, 16_000, () => 0.999_999);
    assert.ok(latest >= index * 4000 && latest < (index + 1) * 4000, `${subsystem} stays inside its slot`);
  }
});

test("a zero window disables jitter, and the node test runner defaults to zero unless a window is explicit", () => {
  assert.equal(startupJitterMs("steward", 0, () => 0.5), 0);
  assert.equal(startupJitterMs("steward"), 0, "NODE_TEST_CONTEXT is set under node --test");
  assert.ok(startupJitterMs("steward", 15_000, () => 0.5) > 0);
});

test("afterStartupJitter starts synchronously at zero and can be cancelled before a delayed start", async () => {
  let started = 0;
  afterStartupJitter("extraction", () => { started += 1; }, 0);
  assert.equal(started, 1);
  const cancel = afterStartupJitter("steward", () => { started += 1; }, 40);
  cancel();
  afterStartupJitter("steward", () => { started += 10; }, 40);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(started, 11, "the cancelled start never ran; the uncancelled one did");
});
