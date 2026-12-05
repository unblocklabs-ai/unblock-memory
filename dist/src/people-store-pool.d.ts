import { PeopleStore, type PeopleStoreOptions } from "./people-database.js";
export declare class PeopleStorePool {
    #private;
    readonly pathForAgent: (agentId: string) => string;
    private readonly options;
    constructor(pathForAgent: (agentId: string) => string, options: PeopleStoreOptions);
    /** `busyTimeoutMs` bounds only a cold open of this agent's store (see `PeopleStore`); a cached store is returned as is. */
    get(agentId: string, options?: {
        busyTimeoutMs?: number;
    }): PeopleStore;
    closeAll(): void;
}
