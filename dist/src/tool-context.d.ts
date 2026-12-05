import type { OpenClawConfig, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import type { MemoryRequestContext } from "./contracts.js";
export type AgentDisplayName = (cfg: OpenClawConfig, agentId: string) => string | undefined;
export type MemoryToolContext = OpenClawPluginToolContext & {
    oodaConversationId?: string;
};
/** The freshest config the host offers for this tool call. */
export declare function runtimeConfig(ctx: OpenClawPluginToolContext): OpenClawConfig | undefined;
export declare function getContext(ctx: MemoryToolContext): {
    cfg: OpenClawConfig;
    agentId: string;
    requestContext: MemoryRequestContext;
    requesterSenderId?: string;
    runId?: string;
} | undefined;
