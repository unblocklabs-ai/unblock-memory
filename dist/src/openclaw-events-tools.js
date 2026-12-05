var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { buildAgentMainSessionKey, isIncognitoSessionKey, normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { resolveSessionStoreBackupPaths, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { createAgentToAgentPolicy, createSessionVisibilityRowChecker, resolveEffectiveSessionToolsVisibility, resolveSandboxSessionToolsVisibility, } from "openclaw/plugin-sdk/session-visibility";
import { agentTranscriptDatabase } from "./agent-paths.js";
import { getContext } from "./tool-context.js";
import { registerEventsTools } from "./events-tools.js";
function eventsDatabase(cfg, agentId) {
    const env_1 = { stack: [], error: void 0, hasError: false };
    try {
        const configuredStore = cfg.session?.store?.trim() || undefined;
        let storePath, databasePath;
        try {
            storePath = resolveStorePath(configuredStore, { agentId });
            // The inventory delegates to the host's SQLite target resolver without creating backups.
            databasePath = resolveSessionStoreBackupPaths({ storePath, agentId }).find(path => path.endsWith(".sqlite"));
        }
        catch (error) {
            if (configuredStore)
                throw error;
        }
        if (!databasePath || !existsSync(databasePath)) {
            return configuredStore ? undefined : { databasePath: agentTranscriptDatabase(cfg, agentId) };
        }
        // Explicit noncanonical SQLite locators can be shared; the file owner is not the logical requester.
        if (!configuredStore || !storePath?.endsWith(".sqlite") || /\/agents\/[^/]+\/agent\/openclaw-agent\.sqlite$/u.test(databasePath.replaceAll("\\", "/"))) {
            return { databasePath };
        }
        const db = __addDisposableResource(env_1, new DatabaseSync(databasePath, { readOnly: true }), false);
        const owner = db.prepare("SELECT agent_id FROM schema_meta WHERE meta_key='primary' AND role='agent'").get()?.agent_id;
        return typeof owner === "string" && owner ? { databasePath, databaseAgentId: owner } : { databasePath };
    }
    catch (e_1) {
        env_1.error = e_1;
        env_1.hasError = true;
    }
    finally {
        __disposeResources(env_1);
    }
}
export function registerOpenClawEventsTools(api, config) {
    if (!config.enabled)
        return;
    function access(ctx) {
        const context = getContext(ctx);
        if (!context)
            return;
        const { cfg, requestContext } = context;
        const agentId = normalizeAgentId(context.agentId);
        // The host keeps incognito turns in process-owned storage, not the ordinary durable transcript DB.
        if (isIncognitoSessionKey(requestContext.sessionKey))
            return;
        let database;
        try {
            database = eventsDatabase(cfg, agentId);
        }
        catch {
            return;
        }
        if (!database || !existsSync(database.databasePath))
            return;
        const sandboxed = ctx.sandboxed === true || Boolean(ctx.sandbox);
        const visibility = resolveEffectiveSessionToolsVisibility({ cfg, sandboxed });
        const a2aPolicy = createAgentToAgentPolicy(cfg);
        const mainSessionKey = !sandboxed || resolveSandboxSessionToolsVisibility(cfg) === "all"
            ? cfg.session?.scope === "global" ? "global" : buildAgentMainSessionKey({ agentId, mainKey: cfg.session?.mainKey })
            : undefined;
        let checker;
        return {
            ...database, agentId, callerSessionId: requestContext.sessionId, callerSessionKey: requestContext.sessionKey,
            allowedChatTypes: config.chatTypes,
            sessionVisible({ key, requesterKey }) {
                if (!requesterKey)
                    return false;
                checker ??= createSessionVisibilityRowChecker({
                    action: "history", requesterAgentId: agentId, requesterSessionKey: requesterKey, mainSessionKey, visibility, a2aPolicy,
                });
                // This store does not have the Gateway's authoritative childOwnerSessionKeys. Raw lineage is not authority.
                return checker.check({ key, agentId }).allowed;
            },
        };
    }
    registerEventsTools(api, config, access);
}
