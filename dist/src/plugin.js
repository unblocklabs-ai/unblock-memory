import { DEFAULTS } from "./defaults.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { resolveAgentIdentity } from "openclaw/plugin-sdk/agent-runtime";
import { parseAgentSessionKey, parseThreadSessionSuffix } from "openclaw/plugin-sdk/routing";
import { resolveConfig } from "./config.js";
import { registerPeopleHooks } from "./people-hooks.js";
import { PeopleStores, peopleStoreOptions } from "./people-store.js";
import { registerPeopleTools } from "./people-tools.js";
import { registerPeoplePrimerTool } from "./people-primer-tool.js";
import { QmdMemoryRuntime } from "./runtime.js";
import { registerSkillWhisperer } from "./skill-whisperer.js";
import { registerSafetyWhisperer } from "./safety-whisperer.js";
import { registerMyTurn } from "./my-turn.js";
import { registerMemoryWhisperer } from "./memory-whisperer.js";
import { registerWhispererPrompt, trustedWhispererOrigin } from "./whisperer-prompt.js";
import { createExpectationsWhisperer } from "./expectations-whisperer.js";
import { getContext, runtimeConfig } from "./tool-context.js";
import { WhispererDiagnostics } from "./diagnostics.js";
import { registerReviewTools } from "./review-tools.js";
import { registerCurationTools } from "./curation-tools.js";
import { registerResponseAudit } from "./response-runtime.js";
import { registerInsideOut } from "./inside-out-runtime.js";
import { resolveTimezone } from "./session-projector.js";
import { promptDecisionCredential } from "./decision-client.js";
import { scheduleO200kWarmup } from "./o200k.js";
import { registerExtraction } from "./extraction-runtime.js";
import { registerPeopleLearning, registerPeopleLearningCli } from "./people-learning-runtime.js";
import { nonBlank } from "./guards.js";
import { cancelAllDeepThoughtJobs, createDeepThoughtTool } from "./deep-thought.js";
import { DeepThoughtStore } from "./deep-thought-store.js";
import { resolveStewardCredential } from "./steward-config.js";
import { createStewardRunner } from "./steward-runner.js";
import { registerStewardRuntime } from "./openclaw-steward-runtime.js";
import { brightnessRecipeHash } from "./memory-brightness.js";
import { RecallLedgerWriter } from "./recall-ledger.js";
import { chatTypeFromSessionKey } from "./session-chat-type.js";
import { FallbackSearchTracker } from "./fallback-search.js";
import { classifySyntheticInput } from "./synthetic-input.js";
import { queryUserText } from "./response-text.js";
import { registerOpenClawEventsTools } from "./openclaw-events-tools.js";
import { createOpenClawSlackDirectory } from "./slack-directory.js";
import { createSearchTool, createGetTool, createSyncSessionsTool, createSyncStatusTool } from "./memory-tools.js";
function formatDateInTimezone(timestamp, timezone) {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(new Date(timestamp));
    const part = (type) => parts.find((entry) => entry.type === type)?.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
}
function nonNegativeInteger(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : fallback;
}
function parseByteSize(value) {
    if (typeof value === "number") {
        const bytes = Math.floor(value);
        return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
    }
    if (typeof value !== "string")
        return undefined;
    const match = /^(\d+(?:\.\d+)?)(b|k|kb|m|mb|g|gb|t|tb)?$/i.exec(value.trim());
    if (!match)
        return undefined;
    const unit = (match[2] ?? "b").toLowerCase();
    const powers = {
        b: 0,
        k: 1,
        kb: 1,
        m: 2,
        mb: 2,
        g: 3,
        gb: 3,
        t: 4,
        tb: 4,
    };
    const bytes = Math.round(Number(match[1]) * 1024 ** powers[unit]);
    return Number.isSafeInteger(bytes) ? bytes : undefined;
}
export function resolveFlushPlan(params = {}) {
    const configured = params.cfg?.agents?.defaults?.compaction?.memoryFlush;
    if (configured?.enabled === false)
        return null;
    // 2026.11.5+ owns model selection; preserve explicit overrides on older hosts.
    const legacyModel = configured && "model" in configured && typeof configured.model === "string"
        ? configured.model.trim() : "";
    const nowMs = params.nowMs ?? Date.now();
    const date = formatDateInTimezone(nowMs, resolveTimezone(params.cfg?.agents?.defaults?.userTimezone?.trim()));
    const target = `memory/${date}.md`;
    return {
        softThresholdTokens: nonNegativeInteger(configured?.softThresholdTokens, 4000),
        forceFlushTranscriptBytes: parseByteSize(configured?.forceFlushTranscriptBytes) ?? 2 * 1024 * 1024,
        reserveTokensFloor: DEFAULTS.sqlite.flushReserveTokensFloor,
        ...(legacyModel ? { model: legacyModel } : {}),
        prompt: `Pre-compaction memory flush. Store durable memories only in ${target}. If it exists, append; never overwrite it or bootstrap files. Do not create timestamped variants. If nothing is durable, reply NO_REPLY.`,
        systemPrompt: `Capture durable memories in ${target}; append only and do not overwrite bootstrap files. Usually NO_REPLY is correct.`,
        relativePath: target,
    };
}
/**
 * One shared, stateless Steward runner. Credentials resolve per call (steward overrides, else the same-origin
 * decision key). Structured `complete` goes direct to `steward.endpoint`: the host LLM runtime denies plugin
 * model overrides by default (`LLM_COMPLETION_NOT_AUTHORIZED`) and would ignore the steward endpoint and key.
 */
function stewardRunnerFactory(config) {
    let runner;
    return () => {
        runner ??= createStewardRunner({
            config: config.steward,
            resolveApiKey: () => resolveStewardCredential(config.steward, config.decisionModel),
        });
        return runner;
    };
}
export function registerUnblockMemory(api) {
    const agentDisplayName = (cfg, id) => resolveAgentIdentity(cfg, id)?.name?.trim();
    const config = resolveConfig(api.pluginConfig);
    registerPeopleLearningCli(api, config);
    // Scheduled audits hand their transcript threads to the runtime, so its shutdown drains them.
    let responseTranscriptWorkers;
    registerResponseAudit(api, config, () => responseTranscriptWorkers);
    registerInsideOut(api, config);
    const stewardRunner = stewardRunnerFactory(config);
    // Set once the QMD runtime exists (never in `cli-metadata` mode); the Crystals/Overnight passes read it lazily.
    let stewardMemory;
    // Registers `memory-steward` CLI always; background loops only when the steward and at least one pass are enabled.
    registerStewardRuntime(api, {
        config: config.steward,
        pluginConfig: config,
        createRunner: () => config.steward.enabled ? stewardRunner() : undefined,
        memory: () => stewardMemory,
        shutdownGraceMs: config.steward.shutdownGraceMs,
    });
    if (api.registrationMode === "cli-metadata") {
        registerExtraction(api, config);
        return;
    }
    if (config.disablePlanCompletionCheck) {
        // Returning `{ action: "finalize" }` exits OpenClaw's embedded pre-finalize gate before its
        // built-in `openclaw.plan-completion-check` follow-up nudge fires. Skip native Codex hook
        // relays (`provider === "codex"` without embedded `messages`), which don't run that check.
        api.on("before_agent_finalize", (event) => {
            if (event.provider === "codex" && !Array.isArray(event.messages)) {
                return { action: "continue" };
            }
            return {
                action: "finalize",
                reason: "unblock-memory disablePlanCompletionCheck",
            };
        });
    }
    let cancelTokenizerWarmup = () => { };
    api.on("gateway_start", () => {
        cancelTokenizerWarmup();
        cancelTokenizerWarmup = scheduleO200kWarmup();
    });
    api.on("gateway_stop", () => cancelTokenizerWarmup());
    const runtime = new QmdMemoryRuntime(config.corpora.map(corpus => corpus.kind === "sessions" && corpus.maxExpandedTokens === 0
        ? { ...corpus, maxExpandedTokens: Infinity } : corpus), {
        analysisExecutable: config.analysis.executable,
        keepEmbeddingModelWarm: config.keepEmbeddingModelWarm,
        extraction: config.extraction,
        fleetCommons: config.fleetCommons,
        syntheticInput: config.syntheticInput,
        recallLedgerEnabled: config.recallLedger.enabled,
        candidatesPerLane: config.retrieval.candidatesPerLane,
    });
    responseTranscriptWorkers = runtime.responseTranscriptWorkers;
    registerExtraction(api, config, runtime);
    const capability = {
        deterministicRecallToolName: "memory_search",
        supportsPrivateTranscriptRecall: false,
        promptBuilder: ({ availableTools }) => availableTools.has("memory_search")
            ? [
                "Use memory_search for relevant past facts, then memory_get to verify source context, attribution and dates. Follow read continuation when present. Empty search is not proof of absence; historical memory is not current authorization.",
            ]
            : [],
        flushPlanResolver: resolveFlushPlan,
        runtime,
    };
    api.registerMemoryCapability(capability);
    if (config.corpora.some((corpus) => corpus.kind === "sessions" && corpus.syncIntervalMinutes > 0)) {
        api.on("gateway_start", () => runtime.startSessionSyncSchedule(api.config, (error) => {
            api.logger.warn(`unblock-memory scheduled session sync could not start: ${String(error)}`);
        }));
    }
    if (config.fleetCommons.enabled) {
        // Each tick pulls the sanitized fleet feed into every open agent's cache and projected `unblock-fleet` collection.
        api.on("gateway_start", (_event, ctx) => runtime.startFleetCommonsSchedule((error) => {
            api.logger.warn(`unblock-memory fleet commons sync failed: ${String(error)}`);
        }, {
            onRejected: (message) => api.logger.warn(message),
            ...(ctx?.abortSignal ? { signal: ctx.abortSignal } : {}),
        }));
    }
    let peopleWhisperer;
    const peopleStores = new PeopleStores(peopleStoreOptions(config.people));
    // Always reconcile so disabling PeopleSQL or promoting Steward publishing disables previously owned jobs.
    registerPeopleLearning(api, config, peopleStores, {
        stewardOwnsPublishing: (resolved) => resolved.steward.enabled && resolved.steward.peopleShadow.enabled && resolved.steward.peopleShadow.mode === "publish",
    });
    if (config.people.enabled) {
        peopleWhisperer = registerPeopleHooks(api, peopleStores, config.people, { sessionAgentId: key => parseAgentSessionKey(key)?.agentId });
        registerPeopleTools(api, peopleStores, config, runtime, ctx => createOpenClawSlackDirectory({
            getConfig: () => runtimeConfig(ctx),
        }), agentDisplayName);
        registerPeoplePrimerTool(api, runtime, peopleStores, config, undefined, agentDisplayName);
        api.on("gateway_stop", () => peopleStores.closeAll());
    }
    const diagnostics = WhispererDiagnostics.shared();
    const whisperer = config.memoryWhisperer;
    const trackCrystals = whisperer.enabled && config.decisionModel.enabled && whisperer.crystalsEnabled;
    const writer = config.recallLedger.enabled || trackCrystals ? new RecallLedgerWriter({
        ...config.recallLedger,
        onError: error => api.logger.warn(`unblock-memory recall_ledger write failed: ${String(error)}`),
        onDrop: () => api.logger.warn("unblock-memory recall_ledger queue full; dropped event"),
        onCrystalDrop: ({ reason, count, errcode, primaryErrcode }) => api.logger.warn("unblock-memory crystal_hits_unrecorded " + JSON.stringify({ reason, count, ...(errcode !== undefined ? { errcode } : {}), ...(primaryErrcode !== undefined ? { primaryErrcode } : {}) })),
    }) : undefined;
    const memoryDatabasePath = (agentId) => runtime.memoryDatabasePath(agentId);
    const recallLedger = config.recallLedger.enabled && writer
        ? { writer, dbPathForAgent: memoryDatabasePath } : undefined;
    // The manifest sets no default for `enabled`, so true here was written by the operator.
    const skillSettings = api.pluginConfig?.skillWhisperer;
    if (skillSettings?.enabled === true && !config.skillWhisperer.enabled) {
        api.logger.warn('unblock-memory skillWhisperer.enabled is true but no corpus has kind "skills"; Skill Whisperer is inactive');
    }
    const collectionGenerations = async (cfg, agentId, corpora) => {
        const { manager, error } = await runtime.getMemorySearchManager({ cfg, agentId });
        if (!manager)
            throw new Error(error ?? "memory manager unavailable");
        return manager.getCollectionGenerations(corpora);
    };
    // Mirror the host's effective prompt-hook timeout when a whisperer has no separate timeout.
    const hooks = api.config?.plugins?.entries?.["unblock-memory"]?.hooks;
    const hostDeadlineMs = hooks?.timeouts?.before_prompt_build || hooks?.timeoutMs || 15_000;
    const whispererDeadlineMs = Math.min(hostDeadlineMs, 2_147_483_647);
    const brightness = whisperer.brightness && whisperer.brightness.recipe !== "off" ? whisperer.brightness : undefined;
    // Fallback-search telemetry joins each turn's Memory Whisperer outcome to later manual memory tool calls. The recipe is
    // the whisperer's own label (brightness:<recipe> or an operator label) only when Memory Whisperer can run at all.
    const fallbackSearch = recallLedger ? new FallbackSearchTracker({
        writer: recallLedger.writer, dbPathForAgent: memoryDatabasePath,
        recipeHash: whisperer.enabled && config.decisionModel.enabled ? whisperer.recipeHash || "default" : "default",
        previewMaxChars: config.recallLedger.fallbackPreviewMaxChars ?? DEFAULTS.recallLedger.defaultFallbackPreviewMaxChars,
        ttlMs: config.recallLedger.turnContextTtlMs ?? DEFAULTS.recallLedger.defaultTurnContextTtlMs,
        maxEntries: config.recallLedger.maxTurnContexts ?? DEFAULTS.recallLedger.defaultMaxTurnContexts,
    }) : undefined;
    // The turn's Memory Whisperer outcome is the one carried by exactly the memory contribution this prompt delivered.
    const observeTurn = fallbackSearch && ((event, context, _surface, delivered) => {
        const raw = event.currentUserMessage ?? event.prompt;
        const input = classifySyntheticInput({
            text: queryUserText(raw) ?? raw, inputProvenance: context.inputProvenance, display: event.display,
        }, config.syntheticInput);
        // Host-supplied sender only (never prompt claims); local-only attribution for person erasure.
        const { provider, accountId, senderId } = trustedWhispererOrigin(context);
        fallbackSearch.observeTurn({
            agentId: context.agentId ?? "", runId: nonBlank(context.runId), sessionKey: nonBlank(context.sessionKey),
            sessionId: nonBlank(context.sessionId), trigger: context.trigger, inputFamily: input.family, provider, accountId, senderId,
            whisperer: delivered.memory,
        });
    });
    registerWhispererPrompt(api, {
        memory: registerMemoryWhisperer(api, runtime, {
            ...whisperer,
            maxHints: whisperer.maxHints || Infinity,
            timeoutMs: whisperer.timeoutMs || whispererDeadlineMs,
            minJudgeBudgetMs: whisperer.timeoutMs === 0 ? 0 : whisperer.minJudgeBudgetMs,
        }, config.decisionModel, diagnostics, recallLedger, {
            syntheticInput: config.syntheticInput,
            ...(whisperer.derivedObservations ? {
                derivedObservations: {
                    dbPathForAgent: memoryDatabasePath,
                    maxHints: whisperer.derivedMaxHints,
                    maxPayloadChars: whisperer.maxInjectedChars,
                    minTokenOverlap: whisperer.derivedMinTokenOverlap,
                    minSharedTokens: whisperer.derivedMinSharedTokens,
                    // Same per-agent index snapshot deep_thought stamps on a synthesis; any advance retires the whisper.
                    getCollectionGenerations: (agentId, corpora) => runtime.committedCollectionGenerations({ cfg: api.config, agentId }, corpora),
                },
            } : {}),
            ...(trackCrystals && writer ? {
                // Read-only, zero-model lookup of active crystals; hit counts feed STM→LTM promotion.
                crystals: {
                    dbPathForAgent: memoryDatabasePath,
                    recordHits: (agentId, ids) => writer.incrementCrystalHits(memoryDatabasePath(agentId), agentId, ids),
                    maxHints: whisperer.crystalMaxHints,
                    maxPayloadChars: whisperer.maxInjectedChars,
                    minTokenOverlap: whisperer.crystalMinTokenOverlap,
                    minSharedTokens: whisperer.crystalMinSharedTokens,
                    ltmRankBoost: whisperer.crystalLtmRankBoost,
                },
            } : {}),
            ...(brightness ? { brightness: { ...brightness, dbPathForAgent: memoryDatabasePath,
                    baselineMinInteractions: config.insideOut.baselineMinInteractions } } : {}),
            ...(whisperer.recipeHash ? { recipeHash: whisperer.recipeHash } : {}),
        }),
        skill: registerSkillWhisperer(api, runtime, config.skillWhisperer, config.decisionModel, diagnostics, recallLedger && {
            writer: recallLedger.writer, dbPathForAgent: memoryDatabasePath,
            ...(config.skillWhisperer.recipeHash ? { recipeHash: config.skillWhisperer.recipeHash } : {}),
        }),
        people: peopleWhisperer,
        myTurn: registerMyTurn(api, config.myTurn, config.decisionModel, diagnostics, {
            agentName: agentDisplayName,
            allowedProvider(sessionKey, agentId, provider, allowed) {
                if (!provider)
                    return;
                const base = parseThreadSessionSuffix(sessionKey).baseSessionKey ?? sessionKey;
                const parsed = parseAgentSessionKey(base);
                if (!parsed || parsed.agentId !== agentId.toLowerCase())
                    return;
                const chatType = chatTypeFromSessionKey(base);
                if (!chatType || !allowed.includes(chatType))
                    return;
                const head = parsed.rest.split(":")[0];
                if (head === provider || (chatType === "direct" && (parsed.rest === "main" || head === "direct" || head === "dm")))
                    return provider;
            },
        }),
        // A disabled whisperer must not register the conversation-access prompt hook at all.
        expectations: config.expectationsWhisperer.enabled
            ? createExpectationsWhisperer(api, memoryDatabasePath, config.expectationsWhisperer) : undefined,
        safety: registerSafetyWhisperer(api, config.safetyWhisperer.timeoutMs === 0 ? {
            ...config, safetyWhisperer: { ...config.safetyWhisperer, timeoutMs: whispererDeadlineMs },
        } : config, diagnostics),
    }, config.whispererTriggers, observeTurn, 
    // Every in-flight build pins its run so a late overlapping build stays ignored past turnContextTtlMs; the last release
    // sweeps the expired observed-run marker.
    fallbackSearch && (context => fallbackSearch.beginTurn(context.agentId, nonBlank(context.runId))), () => promptDecisionCredential(config.decisionModel));
    if (writer)
        api.on("gateway_stop", async () => {
            // Admission has stopped. Let already-finalized deliveries enqueue their setImmediate callbacks.
            if (trackCrystals)
                await nextTurn();
            await writer.close();
        });
    api.on("gateway_stop", () => runtime.close());
    // memory_search never applies Brightness, so it never carries a label derived from the whisperer's brightness recipe.
    const searchRecipeHash = brightness && whisperer.recipeHash === brightnessRecipeHash(brightness.recipe)
        ? undefined : whisperer.recipeHash;
    const searchLedger = recallLedger && searchRecipeHash ? { ...recallLedger, recipeHash: searchRecipeHash } : recallLedger;
    api.registerTool((ctx) => createSearchTool(runtime, ctx, config.decisionModel, config.retrieval, diagnostics, searchLedger, fallbackSearch), { names: ["memory_search"] });
    api.registerTool((ctx) => createGetTool(runtime, ctx, recallLedger, fallbackSearch), { names: ["memory_get"] });
    registerOpenClawEventsTools(api, config.eventsTools);
    api.registerTool((ctx) => createSyncSessionsTool(runtime, ctx), {
        names: ["memory_sync_sessions"],
    });
    api.registerTool((ctx) => createSyncStatusTool(runtime, ctx), { names: ["memory_sync_status"] });
    registerCurationTools(api, runtime, config);
    registerReviewTools(api, runtime, config, diagnostics);
    stewardMemory = {
        getMemorySearchManager: params => runtime.getMemorySearchManager(params),
        analysisExecutable: Boolean(config.analysis.executable),
        release: agentId => runtime.closeMemorySearchManager({ agentId }),
        // Canonical paths only (what skill_open_events / memory_outcomes record), first entry per canonical file.
        skillCatalog: async (params) => {
            const canonical = new Map();
            for (const entry of await runtime.listSkills(params)) {
                const path = runtime.resolveSkillPath(params, entry.path);
                if (path && !canonical.has(path))
                    canonical.set(path, { ...entry, path });
            }
            return [...canonical.values()];
        },
    };
    if (config.steward.enabled && config.steward.deepThought.enabled) {
        const deepThought = {
            runtime,
            runner: stewardRunner(),
            config: config.steward.deepThought,
            decisionModel: config.decisionModel,
            ...(config.people.enabled ? { people: { enabled: true, stores: peopleStores } } : {}),
        };
        // One lazily opened durable store per agent memory database (jobs survive restarts; verified answers are cached).
        const deepThoughtStores = new Map();
        const deepThoughtStoreWarnings = new Set();
        const deepThoughtStore = (agentId) => {
            let store = deepThoughtStores.get(agentId);
            if (store)
                return store;
            try {
                store = new DeepThoughtStore(runtime.memoryDatabasePath(agentId));
            }
            catch (error) {
                // Durability is optional: fall back to in-process jobs and no cache rather than failing the tool.
                if (!deepThoughtStoreWarnings.has(agentId)) {
                    deepThoughtStoreWarnings.add(agentId);
                    api.logger.warn(`unblock-memory deep_thought store unavailable for ${agentId}: ${String(error)}`);
                }
                return undefined;
            }
            deepThoughtStores.set(agentId, store);
            return store;
        };
        // Per-agent deps over the supplied config: durable store when it opens, plus that agent's index generations.
        const deepThoughtFor = (agentId, cfg) => {
            const store = deepThoughtStore(agentId);
            return {
                ...deepThought,
                ...(store ? { store } : {}),
                // Generations are per agent index; any indexed change behind the searched corpora invalidates a cached answer.
                getCollectionGenerations: (corpora) => collectionGenerations(cfg, agentId, corpora),
                // audienceKey stays unset: the default isolates cached answers per agent + session key + channel + account +
                // native channel, so a private DM/session answer is never served to another session.
            };
        };
        // Headless Overnight Thinking investigations: same deps and durable store, explicit audience, no caller session.
        stewardMemory.deepThought = deepThoughtFor;
        api.registerTool((ctx) => {
            const active = getContext(ctx);
            return createDeepThoughtTool(ctx, active ? deepThoughtFor(active.agentId, active.cfg) : deepThought);
        }, { names: ["deep_thought"] });
        api.on("gateway_stop", () => {
            cancelAllDeepThoughtJobs();
            for (const store of deepThoughtStores.values()) {
                try {
                    store.close();
                }
                catch { }
            }
            deepThoughtStores.clear();
            deepThoughtStoreWarnings.clear();
        });
    }
}
