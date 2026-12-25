/** Dependency-free timezone and local-date utilities shared by workers and core plugin wiring. */
export declare function resolveTimezone(configured?: string): string;
/** Calendar arithmetic is local-date arithmetic, never a subtraction of 24 hours. */
export declare function localDateFormatter(timezone: string): (now: number) => string;
