export declare const STEWARD_CONFIDENCES: readonly ["high", "medium", "low"];
export type StewardConfidence = typeof STEWARD_CONFIDENCES[number];
export declare const STEWARD_CONFIDENCE_RANK: Record<StewardConfidence, number>;
