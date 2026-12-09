/** Narrowing for untrusted JSON-shaped input such as transcripts and API responses. */
export declare function isRecord(value: unknown): value is Record<string, unknown>;
/** A plain object, or undefined for null, arrays and primitives. */
export declare function record(value: unknown): Record<string, unknown> | undefined;
/** A trimmed non-empty string, or undefined. */
export declare function nonBlank(value: unknown): string | undefined;
/**
 * A flat copy with no reference to a parent string. V8 `slice`/`substring`/regex results can be SlicedStrings that pin
 * their (possibly multi-MiB) parent alive; call this on any short text retained past the decode that produced it.
 */
export declare function detachString(value: string): string;
/** Whether `url` uses HTTPS, or plain HTTP to a loopback host (`localhost`, `[::1]`, `127.0.0.0/8`). */
export declare function isHttpsOrLoopbackUrl(url: URL): boolean;
