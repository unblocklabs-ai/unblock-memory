/** node:sqlite uses ERR_SQLITE_ERROR for both locks and permanent failures. */
export declare function sqliteErrorCode(error: unknown): {
    errcode: number | undefined;
    primaryErrcode: number | undefined;
};
export declare function isSqliteBusy(error: unknown): boolean;
