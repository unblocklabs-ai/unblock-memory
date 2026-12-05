import { PeopleStore, type PeopleStoreOptions } from "./people-database.js";

export class PeopleStorePool {
  readonly #stores = new Map<string, PeopleStore>();
  constructor(readonly pathForAgent: (agentId: string) => string, private readonly options: PeopleStoreOptions) {}

  /** `busyTimeoutMs` bounds only a cold open of this agent's store (see `PeopleStore`); a cached store is returned as is. */
  get(agentId: string, options: { busyTimeoutMs?: number } = {}): PeopleStore {
    const path = this.pathForAgent(agentId);
    let store = this.#stores.get(agentId);
    if (!store) {
      store = new PeopleStore(
        path,
        options.busyTimeoutMs === undefined ? this.options : { ...this.options, busyTimeoutMs: options.busyTimeoutMs },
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
