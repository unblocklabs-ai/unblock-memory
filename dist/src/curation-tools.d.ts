import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import type { DecisionCredentialSource, DecisionModelPluginConfig } from "./decision-client.js";
import type { QualityAuditConfig } from "./quality-audit.js";
type CurationToolsConfig = {
    qualityAudit: QualityAuditConfig;
    decisionModel: DecisionModelPluginConfig;
};
export declare function registerCurationTools(api: Pick<OpenClawPluginApi, "registerTool">, runtime: QmdMemoryRuntime, config: CurationToolsConfig, credential?: DecisionCredentialSource): void;
export {};
