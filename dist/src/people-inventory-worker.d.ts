import { inventoryPeople, type ReviewManifest } from "./people-learning-inventory.js";
import { PeopleStore } from "./people-store.js";
export type PeopleInventoryRequest = Omit<Parameters<typeof inventoryPeople>[0], "people" | "exportRoot" | "checkAbort" | "onCreate"> & {
    root: string;
    storePath: string;
    peoplePath: string;
    peopleOptions: ConstructorParameters<typeof PeopleStore>[1];
    legacyPath: string;
    workspaceOwners: string[];
    legacyBacklogMaxBytes?: number;
    control: SharedArrayBuffer;
};
declare function runInventory(request: PeopleInventoryRequest): {
    manifestFile: string;
    backlog: {
        id: string;
        status: string;
        coverage: unknown;
    }[];
    manifest: ReviewManifest;
    manifestRevision: string;
    receipt: {
        manifestRevision?: string | undefined;
        analysis: {
            reason: string;
            status: "complete" | "unresolved" | "not_approved";
        };
        changes: {
            personId: string;
            changeId: string;
        }[];
        peopleReviews: {
            reason: string;
            status: "reviewed" | "no_interactions" | "unresolved";
            personId: string;
            reviewedAt: string;
            sessionIds: string[];
            sourceRefs: string[];
        }[];
        assertionReviews: {
            correctionsCheckedAt?: string | undefined;
            reason: string;
            disposition: "retired" | "unresolved" | "revalidated" | "corrected";
            reviewedAt: string;
            sourceRefs: string[];
            assertionId: string;
        }[];
        sourceGapReviews: {
            reason: string;
            status: "resolved" | "unresolved";
            reviewedAt: string;
            sourceRefs: string[];
            sourceGapId: string;
        }[];
        executionFollowups: string[];
    } | undefined;
    status: string;
    coverage: unknown;
};
export type PeopleInventoryResult = ReturnType<typeof runInventory>;
export {};
