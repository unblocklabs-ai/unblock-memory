import { EventEmitter } from "node:events";
import { type FSWatcher } from "chokidar";
export type NativeMarkdownWatcherOptions = {
    /** Base retry delay in ms after a directory watch fails (default: `DEFAULTS.sqlite.watchRetryMs`). */
    retryMs?: number;
    /** Maximum backoff delay in ms between recovery retries (default: `60_000`; `0` = uncapped up to Node's timer ceiling). */
    maxRetryDelayMs?: number;
    /** Maximum consecutive retry attempts before giving up (`0` = unlimited / keep recovering indefinitely, the default). */
    maxRetries?: number;
};
/** Ignore dependency and dot-directories below a watch root (the root itself may live under a dot-directory). */
export declare function ignoredWatchPath(roots: readonly string[], path: string, isDirectory: boolean | undefined): boolean;
/**
 * Chokidar-compatible Markdown watcher on native directory watches. macOS serves `fs.watch(dir, { recursive })` from
 * FSEvents with one descriptor per directory root, where Chokidar holds one per file.
 *
 * Native events only name a path that may have changed: a moved directory reports none of its files, streams can
 * replay earlier writes, and `filename` may be null. Each event therefore rescans the named path against the known
 * files' stat signatures, and only real differences are emitted.
 */
export declare class NativeMarkdownWatcher extends EventEmitter<{
    ready: [];
    recovered: [];
    error: [unknown];
    all: [event: "change" | "unlink", path: string];
}> {
    #private;
    closed: boolean;
    constructor(roots: readonly string[], workspace?: string, options?: NativeMarkdownWatcherOptions);
    close(): Promise<void>;
}
export type MarkdownWatcher = NativeMarkdownWatcher | FSWatcher;
/** Watches the Markdown below `paths` (directories, files, or paths that do not exist yet). */
export declare const markdownWatcher: {
    watch(paths: readonly string[], workspace?: string, platform?: NodeJS.Platform, options?: NativeMarkdownWatcherOptions): MarkdownWatcher;
};
