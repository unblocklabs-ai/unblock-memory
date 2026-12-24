/** Calendar arithmetic is local-date arithmetic, never a subtraction of 24 hours. */
export declare function localDateFormatter(timezone: string): (now: number) => string;
export declare function shiftDate(day: string, days: number): string;
export declare function reviewWindow(now: number, timezone: string, kind: "nightly" | "weekly", day?: string): {
    localDay: string;
    timezone: string;
    since: number;
    until: number;
};
import type { PeopleLearningStore } from "./people-learning-store.js";
/** Nightly is fresh for the latest completed local day; weekly for any of the last seven. */
export declare function freshPeopleReview(ledger: Pick<PeopleLearningStore, "get">, kind: "nightly" | "weekly", timezone: string, now: number): {
    manifest: import("./people-learning-inventory.js").ReviewManifest;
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
} | undefined;
