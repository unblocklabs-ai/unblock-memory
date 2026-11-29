/** Background schedulers that all wake on `gateway_start`; each owns one slot of the jitter window. */
declare const SUBSYSTEMS: readonly ["extraction", "responseAudit", "insideOut", "steward"];
export type StartupSubsystem = typeof SUBSYSTEMS[number];
/**
 * First-tick delay that staggers the schedulers so a gateway boot doesn't stampede SQLite. Each subsystem gets a
 * random delay inside its own slot of `[0, maxMs)`. `startup.jitterMaxMs` (operational defaults) sets the window;
 * `0` disables it, and it's off under `node --test` unless a caller passes `maxMs` explicitly.
 */
export declare function startupJitterMs(subsystem: StartupSubsystem, maxMs?: number, random?: () => number): number;
/** Runs `start` after the subsystem's jitter (synchronously when it is 0); returns a canceller for `gateway_stop`. */
export declare function afterStartupJitter(subsystem: StartupSubsystem, start: () => void, maxMs?: number): () => void;
export {};
