import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
declare const counts: readonly ["failedReviews", "unreadableSources", "oversizedSources", "staleSources", "coldSources"];
declare const reasons: readonly ["overflow", "unknown_outcome", "contention_exhausted", "write_failed", "shutdown"];
declare const events: {
    readonly inside_out_degraded: readonly ["inside_out", "Inside Out: degraded", readonly ["failedReviews", "unreadableSources", "oversizedSources", "staleSources", "coldSources"]];
    readonly inside_out_deferred: readonly ["none", "Inside Out: deferred", readonly ["failedReviews", "unreadableSources", "oversizedSources", "staleSources", "coldSources"]];
    readonly inside_out_baseline_failed: readonly ["inside_out", "Inside Out: baseline refresh failed", readonly ["error"]];
    readonly inside_out_pass_failed: readonly ["inside_out", "Inside Out: scheduled pass failed", readonly ["error"]];
    readonly crystal_hits_unrecorded: readonly ["memory_crystals", "unblock-memory crystal_hits_unrecorded", readonly ["reason", "count", "errcode", "primaryErrcode"]];
    readonly recall_ledger_write_failed: readonly ["recall_ledger", "unblock-memory recall_ledger write failed", readonly ["error"]];
    readonly recall_ledger_queue_full: readonly ["recall_ledger", "unblock-memory recall_ledger queue full; dropped event", readonly []];
};
type Event = keyof typeof events;
type Fields = Record<typeof counts[number] | "count", number> & {
    reason: typeof reasons[number];
    errcode?: number;
    primaryErrcode?: number;
    error?: unknown;
};
type Host = Pick<OpenClawPluginApi, "logger"> & {
    runtime?: Pick<OpenClawPluginApi["runtime"], "logging">;
};
/** Select both keys and values: callers may pass a worker drop or error with private fields. */
export declare function emitFleetEvent<E extends Event>(host: Host, event_type: E, fields: Pick<Fields, typeof events[NoInfer<E>][2][number]>): void;
export {};
