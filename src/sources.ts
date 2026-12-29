import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";
import type { ChatType } from "./session-chat-type.js";

export type FileCorpusConfig = {
  name: string;
  kind: "files";
  paths: readonly string[];
};

export type SkillCorpusConfig = {
  name: "skills";
  kind: "skills";
  paths: readonly string[];
};

type SessionCorpusConfig = {
  name: "sessions";
  kind: "sessions";
  chatTypes: readonly ChatType[];
  maxExpandedTokens: number;
  syncIntervalMinutes: number;
  includeAutomation?: boolean;
  maxAgeDays?: number;
};

export type CorpusConfig = FileCorpusConfig | SkillCorpusConfig | SessionCorpusConfig;

const GLOB_MAGIC = /[*?[{(]/;

export type ResolvedSource = {
  collection: string;
  corpus: string;
  configuredPath: string;
  kind: "files" | "skills" | "sessions" | "legacy";
  root: string;
  pattern: string;
  watchPath: string;
  chatTypes?: readonly ChatType[];
};

function expandHome(value: string): string {
  return value === "~" ? homedir() : value.startsWith("~/") ? resolve(homedir(), value.slice(2)) : value;
}

function collectionName(source: string): string {
  return `source-${createHash("sha256").update(source).digest("hex").slice(0, 12)}`;
}

/** Whether a `relative()` result escapes its base directory. */
function escapes(relativePath: string): boolean {
  return relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
}

function assertWorkspaceSourceHasNoSymlinkRoot(
  workspaceDir: string,
  configuredPath: string,
  root: string,
): void {
  if (isAbsolute(expandHome(configuredPath))) return;
  const workspace = resolve(workspaceDir);
  if (escapes(relative(workspace, root))) return;
  let current = root;
  while (current !== workspace) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new Error(`unblock-memory source path must not traverse a workspace symlink: ${configuredPath}`);
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/** Expands `~` and resolves relative paths against the workspace (lexically; no symlink resolution). */
function resolveWorkspacePath(workspaceDir: string, inputPath: string): string {
  const expanded = expandHome(inputPath);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(workspaceDir, expanded);
}

export function resolveSource(workspaceDir: string, configuredPath: string, corpus = "memory"): ResolvedSource {
  const absolute = resolveWorkspacePath(workspaceDir, configuredPath);
  const exists = existsSync(absolute);
  const magicIndex = absolute.search(GLOB_MAGIC);
  let root: string, pattern: string, watchPath: string;
  if (exists || magicIndex < 0) {
    // An existing path is taken literally; a missing one is a file only when it names Markdown.
    const isFile = exists ? !statSync(absolute).isDirectory() : basename(absolute).toLowerCase().endsWith(".md");
    root = isFile ? dirname(absolute) : absolute;
    pattern = isFile ? basename(absolute) : "**/*.md";
    watchPath = absolute;
  } else {
    const prefix = absolute.slice(0, magicIndex);
    root = prefix.slice(0, prefix.lastIndexOf(sep)) || sep;
    pattern = relative(root, absolute).split(sep).join("/");
    watchPath = root;
  }
  assertWorkspaceSourceHasNoSymlinkRoot(workspaceDir, configuredPath, root);
  return { collection: collectionName(absolute), corpus, configuredPath, kind: "files", root, pattern, watchPath };
}

function resolveFileSource(
  workspaceDir: string,
  configuredPath: string,
  corpus: FileCorpusConfig | SkillCorpusConfig,
): ResolvedSource {
  return { ...resolveSource(workspaceDir, configuredPath, corpus.name), kind: corpus.kind };
}

/**
 * Sessions are a QMD projected collection: documents live only in the index, never on disk. The legacy
 * projection directory still names the collection so upgraded indexes keep their document identities.
 */
export function resolveSessionSource(
  sessionsDir: string,
  chatTypes: readonly ChatType[],
): ResolvedSource {
  const root = resolve(sessionsDir);
  return {
    collection: collectionName(root),
    corpus: "sessions",
    configuredPath: sessionsDir,
    kind: "sessions",
    root,
    pattern: "**/*.md",
    watchPath: root,
    chatTypes,
  };
}

export function resolveSources(
  workspaceDir: string,
  corpora: readonly (FileCorpusConfig | SkillCorpusConfig)[],
): ResolvedSource[] {
  const sources: ResolvedSource[] = [];
  const configured = new Map<string, ResolvedSource>();
  for (const corpus of corpora) {
    for (const path of corpus.paths) {
      const source = resolveFileSource(workspaceDir, path, corpus);
      const identity = `${source.root}\0${source.pattern}`;
      const duplicate = configured.get(identity);
      if (duplicate) {
        throw new Error(
          `unblock-memory source ${path} in corpus ${corpus.name} duplicates ` +
          `${duplicate.configuredPath} in corpus ${duplicate.corpus}`,
        );
      }
      configured.set(identity, source);
      sources.push(source);
    }
  }
  return sources;
}

export function resolveConfiguredSkillPath(
  workspaceDir: string,
  inputPath: string,
  sources: readonly ResolvedSource[],
): string | undefined {
  if (basename(inputPath).toLowerCase() !== "skill.md") return undefined;
  const target = resolveWorkspacePath(workspaceDir, inputPath);
  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(target);
    if (!statSync(canonicalTarget).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return sources.some((source) => source.kind === "skills" && sourceMatchesPath(source, target))
    ? canonicalTarget
    : undefined;
}

export function sourceMatchesPath(source: ResolvedSource, inputPath: string): boolean {
  const target = resolve(inputPath);
  const relativePath = relative(source.root, target);
  if (escapes(relativePath)) return false;
  return picomatch.isMatch(relativePath.split(sep).join("/"), source.pattern, { dot: source.kind !== "skills" });
}

export function parseSafeVirtualPath(
  virtualPath: string,
  sources: ReadonlyMap<string, ResolvedSource>,
): { source: ResolvedSource; relativePath: string; normalized: string } | undefined {
  const match = /^qmd:\/\/([^/]+)\/(.+)$/.exec(virtualPath.trim());
  if (!match) return undefined;
  const source = sources.get(match[1]!);
  const relativePath = match[2]!;
  if (!source || relativePath.includes("\0") || isAbsolute(relativePath)) return undefined;
  const portableRelativePath = relativePath.split(sep).join("/");
  if (!picomatch.isMatch(portableRelativePath, source.pattern, { dot: true })) return undefined;
  if (source.kind === "sessions" || source.kind === "legacy") {
    // Projected documents exist only in QMD: validate the collection-relative path, never the filesystem.
    if (relativePath.includes("\\") || relativePath.split("/").some(part => !part || part === "." || part === "..") ||
      (source.kind === "sessions" && !relativePath.toLowerCase().endsWith(".md"))) return undefined;
    return { source, relativePath, normalized: `qmd://${source.collection}/${relativePath}` };
  }
  const target = resolve(source.root, relativePath);
  if (escapes(relative(source.root, target))) return undefined;
  if (!target.toLowerCase().endsWith(".md")) return undefined;
  try {
    const realRoot = realpathSync(source.root);
    const realTarget = realpathSync(target);
    if (escapes(relative(realRoot, realTarget))) return undefined;
  } catch {
    return undefined;
  }
  return { source, relativePath, normalized: `qmd://${source.collection}/${relativePath}` };
}

/** An OODA workspace alias can only select an exact document in a configured file source. */
export function* workspaceVirtualPaths(path: string, workspaceDir: string, sources: ReadonlyMap<string, ResolvedSource>) {
  if (isAbsolute(path) || path.includes("\\") || path.includes("\0") || path.split("/").includes("..")) return;
  const target = resolve(workspaceDir, path);
  for (const source of sources.values()) {
    if (source.kind !== "files") continue;
    const relativePath = relative(source.root, target);
    if (escapes(relativePath)) continue;
    const candidate = parseSafeVirtualPath(`qmd://${source.collection}/${relativePath.split(sep).join("/")}`, sources);
    if (candidate) yield candidate;
  }
}
