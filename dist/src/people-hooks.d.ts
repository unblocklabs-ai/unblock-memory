import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { Principal } from "@unblocklabs/ooda-sdk";
import type { PeopleConfig } from "./people-database.js";
import type { PeopleStorePool as PeopleStores } from "./people-store-pool.js";
import type { PersistedWakeWhisperer, WhispererPrompt } from "./whisperer-prompt.js";
type CorrelationLimits = {
    maxCorrelationEntries: number;
    maxPendingPerIdentity: number;
    correlationTtlMs: number;
};
export declare function renderPeopleWhisper(blurb: string, maxChars: number): string | undefined;
/** The pinned SDK predates this host-resolved field. Never infer it from message content or directory data. */
export declare function oodaCorePersonId(principal: Principal & {
    personId?: unknown;
}): string | null | undefined;
export declare function createOodaPeopleWhisperer(stores: PeopleStores, config: PeopleConfig, options?: {
    maxTrackedSessions?: number;
}): PersistedWakeWhisperer;
/** @param options Hot-path lock wait per message/turn and unchanged-sighting coalescing window (0 = always write). */
export declare function registerPeopleHooks(api: OpenClawPluginApi, stores: PeopleStores, config: PeopleConfig, options?: {
    busyTimeoutMs?: number;
    observationCoalesceMs?: number;
    sessionAgentId?: (key?: string) => string | undefined;
} & Partial<CorrelationLimits>): WhispererPrompt | undefined;
export {};
