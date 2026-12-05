import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import manifest from "../ooda.plugin.json" with { type: "json" };
import { resolveOodaConfig } from "./ooda-config.js";
import { OodaTranscriptSource, oodaMessage, visibleOodaEvent } from "./ooda-transcript-reader.js";
import { QmdMemoryRuntime } from "./qmd-runtime.js";
import { createGetTool, createSearchTool, createSyncSessionsTool, createSyncStatusTool } from "./memory-tools.js";
import { registerEventsTools } from "./events-tools.js";
import { registerPeopleTools } from "./people-tools.js";
import { registerPeoplePrimerTool } from "./people-primer-tool.js";
import { createOodaPeopleWhisperer } from "./people-hooks.js";
import { peopleStoreOptions } from "./people-database.js";
import { PeopleStorePool } from "./people-store-pool.js";
import { oodaSlackDirectory } from "./ooda-slack-directory.js";
import { WhispererDiagnostics } from "./diagnostics.js";
import { createWhispererPrompt } from "./whisperer-prompt.js";
import { registerMemoryWhisperer } from "./memory-whisperer.js";
import { registerSkillWhisperer } from "./skill-whisperer.js";
import { registerMyTurn } from "./my-turn.js";
import { registerSafetyWhisperer } from "./safety-whisperer.js";
import { createExpectationsWhisperer } from "./expectations-whisperer.js";
import { conversationAudienceKey, directAudienceKey } from "./expectations-store.js";
import { RecallLedgerWriter } from "./recall-ledger.js";
import { brightnessRecipeHash } from "./memory-brightness.js";
import { promptDecisionCredential } from "./decision-client.js";
import { HOT_PATH_BUSY_TIMEOUT_MS } from "./memory-database.js";
import { nonBlank, record } from "./guards.js";
import { createDisposableLongSignal, setLongInterval } from "./long-timer.js";
import { DEFAULTS } from "./defaults.js";
import { isSqliteBusy } from "./work-store.js";
import { jsonResult } from "./tool-result.js";
const COMMIT_COALESCE_MS = 50;
function wakeSurface(lane) {
    return lane === "cron" || lane === "heartbeat" || lane === "subagent" ? lane : "user";
}
/** The shared handlers subscribe to these lifecycle events; OODA owns when they are emitted. */
function wakeHooks(host) {
    const handlers = {};
    function get(name) { return handlers[name] ??= []; }
    const hooks = {
        on(name, listener) { get(name).push(listener); },
        config: {},
        logger: host.logger,
    };
    return {
        hooks,
        async emit(name, ...args) {
            for (const fn of get(name)) {
                try {
                    await Reflect.apply(fn, undefined, args);
                }
                catch (error) {
                    host.logger.warn(`Unblock Memory ${name} observer failed`, { error: String(error) });
                }
            }
        },
    };
}
function instance(host, settings, diagnostics) {
    const { config, env } = settings;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const requests = new Set();
    const disposers = [];
    const warn = (error) => {
        if (!signal.aborted)
            host.logger.warn("Unblock Memory OODA operation failed", { error: String(error) });
    };
    const i = { cfg: {}, agentId: env.agentId };
    const agentName = () => host.agentName?.trim() || env.agentId;
    const dbPathForAgent = () => env.dbPath;
    let reader;
    const sessionScope = context => settings.scopeFor(context?.oodaConversationId)?.session;
    const runtime = new QmdMemoryRuntime({
        stateRoot: () => env.stateDir,
        agentIds: () => [env.agentId],
        agentName,
        workspace: () => env.workspaceDir,
        transcript: () => env.transcriptSource,
    }, config.corpora, {
        agentEnv: env, embeddings: settings.embeddings, legacyImport: settings.legacyImport,
        keepEmbeddingModelWarm: config.keepEmbeddingModelWarm, analysisExecutable: config.analysis.executable,
        extraction: config.extraction, fleetCommons: config.fleetCommons, syntheticInput: config.syntheticInput,
        recallLedgerEnabled: config.recallLedger.enabled, candidatesPerLane: config.retrieval.candidatesPerLane, onError: warn,
        sessionScope,
        legacyRecall: context => !settings.scopeFor(context?.oodaConversationId),
        sessionCurrent: indexed => {
            const meta = reader?.reader.getSessionMeta(indexed.sessionId);
            if (reader)
                return !!meta && !meta.archived && meta.rewriteGeneration === indexed.sourceGeneration && meta.maxSeq >= indexed.maxSeq;
            const branch = host.transcripts.readActiveBranch(indexed.sessionId, { fromSeq: indexed.maxSeq, limit: 1 });
            return !!branch && branch.session.status !== "archived" && branch.rewriteGeneration === indexed.sourceGeneration &&
                branch.session.conversationId === indexed.conversationId && branch.maxSeq >= indexed.maxSeq;
        },
    });
    const stores = new PeopleStorePool(dbPathForAgent, peopleStoreOptions(config.people));
    const ledger = config.recallLedger.enabled ? {
        writer: new RecallLedgerWriter({ ...config.recallLedger, onError: warn }),
        dbPathForAgent,
    } : undefined;
    const w = config.memoryWhisperer;
    const brightness = w.brightness;
    const searchRecipeHash = brightness && w.recipeHash === brightnessRecipeHash(brightness.recipe) ? undefined : w.recipeHash;
    const { hooks, emit } = wakeHooks(host);
    const tools = new Map([
        ["memory_search", ctx => createSearchTool(runtime, ctx, config.decisionModel, config.retrieval, diagnostics, ledger && { ...ledger, recipeHash: searchRecipeHash }, undefined, "ooda")],
        ["memory_get", ctx => createGetTool(runtime, ctx, ledger)],
        ["memory_sync_sessions", ctx => createSyncSessionsTool(runtime, ctx)],
        ["memory_sync_status", ctx => createSyncStatusTool(runtime, ctx)],
        ["memory_diagnostics", () => ({
                name: "memory_diagnostics", label: "Memory Diagnostics", description: "Inspect QMD, session sync, Whisperer activity and PeopleSQL on OODA.",
                parameters: { type: "object", properties: {}, additionalProperties: false },
                async execute() {
                    const { manager, error } = await runtime.getMemorySearchManager(i);
                    return jsonResult({
                        qmd: manager ? { ...manager.status(), ...await manager.diagnostics(), embeddingsEnabled: settings.embeddings } : { error },
                        sessionSync: await runtime.sessionSyncStatus(env.agentId),
                        whisperers: { ...diagnostics.snapshot(env.agentId), enabled: Object.keys(whisperers).filter(key => Boolean(whisperers[key])) },
                        people: { enabled: config.people.enabled, primerEnabled: config.peoplePrimer.enabled,
                            slackDirectory: !!oodaSlackDirectory(host) },
                        ooda: { sdkMinor: host.sdkMinorVersion, stateDir: env.stateDir, indexPath: env.indexPath,
                            transcriptReader: reader ? "open" : "pending_or_unavailable", lanes: settings.lanes },
                    });
                },
            })],
    ]);
    const registrar = {
        registerTool(factory, options) {
            if (typeof factory !== "function" || options?.names?.length !== 1)
                throw new Error("Expected one memory tool factory");
            tools.set(options.names[0], factory);
        },
    };
    registerPeopleTools(registrar, stores, config, runtime, ctx => oodaSlackDirectory(host, ctx.messageChannel === "slack" ? ctx.agentAccountId : undefined), agentName);
    registerPeoplePrimerTool(registrar, runtime, stores, config, undefined, agentName);
    registerEventsTools(registrar, config.eventsTools, ctx => ({
        agentId: env.agentId, transcriptSource: env.transcriptSource, allowedChatTypes: config.eventsTools.chatTypes,
        callerSessionId: ctx.sessionId, conversationVisible: settings.scopeFor(ctx.oodaConversationId)?.conversation,
    }), true);
    const whisperers = {
        memory: registerMemoryWhisperer(hooks, runtime, { ...w, maxHints: w.maxHints || Infinity }, config.decisionModel, diagnostics, ledger, {
            syntheticInput: config.syntheticInput, recipeHash: w.recipeHash,
            ...(w.derivedObservations ? { derivedObservations: {
                    dbPathForAgent, maxHints: w.derivedMaxHints, maxPayloadChars: w.maxInjectedChars,
                    minTokenOverlap: w.derivedMinTokenOverlap, minSharedTokens: w.derivedMinSharedTokens,
                    getCollectionGenerations: (agentId, corpora) => runtime.committedCollectionGenerations({ cfg: i.cfg, agentId }, corpora),
                } } : {}),
            ...(brightness ? { brightness: { ...brightness, dbPathForAgent, baselineMinInteractions: config.insideOut.baselineMinInteractions } } : {}),
            ...(w.crystalsEnabled ? { crystals: {
                    dbPathForAgent, maxHints: w.crystalMaxHints, maxPayloadChars: w.maxInjectedChars,
                    minTokenOverlap: w.crystalMinTokenOverlap, minSharedTokens: w.crystalMinSharedTokens, ltmRankBoost: w.crystalLtmRankBoost,
                    allAudiences: id => !settings.scopeFor(id),
                    audienceKey: identity => {
                        const session = identity.sessionKey ? host.transcripts.getSessionByKey(identity.sessionKey) : undefined;
                        const conversation = session && host.transcripts.getConversation(session.conversationId);
                        return conversation?.chatType === "direct" ? directAudienceKey(conversation.medium, conversation.accountId, conversation.nativePeerId)
                            : conversation?.chatType === "channel" || conversation?.chatType === "group"
                                ? conversationAudienceKey(conversation.chatType, conversation.medium, conversation.accountId, conversation.nativeChannelId) : undefined;
                    },
                } } : {}),
        }),
        skill: registerSkillWhisperer(hooks, runtime, config.skillWhisperer, config.decisionModel, diagnostics, ledger && { ...ledger, recipeHash: config.skillWhisperer.recipeHash }),
        people: config.people.enabled && config.people.whisperer.enabled ? createOodaPeopleWhisperer(stores, config.people) : undefined,
        myTurn: registerMyTurn(hooks, config.myTurn, config.decisionModel, diagnostics, { agentName }),
        expectations: config.expectationsWhisperer.enabled ? createExpectationsWhisperer(hooks, dbPathForAgent, { ...config.expectationsWhisperer, allAudiences: id => !settings.scopeFor(id) }) : undefined,
        safety: registerSafetyWhisperer(hooks, config, diagnostics, "ooda"),
    };
    const build = createWhispererPrompt(host.logger, whisperers, config.whispererTriggers, undefined, undefined, () => promptDecisionCredential(config.decisionModel));
    function track(work) {
        requests.add(work);
        void work.then(() => requests.delete(work), () => requests.delete(work));
        return work;
    }
    const pendingPeople = new Map();
    let scheduled;
    let dirty = false, syncing = false;
    function flushPeople(busyTimeoutMs) {
        for (const [key, identity] of pendingPeople) {
            try {
                const store = stores.get(env.agentId, { busyTimeoutMs });
                store.withBusyTimeout(busyTimeoutMs, () => store.observeIdentity(identity));
            }
            catch (error) {
                if (isSqliteBusy(error))
                    return; // The same write lock would block every remaining observation.
                host.logger.warn("Unblock Memory People observation failed", { error: String(error) });
            }
            pendingPeople.delete(key);
        }
    }
    function queue(sync) {
        dirty ||= sync && config.corpora.some(corpus => corpus.kind === "sessions");
        if (signal.aborted || scheduled || (!pendingPeople.size && (!dirty || syncing)))
            return;
        scheduled = setTimeout(() => {
            scheduled = undefined;
            if (signal.aborted)
                return;
            flushPeople(HOT_PATH_BUSY_TIMEOUT_MS);
            if (pendingPeople.size)
                queue(false);
            if (!dirty || syncing)
                return;
            dirty = false;
            syncing = true;
            void track(runtime.startSessionSync(i).then(() => runtime.waitForSessionSync(env.agentId)).catch(warn)
                .finally(() => { syncing = false; if (dirty)
                queue(true); }));
        }, COMMIT_COALESCE_MS);
        scheduled.unref();
    }
    function start() {
        disposers.push(host.transcripts.onCommitted(({ kind, principal }) => {
            if (signal.aborted)
                return;
            const accountScope = nonBlank(principal?.accountId), externalId = nonBlank(principal?.userId);
            if (config.people.enabled && kind === "user" && principal?.isBot === false && accountScope && externalId) {
                pendingPeople.set(JSON.stringify([principal.medium, accountScope, externalId]), {
                    provider: principal.medium, accountScope, externalId, displayName: principal.userName, isBot: false,
                });
            }
            queue(kind === "user" || kind === "assistant" || kind === "compaction" || kind === "tool_result");
        }));
        const unsubscribe = host.onEphemeralSessionEnded?.(event => emit("session_end", { ...event, messageCount: 0 }, { ...event, agentId: env.agentId }));
        if (unsubscribe)
            disposers.push(unsubscribe);
        if (settings.intervalMs) {
            const interval = setLongInterval(() => queue(true), settings.intervalMs, { unref: true });
            disposers.push(() => interval.clear());
        }
        runtime.startFleetCommonsSchedule(warn, { signal });
        void track((async () => {
            await nextTurn(undefined, { signal });
            await emit("gateway_start", { port: 0 }, { abortSignal: signal });
            if (signal.aborted)
                return;
            try {
                reader = await OodaTranscriptSource.open(env.transcriptSource);
            }
            catch (error) {
                warn(error);
            }
            if (!signal.aborted)
                queue(true);
        })().catch(warn));
    }
    async function stop() {
        lifetime.abort();
        clearTimeout(scheduled);
        for (const dispose of disposers)
            dispose();
        const outcomes = await Promise.allSettled([runtime.close(), emit("gateway_stop", {}, {}), ...requests]);
        try {
            const deadline = performance.now() + DEFAULTS.sqlite.mainBusyTimeoutMs;
            while (pendingPeople.size) {
                const remaining = Math.floor(deadline - performance.now());
                flushPeople(Math.max(0, Math.min(remaining, HOT_PATH_BUSY_TIMEOUT_MS)));
                if (!pendingPeople.size)
                    break;
                if (remaining <= 0)
                    throw new Error(`SQLite remained busy while draining ${pendingPeople.size} People observations`);
                await delay(Math.min(remaining, COMMIT_COALESCE_MS));
            }
        }
        finally {
            try {
                stores.closeAll();
            }
            finally {
                try {
                    reader?.[Symbol.dispose]();
                }
                finally {
                    await ledger?.writer.close();
                }
            }
        }
        const failure = outcomes[0];
        if (failure?.status === "rejected")
            throw failure.reason;
    }
    function observeTool({ toolName, params, result, ctx }) {
        if (!whisperers.skill || signal.aborted || ctx.agentId !== env.agentId || result.isError ||
            (toolName !== "read" && (toolName !== "skills_read" || typeof result.details?.skillPath !== "string")))
            return;
        const abortSignal = ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal;
        const context = { agentId: ctx.agentId, sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId,
            toolName, trigger: wakeSurface(ctx.lane), abortSignal, ooda: true };
        // The result transform does O(1) work. Path resolution/frontmatter, persistence and telemetry are deferred.
        void track(nextTurn(undefined, { signal: abortSignal }).then(() => emit("after_tool_call", { toolName, params, result, toolCallId: ctx.toolCallId }, context)).catch(warn));
    }
    function contribute(ctx) {
        if (ctx.agentId !== env.agentId || signal.aborted || !settings.lanes.includes(ctx.lane))
            return Promise.resolve(null);
        // OODA core races the result against its own deadline. Reserve part of that budget to finalize and return.
        const deadline = ctx.deadlineMs > 0 ? createDisposableLongSignal(Math.floor(ctx.deadlineMs * 0.95)) : undefined;
        const work = new AbortController();
        const abortSignal = AbortSignal.any([signal, work.signal, ...(ctx.signal ? [ctx.signal] : [])]);
        const surface = wakeSurface(ctx.lane);
        const principal = ctx.principal;
        const visible = ctx.recentEvents.filter(event => event.eventId !== ctx.ingressEventId &&
            visibleOodaEvent(event) && (event.kind === "user" || event.kind === "assistant"));
        const prompt = ctx.cleanUserText ?? ctx.prompt;
        const messages = visible.map(oodaMessage);
        if (principal.isBot === false && principal.userId && ctx.cleanUserText !== undefined) {
            messages.push({ role: "user", content: ctx.cleanUserText, __openclaw: {
                    senderId: principal.userId, senderIdentity: { id: principal.userId, senderKind: "human" },
                } });
        }
        const context = {
            agentId: ctx.agentId, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey, runId: ctx.runId, trigger: surface,
            messageProvider: principal.medium, accountId: principal.accountId, senderId: principal.userId,
            chatId: principal.channelId, chatType: principal.chatType, threadId: principal.threadId, workspaceDir: env.workspaceDir,
            ooda: ctx, abortSignal,
            ...(surface === "user" && principal.isBot === false ? { inputProvenance: { kind: "external_user" } } : {}),
        };
        return track(build(surface, { prompt, messages, currentUserMessage: ctx.cleanUserText, currentUserMessageId: ctx.ingressEventId }, context, deadline?.signal)
            .then(result => result?.appendContext ? { contextBlocks: [result.appendContext] } : null)
            .finally(() => {
            deadline?.dispose();
            if (deadline?.signal.aborted)
                work.abort(deadline.signal.reason);
        }));
    }
    function execute(name, params, ctx) {
        return track((async () => {
            const abortSignal = ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal;
            abortSignal.throwIfAborted();
            if (ctx.agentId !== env.agentId)
                throw new Error("Memory agent mismatch");
            if (name.startsWith("memory_people_") && !config.people.enabled)
                return jsonResult({ status: "disabled" });
            const tool = tools.get(name)?.({
                config: i.cfg, agentId: env.agentId, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey, runId: ctx.runId,
                requesterSenderId: ctx.principal.userId, messageChannel: ctx.principal.medium, agentAccountId: ctx.principal.accountId,
                nativeChannelId: ctx.principal.channelId, oodaConversationId: ctx.conversationId,
            });
            if (!tool || Array.isArray(tool))
                throw new Error("Memory tool unavailable");
            const result = await tool.execute(ctx.toolCallId ?? "", params, abortSignal);
            abortSignal.throwIfAborted();
            return { content: result.content.flatMap(item => item.type === "text" ? [{ type: "text", text: item.text }] : []),
                details: record(result.details) };
        })().catch(error => ({ ...jsonResult({ error: error instanceof Error ? error.message : String(error) }), isError: true })));
    }
    return { tools, start, stop, contribute, execute, observeTool };
}
function register(api) {
    const { host } = api;
    let settings = resolveOodaConfig(host);
    const diagnostics = new WhispererDiagnostics();
    let prepared = instance(host, settings, diagnostics);
    let current, transition = Promise.resolve();
    const serial = (action) => {
        const next = transition.then(action);
        transition = next.catch(() => { });
        return next;
    };
    const start = () => {
        if (!current) {
            current = prepared ?? instance(host, settings, diagnostics);
            prepared = undefined;
            current.start();
        }
    };
    const stop = async () => {
        const old = current;
        current = undefined;
        await old?.stop();
    };
    for (const [name, factory] of prepared.tools) {
        const tool = factory({ config: {}, agentId: host.agentId });
        if (!tool || Array.isArray(tool))
            throw new Error(`Unblock Memory tool descriptor unavailable: ${name}`);
        const parameters = structuredClone(tool.parameters);
        api.registerTool({ name, label: tool.label, description: tool.description, parameters,
            execute: (params, ctx) => current?.execute(name, params, ctx) ?? Promise.resolve(jsonResult({ status: "unavailable", error: "Memory service is not running" })),
        });
    }
    api.registerWakeContributor({
        id: "unblock-memory-whisperers",
        get deadlineMs() { return settings.wakeDeadlineMs; },
        contribute: ctx => current?.contribute(ctx) ?? Promise.resolve(null),
    });
    const registerTransform = api.registerToolResultTransform?.bind(api);
    let unsubscribeTransform;
    api.registerService({
        id: "unblock-memory-sync",
        start: () => serial(() => {
            unsubscribeTransform ??= registerTransform?.(event => { current?.observeTool(event); return event.result; });
            start();
        }),
        stop: () => serial(async () => {
            unsubscribeTransform?.();
            unsubscribeTransform = undefined;
            await stop();
        }),
        onConfigReload: next => {
            const replacement = resolveOodaConfig(host, next);
            return serial(async () => {
                const running = !!current;
                await stop();
                prepared = undefined;
                settings = replacement;
                if (running)
                    start();
            });
        },
    });
}
export default { manifest, register };
