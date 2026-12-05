import { join } from "node:path";
import { resolveStateDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { normalizeAgentIdStrict } from "openclaw/plugin-sdk/routing";
import { agentStateDir } from "./agent-paths.js";
import { MEMORY_DATABASE } from "./memory-database.js";
import { PeopleStore, type PeopleStoreOptions } from "./people-database.js";

export * from "./people-database.js";

export class PeopleStores {
  readonly #stateRoot: string;
  readonly #options: PeopleStoreOptions;
  readonly #stores = new Map<string, PeopleStore>();

  constructor(options: PeopleStoreOptions & { stateRoot?: string }) {
    this.#stateRoot = options.stateRoot ?? resolveStateDir();
    this.#options = options;
  }

  pathForAgent(agentId: string) {
    const normalized = normalizeAgentIdStrict(agentId);
    if (!normalized.ok || normalized.value !== agentId)
      throw new Error(`invalid agent id: ${agentId}`);
    return join(agentStateDir(normalized.value, this.#stateRoot), MEMORY_DATABASE);
  }

  /** `busyTimeoutMs` bounds only a cold open of this agent's store (see `PeopleStore`); a cached store is returned as is. */
  get(agentId: string, options: { busyTimeoutMs?: number } = {}): PeopleStore {
    const path = this.pathForAgent(agentId);
    let store = this.#stores.get(agentId);
    if (!store) {
      store = new PeopleStore(
        path,
        options.busyTimeoutMs === undefined ? this.#options : { ...this.#options, busyTimeoutMs: options.busyTimeoutMs },
      );
      this.#stores.set(agentId, store);
    }
    return store;
  }

  closeAll(): void {
    for (const store of this.#stores.values()) store.close();
    this.#stores.clear();
  }
}
