import type { resolveOodaConfig } from "./ooda-config.js";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import { type OodaRpcMethod } from "./ooda-rpc-methods.js";
import type { createOodaPeopleInventory } from "./ooda-people-inventory.js";
import { createStewardRuntime } from "./steward-runtime.js";
export declare function createOodaOperator({ settings, runtime, agentName, steward, people, diagnostics, signal, track, warn, flushRecall }: {
    settings: ReturnType<typeof resolveOodaConfig>;
    runtime: QmdMemoryRuntime;
    agentName(): string;
    steward: ReturnType<typeof createStewardRuntime>;
    people: ReturnType<typeof createOodaPeopleInventory>;
    diagnostics(): Promise<unknown>;
    signal: AbortSignal;
    track<T>(work: Promise<T>): Promise<T>;
    warn(error: unknown): void;
    flushRecall(): Promise<void> | undefined;
}): {
    rpc: (method: OodaRpcMethod, input: unknown, callerSignal: AbortSignal) => Promise<unknown>;
    cancel: (input: unknown) => {
        cancelled: boolean;
    };
    start: () => void;
    stop: () => void;
};
