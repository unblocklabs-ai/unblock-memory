declare const families: {
    readonly sync: readonly ["run", "status"];
    readonly extract: readonly ["run", "report"];
    readonly steward: readonly ["status", "run", "shadow-report", "captains-log", "outcomes", "blockers", "expectations", "crystals", "overnight", "skills", "skill-review", "skill-apply", "fleet-telemetry", "fleet-brief", "fleet-commons", "requeue"];
    readonly responses: readonly ["audit", "report", "tasks", "review", "annotate", "retry-failed"];
    readonly emotions: readonly ["link-people", "run", "baseline-refresh", "baselines", "drift", "purge", "report", "export"];
    readonly people: readonly ["inventory", "status"];
};
type Family = keyof typeof families;
export type OodaRpcMethod = "diagnostics" | {
    [K in Family]: `${K}.${typeof families[K][number]}`;
}[Family];
export declare const oodaRpcMethods: readonly ["diagnostics", ...OodaRpcMethod[]];
export declare const oodaCancelMethod = "request.cancel";
export declare function oodaCancellationId(input: unknown, agentId: string): string;
export declare function validateOodaRpcArgs(method: OodaRpcMethod, input: unknown, agentId?: string): Record<string, unknown>;
export {};
