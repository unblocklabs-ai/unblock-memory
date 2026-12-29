import { HOST_PROMPT_HOOK_TIMEOUT_MS, WHISPERER_NAMES } from "./defaults.js";
import { type ExtractionConfig } from "./extraction-config.js";
import { type FleetCommonsConfig } from "./fleet-commons.js";
import { type ResponseAuditConfig } from "./response-config.js";
import { type PeoplePrimerConfig } from "./people-primer-config.js";
import { type PeopleLearningConfig } from "./people-learning-config.js";
import { type InsideOutConfig } from "./inside-out-config.js";
import { type SafetyWhispererConfig } from "./safety-config.js";
import { type MyTurnConfig } from "./my-turn.js";
import type { DecisionModelPluginConfig, ExtractionModelPluginConfig } from "./decision-client.js";
import type { EventsToolsConfig } from "./events-reader.js";
import type { EvidenceReviewConfig } from "./evidence-review.js";
import type { QmdMaintenanceConfig, RetrievalConfig } from "./manager.js";
import type { MemoryWhispererConfig, MemoryWhispererMode } from "./memory-whisperer.js";
import type { PeopleConfig } from "./people-database.js";
import type { QualityAuditConfig } from "./quality-audit.js";
import type { RecallLedgerConfig } from "./recall-ledger.js";
import type { ChatType } from "./session-chat-type.js";
import type { SkillWhispererConfig } from "./skill-whisperer.js";
import type { CorpusConfig, FileCorpusConfig, SkillCorpusConfig } from "./sources.js";
import type { WhispererName, WhispererTriggersConfig } from "./whisperer-prompt.js";
import { type StewardConfig } from "./steward-config.js";
import { type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { type ExpectationsWhispererConfig } from "./expectations-whisperer.js";
/**
 * Composes every package's own config slice. Lower layers import their slice from its owner, never from here; these
 * re-exports keep this module's published surface.
 * @public
 */
export type { ChatType, CorpusConfig, DecisionModelPluginConfig, ExtractionModelPluginConfig, FileCorpusConfig, MemoryWhispererMode, SkillCorpusConfig, WhispererName, WhispererTriggersConfig, };
export { HOST_PROMPT_HOOK_TIMEOUT_MS, WHISPERER_NAMES };
export declare const DEFAULT_CORPORA: readonly FileCorpusConfig[];
export type UnblockMemoryConfig = {
    myTurn: MyTurnConfig;
    extraction: ExtractionConfig;
    /** Off by default: the sanitized fleet-wide Commons feed, projected into QMD as the searchable `"fleet"` corpus. */
    fleetCommons: FleetCommonsConfig;
    corpora: readonly CorpusConfig[];
    eventsTools: EventsToolsConfig;
    retrieval: RetrievalConfig;
    keepEmbeddingModelWarm: boolean;
    /** Opt-in: register `before_agent_finalize` returning `finalize` to bypass OpenClaw's built-in `openclaw.plan-completion-check` nudge. */
    disablePlanCompletionCheck: boolean;
    syntheticInput?: SyntheticInputFilterConfig;
    analysis: {
        executable?: string;
    };
    decisionModel: DecisionModelPluginConfig;
    extractionModel?: ExtractionModelPluginConfig;
    qualityAudit: QualityAuditConfig;
    evidenceReview: EvidenceReviewConfig;
    responseAudit: ResponseAuditConfig;
    insideOut: InsideOutConfig;
    peoplePrimer: PeoplePrimerConfig;
    people: PeopleConfig & {
        learning: PeopleLearningConfig;
    };
    skillWhisperer: SkillWhispererConfig;
    memoryWhisperer: MemoryWhispererConfig;
    safetyWhisperer: SafetyWhispererConfig;
    /** On by default: open commitments, blockers and todos from the `expectations` table (read-only, zero model cost). */
    expectationsWhisperer: ExpectationsWhispererConfig;
    whispererTriggers: WhispererTriggersConfig;
    /** Optional aggregate character cap across all `<unblock_memory>` whisperer sections (`0` = unlimited). */
    whispererMaxInjectedChars: number;
    recallLedger: RecallLedgerConfig;
    /** QMD index purge maintenance (FTS optimize coalescing, VACUUM policy); never weakens what a purge erases. */
    qmdMaintenance: QmdMaintenanceConfig;
    /** Off unless configured: `deep_thought` curator and People shadow adjudication. */
    steward: StewardConfig;
};
export declare const DEFAULT_PEOPLE_CONFIG: UnblockMemoryConfig["people"];
export declare function resolveConfig(value: unknown, host?: "openclaw" | "ooda", importedCorpora?: readonly string[]): UnblockMemoryConfig;
