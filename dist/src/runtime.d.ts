import { QmdMemoryRuntime as SharedRuntime } from "./qmd-runtime.js";
import type { MemoryPluginRuntimeContract } from "./contracts.js";
export type { SessionSyncStartResult, SessionSyncStatus } from "./qmd-runtime.js";
export declare class QmdMemoryRuntime extends SharedRuntime {
    readonly classifyWorkspaceMemoryPaths: NonNullable<MemoryPluginRuntimeContract["classifyWorkspaceMemoryPaths"]>;
    constructor(corpora: ConstructorParameters<typeof SharedRuntime>[1], options?: ConstructorParameters<typeof SharedRuntime>[2]);
}
