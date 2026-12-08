import { setTimeout as delay } from "node:timers/promises";
import { isSqliteBusy, sqliteErrorCode } from "./sqlite-busy.js";
/** No acknowledgement or confirmed rollback: never replay a non-idempotent write. */
export class UnknownWriteOutcome extends Error {
}
/** A failed BEGIN hasn't written anything. Once begun, require a confirmed rollback before replay. */
export function writeTransaction(db, write) {
    db.exec("BEGIN IMMEDIATE");
    try {
        const result = write();
        db.exec("COMMIT");
        return result;
    }
    catch (error) {
        if (!db.isTransaction)
            throw new UnknownWriteOutcome("SQLite transaction outcome unknown", { cause: error });
        try {
            db.exec("ROLLBACK");
        }
        catch (rollback) {
            throw new UnknownWriteOutcome("SQLite rollback failed", { cause: rollback });
        }
        throw error;
    }
}
export function writeFailure(operation, error) {
    const unknownOutcome = error instanceof UnknownWriteOutcome;
    return { operation, ...sqliteErrorCode(unknownOutcome ? error.cause : error), unknownOutcome,
        message: error instanceof Error ? error.message : String(error) };
}
export class SqliteWriteFailure extends Error {
    failure;
    reason;
    constructor(failure, reason) {
        super(failure.message);
        this.failure = failure;
        this.reason = reason;
    }
}
/** Only an explicit negative worker acknowledgement can be retried. A lost RPC is not one. */
export async function runSqliteWrite(send, maxRetries, signal) {
    for (let attempt = 0;; attempt++) {
        signal.throwIfAborted();
        const reply = await send();
        if (reply.ok)
            return reply.result;
        const failure = reply.failure;
        const busy = !failure.unknownOutcome && isSqliteBusy(failure);
        if (!busy || (maxRetries > 0 && attempt >= maxRetries)) {
            throw new SqliteWriteFailure(failure, failure.unknownOutcome ? "unknown_outcome" : busy ? "contention_exhausted" : "write_failed");
        }
        try {
            await delay(Math.min(10 * 2 ** attempt, 150), undefined, { signal });
        }
        catch (error) {
            if (signal.aborted)
                throw new SqliteWriteFailure(failure, "shutdown");
            throw error;
        }
    }
}
