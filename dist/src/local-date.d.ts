/** Calendar arithmetic is local-date arithmetic, never a subtraction of 24 hours. */
export declare function localDateFormatter(timezone: string): (now: number) => string;
