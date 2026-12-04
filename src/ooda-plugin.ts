import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ChatType, ConversationRecord, OodaPluginApi, OodaPluginDefinition, OodaTool, Principal, ToolCallContext, TurnLane, WakeContext } from "@unblocklabs/ooda-sdk";
import { createStore, openReadOnlySnapshot, type HybridQueryResult, type QMDStore } from "@unblocklabs/qmd";
import type pluginManifest from "../ooda.plugin.json";
import { abortable } from "./abortable.js";
import { resolveDecisionCredential, DEFAULT_DECISION_MODEL } from "./decision-client.js";
import { nonBlank, record } from "./guards.js";
import { conversationAudienceKey, directAudienceKey, WORKSPACE_AUDIENCE } from "./expectations-store.js";
import { findMatchingCrystalsReadOnly } from "./memory-crystals.js";
import { HOT_PATH_BUSY_TIMEOUT_MS, MEMORY_DATABASE } from "./memory-database.js";
import { renderPeopleDossier } from "./people-background.js";
import { PeopleStore, peopleStoreOptions } from "./people-database.js";
import { OodaTranscriptAdapter, projectOodaSession, type OodaSessionSnapshot } from "./ooda-transcript-adapter.js";

const adjacentManifest = new URL("../ooda.plugin.json", import.meta.url);
const manifest: typeof pluginManifest = JSON.parse(readFileSync(
  existsSync(adjacentManifest) ? adjacentManifest : new URL("../../ooda.plugin.json", import.meta.url), "utf8"));

const WORKSPACE = "workspace";
const SESSIONS = "ooda-sessions";
const COLLECTIONS = [WORKSPACE, SESSIONS];
const WORKSPACE_PATTERN = "MEMORY.md,memory/**/*.md,knowledge/**/*.md";
const PROJECTED = { projected: true, includeByDefault: false } as const;
const DEFAULT_LANES: TurnLane[] = ["user", "cron", "heartbeat"];
const ALL_LANES = new Set<string>([...DEFAULT_LANES, "subagent", "api", "cli"]);
const WAKE_DEADLINE_MS = 2_500;
const EMBEDDING_STOP_BUDGET_MS = 1_500;
const string = { type: "string", minLength: 1 } as const;
const count = { type: "integer", minimum: 1 } as const;
type Request = Pick<ToolCallContext, "agentId" | "conversationId" | "signal">;
type Doc = ReturnType<typeof projectOodaSession>[number];
type Projection = { session: OodaSessionSnapshot; audienceKey: string | undefined; docs: Doc[] };
type RecallScope = "audience" | "thread" | "all";
type LegacyImport = { indexPath: string; collections: string[] };
type Handler = (params: Record<string, unknown>, ctx: ToolCallContext) => Record<string, unknown> | Promise<Record<string, unknown>>;

function audienceKey({ medium, accountId, chatType, nativeChannelId, nativePeerId }: Pick<ConversationRecord,
  "medium" | "accountId" | "chatType" | "nativeChannelId" | "nativePeerId">): string | undefined {
  if (chatType === "direct") return directAudienceKey(medium, accountId, nativePeerId);
  if (chatType === "channel" || chatType === "group") return conversationAudienceKey(chatType, medium, accountId, nativeChannelId);
}

function parseScope(value: unknown): RecallScope | undefined {
  if (value === undefined || value === "audience" || value === "thread" || value === "all") return value;
  throw new Error("Invalid Unblock Memory OODA sessionRecall scope");
}

function parseLegacyImport(value: unknown): LegacyImport | undefined {
  if (value === undefined) return;
  const config = record(value);
  const indexPath = nonBlank(config?.indexPath);
  const collections = config?.collections ?? [];
  if (!indexPath || !Array.isArray(collections) || !collections.every(name =>
    typeof name === "string" && /^[\w.-]+$/u.test(name))) throw new Error("Invalid Unblock Memory OODA legacyImport");
  return { indexPath: resolve(indexPath), collections: [...new Set(collections)] };
}

async function prepareCatalog(index: QMDStore, workspace: string, legacy: LegacyImport | undefined, signal: AbortSignal) {
  const db = index.internal.db;
  // QMD's catalog writes are upserts. Serialize preflight, additions and import receipts with other starters.
  db.exec("BEGIN IMMEDIATE");
  try {
    const collections = new Map((await index.listCollections()).map(collection => [collection.name, collection]));
    const workspaceCollection = collections.get(WORKSPACE);
    const sessions = collections.get(SESSIONS);
    if (workspaceCollection && (workspaceCollection.projected || !workspaceCollection.pwd ||
      resolve(workspaceCollection.pwd) !== resolve(workspace) || workspaceCollection.glob_pattern !== WORKSPACE_PATTERN)) {
      throw new Error("QMD workspace collection does not match the OODA workspace and pattern");
    }
    if (sessions && (!sessions.projected || sessions.pwd)) throw new Error("QMD ooda-sessions collection must be projected");
    if (!workspaceCollection) await index.addCollection(WORKSPACE,
      { path: workspace, pattern: WORKSPACE_PATTERN, includeByDefault: false });
    if (!sessions) await index.addCollection(SESSIONS, PROJECTED);

    const imported: string[] = [];
    if (legacy?.collections.length) {
      db.exec("CREATE TABLE IF NOT EXISTS ooda_legacy_imports (collection TEXT PRIMARY KEY, source TEXT NOT NULL)");
      const receipt = db.prepare("SELECT source FROM ooda_legacy_imports WHERE collection = ?");
      const recordImport = db.prepare("INSERT INTO ooda_legacy_imports (collection, source) VALUES (?, ?)");
      const pending = legacy.collections.filter(name => {
        const target = `legacy-${name}`;
        const existing = collections.get(target);
        const prior = record(receipt.get(target));
        if ((prior && prior.source !== legacy.indexPath) || (existing && (!prior || !existing.projected ||
          existing.pwd || existing.includeByDefault))) throw new Error(`QMD legacy import collection conflict: ${target}`);
        if (existing?.active_count) imported.push(target);
        return !prior;
      });
      if (pending.length) {
        const snapshot = openReadOnlySnapshot(legacy.indexPath);
        try {
          const rowsByName = new Map<string, ReturnType<typeof snapshot.listActiveDocuments>>();
          for (const doc of snapshot.listActiveDocuments(pending)) {
            const rows = rowsByName.get(doc.collection);
            if (rows) rows.push(doc);
            else rowsByName.set(doc.collection, [doc]);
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
                  if (content === null) throw new Error(`QMD legacy import missing document: ${name}/${path}`);
                  yield { path, title, content, modifiedAt };
                }
              })(), { cleanup: false, signal });
              imported.push(target);
            }
            recordImport.run(target, legacy.indexPath);
          }
        } finally { snapshot.close(); }
      }
    }
    signal.throwIfAborted();
    db.exec("COMMIT");
    return imported;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* SQLite may already have rolled back. */ }
    throw error;
  }
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

function xml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function uri(collection: string, path: string): string { return `qmd://${collection}/${path}`; }

function tool(name: string, label: string, description: string, properties: OodaTool["parameters"]["properties"],
  required: string[], handler: Handler): OodaTool {
  return {
    name, label, description, parameters: { type: "object", properties, required, additionalProperties: false },
    async execute(params, ctx) {
      try {
        ctx.signal?.throwIfAborted();
        const details = await handler(params, ctx);
        return { content: [{ type: "text", text: JSON.stringify(details) }], details };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : "Memory operation failed" }], isError: true };
      }
    },
  };
}

function register(api: OodaPluginApi): void {
  const { host } = api;
  const config = host.pluginConfig;
  const requestedLanes = config.lanes;
  if (requestedLanes !== undefined && (!Array.isArray(requestedLanes) ||
    !requestedLanes.every(lane => typeof lane === "string" && ALL_LANES.has(lane)))) {
    throw new Error("Invalid Unblock Memory OODA lanes");
  }
  const lanes = [...new Set((requestedLanes ?? DEFAULT_LANES) as TurnLane[])];
  const decision = record(config.decisionModel);
  const decisionConfig = { enabled: decision?.enabled !== false, endpoint: nonBlank(decision?.endpoint),
    apiKey: nonBlank(decision?.apiKey), apiKeyFile: nonBlank(decision?.apiKeyFile) };
  const embeddings = config.embeddings !== false;
  const peopleEnabled = record(config.people)?.enabled === true;
  const legacyImport = parseLegacyImport(config.legacyImport);
  const sessionRecall = record(config.sessionRecall);
  const defaultScope = parseScope(sessionRecall?.scope) ?? "audience";
  const overrides = record(sessionRecall?.scopeByChatType);
  const chatTypes = ["channel", "group", "direct", "internal"] as const satisfies readonly ChatType[];
  const scopeByChatType = new Map(chatTypes.map(type => [type, parseScope(overrides?.[type])]));
  const recallChatTypes = sessionRecall?.chatTypes;
  const isChatType = (type: unknown): type is ChatType => chatTypes.some(known => known === type);
  const allowedChatTypes = recallChatTypes === undefined ? undefined :
    Array.isArray(recallChatTypes) && recallChatTypes.every(isChatType) ? new Set(recallChatTypes) : undefined;
  if (recallChatTypes !== undefined && !allowedChatTypes) throw new Error("Invalid Unblock Memory OODA sessionRecall chatTypes");
  const configuredStateDir = nonBlank(config.stateDir);
  const stateDir = configuredStateDir ?? join(host.stateDir, "unblock-memory");
  const configuredIndexFile = nonBlank(config.indexFile);
  const indexPath = join(stateDir, configuredIndexFile ?? "qmd.sqlite");
  const memoryPath = join(stateDir, MEMORY_DATABASE);
  let legacyCollections: string[] = [];
  let store: QMDStore | undefined;
  let adapter: OodaTranscriptAdapter | undefined;
  let people: PeopleStore | undefined;
  let lifecycle: AbortController | undefined;
  let opening: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let unsubscribeCommitted: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let syncJob: { full: boolean; promise: Promise<Record<string, unknown>> } | undefined;
  let fullSyncPending = false;
  let rerun = false;
  let embeddingJob: Promise<void> | undefined;
  let embeddingStatus = embeddings ? "pending" : "disabled";
  let lastSync: Record<string, unknown> | undefined;
  const dirtySessions = new Set<string>();
  const allProjections = new Map<string, Projection>();
  const conversations = new Map<string, Set<Projection>>();
  const byAudience = new Map<string, Set<Projection>>();
  const active = new Set<Promise<unknown>>();

  function errorDetail(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  function checkAgent(ctx: Request) {
    if (ctx.agentId !== host.agentId) throw new Error("Memory agent mismatch");
    ctx.signal?.throwIfAborted();
  }

  function use<T>(ctx: Request, fn: (index: QMDStore, signal: AbortSignal) => Promise<T>): Promise<T> {
    checkAgent(ctx);
    if (!store || !lifecycle || lifecycle.signal.aborted) throw new Error("Memory service is not running");
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, lifecycle.signal]) : lifecycle.signal;
    const operation = fn(store, signal);
    active.add(operation);
    return operation.finally(() => { active.delete(operation); });
  }

  function embed(index: QMDStore) {
    const signal = lifecycle?.signal;
    if (!embeddings || embeddingJob || !signal || signal.aborted) return;
    embeddingStatus = "running";
    embeddingJob = index.embed().then(result => {
      if (!signal.aborted) embeddingStatus = result.errors ? "unavailable" : "ready";
    }).catch(error => {
      if (signal.aborted) return;
      embeddingStatus = "unavailable";
      host.logger.warn("Unblock Memory embeddings unavailable; lexical search remains available", errorDetail(error));
    }).finally(() => { if (!signal.aborted) embeddingJob = undefined; });
  }

  async function embeddingTimedOut(job: Promise<void> | undefined): Promise<boolean> {
    if (!job) return false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        job.then(() => false, () => false),
        new Promise<true>(resolve => { timeout = setTimeout(() => resolve(true), EMBEDDING_STOP_BUDGET_MS); }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  function publish(sessionId: string, projection: Projection | null) {
    const previous = allProjections.get(sessionId);
    function updateBucket(buckets: Map<string, Set<Projection>>, oldKey: string | undefined, newKey: string | undefined) {
      if (previous && oldKey !== undefined) {
        const group = buckets.get(oldKey);
        group?.delete(previous);
        if (!group?.size) buckets.delete(oldKey);
      }
      if (projection && newKey !== undefined) {
        const group = buckets.get(newKey) ?? new Set<Projection>();
        group.add(projection);
        buckets.set(newKey, group);
      }
    }
    updateBucket(conversations, previous?.session.conversationId, projection?.session.conversationId);
    updateBucket(byAudience, previous?.audienceKey, projection?.audienceKey);
    if (projection) allProjections.set(sessionId, projection);
    else allProjections.delete(sessionId);
  }

  function clearProjections() {
    allProjections.clear();
    conversations.clear();
    byAudience.clear();
  }

  function sameLeaf(previous: OodaSessionSnapshot, current: Pick<OodaSessionSnapshot,
    "sessionId" | "conversationId" | "rewriteGeneration" | "activeLeafEventId">) {
    return previous.sessionId === current.sessionId && previous.conversationId === current.conversationId &&
      previous.rewriteGeneration === current.rewriteGeneration && previous.activeLeafEventId === current.activeLeafEventId;
  }

  function loadProjection(source: OodaTranscriptAdapter, sessionId: string, previous?: Projection): Projection | null {
    const branch = source.readActiveBranch(sessionId);
    if (!branch) return null;
    const { session, entries } = branch;
    if (previous && sameLeaf(previous.session, session) && previous.session.maxSeq === session.maxSeq) return previous;
    return { session, audienceKey: audienceKey(session), docs: projectOodaSession(session, entries) };
  }

  function sync(full: boolean): Promise<Record<string, unknown>> {
    if (syncJob) return full && !syncJob.full
      ? syncJob.promise.then(() => sync(true), () => sync(true))
      : syncJob.promise;
    const index = store, source = adapter, signal = lifecycle?.signal;
    if (!index || !source || !signal || signal.aborted) return Promise.reject(new Error("Memory service is not running"));
    clearTimeout(scheduled);
    scheduled = undefined;
    if (full) fullSyncPending = false;
    const dirty = [...dirtySessions];
    dirtySessions.clear();
    const promise = (async () => {
      if (full) {
        const workspace = await index.update({ collections: [WORKSPACE] });
        signal.throwIfAborted();
        const next = new Map<string, Projection>();
        for (const session of source.listSessions()) {
          signal.throwIfAborted();
          if (session.status === "archived") continue;
          const { sessionId } = session;
          const previous = allProjections.get(sessionId);
          // An unchanged active leaf in the same generation implies the same max sequence.
          const projection = previous && sameLeaf(previous.session, session)
            ? previous : loadProjection(source, sessionId, previous);
          if (projection) next.set(sessionId, projection);
        }
        const documents = function* () {
          for (const { docs } of next.values()) yield* docs;
        };
        const projected = await index.syncProjectedCollection(SESSIONS, documents(), { signal });
        clearProjections();
        for (const [sessionId, projection] of next) publish(sessionId, projection);
        if (workspace.needsEmbedding || projected.upserted || embeddingStatus !== "ready") embed(index);
        return lastSync = { status: "ok", mode: "full", completedAt: new Date().toISOString(), sessions: next.size, workspace, projected };
      }

      let upserted = 0, retracted = 0;
      for (const sessionId of dirty) {
        signal.throwIfAborted();
        const previous = allProjections.get(sessionId);
        const next = loadProjection(source, sessionId, previous);
        if (next === previous) continue;
        const oldPaths = new Set(previous?.docs.map(doc => doc.path));
        for (const { path, content, title, createdAt, modifiedAt } of next?.docs ?? []) {
          if (oldPaths.delete(path)) continue;
          signal.throwIfAborted();
          if ((await index.upsertDocument(SESSIONS, path, content, { title, createdAt, modifiedAt })).changed) upserted++;
        }
        for (const path of oldPaths) {
          signal.throwIfAborted();
          if ((await index.retractDocument(SESSIONS, path)).deactivated) retracted++;
        }
        publish(sessionId, next);
      }
      if (upserted || embeddingStatus !== "ready") embed(index);
      return lastSync = { status: "ok", mode: "incremental", completedAt: new Date().toISOString(),
        sessions: dirty.length, projected: { upserted, retracted } };
    })().catch(error => {
      if (!signal.aborted) {
        for (const sessionId of dirty) dirtySessions.add(sessionId);
        lastSync = { status: "unavailable", completedAt: new Date().toISOString() };
        host.logger.warn("Unblock Memory sync unavailable", errorDetail(error));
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

  function scheduleSync(full = false) {
    if (!lifecycle || lifecycle.signal.aborted) return;
    fullSyncPending ||= full;
    if (syncJob) { rerun = true; return; }
    if (scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      const full = fullSyncPending;
      fullSyncPending = false;
      if (full || dirtySessions.size) {
        // sync() records unexpected failures; stop handles the rejected job.
        void sync(full).catch(() => {});
      }
    }, 50);
    scheduled.unref();
  }

  function observePerson(principal: Principal) {
    if (!people || principal.isBot || principal.medium !== "slack" || !principal.accountId || !principal.userId ||
      (principal.chatType !== "direct" && principal.chatType !== "channel")) return;
    try {
      people.observeIdentity({ provider: principal.medium, accountScope: principal.accountId, externalId: principal.userId,
        displayName: principal.userName });
    } catch (error) { host.logger.warn("Unblock Memory could not observe PeopleSQL identity", errorDetail(error)); }
  }

  function start(): Promise<void> {
    if (stopping) return stopping.then(start);
    if (opening || lifecycle) return opening ?? Promise.resolve();
    const controller = lifecycle = new AbortController();
    opening = (async () => {
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      if (legacyImport) {
        const source = statSync(legacyImport.indexPath, { bigint: true, throwIfNoEntry: false });
        const target = statSync(indexPath, { bigint: true, throwIfNoEntry: false });
        if (legacyImport.indexPath === resolve(indexPath) || (source && target && source.dev === target.dev && source.ino === target.ino)) {
          throw new Error("QMD legacy import source and destination must be separate files");
        }
      }
      store = await createStore({ dbPath: indexPath });
      controller.signal.throwIfAborted();
      store.internal.db.exec("PRAGMA secure_delete = ON");
      legacyCollections = await prepareCatalog(store, host.workspace, legacyImport, controller.signal);
      controller.signal.throwIfAborted();
      adapter = new OodaTranscriptAdapter(host.transcripts);
      if (peopleEnabled) people = new PeopleStore(memoryPath, { ...peopleStoreOptions(), busyTimeoutMs: HOT_PATH_BUSY_TIMEOUT_MS });
      unsubscribeCommitted = host.transcripts.onCommitted(ev => {
        dirtySessions.add(ev.sessionId);
        scheduleSync();
        if (ev.kind === "user" && ev.principal) observePerson(ev.principal);
      });
      timer = setInterval(() => scheduleSync(true), integer(config.syncIntervalMs, 60_000, 1_000, 2_147_483_647));
      timer.unref();
      scheduleSync(true);
    })().finally(() => { opening = undefined; });
    return opening.catch(async error => {
      if (!controller.signal.aborted) await stop();
      throw error;
    });
  }

  function stop(): Promise<void> {
    if (stopping) return stopping;
    if (!lifecycle) return Promise.resolve();
    lifecycle.abort();
    clearInterval(timer);
    clearTimeout(scheduled);
    timer = scheduled = undefined;
    unsubscribeCommitted?.();
    unsubscribeCommitted = undefined;
    stopping = (async () => {
      const [timedOut] = await Promise.all([
        embeddingTimedOut(embeddingJob),
        Promise.allSettled([opening, syncJob?.promise, ...active]),
      ]);
      const index = store, personStore = people;
      adapter = people = store = undefined;
      embeddingJob = undefined;
      embeddingStatus = embeddings ? "pending" : "disabled";
      clearProjections();
      legacyCollections = [];
      dirtySessions.clear();
      fullSyncPending = rerun = false;
      try { personStore?.close(); }
      finally {
        if (index && timedOut) {
          // QMD closes SQLite after native model disposal, which can itself stall.
          // Close SQLite now to fence late writes; its later close is idempotent.
          try { index.internal.close(); }
          finally {
            void index.close().catch(error => {
              host.logger.warn("Unblock Memory QMD close failed", errorDetail(error));
            });
          }
        } else {
          await index?.close();
        }
      }
    })().finally(() => { lifecycle = undefined; stopping = undefined; });
    return stopping;
  }

  function isCurrent(session: OodaSessionSnapshot): boolean {
    try { return adapter?.isCurrent(session) ?? false; }
    catch (error) {
      host.logger.debug("Unblock Memory transcript freshness check failed", errorDetail(error));
      return false;
    }
  }

  // Authorize from canonical branch snapshots before passing paths to QMD or a decision provider.
  function liveDocuments(ctx: Request) {
    const canonical = host.transcripts.getConversation(ctx.conversationId);
    const conversation = canonical?.conversationId === ctx.conversationId ? canonical : undefined;
    const key = conversation && audienceKey(conversation);
    const scope = conversation ? scopeByChatType.get(conversation.chatType) ?? defaultScope : "thread";
    const projections = scope === "all" ? allProjections.values() :
      scope === "audience" && key ? byAudience.get(key) : conversations.get(ctx.conversationId);
    const audienceKeys = new Set([WORKSPACE_AUDIENCE]);
    if (scope !== "all" && key) audienceKeys.add(key);
    // Imported documents carry no canonical audience or chat type.
    const collections = scope === "all" && !allowedChatTypes ? [...COLLECTIONS, ...legacyCollections] : COLLECTIONS;
    const docs = new Map<string, { doc: Doc; session: OodaSessionSnapshot }>();
    for (const projection of projections ?? []) {
      const { session, audienceKey } = projection;
      if (scope === "all" && allowedChatTypes && !allowedChatTypes.has(session.chatType)) continue;
      if (!isCurrent(session)) continue;
      if (scope === "all" && audienceKey) audienceKeys.add(audienceKey);
      for (const doc of projection.docs) docs.set(uri(SESSIONS, doc.path), { doc, session });
    }
    return { docs, collections, audienceKeys: [...audienceKeys] };
  }

  // Retrieval can yield while a session is rewritten. Recheck only the snapshots behind returned
  // evidence, once per session, rather than rebuilding the conversation's document map.
  function currentDocument(live: ReturnType<typeof liveDocuments>) {
    const current = new Map<string, boolean>();
    return (path: string) => {
      const ref = live.docs.get(path);
      if (!ref) return;
      const { session, doc } = ref;
      const valid = current.get(session.sessionId) ?? isCurrent(session);
      current.set(session.sessionId, valid);
      return valid ? doc : undefined;
    };
  }

  function isNonSessionDocument(path: string, live: ReturnType<typeof liveDocuments>): boolean {
    return live.collections.some(collection => collection !== SESSIONS && path.startsWith(uri(collection, "")));
  }

  async function search(index: QMDStore, query: string, limit: number, live: ReturnType<typeof liveDocuments>, signal: AbortSignal) {
    const allowedPaths = { [SESSIONS]: [...live.docs.values()].map(({ doc }) => doc.path) };
    const { collections } = live;
    const options = { query, limit, collections, allowedPaths };
    let hits: HybridQueryResult[] | undefined;
    try {
      const apiKey = await resolveDecisionCredential(decisionConfig);
      if (apiKey) {
        const decisionSignal = AbortSignal.any([signal, AbortSignal.timeout(800)]);
        hits = await index.search({ ...options, ...(!embeddings && { queries: [{ type: "lex", query }] }),
          signal: decisionSignal, decisionModel: {
          apiKey, endpoint: decisionConfig.endpoint, model: DEFAULT_DECISION_MODEL, timeoutMs: 750,
        } });
      }
    } catch (error) {
      if (!signal.aborted) host.logger.debug("Unblock Memory decision recall unavailable", errorDetail(error));
    }
    signal.throwIfAborted();
    if (!hits && embeddings) {
      try { hits = await index.search({ ...options, signal, rerank: false }); }
      catch (error) {
        signal.throwIfAborted();
        host.logger.debug("Unblock Memory hybrid recall unavailable", errorDetail(error));
      }
    }
    hits ??= (await index.discoverCandidates({ ...options, collection: collections, signal, lane: "lex" }))
      .map(hit => ({ ...hit, score: 1 / (1 + hit.rank) }));
    signal.throwIfAborted();
    const seen = new Set<string>();
    return hits.flatMap(hit => {
      const doc = live.docs.get(hit.file)?.doc;
      if (seen.has(hit.file) || (!doc && !isNonSessionDocument(hit.file, live))) return [];
      seen.add(hit.file);
      return [{ path: hit.file, citation: doc?.citation ?? hit.ref?.path ?? hit.displayPath,
        snippet: hit.bestChunk.slice(0, 1_200), score: hit.score, occurredAt: doc?.createdAt, observedAt: doc?.modifiedAt }];
    });
  }

  api.registerTool(tool("memory_search", "Memory Search", "Search workspace notes and visible messages within the configured recall scope.",
    { query: string, limit: { ...count, maximum: 20 } }, ["query"], async (params, ctx) => {
      const query = nonBlank(params.query);
      if (!query || query.length > 4_000) throw new Error("query must contain 1–4000 characters");
      return use(ctx, async (index, signal) => {
        const live = liveDocuments(ctx);
        const hits = await search(index, query, integer(params.limit, 6, 1, 20), live, signal);
        const current = currentDocument(live);
        return { results: hits.filter(hit => isNonSessionDocument(hit.path, live) || current(hit.path)) };
      });
    }));
  api.registerTool(tool("memory_get", "Memory Get", "Read an indexed source by search path or session_id:seq citation.",
    { path: string, from: count, lines: count }, ["path"], (params, ctx) => use(ctx, async (index, signal) => {
      const requested = nonBlank(params.path);
      if (!requested) throw new Error("path is required");
      const live = liveDocuments(ctx);
      const path = live.docs.has(requested) ? requested : [...live.docs].find(([, { doc }]) => doc.citation === requested)?.[0] ??
        (requested.startsWith("qmd://") ? requested : uri(WORKSPACE, requested));
      if (!live.docs.has(path) && !isNonSessionDocument(path, live)) return { status: "missing" };
      const found = await index.get(path, { includeBody: true });
      signal.throwIfAborted();
      const doc = currentDocument(live)(path);
      if (!("body" in found) || typeof found.body !== "string" || found.filepath !== path || (live.docs.has(path) && !doc)) {
        return { status: "missing" };
      }
      const from = integer(params.from, 1, 1, Number.MAX_SAFE_INTEGER);
      const lines = integer(params.lines, 60, 1, 200);
      return { status: "ok", path, citation: doc?.citation ?? path.slice(path.indexOf("/", "qmd://".length) + 1),
        occurredAt: doc?.createdAt, observedAt: doc?.modifiedAt, from,
        text: found.body.split("\n").slice(from - 1, from - 1 + lines).join("\n").slice(0, 16_000) };
    })));
  api.registerTool(tool("memory_sync_sessions", "Sync Memory", "Reindex workspace notes and committed OODA messages.",
    {}, [], (_params, ctx) => use(ctx, () => sync(true))));
  api.registerTool(tool("memory_sync_status", "Memory Sync Status", "Show the last memory sync and embedding state.",
    {}, [], (_params, ctx) => {
      checkAgent(ctx);
      return { running: !!syncJob, lastSync, embeddings: embeddingStatus };
    }));
  api.registerTool(tool("memory_diagnostics", "Memory Diagnostics", "Inspect QMD index and sync health.",
    {}, [], (_params, ctx) => use(ctx, async index => ({ index: await index.getStatus(), lastSync, embeddings: embeddingStatus }))));

  if (peopleEnabled) {
    const requirePeople = (ctx: ToolCallContext) => {
      checkAgent(ctx);
      if (!people || lifecycle?.signal.aborted) throw new Error("PeopleSQL is not running");
      if (ctx.principal.trustTier !== "trusted_operator") throw new Error("PeopleSQL requires a trusted operator");
      return people;
    };
    api.registerTool(tool("memory_people_inspect", "Inspect People", "List active people or inspect a known person and dossier.",
      { personId: string, limit: count }, [], (params, ctx) => {
        const database = requirePeople(ctx);
        const id = nonBlank(params.personId);
        return id ? { person: database.getPerson(id), dossier: database.getDossier(id) }
          : { people: database.listActivePeople(integer(params.limit, 25, 1, 100)) };
      }));
    api.registerTool(tool("memory_people_update", "Update People", "Enable or disable dossier injection for a known person.",
      { personId: string, enabled: { type: "boolean" } }, ["personId", "enabled"], (params, ctx) => {
        const database = requirePeople(ctx);
        const id = nonBlank(params.personId);
        if (!id || typeof params.enabled !== "boolean") throw new Error("personId and enabled are required");
        const person = database.setInjection(id, params.enabled);
        return person ? { person } : { status: "missing" };
      }));
  }

  api.registerWakeContributor({
    id: "unblock-memory-whisperers", lanes, deadlineMs: WAKE_DEADLINE_MS,
    async contribute(ctx: WakeContext) {
      const query = nonBlank(ctx.prompt)?.slice(0, 4_000);
      if (!query || !lanes.includes(ctx.lane)) return null;
      const budget = integer(ctx.deadlineMs, WAKE_DEADLINE_MS, 1, WAKE_DEADLINE_MS);
      const deadline = AbortSignal.timeout(Math.max(1, budget - 150));
      try {
        return await use(ctx, async (index, running) => {
          const work = AbortSignal.any([deadline, running]);
          const live = liveDocuments(ctx);
          let hits: Awaited<ReturnType<typeof search>> = [];
          try { hits = await abortable(search(index, query, 4, live, work), work); }
          catch (error) {
            if (!work.aborted) host.logger.debug("Unblock Memory QMD recall unavailable", errorDetail(error));
          }
          const crystals: Array<{ summary: string; sources: string[] }> = [];
          try {
            work.throwIfAborted();
            const matches = findMatchingCrystalsReadOnly(memoryPath, {
              agentId: host.agentId, queryText: query, audienceKeys: live.audienceKeys,
              allowedCorpora: live.collections, maxResults: 2, includeMembers: true,
            });
            for (const { crystal } of matches) {
              const sources: string[] = [];
              for (const member of crystal.members ?? []) {
                const expected = uri(member.corpus, "");
                const path = member.sourcePath.startsWith("qmd://") ? member.sourcePath : expected + member.sourcePath;
                if (!path.startsWith(expected) || (!isNonSessionDocument(path, live) && !live.docs.has(path))) break;
                work.throwIfAborted();
                const doc = await abortable(index.get(path), work);
                if (!("hash" in doc) || doc.filepath !== path || doc.hash !== member.docHash) break;
                sources.push(path);
              }
              if (sources.length && sources.length === crystal.members?.length) crystals.push({ summary: crystal.summary, sources });
            }
          } catch (error) {
            if (!work.aborted) host.logger.debug("Unblock Memory crystal recall unavailable", errorDetail(error));
          }
          running.throwIfAborted();
          const current = currentDocument(live);
          const lines = crystals.flatMap(({ summary, sources }) => sources.every(path => isNonSessionDocument(path, live) || current(path))
            ? [`- ${xml(summary.slice(0, 400))} (${sources.slice(0, 3).map(path => xml(live.docs.get(path)?.doc.citation ?? path)).join(", ")})`] : []);
          for (const hit of hits) {
            if (isNonSessionDocument(hit.path, live) || current(hit.path)) {
              lines.push(`- ${xml(hit.snippet.replace(/\s+/gu, " ").slice(0, 400))} (${xml(hit.citation)})`);
            }
          }
          const contextBlocks = lines.length ? [`<memory_recall>\n${lines.join("\n")}\n</memory_recall>`] : [];
          try {
            const { principal } = ctx;
            if (!work.aborted && people && ctx.lane === "user" && principal.chatType === "direct" && principal.medium === "slack" &&
              principal.accountId && principal.userId && !principal.isBot) {
              const identity = people.findIdentity(principal.medium, principal.accountId, principal.userId);
              const person = identity && people.getPerson(identity.personId);
              const dossier = person?.status === "active" && person.injectionEnabled && people.getDossier(person.id);
              if (dossier) {
                const recall = renderPeopleDossier(dossier.dossier, Date.now(), people.agentLessonMaxTtlMs, 1_200);
                if (recall) contextBlocks.push(`<people>${xml(recall)}</people>`);
              }
            }
          } catch (error) {
            host.logger.debug("Unblock Memory PeopleSQL recall unavailable", errorDetail(error));
          }
          return contextBlocks.length ? { contextBlocks } : null;
        });
      } catch (error) {
        if (!ctx.signal?.aborted && !lifecycle?.signal.aborted) {
          host.logger.debug("Unblock Memory wake unavailable", errorDetail(error));
        }
        return null;
      }
    },
  });
  api.registerService({ id: "unblock-memory-sync", start, stop });
}

export function createOodaMemoryPlugin(): OodaPluginDefinition {
  return { manifest, register };
}

export const oodaPlugin = createOodaMemoryPlugin();
export default oodaPlugin;
