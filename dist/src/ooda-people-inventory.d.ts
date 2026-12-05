import { type ReviewKind } from "./people-learning-inventory.js";
import type { PeopleInventoryResult } from "./people-inventory-worker.js";
import type { resolveOodaConfig } from "./ooda-config.js";
import type { PeopleInventoryContext } from "./steward-people-shadow.js";
export declare function createOodaPeopleInventory({ config, env }: ReturnType<typeof resolveOodaConfig>): PeopleInventoryContext & {
    inventory(kind: ReviewKind, day: string | undefined, signal: AbortSignal): Promise<PeopleInventoryResult>;
};
