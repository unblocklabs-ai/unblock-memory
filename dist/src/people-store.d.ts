import { PeopleStore, type PeopleStoreOptions } from "./people-database.js";
export * from "./people-database.js";
export declare class PeopleStores {
    #private;
    constructor(options: PeopleStoreOptions & {
        stateRoot?: string;
    });
    pathForAgent(agentId: string): string;
    /** `busyTimeoutMs` bounds only a cold open of this agent's store (see `PeopleStore`); a cached store is returned as is. */
    get(agentId: string, options?: {
        busyTimeoutMs?: number;
    }): PeopleStore;
    closeAll(): void;
}
