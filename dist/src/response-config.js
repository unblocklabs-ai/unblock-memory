import { DEFAULTS } from "./defaults.js";
export function resolveResponseAudit(value, corpora) {
    const defaults = { enabled: false, sentimentEnabled: true, senderIds: [], chatTypes: ["direct"],
        historyMessages: DEFAULTS.responseAudit.defaultHistoryMessages, lookbackDays: DEFAULTS.responseAudit.defaultLookbackDays,
        maxEpisodes: DEFAULTS.responseAudit.defaultMaxEpisodes, maxSessionsPerPass: DEFAULTS.responseAudit.maxSessionsPerPass,
        intervalMinutes: DEFAULTS.responseAudit.defaultIntervalMinutes, memoryCorpora: [] };
    if (value === undefined)
        return defaults;
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("responseAudit must be an object");
    const v = value;
    for (const key of Object.keys(v))
        if (!Object.hasOwn(defaults, key))
            throw new Error(`unknown responseAudit property: ${key}`);
    const enabled = v.enabled ?? false;
    if (typeof enabled !== "boolean")
        throw new Error("responseAudit.enabled must be boolean");
    const sentimentEnabled = v.sentimentEnabled === undefined ? true : v.sentimentEnabled;
    if (typeof sentimentEnabled !== "boolean")
        throw new Error("responseAudit.sentimentEnabled must be boolean");
    const strings = (key) => {
        const raw = v[key] ?? defaults[key];
        if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string" && !!x.trim())) {
            throw new Error(`responseAudit.${key} must be a non-blank string array`);
        }
        return [...new Set(raw.map(x => x.trim()))];
    };
    const rawSenderIds = strings("senderIds"), chatTypes = strings("chatTypes"), memoryCorpora = strings("memoryCorpora");
    const senderIds = rawSenderIds.includes("*") ? ["*"] : rawSenderIds;
    if (!chatTypes.length || !chatTypes.every((x) => ["direct", "group", "channel"].includes(x))) {
        throw new Error("responseAudit.chatTypes must specify direct, group or channel");
    }
    if (enabled && !senderIds.length)
        throw new Error("responseAudit requires explicit approved human senderIds");
    if (memoryCorpora.some(name => !corpora.some(c => c.name === name && c.kind === "files"))) {
        throw new Error("responseAudit.memoryCorpora must name configured file corpora");
    }
    const integer = (key) => {
        const n = v[key] ?? defaults[key];
        if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
            throw new Error(`invalid responseAudit.${key}`);
        return n;
    };
    return { enabled, sentimentEnabled, senderIds, chatTypes, memoryCorpora, historyMessages: integer("historyMessages"),
        lookbackDays: integer("lookbackDays"), maxEpisodes: integer("maxEpisodes"), maxSessionsPerPass: integer("maxSessionsPerPass"),
        intervalMinutes: integer("intervalMinutes") };
}
export function responseLookbackStart(lookbackDays, now) {
    return lookbackDays === 0 ? Number.MIN_SAFE_INTEGER : now - lookbackDays * 86_400_000;
}
