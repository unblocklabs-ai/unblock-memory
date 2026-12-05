export function jsonResult(details) {
    return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
}
