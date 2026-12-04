import type { PeopleStore, PersonDossier } from "./people-store.js";
import { reviewWindow } from "./people-learning-time.js";
import { type PeopleLearningStore } from "./people-learning-store.js";
export type ReviewKind = "nightly" | "weekly";
type ReviewGap = {
    id: string;
    reason: string;
    sessionId?: string;
};
export type ReviewAssertion = {
    id: string;
    personId: string;
    category: string;
    statement: string;
    claim?: PersonDossier["sections"][number]["claims"][number];
};
type ReviewPerson = {
    personId: string;
    name: string;
    status: string;
    injectionEnabled: boolean;
    identities: {
        provider: string;
        accountScope: string;
        externalId: string;
    }[];
    sessionIds: string[];
};
export type ReviewManifest = {
    id: string;
    agentId: string;
    kind: ReviewKind;
    createdAt: string;
    refreshedAt?: string;
    window: ReturnType<typeof reviewWindow>;
    fullValidation: boolean;
    roster: ReviewPerson[];
    assertions: ReviewAssertion[];
    sourceGaps: ReviewGap[];
    sessions: {
        sessionId: string;
        file: string;
        revision: string;
    }[];
    inventoryPending?: boolean;
};
/**
 * Trimmed, non-empty sentence spans of a blurb: `[start, end)` is the trimmed sentence and `segmentEnd` the end of its
 * segment (trailing whitespace included). This order IS the blurb-assertion order of `dossierAssertions`.
 */
export declare function blurbSentenceSpans(blurb: string): {
    start: number;
    end: number;
    segmentEnd: number;
}[];
export declare function dossierAssertions(personId: string, dossier: PersonDossier): ReviewAssertion[];
/** Atomically publishes a flushed 0o600 private JSON artifact; never accepts a truncated partial file. */
export declare function privateJson(root: string, name: string, value: unknown, onCreate?: (file: string) => void): string;
/** Publishes a review manifest's private artifact under its content revision. */
export declare function publishPeopleManifest(root: string, manifest: ReviewManifest, onCreate?: (file: string) => void): string;
/** Serialize immutable publication and rollback, not the shared database's writers. */
export declare function lockPeopleArtifacts(root: string, signal?: AbortSignal): Promise<() => void>;
/** Keep the publication lock through rollback, including restored files from older committed inventories. */
export declare function withPeopleArtifacts<T>(root: string, ledger: PeopleLearningStore, publish: (artifacts: {
    onCreate: (path: string) => void;
    manifest: (manifest: ReviewManifest) => string;
    committed: () => void;
}) => T, { alreadyLocked }?: {
    alreadyLocked?: boolean | undefined;
}): T;
export declare function inventoryPeople(options: {
    agentId: string;
    timezone: string;
    kind: ReviewKind;
    now?: number;
    day?: string;
    people: PeopleStore;
    databasePath: string;
    exportRoot: string;
    maxSessionEvents?: number;
    maxSessionBytes?: number;
    checkAbort?: () => void;
    onCreate?: (file: string) => void;
}): ReviewManifest;
export {};
