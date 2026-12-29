import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import type { WhispererDiagnostics } from "./diagnostics.js";
import { getContext } from "./tool-context.js";
import { type DecisionCredentialSource, type DecisionModelPluginConfig, type ExtractionModelPluginConfig } from "./decision-client.js";
import type { EvidenceReviewConfig } from "./evidence-review.js";
import type { MemoryWhispererConfig } from "./memory-whisperer.js";
import type { MyTurnConfig } from "./my-turn.js";
import type { QualityAuditConfig } from "./quality-audit.js";
import { type SafetyPluginConfig } from "./safety-whisperer.js";
type ReviewToolsConfig = SafetyPluginConfig & {
    extractionModel?: ExtractionModelPluginConfig;
    memoryWhisperer: Pick<MemoryWhispererConfig, "complementaryHints">;
    myTurn: Pick<MyTurnConfig, "enabled">;
    qualityAudit: QualityAuditConfig;
    evidenceReview: EvidenceReviewConfig;
};
/** Bound initialization as well as inference, without cancelling shared managers. */
export declare function reviewRequestContext(runtime: QmdMemoryRuntime, active: NonNullable<ReturnType<typeof getContext>>, decisionModel: DecisionModelPluginConfig, signal?: AbortSignal, credential?: DecisionCredentialSource): Promise<{
    readonly status: "unavailable";
    readonly reason: "Decision model API key not configured";
    readonly manager?: undefined;
    readonly apiKey?: undefined;
    readonly endpoint?: undefined;
    readonly model?: undefined;
    readonly signal?: undefined;
    readonly timeoutMs?: undefined;
} | {
    readonly status: "unavailable";
    readonly reason: "Memory manager unavailable";
    readonly manager?: undefined;
    readonly apiKey?: undefined;
    readonly endpoint?: undefined;
    readonly model?: undefined;
    readonly signal?: undefined;
    readonly timeoutMs?: undefined;
} | {
    readonly status: "ready";
    readonly manager: import("./manager.js").QmdMemoryManager;
    readonly apiKey: string;
    readonly endpoint: string;
    readonly model: string;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    reason?: undefined;
}>;
export declare function registerReviewTools(api: Pick<OpenClawPluginApi, "registerTool" | "config">, runtime: QmdMemoryRuntime, config: ReviewToolsConfig, diagnostics: WhispererDiagnostics, includeDiagnostics?: boolean, credential?: DecisionCredentialSource): void;
export {};
