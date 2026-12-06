import type { PersonDossier } from "./people-database.js";
/** Keep identity brief; interaction preferences are stored separately with evidence. */
export declare const PEOPLE_BACKGROUND_MAX_WORDS: number;
export declare const INTERACTION_DOSSIER_CATEGORIES: readonly ["preferences", "workingStyle"];
export declare const AGENT_LESSON_MAX_TTL_MS: number;
export declare function isInteractionCategory(category: string): category is (typeof INTERACTION_DOSSIER_CATEGORIES)[number];
export declare function isRenderableInteractionClaim(claim: {
    scope?: string;
    reviewedAt?: string;
    expiresAt?: string;
    epistemicType: string;
}, now?: number, agentLessonMaxTtlMs?: number): boolean;
export declare function backgroundWordCount(text: string): number;
export declare const PEOPLE_PREFERENCES_HEADER = "\n\nInteraction preferences and lessons:\n";
export declare function renderPeopleDossier(dossier: PersonDossier, now?: number, agentLessonMaxTtlMs?: number, maxChars?: number): string;
/** The first expiry among claims actually rendered, not those skipped by the payload budget. */
export declare function renderPeopleDossierSnapshot(dossier: PersonDossier, now: number, agentLessonMaxTtlMs: number, maxChars: number): {
    contribution: string;
    validUntil: number | null;
};
