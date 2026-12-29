import type { SkillProposalKind } from "./skill-proposals-store.js";
/** Memory Crystals pass (`steward-crystals.ts`). */
export declare const CRYSTALS_DEFAULTS: {
    readonly intervalMinutes: 360;
    readonly reclusterMinIntervalMinutes: 720;
    readonly autoRecluster: true;
    readonly minClusterSize: 3;
    readonly minDistinctSources: 2;
    readonly minClusterWorthiness: 0.65;
    readonly maxClustersPerRun: 0;
    readonly maxMembersPerCluster: 12;
    /** Cluster members fetched per analysis read (`0` = the whole cluster in one read); independent of `maxMembersPerCluster`. */
    readonly readPageSize: 50;
    readonly stmStaleAfterMinutes: 20160;
    readonly autoPromoteLtm: false;
    readonly ltmPromoteMinHelped: 0;
    readonly ltmPromoteMinHits: 5;
    readonly allowedCorpora: readonly ["memory", "knowledge"];
    readonly timeoutMs: 0;
    readonly prioritizeEmotionalSalience: true;
};
/** Autonomous maintenance pass (`steward-maintenance.ts`). */
export declare const MAINTENANCE_DEFAULTS: {
    readonly intervalMinutes: 360;
    /** Maximum pending maintenance tasks processed per pass (`0` = unlimited). */
    readonly maxTasksPerRun: 0;
    /** Deterministic failures on unchanged model input before deferral (`0` = unlimited). */
    readonly maxTaskAttempts: 3;
    /** Maximum document characters sent to the model per task (`0` = unlimited). */
    readonly maxContextChars: 8000;
    /** Per model call timeout in ms (`0` = unlimited). */
    readonly timeoutMs: 0;
    /** Run incremental `quality_audit` pages before draining `maintenance_tasks` when `qualityAudit.enabled` + decision key exist. */
    readonly autoAuditQuality: true;
    /** Maximum `quality_audit` pages scanned per pass (`0` = until cursor exhausted). */
    readonly auditMaxPagesPerRun: 5;
};
/** Self-writing skills pass (`steward-skills.ts`). */
export declare const SKILLS_DEFAULTS: {
    readonly intervalMinutes: 1440;
    /** History window for routing, opens, outcomes and postmortems (`0` = unlimited). */
    readonly lookbackDays: 30;
    readonly enableDescriptionOptimizer: true;
    readonly enablePitfallPatches: true;
    readonly enableNewSkills: true;
    /** Minimum labelled samples (positives + whispered-and-unused) before a skill is considered. */
    readonly minSamplesPerSkill: 5;
    readonly minRecallGainPp: 3;
    readonly maxFalseActivationPp: 1;
    readonly maxCriticalRegressions: 0;
    /**
     * Successfully replayed positives / negatives a candidate needs before the recall / false-activation gates can pass;
     * fewer makes the replay indeterminate instead of vacuously passing (`0` = no minimum).
     */
    readonly minPositivesEvaluated: 1;
    readonly minNegativesEvaluated: 1;
    /** Share (`0..1`) of replay examples whose scorer judgment may fail before the replay is indeterminate (`1` = any). */
    readonly maxReplayFailureRate: 0.25;
    /** Model calls per phase per pass (`0` = unlimited). */
    readonly maxDescriptionsPerRun: 3;
    readonly maxPitfallsPerRun: 3;
    readonly maxNewSkillsPerRun: 2;
    /** Positive + negative prompts replayed per candidate (`0` = unlimited). */
    readonly maxReplayExamples: 40;
    /** Concurrent replay judgments, each one `scoreCatalog` call (`0` = all at once). */
    readonly replayConcurrency: 4;
    /** Per replay judgment (`0` = the decision model's unbounded default). */
    readonly replayTimeoutMs: 0;
    /** Replay activation threshold (`undefined` = production `skillWhisperer.minDecisionUsefulness`). */
    readonly replayMinUsefulness: number;
    /** Distinct audited shortfall incidents a skill needs before a pitfall patch is drafted. */
    readonly minPitfallEvidence: 2;
    /** Evidence items sent per skill (`0` = unlimited). */
    readonly maxEvidencePerSkill: 12;
    /** Characters per evidence item / example prompt (`0` = unlimited). */
    readonly maxEvidenceChars: 1200;
    /** Characters of the live SKILL.md body sent to the model (`0` = unlimited). */
    readonly maxSkillBodyChars: 8000;
    /** Characters of a proposed description (`0` = unlimited). */
    readonly maxDescriptionChars: 0;
    /** Crystal corpora allowed into new-skill mining; opt `sessions`/`extracted` in explicitly. */
    readonly allowedCorpora: readonly ["memory", "knowledge"];
    /** Crystal audiences allowed into new-skill mining (`"*"` = any audience). */
    readonly allowedAudiences: readonly ["workspace"];
    /** Chat types whose historical prompts may be replayed / quoted (`"unknown"` covers rows without one). */
    readonly allowedChatTypes: readonly ["workspace", "channel"];
    /** An STM crystal qualifies with at least this many hits, or this brightness; LTM crystals always qualify. */
    readonly newSkillMinHits: 3;
    readonly newSkillMinBrightness: 0.75;
    /** Token overlap coefficient at which a catalog skill already covers a crystal's theme. */
    readonly coverageMinOverlap: 0.5;
    /** Per model call (`0` = unlimited; the pass signal still aborts). */
    readonly timeoutMs: 0;
    /** Automatically approve and apply qualified pending proposals after drafting (zero human review; rollback snapshot saved). */
    readonly autoApplyEnabled: true;
    /** Proposal kinds eligible for autonomous background auto-apply. */
    readonly autoApplyKinds: readonly SkillProposalKind[];
    /** Maximum proposals auto-applied per pass (`0` = unlimited). */
    readonly autoApplyMaxPerRun: 0;
};
