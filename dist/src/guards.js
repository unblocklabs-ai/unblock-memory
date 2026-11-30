/** Narrowing for untrusted JSON-shaped input such as transcripts and API responses. */
export function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** A plain object, or undefined for null, arrays and primitives. */
export function record(value) {
    return isRecord(value) ? value : undefined;
}
/** A trimmed non-empty string, or undefined. */
export function nonBlank(value) {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
/**
 * A flat copy with no reference to a parent string. V8 `slice`/`substring`/regex results can be SlicedStrings that pin
 * their (possibly multi-MiB) parent alive; call this on any short text retained past the decode that produced it.
 */
export function detachString(value) {
    return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}
