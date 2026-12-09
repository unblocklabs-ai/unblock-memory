import { Type, type Static } from "typebox";
import type { UnblockMemoryConfig } from "./config.js";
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
export declare function isLearningEnabled({ people }: Pick<UnblockMemoryConfig, "people">, agentId: string, kind?: "nightly" | "weekly"): boolean;
/** Automatic external analysis requires a scheduled response audit and an enabled decision model. */
export declare function isAnalysisApproved(config: Pick<UnblockMemoryConfig, "responseAudit" | "decisionModel">): boolean;
