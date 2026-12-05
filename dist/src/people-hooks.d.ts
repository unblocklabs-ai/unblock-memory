import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { PeopleStorePool as PeopleStores } from "./people-store-pool.js";
import type { WhispererPrompt } from "./whisperer-prompt.js";
type CorrelationLimits = {
    maxCorrelationEntries: number;
    maxPendingPerIdentity: number;
    correlationTtlMs: number;
};
export declare function renderPeopleWhisper(blurb: string, maxChars: number): string | undefined;
export declare function createOodaPeopleWhisperer(stores: PeopleStores, config: UnblockMemoryConfig["people"]): WhispererPrompt;
export declare function registerPeopleHooks(api: OpenClawPluginApi, stores: PeopleStores, config: UnblockMemoryConfig["people"], 
/** Hot-path tuning: lock wait per inbound message/turn and the unchanged-sighting coalescing window (0 = always write). */
options?: {
    busyTimeoutMs?: number;
    observationCoalesceMs?: number;
    sessionAgentId?: (key?: string) => string | undefined;
} & Partial<CorrelationLimits>): WhispererPrompt | undefined;
export {};
