import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { WorkerTracker } from "./worker-threads.js";
/** `workers`: the owning runtime's transcript worker tracker, once it exists (scheduled audits only). */
export declare function registerResponseAudit(api: OpenClawPluginApi, config: UnblockMemoryConfig, workers?: () => WorkerTracker | undefined): void;
