export declare const LEASE_MS = 120000;
export declare const HEARTBEAT_MS = 20000;
export type InsideOutConfig = {
    enabled: boolean;
    intervalMinutes: number;
    maxInteractions: number;
    maxContextTokens: number;
    baselineMinInteractions: number;
    /** Work lease per pass (ms); renewed every `heartbeatMs`, which must be shorter. */
    leaseMs?: number;
    heartbeatMs?: number;
};
export declare function resolveInsideOut(value: unknown): InsideOutConfig;
