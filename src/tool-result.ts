export function jsonResult<T>(details: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details };
}
