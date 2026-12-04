/** Defer initialization until after the startup hook returns; never hold the process open for it. */
export declare function scheduleO200kWarmup(): () => void;
/** `o200k_base` IDs with special-token spellings encoded as ordinary text. */
export declare function o200kTokenIds(text: string): number[];
export declare function o200kTokenCount(text: string): number;
