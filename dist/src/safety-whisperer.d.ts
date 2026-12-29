import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { SafetyWhispererConfig } from "./safety-config.js";
import { type DecisionModelPluginConfig } from "./decision-client.js";
import type { MemoryWhispererConfig } from "./memory-whisperer.js";
import { type SkillWhispererConfig } from "./skill-whisperer.js";
import type { WhispererDiagnostics } from "./diagnostics.js";
import { type WhispererPrompt } from "./whisperer-prompt.js";
/** The Safety settings plus the sibling whisperer deadlines `safetyStatus` compares against the host hook timeout. */
export type SafetyPluginConfig = {
    safetyWhisperer: SafetyWhispererConfig;
    decisionModel: DecisionModelPluginConfig;
    memoryWhisperer: Pick<MemoryWhispererConfig, "enabled" | "timeoutMs">;
    skillWhisperer: Pick<SkillWhispererConfig, "enabled" | "timeoutMs">;
};
/**
 * The complete current human message, the channel context that arrived with it, and whole recent
 * messages. OpenClaw's identity header is never sent; an oversized current message is not truncated.
 */
export declare function safetyConversation(prompt: string, messages: readonly unknown[], historyMessages: number, senderId?: string): {
    history: {
        role: import("./whisperer-context.js").TranscriptRole;
        content: string;
    }[];
    channelContext?: string | undefined;
    currentRequest: string;
};
/** Whether the host lets the check run at all; a skipped hook is not active protection. */
export declare function safetyStatus(cfg: unknown, config: SafetyPluginConfig, host?: "openclaw" | "ooda"): {
    readonly enabled: false;
    readonly active: false;
    readonly reason: "disabled";
} | {
    hostTimeoutMs?: number | undefined;
    slowestWhispererMs?: number | undefined;
    warnings?: string[] | undefined;
    reason?: "decision_disabled" | "conversation_access_not_allowed" | "prompt_injection_not_allowed" | "no_enabled_scenarios" | undefined;
    enabled: boolean;
    active: boolean;
};
export declare function registerSafetyWhisperer(api: Pick<OpenClawPluginApi, "config" | "on" | "logger">, plugin: SafetyPluginConfig, diagnostics?: WhispererDiagnostics, host?: "openclaw" | "ooda"): WhispererPrompt | undefined;
