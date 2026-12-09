import type { StewardUsage } from "./steward-runner.js";
import { type WorkClaim, type WorkMode, type WorkStore } from "./work-store.js";
/**
 * Lease mechanics shared by the fenced Steward passes. Acquisition, publication and each pass's retry/abort precedence
 * stay with the pass.
 */
/**
 * One pass's fence. `signal` aborts on the caller's signal, or once the heartbeat loses (or fails to renew) the lease.
 * One heartbeat at a time: `startHeartbeat` arms it for a (re)acquired claim.
 */
export type StewardFence = {
    readonly signal: AbortSignal;
    startHeartbeat(claim: WorkClaim): void;
    stopHeartbeat(): void;
    /** `error`, or the reason the heartbeat aborted the fence with, is a lost lease. */
    lost(error: unknown): boolean;
};
export declare function createStewardFence(workStore: WorkStore, options: {
    signal?: AbortSignal;
    leaseMs: number;
    heartbeatMs?: number;
    now: () => number;
}): StewardFence;
/**
 * Enqueues (if absent) and claims a pass's scheduled row. On a miss, says why: another live lease holds the row
 * (`already_running`) or it is not due yet (`not_due`, with when it is due). Arming the heartbeat stays with the pass.
 */
export declare function claimStewardRun(workStore: WorkStore, key: {
    kind: string;
    scope: string;
    mode: WorkMode;
}, options: {
    owner: string;
    leaseMs: number;
    now: number;
    ignoreDueAt?: boolean;
}): {
    claim: WorkClaim;
} | {
    claim?: undefined;
    status: "already_running" | "not_due";
    dueAt: number | undefined;
};
/**
 * Releases a failed or aborted scheduled attempt and returns when it retries, or `undefined` when its fence was already
 * lost (nothing left to release; other errors throw). Aborts, and failures without `retryMs`, retry at `targetDueAt`;
 * other failures retry `retryMs` from now. Given `priorStrikes`, a strikeable failure adds a strike and backs off
 * exponentially from it instead.
 */
export declare function releaseScheduledAttempt(workStore: WorkStore, claim: WorkClaim, options: {
    status: "failed" | "aborted";
    reason: string;
    targetDueAt: number;
    retryMs?: number;
    priorStrikes?: number;
    usage: StewardUsage | undefined;
    now: () => number;
}): number | undefined;
/** Sums two completion receipts; a token or cost field appears once either side reported it. */
export declare function mergeCompletionUsage(total: StewardUsage | undefined, next: StewardUsage): StewardUsage;
