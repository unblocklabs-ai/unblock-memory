/**
 * Node timers are 32-bit signed milliseconds: a longer `setTimeout` delay overflows to 1 ms, and `AbortSignal.timeout`
 * fires early or throws `RangeError`. These helpers chunk any positive delay across that ceiling instead.
 */
export declare const MAX_TIMEOUT_MS = 2147483647;
export type LongTimeout = {
    clear(): void;
};
/** `setTimeout` for any delay; `unref` keeps a pending timer from holding the process open. */
export declare function setLongTimeout(callback: () => void, ms: number, options?: {
    unref?: boolean;
}): LongTimeout;
export type DisposableSignal = {
    readonly signal: AbortSignal;
    dispose(): void;
};
/**
 * `AbortSignal.timeout` for any delay that can also be cancelled: aborts with the same `TimeoutError` reason, never keeps
 * the process alive, and `dispose()` clears the pending chunk of the timer chain (idempotent; a no-op once fired).
 * Callers must `dispose()` on every exit path (completion, cancellation, cache hit, failed admission) so no timer leaks.
 */
export declare function createDisposableLongSignal(ms: number): DisposableSignal;
/** Promise sleep for any delay; rejects with the signal's reason when it aborts first. */
export declare function longDelay(ms: number, signal?: AbortSignal): Promise<void>;
/** `setInterval` for any period: each period is re-armed through {@link setLongTimeout} before `callback` runs. */
export declare function setLongInterval(callback: () => void, ms: number, options?: {
    unref?: boolean;
}): LongTimeout;
/**
 * Native `setInterval` while the period fits Node's 32-bit timer; {@link setLongInterval} chunking beyond it, so a
 * configured period past ~24.8 days never overflows to a 1 ms busy loop.
 */
export declare function setPeriodicTimer(callback: () => void, ms: number, options?: {
    unref?: boolean;
}): LongTimeout;
