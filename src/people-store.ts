import { join } from "node:path";
import { resolveStateDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { normalizeAgentIdStrict } from "openclaw/plugin-sdk/routing";
import { agentStateDir } from "./agent-paths.js";
import { MEMORY_DATABASE } from "./memory-database.js";
import type { PeopleStoreOptions } from "./people-database.js";
import { PeopleStorePool } from "./people-store-pool.js";

export * from "./people-database.js";

export class PeopleStores extends PeopleStorePool {
  constructor(options: PeopleStoreOptions & { stateRoot?: string }) {
    const stateRoot = options.stateRoot ?? resolveStateDir();
    super(agentId => {
      const normalized = normalizeAgentIdStrict(agentId);
      if (!normalized.ok || normalized.value !== agentId)
        throw new Error(`invalid agent id: ${agentId}`);
      return join(agentStateDir(normalized.value, stateRoot), MEMORY_DATABASE);
    }, options);
  }
}
