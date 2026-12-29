import type { OpenClawConfig, OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { PeopleStores } from "./people-store.js";
import { type inventoryPeople, type ReviewKind } from "./people-learning-inventory.js";
import { type PeopleLearningPluginConfig } from "./people-learning-config.js";
type PeopleLearningLimits = Pick<Parameters<typeof inventoryPeople>[0], "maxSessionEvents" | "maxSessionBytes"> & {
    legacyBacklogMaxBytes?: number;
    cachedResponseLookbackDays?: number;
};
export type PeopleManifestEnsureResult = {
    kind: ReviewKind;
    runId?: string;
    manifestRevision?: string;
    status: "fresh" | "created" | "disabled" | "error";
    error?: string;
};
/**
 * Self-sufficient Steward publishing: create the immutable nightly/weekly People Learning manifest for the current
 * review window through the same `inventoryPeople` pipeline the cron's `inventory` action uses, but only when no fresh
 * manifest exists. Honors `people.learning` opt-outs exactly like the cron. Never touches cron jobs.
 */
export declare function ensurePeopleLearningManifests(options: {
    cfg: OpenClawConfig;
    config: PeopleLearningPluginConfig;
    agentId: string;
    stateRoot?: string;
    stores?: PeopleStores;
    kinds?: readonly ReviewKind[];
    limits?: PeopleLearningLimits;
    signal?: AbortSignal;
}): Promise<PeopleManifestEnsureResult[]>;
export type RegisterPeopleLearningOptions<Config extends PeopleLearningPluginConfig = PeopleLearningPluginConfig> = {
    /** The host's root config resolver, applied to the live plugin entry on every service start and cron reconcile. */
    resolveConfig: (pluginConfig: unknown) => Config;
    /**
     * When Steward publishes People Learning directly (`steward.peopleShadow.mode: "publish"`), the legacy
     * `unblock-memory:people-learning:*` crons are disabled (history preserved) and never created. Evaluated against the
     * live plugin config on every reconcile so a reload that switches back to `"shadow"` re-enables them.
     */
    stewardOwnsPublishing?: boolean | ((config: Config) => boolean);
    limits?: PeopleLearningLimits;
};
export declare function registerPeopleLearning<Config extends PeopleLearningPluginConfig>(api: OpenClawPluginApi, initial: Config, stores: PeopleStores, options: RegisterPeopleLearningOptions<Config>): void;
/** Operator CLI keeps raw review output private; no main-agent default. */
export declare function registerPeopleLearningCli(api: OpenClawPluginApi, config: PeopleLearningPluginConfig, limits?: PeopleLearningLimits): void;
export {};
