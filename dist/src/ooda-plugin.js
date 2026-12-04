import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createStore } from "@unblocklabs/qmd";
import { resolveDecisionCredential, DEFAULT_DECISION_MODEL } from "./decision-client.js";
import { nonBlank, record } from "./guards.js";
import { WORKSPACE_AUDIENCE } from "./expectations-store.js";
import { findMatchingCrystalsReadOnly } from "./memory-crystals.js";
import { HOT_PATH_BUSY_TIMEOUT_MS, MEMORY_DATABASE } from "./memory-database.js";
import { renderPeopleDossier } from "./people-background.js";
import { PeopleStore, peopleStoreOptions } from "./people-database.js";
import { OodaSqliteTranscriptAdapter, projectOodaSession } from "./ooda-transcript-adapter.js";
const adjacentManifest = new URL("../ooda.plugin.json", import.meta.url);
const manifest = JSON.parse(readFileSync(existsSync(adjacentManifest) ? adjacentManifest : new URL("../../ooda.plugin.json", import.meta.url), "utf8"));
const WORKSPACE = "workspace";
const SESSIONS = "ooda-sessions";
const COLLECTIONS = [WORKSPACE, SESSIONS];
const DEFAULT_LANES = ["user", "cron", "heartbeat", "subagent"];
const ALL_LANES = new Set([...DEFAULT_LANES, "api", "cli"]);
const WAKE_DEADLINE_MS = 2_500;
const string = { type: "string", minLength: 1 };
const count = { type: "integer", minimum: 1 };
function integer(value, fallback, min, max) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}
function xml(text) {
    return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function uri(collection, path) { return `qmd://${collection}/${path}`; }
function tool(name, label, description, properties, required, handler) {
    return {
        name, label, description, parameters: { type: "object", properties, required, additionalProperties: false },
        async execute(params, ctx) {
            try {
                ctx.signal?.throwIfAborted();
                const details = await handler(params, ctx);
                return { content: [{ type: "text", text: JSON.stringify(details) }], details };
            }
            catch (error) {
                return { content: [{ type: "text", text: error instanceof Error ? error.message : "Memory operation failed" }], isError: true };
            }
        },
    };
}
function register(api) {
    const { host } = api;
    const config = host.pluginConfig;
    const requestedLanes = config.lanes;
    if (requestedLanes !== undefined && (!Array.isArray(requestedLanes) ||
        !requestedLanes.every(lane => typeof lane === "string" && ALL_LANES.has(lane)))) {
        throw new Error("Invalid Unblock Memory OODA lanes");
    }
    const lanes = [...new Set((requestedLanes ?? DEFAULT_LANES))];
    const decision = record(config.decisionModel);
    const decisionConfig = { enabled: decision?.enabled !== false, endpoint: nonBlank(decision?.endpoint),
        apiKey: nonBlank(decision?.apiKey), apiKeyFile: nonBlank(decision?.apiKeyFile) };
    const embeddings = config.embeddings !== false;
    const peopleEnabled = record(config.people)?.enabled === true;
    const includeLegacyCollections = config.includeLegacyCollections !== false;
    const configuredStateDir = nonBlank(config.stateDir);
    const stateDir = configuredStateDir ?? join(host.stateDir, "unblock-memory");
    const configuredIndexFile = nonBlank(config.indexFile);
    const indexPath = join(stateDir, configuredIndexFile ?? (existsSync(join(stateDir, "index.sqlite")) ? "index.sqlite" : "qmd.sqlite"));
    const memoryPath = join(stateDir, MEMORY_DATABASE);
    let legacyCollections = [];
    let store;
    let adapter;
    let people;
    let lifecycle;
    let opening;
    let stopping;
    let unsubscribeCommitted;
    let timer;
    let scheduled;
    let syncJob;
    let rerun = false;
    let embeddingJob;
    let embeddingStatus = embeddings ? "pending" : "disabled";
    let lastSync;
    let catalog = new Map();
    const active = new Set();
    function checkAgent(ctx) {
        if (ctx.agentId !== host.agentId)
            throw new Error("Memory agent mismatch");
        ctx.signal?.throwIfAborted();
    }
    function use(ctx, fn) {
        checkAgent(ctx);
        if (!store || !lifecycle || lifecycle.signal.aborted)
            throw new Error("Memory service is not running");
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, lifecycle.signal]) : lifecycle.signal;
        const operation = fn(store, signal);
        active.add(operation);
        return operation.finally(() => { active.delete(operation); });
    }
    function embed(index) {
        if (!embeddings || embeddingJob || lifecycle?.signal.aborted)
            return;
        embeddingStatus = "running";
        embeddingJob = index.embed().then(result => {
            embeddingStatus = result.errors ? "unavailable" : "ready";
        }).catch(() => {
            embeddingStatus = "unavailable";
            host.logger.warn("Unblock Memory embeddings unavailable; lexical search remains available");
        }).finally(() => { embeddingJob = undefined; });
    }
    function sync() {
        if (syncJob)
            return syncJob;
        const index = store, source = adapter, signal = lifecycle?.signal;
        if (!index || !source || !signal || signal.aborted)
            return Promise.reject(new Error("Memory service is not running"));
        syncJob = (async () => {
            const workspace = await index.update({ collections: [WORKSPACE] });
            signal.throwIfAborted();
            const next = new Map();
            const sessions = source.listSessions();
            const documents = function* () {
                for (const { sessionId } of sessions) {
                    const branch = source.readActiveBranch(sessionId);
                    if (!branch)
                        continue;
                    const { session, entries } = branch;
                    const group = next.get(session.conversationId) ?? [];
                    const refs = [];
                    for (const { content, title, ...doc } of projectOodaSession(session, entries)) {
                        refs.push(doc);
                        yield { content, title, ...doc };
                    }
                    group.push({ session, docs: refs });
                    next.set(session.conversationId, group);
                }
            };
            const projected = await index.syncProjectedCollection(SESSIONS, documents(), { signal });
            catalog = next;
            if (workspace.needsEmbedding || projected.upserted || embeddingStatus !== "ready")
                embed(index);
            return lastSync = { status: "ok", completedAt: new Date().toISOString(), sessions: sessions.length, workspace, projected };
        })().catch(error => {
            lastSync = { status: "unavailable", completedAt: new Date().toISOString() };
            throw error;
        }).finally(() => {
            syncJob = undefined;
            if (rerun) {
                rerun = false;
                scheduleSync();
            }
        });
        return syncJob;
    }
    function scheduleSync() {
        if (!lifecycle || lifecycle.signal.aborted)
            return;
        if (syncJob) {
            rerun = true;
            return;
        }
        if (scheduled)
            return;
        scheduled = setTimeout(() => {
            scheduled = undefined;
            void sync().catch(() => host.logger.warn("Unblock Memory sync unavailable"));
        }, 50);
        scheduled.unref();
    }
    function observePerson(principal) {
        if (!people || principal.isBot || principal.medium !== "slack" || !principal.accountId || !principal.userId ||
            (principal.chatType !== "direct" && principal.chatType !== "channel"))
            return;
        try {
            people.observeIdentity({ provider: principal.medium, accountScope: principal.accountId, externalId: principal.userId,
                displayName: principal.userName });
        }
        catch {
            host.logger.warn("Unblock Memory could not observe PeopleSQL identity");
        }
    }
    function start() {
        if (stopping)
            return stopping.then(start);
        if (opening || lifecycle)
            return opening ?? Promise.resolve();
        const controller = lifecycle = new AbortController();
        opening = (async () => {
            await mkdir(stateDir, { recursive: true, mode: 0o700 });
            const preservedCollections = {};
            legacyCollections = [];
            if (includeLegacyCollections && existsSync(indexPath)) {
                let probe;
                try {
                    probe = new DatabaseSync(indexPath, { readOnly: true });
                    const rows = probe.prepare("SELECT name, path, pattern, projected FROM store_collections").all();
                    for (const row of rows) {
                        const name = typeof row.name === "string" ? row.name : "";
                        if (!name || name === WORKSPACE || name === SESSIONS)
                            continue;
                        legacyCollections.push(name);
                        const isProjected = Number(row.projected) === 1;
                        preservedCollections[name] = isProjected
                            ? { projected: true, ...(typeof row.pattern === "string" && row.pattern ? { pattern: row.pattern } : {}) }
                            : {
                                path: typeof row.path === "string" ? row.path : "",
                                ...(typeof row.pattern === "string" && row.pattern ? { pattern: row.pattern } : {}),
                            };
                    }
                }
                catch {
                    legacyCollections = [];
                }
                finally {
                    probe?.close();
                }
            }
            store = await createStore({
                dbPath: indexPath,
                config: { collections: {
                        ...preservedCollections,
                        [WORKSPACE]: { path: host.workspace, pattern: "MEMORY.md,memory/**/*.md,knowledge/**/*.md" },
                        [SESSIONS]: { projected: true },
                    } },
            });
            controller.signal.throwIfAborted();
            store.internal.db.exec("PRAGMA secure_delete = ON");
            adapter = new OodaSqliteTranscriptAdapter(host.transcripts);
            if (peopleEnabled)
                people = new PeopleStore(memoryPath, { ...peopleStoreOptions(), busyTimeoutMs: HOT_PATH_BUSY_TIMEOUT_MS });
            unsubscribeCommitted = host.transcripts.onCommitted(ev => {
                if (ev.kind === "user" || ev.kind === "assistant" || ev.kind === "compaction")
                    scheduleSync();
                if (ev.kind === "user" && ev.principal)
                    observePerson(ev.principal);
            });
            timer = setInterval(scheduleSync, integer(config.syncIntervalMs, 60_000, 1_000, 2_147_483_647));
            timer.unref();
            await sync().catch(() => host.logger.warn("Unblock Memory initial sync unavailable"));
        })().finally(() => { opening = undefined; });
        return opening.catch(async (error) => {
            if (!controller.signal.aborted)
                await stop();
            throw error;
        });
    }
    function stop() {
        if (stopping)
            return stopping;
        if (!lifecycle)
            return Promise.resolve();
        lifecycle.abort();
        clearInterval(timer);
        clearTimeout(scheduled);
        timer = scheduled = undefined;
        unsubscribeCommitted?.();
        unsubscribeCommitted = undefined;
        stopping = (async () => {
            await Promise.allSettled([opening, syncJob, embeddingJob, ...active]);
            const index = store, reader = adapter, personStore = people;
            adapter = people = store = undefined;
            catalog.clear();
            try {
                reader?.close();
            }
            finally {
                try {
                    personStore?.close();
                }
                finally {
                    await index?.close();
                }
            }
        })().finally(() => { lifecycle = undefined; stopping = undefined; });
        return stopping;
    }
    // Build permissions from the canonical branch, not QMD metadata. A rewrite changes the indexed path
    // even if a replacement reuses the same (session_id, seq), so it cannot authorize stale bytes for scoring.
    function liveDocuments(ctx) {
        const docs = new Map();
        for (const { session, docs: projected } of catalog.get(ctx.conversationId) ?? []) {
            try {
                if (adapter?.isCurrent(session))
                    for (const doc of projected)
                        docs.set(uri(SESSIONS, doc.path), doc);
            }
            catch { /* Unreadable transcript: fail closed for this session. */ }
        }
        return docs;
    }
    function isLegacyAllowed(fileUri) {
        return legacyCollections.some(col => fileUri.startsWith(uri(col, "")));
    }
    function nativeAudienceKey(principal) {
        if (!principal.medium || !principal.channelId)
            return null;
        return `${principal.medium}:${principal.chatType}:${principal.accountId ?? "default"}:${principal.channelId}`;
    }
    async function search(index, query, limit, ctx, signal) {
        const allowedPaths = { [SESSIONS]: [...liveDocuments(ctx).values()].map(doc => doc.path) };
        const collections = [...COLLECTIONS, ...legacyCollections];
        const options = { query, limit, collections, allowedPaths };
        let hits;
        try {
            const apiKey = await resolveDecisionCredential(decisionConfig);
            if (apiKey) {
                const decisionSignal = AbortSignal.any([signal, AbortSignal.timeout(800)]);
                hits = await index.search({ ...options, ...(!embeddings && { queries: [{ type: "lex", query }] }),
                    signal: decisionSignal, decisionModel: {
                        apiKey, endpoint: decisionConfig.endpoint, model: DEFAULT_DECISION_MODEL, timeoutMs: 750,
                    } });
            }
        }
        catch { /* Use local retrieval if credentials or the decision provider are unavailable. */ }
        signal.throwIfAborted();
        if (!hits && embeddings) {
            try {
                hits = await index.search({ ...options, signal, rerank: false });
            }
            catch {
                signal.throwIfAborted();
            }
        }
        hits ??= (await index.discoverCandidates({ ...options, collection: collections, signal, lane: "lex" }))
            .map(hit => ({ ...hit, score: 1 / (1 + hit.rank) }));
        signal.throwIfAborted();
        const live = liveDocuments(ctx);
        const seen = new Set();
        return hits.flatMap(hit => {
            const doc = live.get(hit.file);
            if (seen.has(hit.file) || (!doc && !hit.file.startsWith(uri(WORKSPACE, "")) && !isLegacyAllowed(hit.file)))
                return [];
            seen.add(hit.file);
            return [{ path: hit.file, citation: doc?.citation ?? hit.ref?.path ?? hit.displayPath,
                    snippet: hit.bestChunk.slice(0, 1_200), score: hit.score, occurredAt: doc?.createdAt, observedAt: doc?.modifiedAt }];
        });
    }
    api.registerTool(tool("memory_search", "Memory Search", "Search workspace notes and visible messages in this conversation.", { query: string, limit: { ...count, maximum: 20 } }, ["query"], async (params, ctx) => {
        const query = nonBlank(params.query);
        if (!query || query.length > 4_000)
            throw new Error("query must contain 1–4000 characters");
        return use(ctx, async (index, signal) => ({ results: await search(index, query, integer(params.limit, 6, 1, 20), ctx, signal) }));
    }));
    api.registerTool(tool("memory_get", "Memory Get", "Read an indexed source by search path or session_id:seq citation.", { path: string, from: count, lines: count }, ["path"], (params, ctx) => use(ctx, async (index, signal) => {
        const requested = nonBlank(params.path);
        if (!requested)
            throw new Error("path is required");
        const live = liveDocuments(ctx);
        const path = live.has(requested) ? requested : [...live].find(([, doc]) => doc.citation === requested)?.[0] ??
            (requested.startsWith("qmd://") ? requested : uri(WORKSPACE, requested));
        if (!live.has(path) && !path.startsWith(uri(WORKSPACE, "")) && !isLegacyAllowed(path))
            return { status: "missing" };
        const found = await index.get(path, { includeBody: true });
        signal.throwIfAborted();
        const doc = live.has(path) ? liveDocuments(ctx).get(path) : undefined;
        if (!("body" in found) || typeof found.body !== "string" || found.filepath !== path || (live.has(path) && !doc)) {
            return { status: "missing" };
        }
        const from = integer(params.from, 1, 1, Number.MAX_SAFE_INTEGER);
        const lines = integer(params.lines, 60, 1, 200);
        return { status: "ok", path, citation: doc?.citation ?? path.slice(uri(WORKSPACE, "").length),
            occurredAt: doc?.createdAt, observedAt: doc?.modifiedAt, from,
            text: found.body.split("\n").slice(from - 1, from - 1 + lines).join("\n").slice(0, 16_000) };
    })));
    api.registerTool(tool("memory_sync_sessions", "Sync Memory", "Reindex workspace notes and committed OODA messages.", {}, [], (_params, ctx) => use(ctx, () => sync())));
    api.registerTool(tool("memory_sync_status", "Memory Sync Status", "Show the last memory sync and embedding state.", {}, [], (_params, ctx) => {
        checkAgent(ctx);
        return { running: !!syncJob, lastSync, embeddings: embeddingStatus };
    }));
    api.registerTool(tool("memory_diagnostics", "Memory Diagnostics", "Inspect QMD index and sync health.", {}, [], (_params, ctx) => use(ctx, async (index) => ({ index: await index.getStatus(), lastSync, embeddings: embeddingStatus }))));
    if (peopleEnabled) {
        const requirePeople = (ctx) => {
            checkAgent(ctx);
            if (!people || lifecycle?.signal.aborted)
                throw new Error("PeopleSQL is not running");
            if (ctx.principal.trustTier !== "trusted_operator")
                throw new Error("PeopleSQL requires a trusted operator");
            return people;
        };
        api.registerTool(tool("memory_people_inspect", "Inspect People", "List active people or inspect a known person and dossier.", { personId: string, limit: count }, [], (params, ctx) => {
            const database = requirePeople(ctx);
            const id = nonBlank(params.personId);
            return id ? { person: database.getPerson(id), dossier: database.getDossier(id) }
                : { people: database.listActivePeople(integer(params.limit, 25, 1, 100)) };
        }));
        api.registerTool(tool("memory_people_update", "Update People", "Enable or disable dossier injection for a known person.", { personId: string, enabled: { type: "boolean" } }, ["personId", "enabled"], (params, ctx) => {
            const database = requirePeople(ctx);
            const id = nonBlank(params.personId);
            if (!id || typeof params.enabled !== "boolean")
                throw new Error("personId and enabled are required");
            const person = database.setInjection(id, params.enabled);
            return person ? { person } : { status: "missing" };
        }));
    }
    api.registerWakeContributor({
        id: "unblock-memory-whisperers", lanes, deadlineMs: WAKE_DEADLINE_MS,
        async contribute(ctx) {
            const query = nonBlank(ctx.prompt)?.slice(0, 4_000);
            if (!query || !lanes.includes(ctx.lane))
                return null;
            const deadline = AbortSignal.timeout(integer(ctx.deadlineMs, WAKE_DEADLINE_MS, 1, WAKE_DEADLINE_MS));
            const signal = ctx.signal ? AbortSignal.any([deadline, ctx.signal]) : deadline;
            try {
                return await use({ ...ctx, signal }, async (index, running) => {
                    let hits = [];
                    try {
                        hits = await search(index, query, 4, ctx, running);
                    }
                    catch { /* Continue with other recall sources. */ }
                    running.throwIfAborted();
                    const crystals = [];
                    try {
                        const nativeKey = nativeAudienceKey(ctx.principal);
                        const audienceKeys = [WORKSPACE_AUDIENCE, `ooda:${ctx.conversationId}`, ...(nativeKey ? [nativeKey] : [])];
                        const matches = findMatchingCrystalsReadOnly(memoryPath, {
                            agentId: host.agentId, queryText: query, audienceKeys,
                            allowedCorpora: [...COLLECTIONS, ...legacyCollections], maxResults: 2, includeMembers: true,
                        });
                        for (const { crystal } of matches) {
                            const sources = [];
                            for (const member of crystal.members ?? []) {
                                const expected = uri(member.corpus, "");
                                const path = member.sourcePath.startsWith("qmd://") ? member.sourcePath : expected + member.sourcePath;
                                if (!path.startsWith(expected) || (!path.startsWith(uri(WORKSPACE, "")) && !isLegacyAllowed(path) && !liveDocuments(ctx).has(path)))
                                    break;
                                const doc = await index.get(path);
                                if (!("hash" in doc) || doc.filepath !== path || doc.hash !== member.docHash)
                                    break;
                                sources.push(path);
                            }
                            if (sources.length && sources.length === crystal.members?.length)
                                crystals.push({ summary: crystal.summary, sources });
                        }
                    }
                    catch { /* An unverified crystal must not suppress available QMD recall. */ }
                    running.throwIfAborted();
                    const live = liveDocuments(ctx);
                    const lines = crystals.flatMap(({ summary, sources }) => sources.every(path => path.startsWith(uri(WORKSPACE, "")) || isLegacyAllowed(path) || live.has(path))
                        ? [`- ${xml(summary.slice(0, 400))} (${sources.slice(0, 3).map(path => xml(live.get(path)?.citation ?? path)).join(", ")})`] : []);
                    for (const hit of hits) {
                        if (hit.path.startsWith(uri(WORKSPACE, "")) || isLegacyAllowed(hit.path) || live.has(hit.path)) {
                            lines.push(`- ${xml(hit.snippet.replace(/\s+/gu, " ").slice(0, 400))} (${xml(hit.citation)})`);
                        }
                    }
                    const contextBlocks = lines.length ? [`<memory_recall>\n${lines.join("\n")}\n</memory_recall>`] : [];
                    try {
                        const { principal } = ctx;
                        if (people && ctx.lane === "user" && principal.chatType === "direct" && principal.medium === "slack" &&
                            principal.accountId && principal.userId && !principal.isBot) {
                            const identity = people.findIdentity(principal.medium, principal.accountId, principal.userId);
                            const person = identity && people.getPerson(identity.personId);
                            const dossier = person?.status === "active" && person.injectionEnabled && people.getDossier(person.id);
                            if (dossier) {
                                const recall = renderPeopleDossier(dossier.dossier, Date.now(), people.agentLessonMaxTtlMs, 1_200);
                                if (recall)
                                    contextBlocks.push(`<people>${xml(recall)}</people>`);
                            }
                        }
                    }
                    catch { /* Continue without a PeopleSQL dossier. */ }
                    return contextBlocks.length ? { contextBlocks } : null;
                });
            }
            catch {
                return null;
            }
        },
    });
    api.registerService({ id: "unblock-memory-sync", start, stop });
}
export function createOodaMemoryPlugin() {
    return { manifest, register };
}
export const oodaPlugin = createOodaMemoryPlugin();
export default oodaPlugin;
