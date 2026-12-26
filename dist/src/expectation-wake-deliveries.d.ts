/**
 * Which expectations a session's persisted wake context already shows, kept in `unblock-memory.sqlite` so a restart does
 * not repeat them. Storage is best-effort: on failure the in-memory copy still deduplicates and the store is retried.
 */
export declare class ExpectationWakeDeliveries {
    #private;
    constructor(dbPathForAgent: (agentId: string) => string, busyTimeoutMs: number, warn: (message: string) => void);
    /** `audience` separates principals: another sender in the same session never inherits this one's deliveries. */
    session(agentId: string, sessionId: string, audience: string): {
        sent: (id: string) => string | undefined;
        record: (items: readonly (readonly [id: string, state: string])[]) => void;
    };
    /** Forget everything delivered to a session, for every audience. */
    reset(agentId: string, sessionId: string): void;
    close(): void;
}
