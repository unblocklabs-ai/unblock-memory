import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import type { AgentEnv } from "./host-env.js";
/** This plugin's per-agent state: QMD index, durable stores and session projections. */
export declare function agentStateDir(agentId: string, stateRoot?: string, env?: AgentEnv): string;
/** The host's per-agent transcript database. */
export declare function agentTranscriptDatabase(cfg: OpenClawConfig, agentId: string, env?: AgentEnv): string;
