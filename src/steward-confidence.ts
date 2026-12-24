export const STEWARD_CONFIDENCES = ["high", "medium", "low"] as const;
export type StewardConfidence = typeof STEWARD_CONFIDENCES[number];
export const STEWARD_CONFIDENCE_RANK: Record<StewardConfidence, number> = { low: 0, medium: 1, high: 2 };
