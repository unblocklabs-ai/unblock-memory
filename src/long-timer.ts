/**
 * Node timers are 32-bit signed milliseconds: a longer `setTimeout` delay overflows to 1 ms, and `AbortSignal.timeout`
 * fires early or throws `RangeError`. These helpers chunk any positive delay across that ceiling instead.
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export type LongTimeout = { clear(): void };

/** `setTimeout` for any delay; `unref` keeps a pending timer from holding the process open. */
export function setLongTimeout(callback: () => void, ms: number, options: { unref?: boolean } = {}): LongTimeout {
  let remaining = ms;
  let handle: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    const step = Math.min(remaining, MAX_TIMEOUT_MS);
    remaining -= step;
    handle = setTimeout(remaining > 0 ? arm : callback, step);
    if (options.unref) handle.unref?.();
  };
  arm();
  return { clear: () => clearTimeout(handle) };
}

export type DisposableSignal = { readonly signal: AbortSignal; dispose(): void };

/**
 * `AbortSignal.timeout` for any delay that can also be cancelled: aborts with the same `TimeoutError` reason, never keeps
 * the process alive, and `dispose()` clears the pending chunk of the timer chain (idempotent; a no-op once fired).
 * Callers must `dispose()` on every exit path (completion, cancellation, cache hit, failed admission) so no timer leaks.
 */
export function createDisposableLongSignal(ms: number): DisposableSignal {
  const controller = new AbortController();
  const timer = setLongTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    ms, { unref: true });
  return { signal: controller.signal, dispose: () => timer.clear() };
}

/** Promise sleep for any delay; rejects with the signal's reason when it aborts first. */
export function longDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => { timer.clear(); reject(signal!.reason); };
    const timer = setLongTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** `setInterval` for any period: each period is re-armed through {@link setLongTimeout} before `callback` runs. */
export function setLongInterval(callback: () => void, ms: number, options: { unref?: boolean } = {}): LongTimeout {
  let current: LongTimeout;
  const tick = () => { current = setLongTimeout(tick, ms, options); callback(); };
  current = setLongTimeout(tick, ms, options);
  return { clear: () => current.clear() };
}

/**
 * Native `setInterval` while the period fits Node's 32-bit timer; {@link setLongInterval} chunking beyond it, so a
 * configured period past ~24.8 days never overflows to a 1 ms busy loop.
 */
export function setPeriodicTimer(callback: () => void, ms: number, options: { unref?: boolean } = {}): LongTimeout {
  if (ms > MAX_TIMEOUT_MS) return setLongInterval(callback, ms, options);
  const handle = setInterval(callback, ms);
  if (options.unref) handle.unref?.();
  return { clear: () => clearInterval(handle) };
}
