import { listAgentIds, resolveAgentIdentity } from "openclaw/plugin-sdk/agent-runtime";
import { resolveAgentWorkspaceDir, resolveStateDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { agentTranscriptDatabase } from "./agent-paths.js";
import { QmdMemoryRuntime as SharedRuntime } from "./qmd-runtime.js";
import { classifyWorkspaceMemoryPaths } from "./workspace-path-classifier.js";
const host = {
    stateRoot: resolveStateDir,
    agentIds: listAgentIds,
    agentName: (cfg, id) => resolveAgentIdentity(cfg, id)?.name?.trim() || id,
    workspace: resolveAgentWorkspaceDir,
    transcript: (cfg, id) => ({ kind: "openclaw", agentId: id, dbPath: agentTranscriptDatabase(cfg, id) }),
};
export class QmdMemoryRuntime extends SharedRuntime {
    classifyWorkspaceMemoryPaths = classifyWorkspaceMemoryPaths;
    constructor(corpora, options) {
        super(host, corpora, options);
    }
}
