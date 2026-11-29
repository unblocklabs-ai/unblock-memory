import { DEFAULTS } from "./defaults.js";

/** Background schedulers that all wake on `gateway_start`; each owns one slot of the jitter window. */
const SUBSYSTEMS = ["extraction", "responseAudit", "insideOut", "steward"] as const;
export type StartupSubsystem = typeof SUBSYSTEMS[number];

/**
 * First-tick delay that staggers the schedulers so a gateway boot doesn't stampede SQLite. Each subsystem gets a
 * random delay inside its own slot of `[0, maxMs)`. `startup.jitterMaxMs` (operational defaults) sets the window;
 * `0` disables it, and it's off under `node --test` unless a caller passes `maxMs` explicitly.
 */
export function startupJitterMs(subsystem: StartupSubsystem, maxMs?: number, random = Math.random): number {
  const window = maxMs ?? (process.env.NODE_TEST_CONTEXT ? 0 : DEFAULTS.startup.jitterMaxMs);
  if (!(window > 0)) return 0;
  const slot = window / SUBSYSTEMS.length;
  return Math.floor(slot * (SUBSYSTEMS.indexOf(subsystem) + random()));
}

/** Runs `start` after the subsystem's jitter (synchronously when it is 0); returns a canceller for `gateway_stop`. */
export function afterStartupJitter(subsystem: StartupSubsystem, start: () => void, maxMs?: number): () => void {
  const delay = startupJitterMs(subsystem, maxMs);
  if (!delay) { start(); return () => {}; }
  const timer = setTimeout(start, delay);
  timer.unref?.();
  return () => clearTimeout(timer);
}
