import { PeopleStore } from "./people-database.js";
export class PeopleStorePool {
    pathForAgent;
    options;
    #stores = new Map();
    constructor(pathForAgent, options) {
        this.pathForAgent = pathForAgent;
        this.options = options;
    }
    /** `busyTimeoutMs` bounds only a cold open of this agent's store (see `PeopleStore`); a cached store is returned as is. */
    get(agentId, options = {}) {
        const path = this.pathForAgent(agentId);
        let store = this.#stores.get(agentId);
        if (!store) {
            store = new PeopleStore(path, options.busyTimeoutMs === undefined ? this.options : { ...this.options, busyTimeoutMs: options.busyTimeoutMs });
            this.#stores.set(agentId, store);
        }
        return store;
    }
    closeAll() {
        for (const store of this.#stores.values())
            store.close();
        this.#stores.clear();
    }
}
