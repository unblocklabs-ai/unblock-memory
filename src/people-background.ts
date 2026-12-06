import { DEFAULTS } from "./defaults.js";
import type { PersonDossier } from "./people-database.js";

/** Keep identity brief; interaction preferences are stored separately with evidence. */
export const PEOPLE_BACKGROUND_MAX_WORDS = DEFAULTS.people.backgroundMaxWords;

export const INTERACTION_DOSSIER_CATEGORIES = ["preferences", "workingStyle"] as const;

export const AGENT_LESSON_MAX_TTL_MS = 30 * 86400_000;

export function isInteractionCategory(
  category: string,
): category is (typeof INTERACTION_DOSSIER_CATEGORIES)[number] {
  return (INTERACTION_DOSSIER_CATEGORIES as readonly string[]).includes(category);
}

export function isRenderableInteractionClaim(
  claim: { scope?: string; reviewedAt?: string; expiresAt?: string; epistemicType: string },
  now = Date.now(),
  agentLessonMaxTtlMs = AGENT_LESSON_MAX_TTL_MS,
): boolean {
  if (!claim.scope || !claim.reviewedAt) return false;
  const reviewedAtMs = Date.parse(claim.reviewedAt);
  if (!Number.isFinite(reviewedAtMs) || reviewedAtMs > now) return false;
  const expiresAtMs = claim.expiresAt ? Date.parse(claim.expiresAt) : undefined;
  if (expiresAtMs !== undefined && (!Number.isFinite(expiresAtMs) || expiresAtMs <= now)) {
    return false;
  }
  if (claim.epistemicType === "observed" || claim.epistemicType === "reported") return true;
  if (claim.epistemicType !== "agent_assessment") return false;
  return expiresAtMs !== undefined && (!agentLessonMaxTtlMs || expiresAtMs - reviewedAtMs <= agentLessonMaxTtlMs);
}

export function backgroundWordCount(text: string): number {
  return text.trim().split(/\s+/u).filter(Boolean).length;
}

export const PEOPLE_PREFERENCES_HEADER = "\n\nInteraction preferences and lessons:\n";

export function renderPeopleDossier(dossier: PersonDossier, now = Date.now(),
  agentLessonMaxTtlMs = AGENT_LESSON_MAX_TTL_MS, maxChars = 0): string {
  return renderPeopleDossierSnapshot(dossier, now, agentLessonMaxTtlMs, maxChars).contribution;
}

/** The first expiry among claims actually rendered, not those skipped by the payload budget. */
export function renderPeopleDossierSnapshot(dossier: PersonDossier, now: number,
  agentLessonMaxTtlMs: number, maxChars: number): { contribution: string; validUntil: number | null } {
  const limit = maxChars || Infinity;
  let rendered = dossier.blurb.trim().slice(0, limit);
  let separator = PEOPLE_PREFERENCES_HEADER;
  let validUntil = Infinity;
  for (const section of dossier.sections) {
    if (!isInteractionCategory(section.category)) continue;
    for (const claim of section.claims) {
      if (!isRenderableInteractionClaim(claim, now, agentLessonMaxTtlMs)) continue;
      const unit = `- ${claim.epistemicType === "agent_assessment" ? "Provisional agent lesson: " : ""}${claim.statement} [Scope: ${claim.scope}]`;
      if (rendered.length + separator.length + unit.length > limit) continue;
      rendered += separator + unit;
      separator = "\n";
      if (claim.expiresAt) validUntil = Math.min(validUntil, Date.parse(claim.expiresAt));
    }
  }
  return { contribution: rendered, validUntil: Number.isFinite(validUntil) ? validUntil : null };
}
