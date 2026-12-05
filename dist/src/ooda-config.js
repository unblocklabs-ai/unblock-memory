import { homedir } from "node:os";
import { statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CORPORA, HOST_PROMPT_HOOK_TIMEOUT_MS, resolveConfig, WHISPERER_NAMES } from "./config.js";
import { nonBlank, record } from "./guards.js";
import { MEMORY_DATABASE } from "./memory-database.js";
import { legacySources } from "./qmd-legacy-import.js";
import { conversationAudienceKey, directAudienceKey } from "./expectations-store.js";
const lanes = ["user", "cron", "heartbeat", "subagent", "api", "cli"];
const chatTypes = ["channel", "group", "direct", "internal"];
const bundledSkills = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../skills" : "../../skills", import.meta.url));
function path(value) { return resolve(value.startsWith("~/") ? join(homedir(), value.slice(2)) : value); }
function parseScope(value) {
    if (value === undefined || value === "all" || value === "audience" || value === "thread")
        return value;
    throw new Error("Invalid Unblock Memory OODA sessionRecall scope");
}
function parseLegacy(value) {
    if (value === undefined)
        return;
    const legacy = record(value);
    const indexPath = nonBlank(legacy?.indexPath), collections = legacy?.collections ?? [];
    if (!indexPath || !Array.isArray(collections) || !collections.every((entry) => typeof entry === "string" && /^[\w.-]+$/u.test(entry)))
        throw new Error("Invalid Unblock Memory OODA legacyImport");
    return { indexPath: path(indexPath), collections: [...new Set(collections)] };
}
function audience(conversation) {
    const { chatType, medium, accountId, nativeChannelId, nativePeerId } = conversation;
    if (chatType === "direct")
        return directAudienceKey(medium, accountId, nativePeerId);
    if (chatType === "channel" || chatType === "group")
        return conversationAudienceKey(chatType, medium, accountId, nativeChannelId);
}
function sameFile(left, right) {
    if (resolve(left) === resolve(right))
        return true;
    const a = statSync(left, { throwIfNoEntry: false }), b = statSync(right, { throwIfNoEntry: false });
    return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}
export function resolveOodaConfig(host, raw = host.pluginConfig) {
    const { stateDir: configuredState, indexFile, syncIntervalMs, wakeDeadlineMs = HOST_PROMPT_HOOK_TIMEOUT_MS, embeddings, lanes: laneConfig, legacyImport: legacy, sessionRecall, ...full } = raw;
    if (typeof wakeDeadlineMs !== "number" || !Number.isSafeInteger(wakeDeadlineMs) || wakeDeadlineMs < 0) {
        throw new Error("Invalid Unblock Memory OODA wakeDeadlineMs");
    }
    const configuredLanes = laneConfig ?? lanes.slice(0, 3);
    if (!Array.isArray(configuredLanes) || !configuredLanes.every((lane) => lanes.some(valid => valid === lane))) {
        throw new Error("Invalid Unblock Memory OODA lanes");
    }
    const legacyImport = parseLegacy(legacy);
    const recall = record(sessionRecall), defaultScope = parseScope(recall?.scope) ?? "all";
    const overrides = new Map(chatTypes.map(type => [type, parseScope(record(recall?.scopeByChatType)?.[type])]));
    const allowed = recall?.chatTypes;
    if (allowed !== undefined && (!Array.isArray(allowed) || !allowed.every(type => chatTypes.some(valid => valid === type)))) {
        throw new Error("Invalid Unblock Memory OODA sessionRecall chatTypes");
    }
    const allowedSet = Array.isArray(allowed) ? new Set(allowed) : undefined;
    const allowedChatTypes = allowedSet?.size === chatTypes.length ? undefined : allowedSet;
    const chatAllowed = (chatType) => !allowedChatTypes || allowedChatTypes.has(chatType);
    const hasOverrides = [...overrides.values()].some(scope => scope !== undefined && scope !== defaultScope);
    const scopeFor = (callerId) => {
        const caller = callerId && hasOverrides ? host.transcripts.getConversation(callerId) : undefined;
        const scope = (caller && overrides.get(caller.chatType)) || defaultScope;
        if (scope === "all" && !allowedChatTypes)
            return;
        const origin = scope === "audience" && callerId ? caller ?? host.transcripts.getConversation(callerId) : undefined;
        const key = origin ? audience(origin) : undefined;
        const sameThread = (id) => callerId !== undefined && id === callerId;
        return {
            conversation: (target) => chatAllowed(target.chatType) &&
                (scope === "all" || sameThread(target.conversationId) || (key !== undefined && key === audience(target))),
            session: (target) => {
                if (!chatAllowed(target.chatType))
                    return false;
                if (scope === "all" || sameThread(target.conversationId))
                    return true;
                if (key === undefined || !target.conversationId)
                    return false;
                const conversation = host.transcripts.getConversation(target.conversationId);
                return !!conversation && key === audience(conversation);
            },
        };
    };
    const stateDir = path(nonBlank(configuredState) ?? join(host.stateDir, "unblock-memory"));
    const configuredIndex = nonBlank(indexFile) ?? "qmd.sqlite";
    const indexPath = configuredIndex.startsWith("~/") || isAbsolute(configuredIndex) ? path(configuredIndex) : resolve(stateDir, configuredIndex);
    const env = { host: "ooda", agentId: host.agentId, workspaceDir: host.workspace,
        stateDir, indexPath, dbPath: join(stateDir, MEMORY_DATABASE), timezone: host.timezone,
        transcriptSource: { kind: "ooda", agentId: host.transcripts.agentId, dbPath: host.transcripts.dbPath,
            moduleUrl: host.transcripts.readerModuleUrl },
    };
    if (env.transcriptSource.agentId !== env.agentId)
        throw new Error("OODA transcript source agent mismatch");
    if (sameFile(indexPath, env.dbPath) || sameFile(indexPath, env.transcriptSource.dbPath) || sameFile(env.dbPath, env.transcriptSource.dbPath)) {
        throw new Error("OODA transcript, QMD index, and memory database paths must be distinct");
    }
    if (legacyImport && sameFile(legacyImport.indexPath, indexPath))
        throw new Error("legacyImport.indexPath must differ from the OODA indexFile");
    const defaults = [...DEFAULT_CORPORA, { name: "knowledge", kind: "files", paths: ["knowledge/**/*.md"] },
        { name: "sessions", kind: "sessions", includeAutomation: true, syncIntervalMinutes: 1 },
        { name: "skills", kind: "skills", paths: ["skills", bundledSkills] }];
    const corpora = full.corpora ?? defaults;
    const importedCorpora = legacySources(legacyImport).map(source => source.corpus);
    const memory = record(full.memoryWhisperer);
    const people = record(full.people);
    const triggers = full.whispererTriggers;
    const config = resolveConfig({
        ...full, corpora,
        memoryWhisperer: full.memoryWhisperer === undefined || memory ? {
            enabled: true,
            ...(memory?.enabled !== false && Array.isArray(corpora) ? { corpora: [...corpora.flatMap(value => {
                        const item = record(value);
                        return item && item.kind !== "skills" && typeof item.name === "string" ? [item.name.trim()] : [];
                    }), ...importedCorpora] } : {}),
            ...memory,
        } : full.memoryWhisperer,
        people: full.people === undefined || people ? { enabled: true, ...people,
            whisperer: people?.whisperer === undefined || record(people.whisperer)
                ? { enabled: people?.enabled !== false, ...record(people?.whisperer) } : people.whisperer,
        } : full.people,
        whispererTriggers: triggers ?? { cron: WHISPERER_NAMES, heartbeat: WHISPERER_NAMES, subagent: [] },
    }, "ooda", importedCorpora);
    const sessionCorpus = config.corpora.find(corpus => corpus.kind === "sessions");
    const intervalMs = typeof syncIntervalMs === "number" && Number.isSafeInteger(syncIntervalMs) && syncIntervalMs >= 0
        ? syncIntervalMs : (sessionCorpus?.syncIntervalMinutes ?? 0) * 60_000;
    return { env, config, lanes: [...new Set(configuredLanes)], intervalMs, wakeDeadlineMs, embeddings: embeddings !== false, legacyImport, scopeFor };
}
