import assert from "node:assert/strict";
import test from "node:test";
import { abortedByTimeout } from "../src/abortable.js";
import { createDisposableLongSignal, longDelay, MAX_TIMEOUT_MS, setLongInterval, setLongTimeout, setPeriodicTimer } from "../src/long-timer.js";

const DAY_MS = 86_400_000;

test("setLongTimeout fires exactly once after a delay past the 32-bit timer ceiling, never early", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  setLongTimeout(() => fired++, 60 * DAY_MS);
  // Mock timers never run a timer armed during the same tick, so advance one chunk at a time.
  t.mock.timers.tick(1);
  assert.equal(fired, 0, "a 60-day timer must not overflow to 1 ms");
  t.mock.timers.tick(MAX_TIMEOUT_MS - 1);
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  t.mock.timers.tick(60 * DAY_MS - 2 * MAX_TIMEOUT_MS - 1);
  assert.equal(fired, 0, "nor fire before its full delay");
  t.mock.timers.tick(1);
  assert.equal(fired, 1);
  t.mock.timers.tick(60 * DAY_MS);
  assert.equal(fired, 1);
});

test("setLongTimeout clear() cancels a pending chunk", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  const timer = setLongTimeout(() => fired++, 40 * DAY_MS);
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  timer.clear();
  t.mock.timers.tick(40 * DAY_MS);
  assert.equal(fired, 0);
});

test("setLongInterval repeats each long period and stops on clear()", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  const period = 30 * DAY_MS;
  const timer = setLongInterval(() => fired++, period);
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  t.mock.timers.tick(period - MAX_TIMEOUT_MS);
  assert.equal(fired, 1);
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  t.mock.timers.tick(period - MAX_TIMEOUT_MS);
  assert.equal(fired, 2);
  timer.clear();
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  t.mock.timers.tick(period);
  assert.equal(fired, 2);
});

test("setPeriodicTimer uses a native interval within the 32-bit ceiling and chunks longer periods", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let short = 0;
  const shortTimer = setPeriodicTimer(() => short++, 1_000, { unref: true });
  t.mock.timers.tick(3_000);
  assert.equal(short, 3);
  shortTimer.clear();
  t.mock.timers.tick(3_000);
  assert.equal(short, 3, "clear() stops the native interval");

  let long = 0;
  const period = 30 * DAY_MS;
  const longTimer = setPeriodicTimer(() => long++, period, { unref: true });
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  assert.equal(long, 0, "a 30-day period does not overflow to an immediate repeat");
  t.mock.timers.tick(period - MAX_TIMEOUT_MS);
  assert.equal(long, 1);
  longTimer.clear();
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  t.mock.timers.tick(period);
  assert.equal(long, 1, "clear() stops the chunked interval");
});

test("createDisposableLongSignal never throws RangeError and aborts as a TimeoutError", t => {
  assert.doesNotThrow(() => createDisposableLongSignal(10 * 2 ** 32).dispose());
  const huge = createDisposableLongSignal(10 * 2 ** 32);
  assert.equal(huge.signal.aborted, false, "a huge deadline does not fire early");
  huge.dispose();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const late = createDisposableLongSignal(MAX_TIMEOUT_MS + 5);
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  assert.equal(late.signal.aborted, false);
  t.mock.timers.tick(5);
  assert.equal(late.signal.aborted, true);
  assert.equal(abortedByTimeout(late.signal), true, "callers that classify AbortSignal.timeout still recognize it");
  assert.doesNotThrow(() => late.dispose(), "dispose after firing is a no-op");
});

test("createDisposableLongSignal dispose() clears the whole chunk chain: zero timers leak", t => {
  // The timers are unref'd (invisible to getActiveResourcesInfo), so track every armed and cleared handle directly.
  const pending = new Set<unknown>();
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms: number) => {
    const handle = realSet(() => { pending.delete(handle); callback(); }, ms);
    pending.add(handle);
    return handle;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((handle: ReturnType<typeof setTimeout>) => {
    pending.delete(handle);
    realClear(handle);
  }) as typeof clearTimeout);
  const signals = [1_000, 60_000, MAX_TIMEOUT_MS, MAX_TIMEOUT_MS + 1, 60 * DAY_MS].map(ms => createDisposableLongSignal(ms));
  assert.equal(pending.size, signals.length, "each deadline arms exactly one pending chunk");
  for (const deadline of signals) deadline.dispose();
  assert.equal(pending.size, 0, "dispose() releases every pending timer, short or chunked");
  t.mock.restoreAll();

  // A chunked chain disposed mid-way (after re-arming) never fires and leaves nothing pending.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const chained = createDisposableLongSignal(3 * MAX_TIMEOUT_MS);
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  t.mock.timers.tick(MAX_TIMEOUT_MS);
  chained.dispose();
  t.mock.timers.tick(10 * MAX_TIMEOUT_MS);
  assert.equal(chained.signal.aborted, false, "a disposed chain never aborts");
});

test("longDelay resolves after its delay and rejects with the abort reason", async () => {
  await longDelay(1);
  const controller = new AbortController();
  const pending = longDelay(60 * DAY_MS, controller.signal);
  controller.abort(new Error("stop"));
  await assert.rejects(pending, /stop/u);
  await assert.rejects(longDelay(1, AbortSignal.abort(new Error("already"))), /already/u);
});
