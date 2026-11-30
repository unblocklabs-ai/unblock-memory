import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { PeopleStores } from "./people-store.js";
import type { WhispererPrompt } from "./whisperer-prompt.js";
type CorrelationLimits = {
    maxCorrelationEntries: number;
    maxPendingPerIdentity: number;
    correlationTtlMs: number;
};
export declare function renderPeopleWhisper(blurb: string, maxChars: number): string | undefined;
export declare function registerPeopleHooks(api: OpenClawPluginApi, stores: PeopleStores, config: UnblockMemoryConfig["people"], 
/** Hot-path tuning: lock wait per inbound message/turn and the unchanged-sighting coalescing window (0 = always write). */
options?: {
    busyTimeoutMs?: number;
    observationCoalesceMs?: number;
} & Partial<CorrelationLimits>): WhispererPrompt | undefined;
export {};
