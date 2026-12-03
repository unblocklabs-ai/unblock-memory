import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/agent-runtime";
import { buildAgentMainSessionKey, isIncognitoSessionKey, normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { resolveSessionStoreBackupPaths, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import {
  createAgentToAgentPolicy, createSessionVisibilityRowChecker,
  resolveEffectiveSessionToolsVisibility, resolveSandboxSessionToolsVisibility,
} from "openclaw/plugin-sdk/session-visibility";
import { Type, type Static, type TObject, type TProperties } from "typebox";
import { Value } from "typebox/value";
import { agentTranscriptDatabase } from "./agent-paths.js";
import type { UnblockMemoryConfig } from "./config.js";
import { listEventSessions, readSessionEvents, searchEventTranscripts } from "./events-reader.js";
import { getContext } from "./tool-context.js";

const text = (description: string) => Type.String({ pattern: "\\S", description });
const count = (description: string) => Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description }));
const automation = { includeAutomation: Type.Optional(Type.Boolean({ description: "Include eligible automation sessions besides the caller's own. Default: false." })) };
const filters = {
  ...automation,
  channel: Type.Optional(text("Exact provider name, e.g. slack.")),
  chatType: Type.Optional(Type.Union([Type.Literal("channel"), Type.Literal("group"), Type.Literal("direct")],
    { description: "Filter accessible sessions by chat type." })),
  since: Type.Optional(text("Inclusive start: ISO timestamp with time zone or UTC date.")),
  until: Type.Optional(text("Inclusive end: ISO timestamp with time zone or UTC date through 23:59:59.999Z.")),
  limit: count("Results per page; 0 = unlimited."), offset: count("Number of matching results to skip."),
};

const sessions = {
  ...filters, nameContains: Type.Optional(text("Case-insensitive text in the redacted display name or session key.")),
};
const search = {
  ...filters, query: text("Search visible text: FTS5 terms, phrases, prefixes, or literal identifiers."),
  sessionId: Type.Optional(text("Restrict hits to this transcript session ID.")),
  role: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("assistant")], { description: "Message author role." })),
  sort: Type.Optional(Type.Union([Type.Literal("relevance"), Type.Literal("newest"), Type.Literal("oldest")],
    { description: "Order hits by relevance (default) or event timestamp." })),
  maxExcerptChars: count("Characters per excerpt; 0 = unlimited."),
};
const read = {
  ...automation, sessionId: text("Transcript session ID."),
  fromSeq: count("Inclusive 0-based durable event sequence to start at (default: 0)."),
  toSeq: count("Inclusive 0-based durable event sequence to end at."),
  fromPosition: count("Inclusive active branch position; resume after activeRange.toPosition."),
  toPosition: count("Inclusive active branch position; page backward before activeRange.fromPosition."),
  aroundMessageId: Type.Optional(text("Read around this active message ID instead of a range.")),
  radius: count("Host message positions on either side; radius: 0 reads only the anchor."),
  limit: count("Visible events to return in latest mode only; 0 = unlimited."),
  includeTools: Type.Optional(Type.Boolean({ description: "Include redacted tool calls and results. Default: false." })),
  maxChars: count("Total content characters; 0 = unlimited."),
  maxEvents: count("Events to scan, or visible events in latest mode without tools; 0 = unlimited."),
};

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

export function registerEventsTools(api: OpenClawPluginApi, config: UnblockMemoryConfig["eventsTools"]) {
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
  type Access = NonNullable<ReturnType<typeof access>>;
  function register<Props extends TProperties>(
    name: string, label: string, description: string, props: Props,
    run: (context: Access, input: Static<TObject<Props>>) => unknown,
  ) {
    const parameters = Type.Object(props, { additionalProperties: false });
    api.registerTool(ctx => {
      if (!access(ctx)) return null;
      return {
        name, label, description, parameters,
        async execute(_id: string, input: unknown, signal?: AbortSignal) {
          const parsed = Value.Parse(parameters, input);
          signal?.throwIfAborted();
          ctx.assertInvocationCurrent?.();
          const context = access(ctx);
          return jsonResult(context ? run(context, parsed) : { status: "unavailable", reason: "transcript_database_unavailable" });
        },
      };
    }, { names: [name], workspaceAccess: false });
  }
  register("memory_events_sessions", "List Transcript Sessions",
    "Find accessible conversation sessions by channel, name, or last activity (ISO 8601). Use the returned sessionId to search or read the thread. Local SQLite, zero LLM cost.",
    sessions, (context, params) => listEventSessions({ ...params, ...context, limit: params.limit ?? config.defaultSessionsLimit }));
  register("memory_events_search", "Search Transcript Messages",
    "Find exact IDs, error strings, or quoted phrases in conversation history. FTS5 supports AND/OR/NOT and prefix*. Use sort oldest/newest for first/latest, then read around the hit. Local SQLite, zero LLM cost; use memory_search for semantic or workspace Markdown recall.",
    search, (context, params) => searchEventTranscripts({ ...params, ...context,
      limit: params.limit ?? config.defaultSearchLimit, maxExcerptChars: params.maxExcerptChars ?? config.defaultSnippetMaxChars }));
  register("memory_events_read", "Read Transcript Context",
    "Read the active thread around a search hit (aroundMessageId + radius), by inclusive event sequence, or from the latest events. Tool calls and results are opt-in. Local SQLite, zero LLM cost.",
    read, (context, params) => readSessionEvents({ ...params, ...context,
      limit: params.limit ?? config.defaultReadEvents,
      radius: params.aroundMessageId === undefined ? params.radius : params.radius ?? config.defaultReadRadius,
      maxChars: params.maxChars ?? config.defaultReadMaxChars, maxEvents: params.maxEvents ?? config.defaultReadMaxEvents }));
}
