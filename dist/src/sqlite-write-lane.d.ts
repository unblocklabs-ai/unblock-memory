import type { DatabaseSync } from "node:sqlite";
/** No acknowledgement or confirmed rollback: never replay a non-idempotent write. */
export declare class UnknownWriteOutcome extends Error {
}
/** A failed BEGIN hasn't written anything. Once begun, require a confirmed rollback before replay. */
export declare function writeTransaction<T>(db: DatabaseSync, write: () => T): T;
export declare function writeFailure(operation: string, error: unknown): {
    unknownOutcome: boolean;
    message: string;
    errcode: number | undefined;
    primaryErrcode: number | undefined;
    operation: string;
};
export type WriteReply<T> = {
    ok: true;
    result: T;
} | {
    ok: false;
    failure: ReturnType<typeof writeFailure>;
};
export declare class SqliteWriteFailure extends Error {
    readonly failure: ReturnType<typeof writeFailure>;
    readonly reason: "unknown_outcome" | "contention_exhausted" | "write_failed" | "shutdown";
    constructor(failure: ReturnType<typeof writeFailure>, reason: "unknown_outcome" | "contention_exhausted" | "write_failed" | "shutdown");
}
/** Only an explicit negative worker acknowledgement can be retried. A lost RPC is not one. */
export declare function runSqliteWrite<T>(send: () => Promise<WriteReply<T>>, maxRetries: number, signal: AbortSignal): Promise<T>;
