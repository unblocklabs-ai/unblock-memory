import type { DatabaseSync } from "node:sqlite";
import type { SkillCatalogEntry } from "./manager.js";
import { scoreSkillCatalog } from "./decision-ranking.js";
import { type SkillProposalKind, type SkillProposalUpsertResult, type SkillReplayMetrics, type SkillSource } from "./skill-proposals-store.js";
import { SKILLS_DEFAULTS } from "./steward-defaults.js";
import type { StewardRunner, StewardUsage } from "./steward-runner.js";
import { type SyntheticInputFilterConfig } from "./synthetic-input.js";
import type { WorkStore } from "./work-store.js";
/**
 * Self-writing skills, review-only. One fenced, per-agent pass drafts three proposal kinds into `skill_proposals`
 * (always `pending`); it never writes a live `SKILL.md`:
 *
 * 1. `description_update` — offline description optimizer. Skills with missed activations (opened without a whisper) or poor
 *    precision (whispered, then ignored/hurt) get a candidate description, which must beat the live one on a replay of real
 *    historical prompts through the production `scoreSkillCatalog` before it is even proposed.
 * 2. `pitfall_patch` — grounded `## Pitfalls` additions from `hurt` skill outcomes and their shortfall postmortems.
 * 3. `new_skill` — complete `SKILL.md` drafts mined from procedural, high-signal memory crystals not covered by the catalog.
 */
export declare const SKILLS_WORK_KIND = "steward_skills";
/** @public Owned by `steward-defaults.ts`; kept on this module's published surface. */
export { SKILLS_DEFAULTS };
type ScoreParams = Parameters<typeof scoreSkillCatalog>[0];
/** Production default: `scoreSkillCatalog`. Tests and offline tools inject a seam with the same contract. */
export type SkillCatalogScorer = (params: ScoreParams) => Promise<ReadonlyArray<{
    index: number;
    score: number;
}>>;
export type SkillReplayDecision = {
    apiKey: string;
    endpoint?: string;
    model?: string;
};
export type StewardSkillsPassOptions = {
    agentId: string;
    owner: string;
    workStore: WorkStore;
    runner?: Pick<StewardRunner, "complete">;
    catalog: readonly SkillCatalogEntry[];
    responseCohort?: string;
    modelId?: string;
    syntheticInput?: SyntheticInputFilterConfig;
    /** Replay scorer; defaults to production `scoreSkillCatalog` (which needs `decision.apiKey`). */
    scoreCatalog?: SkillCatalogScorer;
    decision?: SkillReplayDecision;
    intervalMinutes?: number;
    lookbackDays?: number;
    enableDescriptionOptimizer?: boolean;
    enablePitfallPatches?: boolean;
    enableNewSkills?: boolean;
    minSamplesPerSkill?: number;
    minRecallGainPp?: number;
    maxFalseActivationPp?: number;
    maxCriticalRegressions?: number;
    minPositivesEvaluated?: number;
    minNegativesEvaluated?: number;
    maxReplayFailureRate?: number;
    maxDescriptionsPerRun?: number;
    maxPitfallsPerRun?: number;
    maxNewSkillsPerRun?: number;
    maxReplayExamples?: number;
    replayConcurrency?: number;
    replayTimeoutMs?: number;
    replayMinUsefulness?: number;
    minPitfallEvidence?: number;
    maxEvidencePerSkill?: number;
    maxEvidenceChars?: number;
    maxSkillBodyChars?: number;
    maxDescriptionChars?: number;
    allowedCorpora?: readonly string[];
    allowedAudiences?: readonly string[];
    allowedChatTypes?: readonly string[];
    newSkillMinHits?: number;
    newSkillMinBrightness?: number;
    coverageMinOverlap?: number;
    timeoutMs?: number;
    /** Stop model calls after this many consecutive provider-wide failures (`0` = unlimited). */
    maxConsecutiveFailures?: number;
    /** Cooperative wall-clock budget for this pass in minutes (`0` = unlimited). */
    maxPassMinutes?: number;
    /**
     * Configured skills sources (root + glob): catalog skills outside them are skipped before any model spend, with the
     * same admission check `skill-apply` enforces. Absent = every catalog skill is considered.
     */
    allowedSkillSources?: readonly SkillSource[];
    /** Operator run: start before the schedule (never steals a live lease). */
    ignoreDueAt?: boolean;
    signal?: AbortSignal;
    leaseMs?: number;
    heartbeatMs?: number;
    now?: () => number;
};
type SkillProposalRejection = {
    kind: SkillProposalKind;
    skillName: string;
    reason: string;
    replayMetrics?: SkillReplayMetrics;
};
type Outcome = {
    status: "ok" | "aborted" | "already_running" | "not_due";
} | {
    status: "failed";
    reason: string;
};
export type StewardSkillsPassResult = Outcome & {
    /** Newly inserted `pending` proposals per kind. */
    descriptionUpdates: number;
    pitfallPatches: number;
    newSkills: number;
    /** Steward model calls actually made (the unit the per-phase caps count). */
    modelCalls: number;
    /** Replay judgments made (baseline + candidate). */
    replayJudgments: number;
    proposals: Array<{
        id: string;
        kind: SkillProposalKind;
        skillName: string;
        action: SkillProposalUpsertResult["action"];
    }>;
    rejected: SkillProposalRejection[];
    /** Isolated failures (`<kind>:<skill>:<code>`) that did not stop the pass. */
    errors: string[];
    /** Number of qualified proposals automatically applied in background during this pass. */
    autoApplied?: number;
    /** Number of stale pending proposals automatically superseded because their target file changed. */
    autoSuperseded?: number;
    nextDueAt?: number;
    usage?: StewardUsage;
};
/** What a replayed prompt is: the exact request the skill router saw, or the run's recall query standing in for it. */
type ReplayBasis = "routed_request" | "query_proxy";
export type ReplayExample = {
    prompt: string;
    label: "positive" | "negative";
    source: string;
    basis?: ReplayBasis;
};
export type ReplayGates = {
    minRecallGainPp: number;
    maxFalseActivationPp: number;
    maxCriticalRegressions: number;
    /** Indeterminate (never a pass) below these successfully evaluated counts, or above this scorer failure share. */
    minPositivesEvaluated: number;
    minNegativesEvaluated: number;
    minSamplesEvaluated: number;
    maxReplayFailureRate: number;
};
export type ReplayOutcome = {
    metrics: SkillReplayMetrics;
    judgments: number;
    failures: number;
};
/**
 * Replay real examples through the production scorer for BOTH descriptions. Each judgment is one isolated single-candidate
 * call (the production scorer judges every skill independently), so a candidate is measured exactly as it would be routed.
 * `concurrency` bounds the individual `scoreCatalog` calls in flight (baseline and candidate count separately), so `1`
 * means strictly one judgment at a time. An example whose baseline or candidate judgment fails is dropped from both sides
 * (and counted in `examplesFailed`).
 */
export declare function replaySkillDescription(params: {
    skillName: string;
    baselineDescription: string;
    candidateDescription: string;
    examples: readonly ReplayExample[];
    scoreCatalog: SkillCatalogScorer;
    decision: SkillReplayDecision;
    timeoutMs: number;
    minUsefulness: number;
    concurrency?: number;
    signal?: AbortSignal;
    scores?: (boolean | null)[];
    shouldStop?: () => boolean;
    onJudgment?: (ok: boolean) => void;
    onUsage?: ScoreParams["onUsage"];
}): Promise<ReplayOutcome>;
/**
 * `undefined` when every gate passes; otherwise the first failing gate. Too few successfully evaluated positives,
 * negatives or samples, or too many failed judgments, is `indeterminate:*`: a gate can never pass vacuously.
 */
export declare function replayGateFailure(metrics: SkillReplayMetrics, gates: ReplayGates): string | undefined;
export declare function runStewardSkillsPass(options: StewardSkillsPassOptions): Promise<StewardSkillsPassResult>;
export type AutoApplySkillProposalsOptions = Pick<StewardSkillsPassOptions, "responseCohort" | "lookbackDays" | "allowedChatTypes" | "syntheticInput"> & {
    db: DatabaseSync;
    agentId: string;
    allowedSources: readonly SkillSource[];
    targetDirForNewSkills?: string;
    kinds: readonly SkillProposalKind[];
    /** Maximum proposals applied per pass (`0` = unlimited). */
    maxPerRun: number;
    gates: ReplayGates;
    minPitfallEvidence: number;
    lockWaitMs?: number;
    lockStaleMs?: number;
    nowMs?: number;
    signal: AbortSignal;
};
export type AutoApplySkillProposalsResult = {
    applied: Array<{
        id: string;
        kind: SkillProposalKind;
        skillName: string;
        targetPath: string;
    }>;
    superseded: string[];
    errors: string[];
};
/**
 * Autonomous background consumer for `skill_proposals`: approves and applies qualified `pending` proposals (plus
 * resumes any previously auto-approved rows left stranded by an earlier crash) using the same confined, locked,
 * atomic apply path as `skill-apply` (capturing a `base_content` rollback snapshot). Stale or permanently invalid
 * drafts are automatically superseded; transient lock/abort/SQLite-busy errors revert the temporary approval.
 */
export declare function autoApplySkillProposals(options: AutoApplySkillProposalsOptions): Promise<AutoApplySkillProposalsResult>;
