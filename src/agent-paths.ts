import { join } from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { resolveAgentDir, resolveStateDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import type { AgentEnv } from "./host-env.js";
import type { OpenClawTranscriptSourceDescriptor } from "./transcript-source.js";

/** This plugin's per-agent state: QMD index, durable stores and session projections. */
export function agentStateDir(agentId: string, stateRoot?: string, env?: AgentEnv): string {
  return env?.agentId === agentId ? env.stateDir : join(stateRoot ?? resolveStateDir(), "agents", agentId, "unblock-memory");
}

/** The host's per-agent transcript database. */
export function agentTranscriptDatabase(cfg: OpenClawConfig, agentId: string, env?: AgentEnv): string {
  const source = env?.agentId === agentId ? env.transcriptSource : undefined;
  if (source && (source.kind !== "openclaw" || source.agentId !== agentId)) {
    throw new Error("OpenClaw session sync requires an OpenClaw transcript for the same agent");
  }
  const descriptor: OpenClawTranscriptSourceDescriptor = source ?? {
    kind: "openclaw", agentId, dbPath: join(resolveAgentDir(cfg, agentId), "openclaw-agent.sqlite"),
  };
  return descriptor.dbPath;
}
