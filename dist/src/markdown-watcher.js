import { EventEmitter } from "node:events";
import fs from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import chokidar from "chokidar";
import { DEFAULTS } from "./defaults.js";
import { MAX_TIMEOUT_MS } from "./long-timer.js";
/** Delay of the rescan that follows opening a native watch: FSEvents streams start shortly after `fs.watch` returns. */
const SETTLE_MS = 1_000;
const RETRY_MS = DEFAULTS.sqlite.watchRetryMs;
/** Default ceiling on exponential recovery backoff between directory-watch retries (`0` = uncapped up to Node's timer max). */
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
/** A watch that delivered an event or stayed open this long had recovered; its next failure starts a new retry count. */
const STABLE_MS = 60_000;
/** `path` relocated from `from` to `to`, or undefined when it is neither `from` nor below it. */
function relocate(path, from, to) {
    if (path === from)
        return to;
    return path.startsWith(from.endsWith(sep) ? from : from + sep) ? join(to, relative(from, path)) : undefined;
}
const contains = (parent, path) => relocate(path, parent, parent) !== undefined;
const isMarkdown = (path) => path.toLowerCase().endsWith(".md");
const isMissing = (error) => ["ENOENT", "ENOTDIR"].includes(error?.code ?? "");
/** Dependency/VCS/tool trees never hold watched Markdown worth a recursive walk. */
function isIgnoredWatchDirectory(name) {
    return name === "node_modules" || name.startsWith(".");
}
/** Ignore dependency and dot-directories below a watch root (the root itself may live under a dot-directory). */
export function ignoredWatchPath(roots, path, isDirectory) {
    // The deepest containing root wins, so an explicitly configured dot-directory corpus nested in a broader root is watched.
    const root = roots.filter(candidate => contains(candidate, path))
        .reduce((deepest, candidate) => deepest === undefined || candidate.length > deepest.length ? candidate : deepest, undefined);
    if (root === undefined)
        return false;
    const parts = relative(root, path).split(sep).filter(Boolean);
    const last = parts.pop();
    if (parts.some(isIgnoredWatchDirectory))
        return true;
    if (last === undefined)
        return false;
    // Before stats arrive, only the unambiguous heavy trees are pruned; other dot-names wait for `isDirectory`.
    if (last === "node_modules" || last === ".git" || last === ".venv")
        return true;
    return isDirectory === true && isIgnoredWatchDirectory(last);
}
/**
 * Chokidar-compatible Markdown watcher on native directory watches. macOS serves `fs.watch(dir, { recursive })` from
 * FSEvents with one descriptor per directory root, where Chokidar holds one per file.
 *
 * Native events only name a path that may have changed: a moved directory reports none of its files, streams can
 * replay earlier writes, and `filename` may be null. Each event therefore rescans the named path against the known
 * files' stat signatures, and only real differences are emitted.
 */
export class NativeMarkdownWatcher extends EventEmitter {
    closed = false;
    #roots;
    #workspace;
    #retryMs;
    #maxRetryDelayMs;
    #maxRetries;
    #watches = new Map();
    #failures = new Map();
    #wantedPaths = new Set();
    /** Watched Markdown by alias path, with the stat signature last seen. */
    #files = new Map();
    #links = new Map();
    #rootMounts = [];
    #pending = new Set();
    #draining;
    #settleTimer;
    #ready = false;
    #hadError = false;
    #drainHadError = false;
    constructor(roots, workspace, options = {}) {
        super();
        this.#roots = roots;
        this.#workspace = workspace;
        this.#retryMs = Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.floor(options.retryMs ?? RETRY_MS)));
        const configuredMaxDelay = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
        this.#maxRetryDelayMs = configuredMaxDelay > 0 ? Math.min(MAX_TIMEOUT_MS, Math.floor(configuredMaxDelay)) : MAX_TIMEOUT_MS;
        this.#maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 0));
        this.#rescan(roots);
    }
    async close() {
        this.closed = true;
        this.#hadError = false;
        this.#drainHadError = false;
        clearTimeout(this.#settleTimer);
        for (const path of [...this.#failures.keys()])
            this.#forgive(path);
        this.#pending.clear();
        for (const { watcher } of this.#watches.values())
            watcher.close();
        this.#watches.clear();
        this.removeAllListeners();
        await this.#draining;
    }
    #rescan(paths) {
        if (this.closed)
            return;
        for (const path of paths)
            this.#pending.add(path);
        // Deferred a microtask so the constructor's caller can attach listeners first.
        this.#draining ??= Promise.resolve().then(() => this.#drain()).finally(() => {
            this.#draining = undefined;
            if (this.#pending.size)
                this.#rescan([]);
        });
    }
    async #drain() {
        this.#drainHadError = false;
        try {
            // Watch before the baseline scan, so a change made during the scan still has an event.
            if (!this.#ready)
                await this.#arm();
            while (this.#pending.size && !this.closed) {
                // Until ready, only the baseline: a busy tree could otherwise keep the queue, and so startup, from ever settling.
                const paths = this.#ready ? [...this.#pending] : this.#roots;
                if (this.#ready)
                    this.#pending.clear();
                else
                    for (const root of this.#roots)
                        this.#pending.delete(root);
                for (const path of paths) {
                    if (!this.closed)
                        await this.#refresh(path);
                }
                await this.#arm();
                this.#markReady();
            }
        }
        catch (error) {
            this.#report(error);
        }
        this.#markReady();
        if (!this.closed && this.#hadError && !this.#drainHadError &&
            [...this.#wantedPaths].every(path => this.#watches.has(path))) {
            this.#hadError = false;
            this.emit("recovered");
        }
    }
    /** Always reached: scan and watch failures are reported, never fatal to readiness. */
    #markReady() {
        if (this.closed || this.#ready)
            return;
        this.#ready = true;
        this.emit("ready");
    }
    #report(error) {
        if (!this.closed) {
            this.#hadError = true;
            this.#drainHadError = true;
            this.emit("error", error);
        }
    }
    #scheduleSettle() {
        if (this.#settleTimer)
            clearTimeout(this.#settleTimer);
        this.#settleTimer = setTimeout(() => {
            this.#settleTimer = undefined;
            this.#rescan(this.#roots);
        }, SETTLE_MS);
        this.#settleTimer.unref();
    }
    #forgive(path) {
        clearTimeout(this.#failures.get(path)?.timer);
        this.#failures.delete(path);
    }
    /** Blocks reopening `path` until its capped backoff passes, retrying and rescanning until the watch recovers. */
    #recordFailure(path) {
        const previous = this.#failures.get(path);
        clearTimeout(previous?.timer);
        const count = (previous?.count ?? 0) + 1;
        const failure = { count, blocked: true };
        this.#failures.set(path, failure);
        if (this.#maxRetries > 0 && count > this.#maxRetries)
            return;
        const delayMs = Math.min(this.#maxRetryDelayMs, this.#retryMs * 2 ** Math.min(count - 1, 31));
        failure.timer = setTimeout(() => {
            failure.blocked = false;
            failure.timer = undefined;
            // Reopens the watch and recovers whatever was missed without it.
            this.#rescan(this.#roots);
        }, delayMs);
        failure.timer.unref();
    }
    #mounts() {
        return [...this.#rootMounts, ...[...this.#links].map(([alias, real]) => ({ alias, real }))];
    }
    /** Opens the minimal set of directory watches covering every mount, and closes the ones no longer needed. */
    async #arm() {
        const rootMounts = [];
        for (const alias of this.#roots) {
            const lexical = join((await this.#resolve(dirname(alias))).path, basename(alias));
            rootMounts.push({ alias, real: lexical });
            const real = await realpath(alias).catch(() => lexical);
            if (real !== lexical)
                rootMounts.push({ alias, real });
        }
        this.#rootMounts = rootMounts;
        const recursive = new Set(), shallow = new Set();
        for (const { real } of this.#mounts()) {
            const { existing, path } = await this.#resolve(real);
            // A symlinked root also needs its own directory entry watched; its target is a separate mount.
            if (existing !== path || path !== real)
                shallow.add(existing === path ? dirname(real) : existing);
            else if ((await stat(real).catch(() => undefined))?.isDirectory())
                recursive.add(real);
            else
                shallow.add(dirname(real));
        }
        // FSEvents says nothing to a watched root when a directory above it goes, so watch the entries leading down to it.
        const workspace = this.#workspace && (await this.#resolve(this.#workspace)).path;
        if (workspace)
            for (const { real } of rootMounts)
                if (contains(workspace, real)) {
                    for (let parent = dirname(dirname(real)); contains(workspace, parent); parent = dirname(parent)) {
                        if ((await this.#resolve(parent)).existing === parent)
                            shallow.add(parent);
                        if (parent === dirname(parent))
                            break;
                    }
                }
        if (this.closed)
            return;
        const wanted = new Map();
        const covered = (path) => [...wanted].some(([root, deep]) => deep && contains(root, path));
        for (const path of [...recursive].sort((left, right) => left.length - right.length))
            if (!covered(path))
                wanted.set(path, true);
        for (const path of shallow)
            if (!covered(path))
                wanted.set(path, false);
        // Open replacements before closing what they supersede, so coverage never lapses.
        const superseded = [...this.#watches].filter(([path, watch]) => wanted.get(path) !== watch.recursive);
        for (const [path] of superseded)
            this.#watches.delete(path);
        // A directory that went away starts afresh if it returns.
        for (const path of [...this.#failures.keys()])
            if (!wanted.has(path))
                this.#forgive(path);
        this.#wantedPaths = new Set(wanted.keys());
        for (const [path, deep] of wanted) {
            if (!this.#watches.has(path) && !this.#failures.get(path)?.blocked)
                this.#open(path, deep);
        }
        for (const [, { watcher }] of superseded)
            watcher.close();
    }
    /** The real location of `path`, and its nearest existing ancestor (itself when it exists). */
    async #resolve(path) {
        for (let candidate = path;; candidate = dirname(candidate)) {
            try {
                const existing = await realpath(candidate);
                return { existing, path: join(existing, relative(candidate, path)) };
            }
            catch (error) {
                if (candidate === dirname(candidate))
                    throw error;
            }
        }
    }
    #open(path, recursive) {
        let watcher;
        const fail = (error) => {
            const watch = this.#watches.get(path);
            if (this.closed || watch?.watcher !== watcher)
                return;
            this.#watches.delete(path);
            watcher?.close();
            if (watch && performance.now() - watch.openedAt >= STABLE_MS)
                this.#forgive(path);
            this.#recordFailure(path);
            this.#report(error);
        };
        try {
            watcher = fs.watch(path, { recursive, persistent: false }, (_event, filename) => {
                if (this.closed || this.#watches.get(path)?.watcher !== watcher)
                    return;
                this.#forgive(path);
                this.#changed(path, filename);
            });
            this.#watches.set(path, { recursive, watcher, openedAt: performance.now() });
            watcher.on("error", fail);
            this.#scheduleSettle();
        }
        catch (error) {
            fail(error);
        }
    }
    #changed(directory, filename) {
        if (!filename)
            return this.#rescan(this.#roots);
        const changed = [join(directory, filename)];
        // The watched directory itself is reported by its own basename.
        if (filename === basename(directory))
            changed.push(directory);
        const paths = new Set();
        for (const real of changed)
            for (const mount of this.#mounts()) {
                // Either the change is inside the mount, or an ancestor of the mount came or went.
                const alias = relocate(real, mount.real, mount.alias) ?? (contains(real, mount.real) ? mount.alias : undefined);
                if (alias === undefined)
                    continue;
                if (!ignoredWatchPath(this.#roots, alias, undefined))
                    paths.add(alias);
                // A pruned directory can still hold a configured root.
                else
                    for (const root of this.#roots)
                        if (contains(alias, root))
                            paths.add(root);
            }
        if (paths.size)
            this.#rescan(paths);
    }
    /** Rescans `path` and everything below it, emitting the differences once the baseline is known. */
    async #refresh(path) {
        const scan = { files: new Map(), links: new Map(), unreadable: [] };
        for (const root of [path, ...this.#roots.filter(root => root !== path && contains(path, root))]) {
            await this.#scan(root, scan, []);
        }
        if (this.closed)
            return;
        const stale = (known) => contains(path, known) && !scan.unreadable.some(parent => contains(parent, known));
        for (const link of this.#links.keys())
            if (stale(link) && !scan.links.has(link))
                this.#links.delete(link);
        for (const [link, target] of scan.links)
            this.#links.set(link, target);
        const changes = [];
        for (const file of this.#files.keys())
            if (stale(file) && !scan.files.has(file)) {
                this.#files.delete(file);
                changes.push(["unlink", file]);
            }
        for (const [file, signature] of scan.files)
            if (this.#files.get(file) !== signature) {
                this.#files.set(file, signature);
                changes.push(["change", file]);
            }
        if (this.#ready)
            for (const [event, file] of changes)
                if (!this.closed)
                    this.emit("all", event, file);
    }
    /** `targets` are the symlinked directories entered on the way to `path`, so link cycles end. */
    async #scan(path, scan, targets) {
        if (this.closed || ignoredWatchPath(this.#roots, path, undefined))
            return;
        try {
            const link = (await lstat(path)).isSymbolicLink();
            let stats;
            try {
                stats = await stat(path);
            }
            catch (error) {
                // Keep watching where a now-dangling link pointed: its target may be mid-replacement.
                const known = this.#links.get(path);
                if (link && known && isMissing(error))
                    scan.links.set(path, known);
                throw error;
            }
            if (ignoredWatchPath(this.#roots, path, stats.isDirectory()))
                return;
            if (!stats.isDirectory()) {
                if (!stats.isFile() || !isMarkdown(path))
                    return;
                if (link)
                    scan.links.set(path, await realpath(path));
                scan.files.set(path, `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`);
                return;
            }
            if (link) {
                const target = await realpath(path);
                if (targets.includes(target) || contains(target, await realpath(dirname(path))))
                    return;
                scan.links.set(path, target);
                targets = [...targets, target];
            }
            const entries = await readdir(path, { withFileTypes: true });
            await Promise.all(entries.filter(entry => entry.isDirectory() || entry.isSymbolicLink() || isMarkdown(entry.name))
                .map(entry => this.#scan(join(path, entry.name), scan, targets)));
        }
        catch (error) {
            if (isMissing(error))
                return;
            scan.unreadable.push(path);
            this.#report(error);
        }
    }
}
/** Watches the Markdown below `paths` (directories, files, or paths that do not exist yet). */
export const markdownWatcher = {
    watch(paths, workspace, platform = process.platform, options) {
        if (platform === "darwin")
            return new NativeMarkdownWatcher(paths, workspace, options);
        return chokidar.watch([...paths], {
            ignoreInitial: true,
            persistent: false,
            ignored: (path, stats) => ignoredWatchPath(paths, path, stats?.isDirectory()) ||
                Boolean(stats && !stats.isDirectory() && !path.toLowerCase().endsWith(".md")),
        });
    },
};
