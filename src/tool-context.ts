import type { OpenClawConfig, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import type { MemoryRequestContext } from "./contracts.js";

export type AgentDisplayName = (cfg: OpenClawConfig, agentId: string) => string | undefined;
export type MemoryToolContext = OpenClawPluginToolContext & { oodaConversationId?: string };

/** The freshest config the host offers for this tool call. */
export function runtimeConfig(ctx: OpenClawPluginToolContext): OpenClawConfig | undefined {
  return ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config;
}

export function getContext(ctx: MemoryToolContext): {
  cfg: OpenClawConfig;
  agentId: string;
  requestContext: MemoryRequestContext;
  requesterSenderId?: string;
  runId?: string;
} | undefined {
  const cfg = runtimeConfig(ctx);
  if (!cfg || !ctx.agentId) return undefined;
  return {
    cfg,
    agentId: ctx.agentId,
    requesterSenderId: typeof ctx.requesterSenderId === "string" ? ctx.requesterSenderId : undefined,
    runId: typeof ctx.runId === "string" ? ctx.runId : undefined,
    requestContext: {
      sessionKey: ctx.sessionKey,
      sessionId: ctx.sessionId,
      messageChannel: ctx.messageChannel,
      agentAccountId: ctx.agentAccountId,
      nativeChannelId: ctx.nativeChannelId,
      deliveryContext: ctx.deliveryContext,
      ...(ctx.oodaConversationId ? { oodaConversationId: ctx.oodaConversationId } : {}),
    },
  };
}
