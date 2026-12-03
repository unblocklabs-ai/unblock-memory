import { join } from "node:path";
import { resolveStateDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { normalizeAgentIdStrict } from "openclaw/plugin-sdk/routing";
import { agentStateDir } from "./agent-paths.js";
import { MEMORY_DATABASE } from "./memory-database.js";
import { PeopleStore } from "./people-database.js";
export * from "./people-database.js";
/** OpenClaw's per-agent PeopleSQL store registry. */
export class PeopleStores {
    #stateRoot;
    #options;
    #stores = new Map();
    constructor(options) {
        this.#stateRoot = options.stateRoot ?? resolveStateDir();
        this.#options = options;
    }
    /** `busyTimeoutMs` bounds only a cold open of this agent's store; a cached store is returned as is. */
    get(agentId, options = {}) {
        const normalized = normalizeAgentIdStrict(agentId);
        if (!normalized.ok || normalized.value !== agentId)
            throw new Error(`invalid agent id: ${agentId}`);
        const canonicalAgentId = normalized.value;
        let store = this.#stores.get(canonicalAgentId);
        if (!store) {
            store = new PeopleStore(join(agentStateDir(canonicalAgentId, this.#stateRoot), MEMORY_DATABASE), options.busyTimeoutMs === undefined ? this.#options : { ...this.#options, busyTimeoutMs: options.busyTimeoutMs });
            this.#stores.set(canonicalAgentId, store);
        }
        return store;
    }
    closeAll() {
        for (const store of this.#stores.values())
            store.close();
        this.#stores.clear();
    }
}
