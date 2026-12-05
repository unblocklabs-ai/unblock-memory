import { join } from "node:path";
import { resolveAgentDir, resolveStateDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
/** This plugin's per-agent state: QMD index, durable stores and session projections. */
export function agentStateDir(agentId, stateRoot, env) {
    return env?.agentId === agentId ? env.stateDir : join(stateRoot ?? resolveStateDir(), "agents", agentId, "unblock-memory");
}
/** The host's per-agent transcript database. */
export function agentTranscriptDatabase(cfg, agentId, env) {
    const source = env?.agentId === agentId ? env.transcriptSource : undefined;
    if (source && (source.kind !== "openclaw" || source.agentId !== agentId)) {
        throw new Error("OpenClaw session sync requires an OpenClaw transcript for the same agent");
    }
    const descriptor = source ?? {
        kind: "openclaw", agentId, dbPath: join(resolveAgentDir(cfg, agentId), "openclaw-agent.sqlite"),
    };
    return descriptor.dbPath;
}
