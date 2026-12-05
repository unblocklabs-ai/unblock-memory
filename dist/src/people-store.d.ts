import type { PeopleStoreOptions } from "./people-database.js";
import { PeopleStorePool } from "./people-store-pool.js";
export * from "./people-database.js";
export declare class PeopleStores extends PeopleStorePool {
    constructor(options: PeopleStoreOptions & {
        stateRoot?: string;
    });
}
