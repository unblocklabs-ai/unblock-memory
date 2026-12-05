import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { buildAgentMainSessionKey, isIncognitoSessionKey, normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { resolveSessionStoreBackupPaths, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import {
  createAgentToAgentPolicy, createSessionVisibilityRowChecker,
  resolveEffectiveSessionToolsVisibility, resolveSandboxSessionToolsVisibility,
} from "openclaw/plugin-sdk/session-visibility";
import { agentTranscriptDatabase } from "./agent-paths.js";
import type { UnblockMemoryConfig } from "./config.js";
import { getContext } from "./tool-context.js";
import { registerEventsTools } from "./events-tools.js";

function eventsDatabase(cfg: NonNullable<ReturnType<typeof getContext>>["cfg"], agentId: string) {
  const configuredStore = cfg.session?.store?.trim() || undefined;
  let storePath: string | undefined, databasePath: string | undefined;
  try {
    storePath = resolveStorePath(configuredStore, { agentId });
    // The inventory delegates to the host's SQLite target resolver without creating backups.
    databasePath = resolveSessionStoreBackupPaths({ storePath, agentId }).find(path => path.endsWith(".sqlite"));
  } catch (error) {
    if (configuredStore) throw error;
  }
  if (!databasePath || !existsSync(databasePath)) {
    return configuredStore ? undefined : { databasePath: agentTranscriptDatabase(cfg, agentId) };
  }
  // Explicit noncanonical SQLite locators can be shared; the file owner is not the logical requester.
  if (!configuredStore || !storePath?.endsWith(".sqlite") || /\/agents\/[^/]+\/agent\/openclaw-agent\.sqlite$/u.test(databasePath.replaceAll("\\", "/"))) {
    return { databasePath };
  }
  using db = new DatabaseSync(databasePath, { readOnly: true });
  const owner = db.prepare("SELECT agent_id FROM schema_meta WHERE meta_key='primary' AND role='agent'").get()?.agent_id;
  return typeof owner === "string" && owner ? { databasePath, databaseAgentId: owner } : { databasePath };
}

export function registerOpenClawEventsTools(api: OpenClawPluginApi, config: UnblockMemoryConfig["eventsTools"]) {
  if (!config.enabled) return;
  function access(ctx: OpenClawPluginToolContext) {
    const context = getContext(ctx);
    if (!context) return;
    const { cfg, requestContext } = context;
    const agentId = normalizeAgentId(context.agentId);
    // The host keeps incognito turns in process-owned storage, not the ordinary durable transcript DB.
    if (isIncognitoSessionKey(requestContext.sessionKey)) return;
    let database;
    try { database = eventsDatabase(cfg, agentId); }
    catch { return; }
    if (!database || !existsSync(database.databasePath)) return;
    const sandboxed = ctx.sandboxed === true || Boolean(ctx.sandbox);
    const visibility = resolveEffectiveSessionToolsVisibility({ cfg, sandboxed });
    const a2aPolicy = createAgentToAgentPolicy(cfg);
    const mainSessionKey = !sandboxed || resolveSandboxSessionToolsVisibility(cfg) === "all"
      ? cfg.session?.scope === "global" ? "global" : buildAgentMainSessionKey({ agentId, mainKey: cfg.session?.mainKey })
      : undefined;
    let checker: ReturnType<typeof createSessionVisibilityRowChecker> | undefined;
    return {
      ...database, agentId, callerSessionId: requestContext.sessionId, callerSessionKey: requestContext.sessionKey,
      allowedChatTypes: config.chatTypes,
      sessionVisible({ key, requesterKey }: { key: string; requesterKey?: string }) {
        if (!requesterKey) return false;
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
