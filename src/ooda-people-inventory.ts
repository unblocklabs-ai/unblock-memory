import { join } from "node:path";
import { lockPeopleArtifacts, type ReviewKind } from "./people-learning-inventory.js";
import { peopleStoreOptions } from "./people-database.js";
import { openWorkerReader, resolveWorkerSpec } from "./worker-threads.js";
import type { PeopleInventoryRequest, PeopleInventoryResult } from "./people-inventory-worker.js";
import { resolveTimezone } from "./session-projector.js";
import { isLearningEnabled, learningForAgent } from "./people-learning-config.js";
import { PeopleLearningStore } from "./people-learning-store.js";
import { freshPeopleReview } from "./people-learning-time.js";
import type { PeopleManifestEnsureResult } from "./people-learning-runtime.js";
import type { resolveOodaConfig } from "./ooda-config.js";
import type { PeopleInventoryContext } from "./steward-people-shadow.js";

export function createOodaPeopleInventory({ config, env }: ReturnType<typeof resolveOodaConfig>): PeopleInventoryContext & {
  inventory(kind: ReviewKind, day: string | undefined, signal: AbortSignal): Promise<PeopleInventoryResult>;
} {
  const root = join(env.stateDir, "people-learning");
  const learning = learningForAgent(config.people.learning, env.agentId);
  const timezone = learning.timezone ?? resolveTimezone(env.timezone);
  const kinds = ["nightly", "weekly"] as const;
  async function inventory(kind: ReviewKind, day: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    const release = await lockPeopleArtifacts(root, signal);
    const control = new SharedArrayBuffer(4);
    const abort = () => Atomics.store(new Int32Array(control), 0, 1);
    signal.addEventListener("abort", abort, { once: true });
    let worker: ReturnType<typeof openWorkerReader<PeopleInventoryRequest, PeopleInventoryResult>> | undefined;
    try {
      signal.throwIfAborted();
      worker = openWorkerReader(resolveWorkerSpec(new URL("./people-inventory-worker.ts", import.meta.url)));
      const result = await worker.request({ kind, day, agentId: env.agentId, root, storePath: env.dbPath, peoplePath: env.dbPath,
        databasePath: env.transcriptSource.dbPath, transcriptSource: env.transcriptSource,
        peopleOptions: peopleStoreOptions(config.people), timezone, control,
        legacyPath: join(env.workspaceDir, "logs", "people-reflection", "backlog.json"), workspaceOwners: [env.agentId] });
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", abort);
      try { await worker?.close(); } finally { release(); }
    }
  }
  async function ensure(signal = new AbortController().signal) {
    const result: PeopleManifestEnsureResult[] = [];
    for (const kind of kinds) {
      signal.throwIfAborted();
      if (!isLearningEnabled(config, env.agentId, kind)) { result.push({ kind, status: "disabled" }); continue; }
      try {
        const ledger = new PeopleLearningStore(env.dbPath, env.agentId);
        let existing;
        try { existing = freshPeopleReview(ledger, kind, timezone, Date.now()); }
        finally { ledger.close(); }
        if (existing) {
          result.push({ kind, status: "fresh", runId: existing.manifest.id, manifestRevision: existing.manifestRevision });
          continue;
        }
        const next = await inventory(kind, undefined, signal);
        result.push({ kind, status: "created", runId: next.manifest.id, manifestRevision: next.manifestRevision });
      } catch (error) {
        signal.throwIfAborted();
        result.push({ kind, status: "error", error: String(error) });
      }
    }
    return result;
  }
  return { inventory, ensure, config, bootstrapDossiers: true as const };
}
