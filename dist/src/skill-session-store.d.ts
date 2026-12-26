export type ActiveSkillEntry = {
    canonicalPath: string;
    name: string;
    description: string;
    source: "whisperer" | "read";
    score?: number;
    addedTurn: number;
    addedAtMs: number;
    lastUsedAtMs: number;
    openedAtMs?: number;
    /** Already rendered into the session's persisted wake context (hosts that replay it); cleared when that context is reset. */
    rendered?: boolean;
};
export declare class SkillSessionStore {
    #private;
    constructor(dbPath: string);
    list(scope: string): ActiveSkillEntry[];
    upsert(scope: string, entries: readonly ActiveSkillEntry[]): void;
    touch(scope: string, paths: readonly string[], now: number): void;
    /** The session's persisted wake context is gone: every pinned skill must be rendered again. */
    resetRendered(scope: string): void;
    rebindSession(scopes: readonly string[], successor: string, entries: readonly ActiveSkillEntry[]): void;
    pruneMissing(scope: string, validCanonicalPaths: Iterable<string>): void;
    deleteSession(scope: string): void;
    pruneExpired(cutoffMs: number): void;
    close(): void;
}
