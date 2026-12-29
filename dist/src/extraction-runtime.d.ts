import type { OpenClawPluginApi, OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import type { ExtractionPluginConfig } from "./extraction-config.js";
/** The only memory-runtime capability extraction needs: publish committed facts into the agent's index. */
type ExtractionPublisher = {
    syncExtracted(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }, signal: AbortSignal): Promise<unknown>;
};
export declare function registerExtraction(api: OpenClawPluginApi, config: ExtractionPluginConfig, runtime?: ExtractionPublisher, deps?: {
    runExtraction?: typeof import("./extraction-worker.js").runExtraction;
}): void;
export {};
