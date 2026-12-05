import type { ChatType, FileCorpusConfig, SkillCorpusConfig } from "./config.js";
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
export declare function resolveSource(workspaceDir: string, configuredPath: string, corpus?: string): ResolvedSource;
/**
 * Sessions are a QMD projected collection: documents live only in the index, never on disk. The legacy
 * projection directory still names the collection so upgraded indexes keep their document identities.
 */
export declare function resolveSessionSource(sessionsDir: string, chatTypes: readonly ChatType[]): ResolvedSource;
export declare function resolveSources(workspaceDir: string, corpora: readonly (FileCorpusConfig | SkillCorpusConfig)[]): ResolvedSource[];
export declare function resolveConfiguredSkillPath(workspaceDir: string, inputPath: string, sources: readonly ResolvedSource[]): string | undefined;
export declare function sourceMatchesPath(source: ResolvedSource, inputPath: string): boolean;
export declare function parseSafeVirtualPath(virtualPath: string, sources: ReadonlyMap<string, ResolvedSource>): {
    source: ResolvedSource;
    relativePath: string;
    normalized: string;
} | undefined;
/** An OODA workspace alias can only select an exact document in a configured file source. */
export declare function workspaceVirtualPaths(path: string, workspaceDir: string, sources: ReadonlyMap<string, ResolvedSource>): Generator<{
    source: ResolvedSource;
    relativePath: string;
    normalized: string;
}, void, unknown>;
