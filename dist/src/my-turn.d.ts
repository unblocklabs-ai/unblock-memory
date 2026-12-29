import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { WhispererDiagnostics } from "./diagnostics.js";
import { type DecisionModelPluginConfig } from "./decision-client.js";
import { type WhispererPrompt } from "./whisperer-prompt.js";
import type { ChatType, SessionChatType } from "./session-chat-type.js";
import type { AgentDisplayName } from "./tool-context.js";
export type MyTurnConfig = {
    enabled: boolean;
    historyMessages: number;
    chatTypes?: readonly ChatType[];
    channels: Record<string, {
        enabled: boolean;
    }>;
};
export declare function resolveMyTurn(value: unknown, ooda?: boolean): MyTurnConfig;
export declare function registerMyTurn(api: Pick<OpenClawPluginApi, "config" | "on">, config: MyTurnConfig, decisionModel: DecisionModelPluginConfig, diagnostics?: WhispererDiagnostics, host?: {
    agentName: AgentDisplayName;
    allowedProvider?: (sessionKey: string, agentId: string, provider: string | undefined, allowed: readonly SessionChatType[]) => string | undefined;
}): WhispererPrompt | undefined;
