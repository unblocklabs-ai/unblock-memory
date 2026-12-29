import { Type, type Static } from "typebox";
import type { PeopleConfig } from "./people-database.js";
import type { ResponseAuditPluginConfig } from "./response-config.js";
import type { CorpusConfig } from "./sources.js";
export declare const PEOPLE_LEARNING_SCHEMA: Type.TObject<{
    agents: Type.TOptional<Type.TRecord<"^.*$", Type.TObject<{
        enabled: Type.TOptional<Type.TBoolean>;
        nightly: Type.TOptional<Type.TBoolean>;
        weekly: Type.TOptional<Type.TBoolean>;
        nightlySchedule: Type.TOptional<Type.TString>;
        weeklySchedule: Type.TOptional<Type.TString>;
        timezone: Type.TOptional<Type.TString>;
        legacyJobIds: Type.TOptional<Type.TArray<Type.TString>>;
    }>>>;
    enabled: Type.TOptional<Type.TBoolean>;
    nightly: Type.TOptional<Type.TBoolean>;
    weekly: Type.TOptional<Type.TBoolean>;
    nightlySchedule: Type.TOptional<Type.TString>;
    weeklySchedule: Type.TOptional<Type.TString>;
    timezone: Type.TOptional<Type.TString>;
    legacyJobIds: Type.TOptional<Type.TArray<Type.TString>>;
}>;
export type PeopleLearningConfig = Static<typeof PEOPLE_LEARNING_SCHEMA>;
/** The plugin config slice People learning reads; hosts pass their full resolved config. */
export type PeopleLearningPluginConfig = ResponseAuditPluginConfig & {
    corpora: readonly CorpusConfig[];
    people: PeopleConfig & {
        learning: PeopleLearningConfig;
    };
};
export declare const DEFAULT_LEARNING: {
    enabled: boolean;
    nightly: boolean;
    weekly: boolean;
    nightlySchedule: string;
    weeklySchedule: string;
    agents: {};
};
export declare function resolvePeopleLearning(value: unknown, enabled: boolean): PeopleLearningConfig;
export declare function learningForAgent(config: PeopleLearningConfig, agentId: string): {
    enabled: boolean;
    timezone?: string | undefined;
    nightly: boolean;
    weekly: boolean;
    nightlySchedule: string;
    weeklySchedule: string;
    legacyJobIds?: string[] | undefined;
    agents: {};
};
export declare function isLearningEnabled({ people }: Pick<PeopleLearningPluginConfig, "people">, agentId: string, kind?: "nightly" | "weekly"): boolean;
/** Automatic external analysis requires a scheduled response audit and an enabled decision model. */
export declare function isAnalysisApproved(config: ResponseAuditPluginConfig): boolean;
