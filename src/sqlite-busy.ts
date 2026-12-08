/** node:sqlite uses ERR_SQLITE_ERROR for both locks and permanent failures. */
export function sqliteErrorCode(error: unknown) {
  const errcode = error && typeof error === "object" && "errcode" in error && typeof error.errcode === "number"
    ? error.errcode : undefined;
  return { errcode, primaryErrcode: errcode === undefined ? undefined : errcode & 0xff };
}

export function isSqliteBusy(error: unknown): boolean {
  const { primaryErrcode } = sqliteErrorCode(error);
  return primaryErrcode === 5 || primaryErrcode === 6;
}
