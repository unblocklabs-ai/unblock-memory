import { DEFAULTS } from "./defaults.js";
import { WORKSPACE_AUDIENCE } from "./expectations-store.js";
// Per-job defaults shared by `steward-config.ts` and the jobs themselves. They live in the kernel so resolving Steward
// config never loads a job; each job module re-exports its own.
/** Memory Crystals pass (`steward-crystals.ts`). */
export const CRYSTALS_DEFAULTS = {
    intervalMinutes: 360,
    reclusterMinIntervalMinutes: 720,
    autoRecluster: true,
    minClusterSize: 3,
    minDistinctSources: 2,
    minClusterWorthiness: 0.65,
    maxClustersPerRun: 0,
    maxMembersPerCluster: 12,
    /** Cluster members fetched per analysis read (`0` = the whole cluster in one read); independent of `maxMembersPerCluster`. */
    readPageSize: 50,
    stmStaleAfterMinutes: 20_160,
    autoPromoteLtm: false,
    ltmPromoteMinHelped: 0,
    ltmPromoteMinHits: 5,
    allowedCorpora: ["memory", "knowledge"],
    timeoutMs: 0,
    prioritizeEmotionalSalience: true,
};
/** Autonomous maintenance pass (`steward-maintenance.ts`). */
export const MAINTENANCE_DEFAULTS = {
    intervalMinutes: 360,
    /** Maximum pending maintenance tasks processed per pass (`0` = unlimited). */
    maxTasksPerRun: 0,
    /** Deterministic failures on unchanged model input before deferral (`0` = unlimited). */
    maxTaskAttempts: 3,
    /** Maximum document characters sent to the model per task (`0` = unlimited). */
    maxContextChars: 8000,
    /** Per model call timeout in ms (`0` = unlimited). */
    timeoutMs: 0,
    /** Run incremental `quality_audit` pages before draining `maintenance_tasks` when `qualityAudit.enabled` + decision key exist. */
    autoAuditQuality: true,
    /** Maximum `quality_audit` pages scanned per pass (`0` = until cursor exhausted). */
    auditMaxPagesPerRun: 5,
};
/** Self-writing skills pass (`steward-skills.ts`). */
export const SKILLS_DEFAULTS = {
    intervalMinutes: 1440,
    /** History window for routing, opens, outcomes and postmortems (`0` = unlimited). */
    lookbackDays: 30,
    enableDescriptionOptimizer: true,
    enablePitfallPatches: true,
    enableNewSkills: true,
    /** Minimum labelled samples (positives + whispered-and-unused) before a skill is considered. */
    minSamplesPerSkill: 5,
    minRecallGainPp: 3,
    maxFalseActivationPp: 1,
    maxCriticalRegressions: 0,
    /**
     * Successfully replayed positives / negatives a candidate needs before the recall / false-activation gates can pass;
     * fewer makes the replay indeterminate instead of vacuously passing (`0` = no minimum).
     */
    minPositivesEvaluated: 1,
    minNegativesEvaluated: 1,
    /** Share (`0..1`) of replay examples whose scorer judgment may fail before the replay is indeterminate (`1` = any). */
    maxReplayFailureRate: 0.25,
    /** Model calls per phase per pass (`0` = unlimited). */
    maxDescriptionsPerRun: 3,
    maxPitfallsPerRun: 3,
    maxNewSkillsPerRun: 2,
    /** Positive + negative prompts replayed per candidate (`0` = unlimited). */
    maxReplayExamples: 40,
    /** Concurrent replay judgments, each one `scoreCatalog` call (`0` = all at once). */
    replayConcurrency: 4,
    /** Per replay judgment (`0` = the decision model's unbounded default). */
    replayTimeoutMs: 0,
    /** Replay activation threshold (`undefined` = production `skillWhisperer.minDecisionUsefulness`). */
    replayMinUsefulness: DEFAULTS.skillWhisperer.minDecisionUsefulness,
    /** Distinct audited shortfall incidents a skill needs before a pitfall patch is drafted. */
    minPitfallEvidence: 2,
    /** Evidence items sent per skill (`0` = unlimited). */
    maxEvidencePerSkill: 12,
    /** Characters per evidence item / example prompt (`0` = unlimited). */
    maxEvidenceChars: 1200,
    /** Characters of the live SKILL.md body sent to the model (`0` = unlimited). */
    maxSkillBodyChars: 8000,
    /** Characters of a proposed description (`0` = unlimited). */
    maxDescriptionChars: 0,
    /** Crystal corpora allowed into new-skill mining; opt `sessions`/`extracted` in explicitly. */
    allowedCorpora: ["memory", "knowledge"],
    /** Crystal audiences allowed into new-skill mining (`"*"` = any audience). */
    allowedAudiences: [WORKSPACE_AUDIENCE],
    /** Chat types whose historical prompts may be replayed / quoted (`"unknown"` covers rows without one). */
    allowedChatTypes: ["workspace", "channel"],
    /** An STM crystal qualifies with at least this many hits, or this brightness; LTM crystals always qualify. */
    newSkillMinHits: 3,
    newSkillMinBrightness: 0.75,
    /** Token overlap coefficient at which a catalog skill already covers a crystal's theme. */
    coverageMinOverlap: 0.5,
    /** Per model call (`0` = unlimited; the pass signal still aborts). */
    timeoutMs: 0,
    /** Automatically approve and apply qualified pending proposals after drafting (zero human review; rollback snapshot saved). */
    autoApplyEnabled: true,
    /** Proposal kinds eligible for autonomous background auto-apply. */
    autoApplyKinds: ["description_update", "pitfall_patch", "new_skill"],
    /** Maximum proposals auto-applied per pass (`0` = unlimited). */
    autoApplyMaxPerRun: 0,
};
