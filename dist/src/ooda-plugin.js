import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createStore, Maintenance, openReadOnlySnapshot } from "@unblocklabs/qmd";
import manifest from "../ooda.plugin.json" with { type: "json" };
import { abortable } from "./abortable.js";
import { resolveDecisionCredential, DEFAULT_DECISION_MODEL } from "./decision-client.js";
import { nonBlank, record } from "./guards.js";
import { conversationAudienceKey, directAudienceKey, WORKSPACE_AUDIENCE } from "./expectations-store.js";
import { findMatchingCrystalsReadOnly } from "./memory-crystals.js";
import { HOT_PATH_BUSY_TIMEOUT_MS, MEMORY_DATABASE } from "./memory-database.js";
import { renderPeopleDossier } from "./people-background.js";
import { PeopleStore, peopleStoreOptions } from "./people-database.js";
import { OodaTranscriptAdapter, projectOodaSession } from "./ooda-transcript-adapter.js";
const WORKSPACE = "workspace";
const SESSIONS = "ooda-sessions";
const COLLECTIONS = [WORKSPACE, SESSIONS];
const WORKSPACE_PATTERN = "MEMORY.md,memory/**/*.md,knowledge/**/*.md";
const PROJECTED = { projected: true, includeByDefault: false };
const DEFAULT_LANES = ["user", "cron", "heartbeat"];
const ALL_LANES = new Set([...DEFAULT_LANES, "subagent", "api", "cli"]);
const WAKE_DEADLINE_MS = 2_500;
const QMD_STOP_BUDGET_MS = 1_500;
const string = { type: "string", minLength: 1 };
const count = { type: "integer", minimum: 1 };
function audienceKey({ medium, accountId, chatType, nativeChannelId, nativePeerId }) {
    if (chatType === "direct")
        return directAudienceKey(medium, accountId, nativePeerId);
    if (chatType === "channel" || chatType === "group")
        return conversationAudienceKey(chatType, medium, accountId, nativeChannelId);
}
function parseScope(value) {
    if (value === undefined || value === "audience" || value === "thread" || value === "all")
        return value;
    throw new Error("Invalid Unblock Memory OODA sessionRecall scope");
}
function parseLegacyImport(value) {
    if (value === undefined)
        return;
    const config = record(value);
    const indexPath = nonBlank(config?.indexPath);
    const collections = config?.collections ?? [];
    if (!indexPath || !Array.isArray(collections) || !collections.every(name => typeof name === "string" && /^[\w.-]+$/u.test(name)))
        throw new Error("Invalid Unblock Memory OODA legacyImport");
    return { indexPath: resolve(indexPath), collections: [...new Set(collections)] };
}
class CatalogConflict extends Error {
}
async function prepareCatalog(index, workspace, agentId, legacy, signal) {
    const db = index.internal.db;
    // QMD's catalog writes are upserts. Serialize preflight, additions and import receipts with other starters.
    db.exec("BEGIN IMMEDIATE");
    try {
        const collections = new Map((await index.listCollections()).map(collection => [collection.name, collection]));
        const workspaceCollection = collections.get(WORKSPACE);
        const sessions = collections.get(SESSIONS);
        if (workspaceCollection && (workspaceCollection.projected || !workspaceCollection.pwd ||
            resolve(workspaceCollection.pwd) !== resolve(workspace) || workspaceCollection.glob_pattern !== WORKSPACE_PATTERN)) {
            throw new CatalogConflict("QMD workspace collection does not match the OODA workspace and pattern");
        }
        if (sessions && (!sessions.projected || sessions.pwd))
            throw new CatalogConflict("QMD ooda-sessions collection must be projected");
        const owner = record(db.prepare("SELECT value FROM store_config WHERE key = 'ooda-sessions.owner'").get());
        if (owner && owner.value !== agentId) {
            throw new CatalogConflict(`QMD ooda-sessions index belongs to agent ${JSON.stringify(owner.value)}, not ${JSON.stringify(agentId ?? "<unknown>")}; configure a separate indexFile`);
        }
        if (!owner && agentId)
            db.prepare("INSERT INTO store_config (key, value) VALUES ('ooda-sessions.owner', ?)").run(agentId);
        if (!workspaceCollection)
            await index.addCollection(WORKSPACE, { path: workspace, pattern: WORKSPACE_PATTERN, includeByDefault: false });
        if (!sessions)
            await index.addCollection(SESSIONS, PROJECTED);
        const imported = [];
        if (legacy?.collections.length) {
            db.exec("CREATE TABLE IF NOT EXISTS ooda_legacy_imports (collection TEXT PRIMARY KEY, source TEXT NOT NULL)");
            const receipt = db.prepare("SELECT source FROM ooda_legacy_imports WHERE collection = ?");
            const recordImport = db.prepare("INSERT INTO ooda_legacy_imports (collection, source) VALUES (?, ?)");
            const pending = legacy.collections.filter(name => {
                const target = `legacy-${name}`;
                const existing = collections.get(target);
                const prior = record(receipt.get(target));
                if ((prior && prior.source !== legacy.indexPath) || (existing && (!prior || !existing.projected ||
                    existing.pwd || existing.includeByDefault)))
                    throw new CatalogConflict(`QMD legacy import collection conflict: ${target}`);
                if (existing?.active_count)
                    imported.push(target);
                return !prior;
            });
            if (pending.length) {
                const snapshot = openReadOnlySnapshot(legacy.indexPath);
                try {
                    const rowsByName = new Map();
                    for (const doc of snapshot.listActiveDocuments(pending)) {
                        const rows = rowsByName.get(doc.collection);
                        if (rows)
                            rows.push(doc);
                        else
                            rowsByName.set(doc.collection, [doc]);
                    }
                    for (const name of pending) {
                        signal.throwIfAborted();
                        const target = `legacy-${name}`;
                        const rows = rowsByName.get(name);
                        if (rows?.length) {
                            await index.addCollection(target, PROJECTED);
                            await index.syncProjectedCollection(target, (function* () {
                                for (const { path, title, modifiedAt } of rows) {
                                    const content = snapshot.getDocumentBody(name, path);
                                    if (content === null)
                                        throw new Error(`QMD legacy import missing document: ${name}/${path}`);
                                    yield { path, title, content, modifiedAt };
                                }
                            })(), { cleanup: false, signal });
                            imported.push(target);
                        }
                        recordImport.run(target, legacy.indexPath);
                    }
                }
                finally {
                    snapshot.close();
                }
            }
        }
        signal.throwIfAborted();
        db.exec("COMMIT");
        // Legacy snapshots are only exposed when explicitly configured, even when recall scope is all.
        return [...COLLECTIONS, ...[...collections.keys()].filter(name => !COLLECTIONS.includes(name) && !name.startsWith("legacy-")), ...imported];
    }
    catch (error) {
        try {
            db.exec("ROLLBACK");
        }
        catch { /* SQLite may already have rolled back. */ }
        throw error;
    }
}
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
    const legacyImport = parseLegacyImport(config.legacyImport);
    const sessionRecall = record(config.sessionRecall);
    const defaultScope = parseScope(sessionRecall?.scope) ?? "all";
    const overrides = record(sessionRecall?.scopeByChatType);
    const chatTypes = ["channel", "group", "direct", "internal"];
    const scopeByChatType = new Map(chatTypes.map(type => [type, parseScope(overrides?.[type])]));
    const recallChatTypes = sessionRecall?.chatTypes;
    const isChatType = (type) => chatTypes.some(known => known === type);
    const allowedChatTypes = recallChatTypes === undefined ? undefined :
        Array.isArray(recallChatTypes) && recallChatTypes.every(isChatType) ? new Set(recallChatTypes) : undefined;
    if (recallChatTypes !== undefined && !allowedChatTypes)
        throw new Error("Invalid Unblock Memory OODA sessionRecall chatTypes");
    const configuredStateDir = nonBlank(config.stateDir);
    const stateDir = configuredStateDir ?? join(host.stateDir, "unblock-memory");
    const configuredIndexFile = nonBlank(config.indexFile);
    const indexPath = join(stateDir, configuredIndexFile ?? "qmd.sqlite");
    const memoryPath = join(stateDir, MEMORY_DATABASE);
    let openCollections = COLLECTIONS;
    let store;
    let adapter;
    let people;
    let openingPeople;
    let lifecycle;
    let stopping;
    let stopWait;
    let fatalError;
    let unsubscribeCommitted;
    let timer;
    let scheduled;
    let syncJob;
    let fullSyncPending = false;
    let rerun = false;
    let embeddingJob;
    let embeddingStatus = embeddings ? "pending" : "disabled";
    let lastSync;
    let sessionsReconciled = false;
    let pruneSessions = false;
    const dirtySessions = new Set();
    const pendingPeople = new Map();
    const allProjections = new Map();
    const sessionDocuments = new Map();
    const conversations = new Map();
    const byAudience = new Map();
    const active = new Set();
    const activeQmdOps = new Set();
    function errorDetail(error) {
        return { error: error instanceof Error ? error.message : String(error) };
    }
    function checkAgent(ctx) {
        if (ctx.agentId !== host.agentId)
            throw new Error("Memory agent mismatch");
        ctx.signal?.throwIfAborted();
    }
    function requestSignal(ctx) {
        checkAgent(ctx);
        if (fatalError)
            throw fatalError;
        if (!lifecycle || lifecycle.signal.aborted)
            throw new Error("Memory service is not running");
        return ctx.signal ? AbortSignal.any([ctx.signal, lifecycle.signal]) : lifecycle.signal;
    }
    async function use(ctx, fn) {
        const signal = requestSignal(ctx);
        if (!sessionsReconciled) {
            const pending = syncJob?.promise;
            if (!pending)
                throw new Error("Memory index is not ready; retry memory_sync_sessions");
            await waitForSync(pending, signal);
        }
        signal.throwIfAborted();
        if (!store)
            throw new Error("Memory service is not running");
        const operation = fn(store, signal);
        active.add(operation);
        return operation.finally(() => { active.delete(operation); });
    }
    function qmd(operation, signal) {
        // A caller deadline cannot cancel native work already inside QMD.
        activeQmdOps.add(operation);
        return abortable(operation.finally(() => { activeQmdOps.delete(operation); }), signal);
    }
    function embed(index) {
        const signal = lifecycle?.signal;
        if (!embeddings || embeddingJob || !signal || signal.aborted)
            return;
        embeddingStatus = "running";
        embeddingJob = index.embed({ signal }).then(result => {
            if (!signal.aborted)
                embeddingStatus = result.errors ? "unavailable" : "ready";
        }).catch(error => {
            if (signal.aborted)
                return;
            embeddingStatus = "unavailable";
            host.logger.warn("Unblock Memory embeddings unavailable; lexical search remains available", errorDetail(error));
        }).finally(() => { if (!signal.aborted)
            embeddingJob = undefined; });
    }
    async function waitForShutdown(cleanup) {
        let timeout;
        try {
            const timedOut = await Promise.race([
                cleanup.then(() => false),
                new Promise(resolve => { timeout = setTimeout(() => resolve(true), QMD_STOP_BUDGET_MS); }),
            ]);
            if (timedOut) {
                host.logger.warn("Unblock Memory shutdown deferred until QMD work settles");
                void cleanup.catch(error => host.logger.warn("Unblock Memory shutdown failed", errorDetail(error)));
            }
        }
        finally {
            clearTimeout(timeout);
        }
    }
    function publish(sessionId, projection) {
        const previous = allProjections.get(sessionId);
        function updateBucket(buckets, oldKey, newKey) {
            if (previous && oldKey !== undefined) {
                const group = buckets.get(oldKey);
                group?.delete(previous);
                if (!group?.size)
                    buckets.delete(oldKey);
            }
            if (projection && newKey !== undefined) {
                const group = buckets.get(newKey) ?? new Set();
                group.add(projection);
                buckets.set(newKey, group);
            }
        }
        updateBucket(conversations, previous?.session.conversationId, projection?.session.conversationId);
        updateBucket(byAudience, previous?.audienceKey, projection?.audienceKey);
        for (const doc of previous?.docs ?? [])
            sessionDocuments.delete(uri(SESSIONS, doc.path));
        if (projection) {
            allProjections.set(sessionId, projection);
            for (const doc of projection.docs)
                sessionDocuments.set(uri(SESSIONS, doc.path), { projection, doc });
        }
        else
            allProjections.delete(sessionId);
    }
    function clearProjections() {
        allProjections.clear();
        sessionDocuments.clear();
        conversations.clear();
        byAudience.clear();
    }
    function sameLeaf(previous, current) {
        return previous.sessionId === current.sessionId && previous.conversationId === current.conversationId &&
            previous.rewriteGeneration === current.rewriteGeneration && previous.activeLeafEventId === current.activeLeafEventId;
    }
    function loadProjection(source, sessionId, previous) {
        const branch = source.readActiveBranch(sessionId);
        if (!branch)
            return null;
        const { session, entries } = branch;
        if (previous && sameLeaf(previous.session, session) && previous.session.maxSeq === session.maxSeq)
            return previous;
        return { session, audienceKey: audienceKey(session), docs: projectOodaSession(session, entries) };
    }
    async function openIndex(signal) {
        if (store)
            return store;
        await nextTurn();
        signal.throwIfAborted();
        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        signal.throwIfAborted();
        if (legacyImport) {
            const source = statSync(legacyImport.indexPath, { bigint: true, throwIfNoEntry: false });
            const target = statSync(indexPath, { bigint: true, throwIfNoEntry: false });
            if (legacyImport.indexPath === resolve(indexPath) || (source && target && source.dev === target.dev && source.ino === target.ino)) {
                throw new CatalogConflict("QMD legacy import source and destination must be separate files");
            }
        }
        const index = await createStore({ dbPath: indexPath, keepModelsWarm: true });
        try {
            signal.throwIfAborted();
            index.internal.db.exec("PRAGMA secure_delete = ON");
            openCollections = await prepareCatalog(index, host.workspace, nonBlank(host.agentId), legacyImport, signal);
            return store = index;
        }
        catch (error) {
            await index.close();
            throw error;
        }
    }
    function openPeople() {
        const signal = lifecycle?.signal;
        if (!signal || signal.aborted)
            return Promise.reject(new Error("PeopleSQL is not running"));
        if (people)
            return Promise.resolve(people);
        return openingPeople ??= (async () => {
            await nextTurn();
            signal.throwIfAborted();
            return people = new PeopleStore(memoryPath, { ...peopleStoreOptions(), busyTimeoutMs: HOT_PATH_BUSY_TIMEOUT_MS });
        })().finally(() => { openingPeople = undefined; });
    }
    async function reconcilePeople(signal) {
        if (!pendingPeople.size)
            return;
        try {
            const database = await openPeople();
            signal.throwIfAborted();
            database.withBusyTimeout(HOT_PATH_BUSY_TIMEOUT_MS, () => {
                for (const [key, identity] of pendingPeople) {
                    database.observeIdentity(identity);
                    pendingPeople.delete(key);
                }
            });
        }
        catch (error) {
            if (!signal.aborted)
                host.logger.warn("Unblock Memory could not observe PeopleSQL identity", errorDetail(error));
        }
    }
    async function reconcileProjection(index, signal, sessionId, next) {
        const previous = allProjections.get(sessionId);
        let upserted = 0, retracted = 0;
        if (next === (previous ?? null))
            return { upserted, retracted };
        const oldPaths = new Set(previous?.docs.map(doc => doc.path));
        for (const { path, content, title, createdAt, modifiedAt } of next?.docs ?? []) {
            if (oldPaths.delete(path))
                continue;
            signal.throwIfAborted();
            if ((await index.upsertDocument(SESSIONS, path, content, { title, createdAt, modifiedAt })).changed)
                upserted++;
        }
        for (const path of oldPaths) {
            signal.throwIfAborted();
            if ((await index.retractDocument(SESSIONS, path)).deactivated)
                retracted++;
        }
        pruneSessions ||= retracted > 0;
        publish(sessionId, next);
        return { upserted, retracted };
    }
    function pruneRetractedSessions(index) {
        const { db } = index.internal;
        const maintenance = new Maintenance(index.internal);
        db.transaction(() => {
            if (!maintenance.cleanupOrphanedVectors() && maintenance.preview().orphanedVectors > 0) {
                throw new Error("Cannot clean projected embeddings without sqlite-vec");
            }
            db.prepare(`DELETE FROM content_embedding_empty
        WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = content_embedding_empty.hash AND d.active = 1)`).run();
            db.prepare("DELETE FROM documents WHERE collection = ? AND active = 0").run(SESSIONS);
            maintenance.cleanupOrphanedContent();
        }).immediate();
        pruneSessions = false;
    }
    function sync(full) {
        if (syncJob)
            return full && !syncJob.full
                ? syncJob.promise.then(() => sync(true), () => sync(true))
                : syncJob.promise;
        const source = adapter, signal = lifecycle?.signal;
        if (!source || !signal || signal.aborted)
            return Promise.reject(fatalError ?? new Error("Memory service is not running"));
        full ||= !sessionsReconciled;
        clearTimeout(scheduled);
        scheduled = undefined;
        if (full)
            fullSyncPending = false;
        const dirty = [...dirtySessions];
        dirtySessions.clear();
        const promise = (async () => {
            await reconcilePeople(signal);
            const index = await openIndex(signal);
            signal.throwIfAborted();
            const workspace = full ? await index.update({ collections: [WORKSPACE] }) : undefined;
            signal.throwIfAborted();
            const changed = new Map();
            if (full) {
                const missing = new Set(allProjections.keys());
                for (const session of source.listSessions()) {
                    signal.throwIfAborted();
                    if (session.status === "archived")
                        continue;
                    const { sessionId } = session;
                    missing.delete(sessionId);
                    const previous = allProjections.get(sessionId);
                    // An unchanged active leaf in the same generation implies the same max sequence.
                    if (sessionsReconciled && previous && sameLeaf(previous.session, session))
                        continue;
                    changed.set(sessionId, loadProjection(source, sessionId, previous));
                }
                for (const id of missing)
                    changed.set(id, null);
            }
            else {
                for (const id of dirty)
                    changed.set(id, loadProjection(source, id, allProjections.get(id)));
            }
            let projected;
            if (!sessionsReconciled) {
                // Bootstrap (or repair interrupted writes) against what's actually on disk.
                projected = await index.syncProjectedCollection(SESSIONS, (function* () {
                    for (const projection of changed.values())
                        if (projection)
                            yield* projection.docs;
                })(), { signal });
                clearProjections();
                for (const [id, projection] of changed)
                    if (projection)
                        publish(id, projection);
                sessionsReconciled = true;
                pruneSessions = false;
            }
            else {
                projected = { upserted: 0, retracted: 0 };
                try {
                    for (const [id, projection] of changed) {
                        const delta = await reconcileProjection(index, signal, id, projection);
                        projected.upserted += delta.upserted;
                        projected.retracted += delta.retracted;
                    }
                }
                catch (error) {
                    sessionsReconciled = false;
                    throw error;
                }
                if (full && pruneSessions)
                    pruneRetractedSessions(index);
            }
            if (workspace?.needsEmbedding || projected.upserted || embeddingStatus !== "ready")
                embed(index);
            return lastSync = { status: "ok", mode: full ? "full" : "incremental", completedAt: new Date().toISOString(),
                sessions: full ? allProjections.size : dirty.length, ...(workspace && { workspace }), projected };
        })().catch(error => {
            if (!signal.aborted) {
                for (const sessionId of dirty)
                    dirtySessions.add(sessionId);
                lastSync = { status: "unavailable", completedAt: new Date().toISOString(), ...errorDetail(error) };
                host.logger.warn("Unblock Memory sync unavailable", errorDetail(error));
                if (error instanceof CatalogConflict) {
                    fatalError = error;
                    void stop().catch(closeError => host.logger.warn("Unblock Memory shutdown failed", errorDetail(closeError)));
                }
            }
            throw error;
        }).finally(() => {
            syncJob = undefined;
            if (rerun) {
                rerun = false;
                scheduleSync();
            }
        });
        syncJob = { full, promise };
        return promise;
    }
    async function waitForSync(pending, signal) {
        try {
            return await abortable(pending, signal);
        }
        catch (error) {
            throw fatalError ?? error;
        }
    }
    function scheduleSync(full = false) {
        if (!lifecycle || lifecycle.signal.aborted)
            return;
        fullSyncPending ||= full;
        if (syncJob) {
            rerun = true;
            return;
        }
        if (scheduled)
            return;
        scheduled = setTimeout(() => {
            scheduled = undefined;
            const full = fullSyncPending;
            fullSyncPending = false;
            if (full || dirtySessions.size || pendingPeople.size) {
                // sync() records unexpected failures; stop handles the rejected job.
                void sync(full).catch(() => { });
            }
        }, 50);
        scheduled.unref();
    }
    async function start() {
        if (stopping)
            return stopping.then(start);
        if (lifecycle)
            return;
        const controller = lifecycle = new AbortController();
        fatalError = undefined;
        adapter = new OodaTranscriptAdapter(host.transcripts);
        if (peopleEnabled)
            void openPeople().catch(error => {
                if (!controller.signal.aborted)
                    host.logger.warn("Unblock Memory PeopleSQL startup unavailable", errorDetail(error));
            });
        unsubscribeCommitted = host.transcripts.onCommitted(({ sessionId, kind, principal }) => {
            dirtySessions.add(sessionId);
            if (peopleEnabled && kind === "user" && principal?.isBot === false && principal.medium === "slack" &&
                (principal.chatType === "direct" || principal.chatType === "channel")) {
                const accountScope = nonBlank(principal.accountId), externalId = nonBlank(principal.userId);
                if (accountScope && externalId)
                    pendingPeople.set(JSON.stringify([accountScope, externalId]), {
                        provider: principal.medium, accountScope, externalId, displayName: principal.userName, isBot: false,
                    });
            }
            scheduleSync();
        });
        timer = setInterval(() => scheduleSync(true), integer(config.syncIntervalMs, 60_000, 1_000, 2_147_483_647));
        timer.unref();
        void sync(true).catch(() => { });
    }
    function stop() {
        if (stopWait)
            return stopWait;
        if (!lifecycle)
            return Promise.resolve();
        lifecycle.abort();
        clearInterval(timer);
        clearTimeout(scheduled);
        timer = scheduled = undefined;
        unsubscribeCommitted?.();
        unsubscribeCommitted = undefined;
        stopping = (async () => {
            await Promise.allSettled([openingPeople, syncJob?.promise, embeddingJob, ...active, ...activeQmdOps]);
            const index = store, personStore = people;
            adapter = people = store = undefined;
            embeddingJob = undefined;
            embeddingStatus = embeddings ? "pending" : "disabled";
            clearProjections();
            openCollections = COLLECTIONS;
            dirtySessions.clear();
            pendingPeople.clear();
            sessionsReconciled = pruneSessions = false;
            fullSyncPending = rerun = false;
            try {
                personStore?.close();
            }
            finally {
                await index?.close();
            }
        })().finally(() => { lifecycle = undefined; stopping = stopWait = undefined; });
        // A stuck native call cannot extend the host deadline, or let a restart race the old index.
        return stopWait = waitForShutdown(stopping);
    }
    function isCurrent(session) {
        try {
            return adapter?.isCurrent(session) ?? false;
        }
        catch (error) {
            host.logger.debug("Unblock Memory transcript freshness check failed", errorDetail(error));
            return false;
        }
    }
    function recallPolicy(ctx) {
        const canonical = host.transcripts.getConversation(ctx.conversationId);
        const conversation = canonical?.conversationId === ctx.conversationId ? canonical : undefined;
        const key = conversation && audienceKey(conversation);
        const scope = (conversation && scopeByChatType.get(conversation.chatType)) ?? defaultScope;
        // Additional collections carry no canonical audience or chat type.
        const collections = scope === "all" && !allowedChatTypes ? openCollections : COLLECTIONS;
        return { scope, key, collections, conversationId: ctx.conversationId,
            unrestricted: scope === "all" && (!allowedChatTypes || allowedChatTypes.size === chatTypes.length) };
    }
    function permits(policy, projection) {
        if (policy.scope === "all")
            return !allowedChatTypes || allowedChatTypes.has(projection.session.chatType);
        if (policy.scope === "audience" && policy.key)
            return projection.audienceKey === policy.key;
        return projection.session.conversationId === policy.conversationId;
    }
    function liveDocuments(policy) {
        const audienceKeys = new Set([WORKSPACE_AUDIENCE]);
        if (policy.scope !== "all" && policy.key)
            audienceKeys.add(policy.key);
        if (policy.unrestricted)
            return { docs: sessionDocuments, allowedPaths: undefined,
                audienceKeys: [WORKSPACE_AUDIENCE, ...byAudience.keys()] };
        const projections = policy.scope === "all" ? allProjections.values() :
            policy.scope === "audience" && policy.key ? byAudience.get(policy.key) : conversations.get(policy.conversationId);
        const docs = new Map();
        const paths = [];
        // Restricted requests must fence paths before QMD or remote scoring sees them.
        for (const projection of projections ?? []) {
            if (!permits(policy, projection) || !isCurrent(projection.session))
                continue;
            if (policy.scope === "all" && projection.audienceKey)
                audienceKeys.add(projection.audienceKey);
            for (const doc of projection.docs) {
                docs.set(uri(SESSIONS, doc.path), { projection, doc });
                paths.push(doc.path);
            }
        }
        return { docs, allowedPaths: { [SESSIONS]: paths }, audienceKeys: [...audienceKeys] };
    }
    function isNonSessionDocument(path, policy) {
        return policy.collections.some(collection => collection !== SESSIONS && path.startsWith(uri(collection, "")));
    }
    function freshness() {
        const current = new Map();
        return (projection) => {
            const valid = current.get(projection) ?? isCurrent(projection.session);
            current.set(projection, valid);
            return valid;
        };
    }
    async function search(index, query, limit, policy, live, signal, hybridBudgetMs) {
        const { collections } = policy;
        const options = { query, limit, collections, allowedPaths: live.allowedPaths };
        // Reserve part of a wake for lexical fallback; expiration here does not abort the caller.
        const hybridSignal = hybridBudgetMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(hybridBudgetMs)]);
        let hits;
        try {
            const apiKey = await abortable(resolveDecisionCredential(decisionConfig), hybridSignal);
            if (apiKey) {
                const decisionSignal = AbortSignal.any([hybridSignal, AbortSignal.timeout(800)]);
                hits = await qmd(index.search({ ...options, ...(!embeddings && { queries: [{ type: "lex", query }] }),
                    signal: decisionSignal, decisionModel: {
                        apiKey, endpoint: decisionConfig.endpoint, model: DEFAULT_DECISION_MODEL, timeoutMs: 750,
                    } }), decisionSignal);
            }
        }
        catch (error) {
            if (!signal.aborted)
                host.logger.debug("Unblock Memory decision recall unavailable", errorDetail(error));
        }
        signal.throwIfAborted();
        if (!hits && embeddings && !hybridSignal.aborted) {
            try {
                hits = await qmd(index.search({ ...options, signal: hybridSignal, rerank: false }), hybridSignal);
            }
            catch (error) {
                signal.throwIfAborted();
                host.logger.debug("Unblock Memory hybrid recall unavailable", errorDetail(error));
            }
        }
        hits ??= (await qmd(index.discoverCandidates({ ...options, collection: collections, signal, lane: "lex" }), signal))
            .map(hit => ({ ...hit, score: 1 / (1 + hit.rank) }));
        signal.throwIfAborted();
        const seen = new Set();
        return hits.flatMap(hit => {
            if (seen.has(hit.file))
                return [];
            seen.add(hit.file);
            const doc = live.docs.get(hit.file)?.doc;
            if (!doc && !isNonSessionDocument(hit.file, policy))
                return [];
            return [{ path: hit.file, citation: doc?.citation ?? hit.ref?.path ?? hit.displayPath,
                    snippet: hit.bestChunk.slice(0, 1_200), score: hit.score, occurredAt: doc?.createdAt, observedAt: doc?.modifiedAt }];
        });
    }
    api.registerTool(tool("memory_search", "Memory Search", "Search workspace notes and visible messages within the configured recall scope.", { query: string, limit: { ...count, maximum: 20 } }, ["query"], async (params, ctx) => {
        const query = nonBlank(params.query);
        if (!query || query.length > 4_000)
            throw new Error("query must contain 1–4000 characters");
        return use(ctx, async (index, signal) => {
            const policy = recallPolicy(ctx);
            const live = liveDocuments(policy);
            const hits = await search(index, query, integer(params.limit, 6, 1, 20), policy, live, signal);
            const current = freshness();
            return { results: hits.filter(({ path }) => {
                    const ref = live.docs.get(path);
                    return ref ? current(ref.projection) : isNonSessionDocument(path, policy);
                }) };
        });
    }));
    api.registerTool(tool("memory_get", "Memory Get", "Read an indexed source by search path or session_id:seq citation.", { path: string, from: count, lines: count }, ["path"], (params, ctx) => use(ctx, async (index, signal) => {
        const requested = nonBlank(params.path);
        if (!requested)
            throw new Error("path is required");
        let path = requested.startsWith("qmd://") ? requested : uri(WORKSPACE, requested);
        let ref;
        if (path.startsWith(uri(SESSIONS, "")))
            ref = sessionDocuments.get(path);
        else if (!requested.startsWith("qmd://") && requested.includes(":")) {
            const projection = allProjections.get(requested.slice(0, requested.lastIndexOf(":")));
            const doc = projection?.docs.find(doc => doc.citation === requested);
            if (projection && doc) {
                ref = { projection, doc };
                path = uri(SESSIONS, doc.path);
            }
        }
        if (ref ? !permits(recallPolicy(ctx), ref.projection) :
            !path.startsWith(uri(WORKSPACE, "")) && !isNonSessionDocument(path, recallPolicy(ctx)))
            return { status: "missing" };
        const found = await qmd(index.get(path, { includeBody: true }), signal);
        signal.throwIfAborted();
        const doc = ref?.doc;
        if (!("body" in found) || typeof found.body !== "string" || found.filepath !== path || (ref && !isCurrent(ref.projection.session))) {
            return { status: "missing" };
        }
        const from = integer(params.from, 1, 1, Number.MAX_SAFE_INTEGER);
        const lines = integer(params.lines, 60, 1, 200);
        return { status: "ok", path, citation: doc?.citation ?? path.slice(path.indexOf("/", "qmd://".length) + 1),
            occurredAt: doc?.createdAt, observedAt: doc?.modifiedAt, from,
            text: found.body.split("\n").slice(from - 1, from - 1 + lines).join("\n").slice(0, 16_000) };
    })));
    api.registerTool(tool("memory_sync_sessions", "Sync Memory", "Reindex workspace notes and committed OODA messages.", {}, [], (_params, ctx) => {
        const signal = requestSignal(ctx);
        return waitForSync(sync(true), signal);
    }));
    api.registerTool(tool("memory_sync_status", "Memory Sync Status", "Show the last memory sync and embedding state.", {}, [], (_params, ctx) => {
        checkAgent(ctx);
        return { running: !!syncJob, lastSync, embeddings: embeddingStatus };
    }));
    api.registerTool(tool("memory_diagnostics", "Memory Diagnostics", "Inspect QMD index and sync health.", {}, [], (_params, ctx) => use(ctx, async (index, signal) => ({ index: await qmd(index.getStatus(), signal), lastSync, embeddings: embeddingStatus }))));
    if (peopleEnabled) {
        const usePeople = async (ctx, fn) => {
            const signal = requestSignal(ctx);
            const database = await abortable(openPeople(), signal);
            signal.throwIfAborted();
            return fn(database);
        };
        api.registerTool(tool("memory_people_inspect", "Inspect People", "List active people or inspect a known person and dossier.", { personId: string, limit: count }, [], (params, ctx) => usePeople(ctx, database => {
            const id = nonBlank(params.personId);
            return id ? { person: database.getPerson(id), dossier: database.getDossier(id) }
                : { people: database.listActivePeople(integer(params.limit, 25, 1, 100)) };
        })));
        api.registerTool(tool("memory_people_update", "Update People", "Enable or disable dossier injection for a known person.", { personId: string, enabled: { type: "boolean" } }, ["personId", "enabled"], (params, ctx) => usePeople(ctx, database => {
            const id = nonBlank(params.personId);
            if (!id || typeof params.enabled !== "boolean")
                throw new Error("personId and enabled are required");
            const person = database.setInjection(id, params.enabled);
            return person ? { person } : { status: "missing" };
        })));
    }
    api.registerWakeContributor({
        id: "unblock-memory-whisperers", lanes, deadlineMs: WAKE_DEADLINE_MS,
        async contribute(ctx) {
            const query = nonBlank(ctx.prompt)?.slice(0, 4_000);
            if (!query || !lanes.includes(ctx.lane))
                return null;
            const budget = integer(ctx.deadlineMs, WAKE_DEADLINE_MS, 1, WAKE_DEADLINE_MS);
            const workBudget = Math.max(1, budget - 150);
            const deadline = AbortSignal.timeout(workBudget);
            try {
                const wakeSignal = ctx.signal ? AbortSignal.any([deadline, ctx.signal]) : deadline;
                return await use({ ...ctx, signal: wakeSignal }, async (index, work) => {
                    const policy = recallPolicy(ctx);
                    const live = liveDocuments(policy);
                    let hits = [];
                    try {
                        hits = await search(index, query, 4, policy, live, work, Math.min(800, Math.max(1, Math.floor(workBudget / 2))));
                    }
                    catch (error) {
                        if (!work.aborted)
                            host.logger.debug("Unblock Memory QMD recall unavailable", errorDetail(error));
                    }
                    const crystals = [];
                    try {
                        work.throwIfAborted();
                        const matches = findMatchingCrystalsReadOnly(memoryPath, {
                            agentId: host.agentId, queryText: query, audienceKeys: live.audienceKeys,
                            allowedCorpora: policy.collections, maxResults: 2, includeMembers: true,
                        });
                        for (const { crystal } of matches) {
                            const sources = [];
                            for (const member of crystal.members ?? []) {
                                const expected = uri(member.corpus, "");
                                const path = member.sourcePath.startsWith("qmd://") ? member.sourcePath : expected + member.sourcePath;
                                if (!path.startsWith(expected) || (!isNonSessionDocument(path, policy) && !live.docs.has(path)))
                                    break;
                                work.throwIfAborted();
                                const doc = await qmd(index.get(path), work);
                                if (!("hash" in doc) || doc.filepath !== path || doc.hash !== member.docHash)
                                    break;
                                sources.push(path);
                            }
                            if (sources.length && sources.length === crystal.members?.length) {
                                crystals.push({ summary: crystal.summary, sources, audienceKey: crystal.audienceKey });
                            }
                        }
                    }
                    catch (error) {
                        if (!work.aborted)
                            host.logger.debug("Unblock Memory crystal recall unavailable", errorDetail(error));
                    }
                    work.throwIfAborted();
                    const current = freshness();
                    const currentPath = (path) => {
                        const ref = live.docs.get(path);
                        return ref ? current(ref.projection) : isNonSessionDocument(path, policy);
                    };
                    const currentAudience = (key) => {
                        if (policy.scope !== "all" || key === WORKSPACE_AUDIENCE)
                            return true;
                        for (const projection of byAudience.get(key) ?? []) {
                            if (permits(policy, projection) && current(projection))
                                return true;
                        }
                        return false;
                    };
                    const lines = crystals.flatMap(({ summary, sources, audienceKey }) => currentAudience(audienceKey) && sources.every(currentPath)
                        ? [`- ${xml(summary.slice(0, 400))} (${sources.slice(0, 3).map(path => xml(live.docs.get(path)?.doc.citation ?? path)).join(", ")})`] : []);
                    for (const hit of hits) {
                        if (currentPath(hit.path)) {
                            lines.push(`- ${xml(hit.snippet.replace(/\s+/gu, " ").slice(0, 400))} (${xml(hit.citation)})`);
                        }
                    }
                    const contextBlocks = lines.length ? [`<memory_recall>\n${lines.join("\n")}\n</memory_recall>`] : [];
                    try {
                        const { principal } = ctx;
                        if (!work.aborted && people && ctx.lane === "user" && principal.chatType === "direct" && principal.medium === "slack" &&
                            principal.accountId && principal.userId && principal.isBot === false) {
                            const identity = people.findIdentity(principal.medium, principal.accountId, principal.userId);
                            const person = identity && people.getPerson(identity.personId);
                            const dossier = person?.status === "active" && person.injectionEnabled && people.getVerifiedDossier(person.id);
                            if (dossier) {
                                const recall = renderPeopleDossier(dossier.dossier, Date.now(), people.agentLessonMaxTtlMs, 1_200);
                                if (recall)
                                    contextBlocks.push(`<people>${xml(recall)}</people>`);
                            }
                        }
                    }
                    catch (error) {
                        host.logger.debug("Unblock Memory PeopleSQL recall unavailable", errorDetail(error));
                    }
                    return contextBlocks.length ? { contextBlocks } : null;
                });
            }
            catch (error) {
                if (!ctx.signal?.aborted && !lifecycle?.signal.aborted) {
                    host.logger.debug("Unblock Memory wake unavailable", errorDetail(error));
                }
                return null;
            }
        },
    });
    api.registerService({ id: "unblock-memory-sync", start, stop });
}
export default { manifest, register };
