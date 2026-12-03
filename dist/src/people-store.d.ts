import { PeopleStore, type PeopleStoreOptions } from "./people-database.js";
export * from "./people-database.js";
/** OpenClaw's per-agent PeopleSQL store registry. */
export declare class PeopleStores {
    #private;
    constructor(options: PeopleStoreOptions & {
        stateRoot?: string;
    });
    /** `busyTimeoutMs` bounds only a cold open of this agent's store; a cached store is returned as is. */
    get(agentId: string, options?: {
        busyTimeoutMs?: number;
    }): PeopleStore;
    closeAll(): void;
}
