import { record } from "./guards.js";
const counts = ["failedReviews", "unreadableSources", "oversizedSources", "staleSources", "coldSources"];
const reasons = ["overflow", "unknown_outcome", "contention_exhausted", "write_failed", "shutdown"];
const events = {
    inside_out_degraded: ["inside_out", "Inside Out: degraded", counts],
    inside_out_deferred: ["none", "Inside Out: deferred", counts],
    inside_out_baseline_failed: ["inside_out", "Inside Out: baseline refresh failed", ["error"]],
    inside_out_pass_failed: ["inside_out", "Inside Out: scheduled pass failed", ["error"]],
    crystal_hits_unrecorded: ["memory_crystals", "unblock-memory crystal_hits_unrecorded", ["reason", "count", "errcode", "primaryErrcode"]],
    recall_ledger_write_failed: ["recall_ledger", "unblock-memory recall_ledger write failed", ["error"]],
    recall_ledger_queue_full: ["recall_ledger", "unblock-memory recall_ledger queue full; dropped event", []],
};
const errorNames = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError", "AggregateError"]);
const errorCodes = new Set([
    "EACCES", "EPERM", "ENOENT", "ENOSPC", "EIO", "ETIMEDOUT", "ABORT_ERR", "ERR_SQLITE_ERROR",
    "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_FULL", "SQLITE_CORRUPT", "SQLITE_READONLY", "SQLITE_IOERR", "SQLITE_CANTOPEN",
]);
/** Select both keys and values: callers may pass a worker drop or error with private fields. */
export function emitFleetEvent(host, event_type, fields) {
    const [issue_group, msg, keys] = events[event_type];
    const data = {
        msg, event_type, issue_group, issue_type: issue_group === "none" ? "none" : "plugin_warning",
    };
    const input = fields;
    for (const key of keys) {
        const value = input[key];
        if (key === "error") {
            const error = record(value);
            if (!error)
                continue;
            const name = error.name;
            if (typeof name === "string" && errorNames.has(name))
                data.errorName = name;
            const code = error.errcode ?? error.code;
            if ((typeof code === "number" && Number.isSafeInteger(code)) || (typeof code === "string" && errorCodes.has(code))) {
                data.errorCode = code;
            }
        }
        else if (key === "reason") {
            const reason = reasons.find(candidate => candidate === value);
            if (reason !== undefined)
                data.reason = reason;
        }
        else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
            data[key] = value;
        }
    }
    const level = issue_group === "none" ? "debug" : "warn";
    const structured = host.runtime?.logging?.getChildLogger?.({ plugin: "unblock-memory" });
    const emit = structured?.[level];
    if (emit)
        emit.call(structured, msg, data);
    else
        host.logger[level]?.(JSON.stringify(data));
}
