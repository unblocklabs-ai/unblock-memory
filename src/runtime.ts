import { listAgentIds, resolveAgentIdentity } from "openclaw/plugin-sdk/agent-runtime";
import { resolveAgentWorkspaceDir, resolveStateDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { agentTranscriptDatabase } from "./agent-paths.js";
import { QmdMemoryRuntime as SharedRuntime, type MemoryRuntimeHost } from "./qmd-runtime.js";
import { classifyWorkspaceMemoryPaths } from "./workspace-path-classifier.js";
import type { MemoryPluginRuntimeContract } from "./contracts.js";

export type { SessionSyncStartResult, SessionSyncStatus } from "./qmd-runtime.js";

const host: MemoryRuntimeHost = {
  stateRoot: resolveStateDir,
  agentIds: listAgentIds,
  agentName: (cfg, id) => resolveAgentIdentity(cfg, id)?.name?.trim() || id,
  workspace: resolveAgentWorkspaceDir,
  transcript: (cfg, id) => ({ kind: "openclaw", agentId: id, dbPath: agentTranscriptDatabase(cfg, id) }),
};

export class QmdMemoryRuntime extends SharedRuntime {
  readonly classifyWorkspaceMemoryPaths: NonNullable<MemoryPluginRuntimeContract["classifyWorkspaceMemoryPaths"]> = classifyWorkspaceMemoryPaths;

  constructor(corpora: ConstructorParameters<typeof SharedRuntime>[1], options?: ConstructorParameters<typeof SharedRuntime>[2]) {
    super(host, corpora, options);
  }
}
