import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { Principal } from "@unblocklabs/ooda-sdk";
import type { PeopleConfig, Person, PeopleStore } from "./people-database.js";
import type { PeopleStorePool as PeopleStores } from "./people-store-pool.js";
import { DEFAULTS } from "./defaults.js";
import { nonBlank } from "./guards.js";
import { HOT_PATH_BUSY_TIMEOUT_MS } from "./memory-database.js";
import { PEOPLE_PREFERENCES_HEADER, renderPeopleDossierSnapshot } from "./people-background.js";
import type { PersistedWakeWhisperer, WhispererContribution, WhispererPrompt } from "./whisperer-prompt.js";

const MAX_CORRELATION_ENTRIES = 1000;
const MAX_PENDING_PER_IDENTITY = 16;
const CORRELATION_TTL_MS = 10 * 60_000;
type CorrelationLimits = { maxCorrelationEntries: number; maxPendingPerIdentity: number; correlationTtlMs: number };

type TimedCorrelation<T> = { threadKey: T; messageId?: string; observedAt: number };

function identifier(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return nonBlank(value);
}

function promptIdentityKey(sessionKey: string, accountScope: string, externalId: string): string {
  return JSON.stringify([sessionKey, accountScope, externalId]);
}

function matchesPendingMessage(
  pending: TimedCorrelation<string>,
  threadKey: string,
  messageId: string | undefined,
): boolean {
  return (
    messageId !== undefined &&
    pending.threadKey === threadKey &&
    pending.messageId === messageId
  );
}

function resolveSlackThreadKey(
  event: { threadId?: unknown; replyToId?: unknown; messageId?: unknown },
  accountScope: string,
  conversationId: string,
  sessionKey: string,
): string | undefined {
  const threadRootId = identifier(event.threadId) ?? identifier(event.replyToId);
  const rootMessageId = threadRootId ?? identifier(event.messageId);
  if (conversationId.startsWith("D") && threadRootId === undefined) {
    return `slack:${accountScope}:${conversationId}:session:${sessionKey}`;
  }
  return rootMessageId ? `slack:${accountScope}:${conversationId}:${rootMessageId}` : undefined;
}

function getFreshCorrelation<T>(
  map: Map<string, TimedCorrelation<T>>,
  key: string,
  now: number,
  ttlMs: number,
): TimedCorrelation<T> | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (now - entry.observedAt > ttlMs) {
    map.delete(key);
    return undefined;
  }
  return entry;
}

/** Maps keep insertion order oldest-first: drop the expired prefix, stopping at the first fresh entry. */
function pruneExpiredPrefix<V>(map: Map<string, V>, now: number, ttlMs: number, observedAt: (value: V) => number | undefined): void {
  for (const [existingKey, value] of map) {
    const at = observedAt(value);
    if (at !== undefined && now - at <= ttlMs) break;
    map.delete(existingKey);
  }
}

function evictOldestBeyondCap(map: Map<string, unknown>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function setBoundedCorrelation<T>(
  map: Map<string, TimedCorrelation<T>>,
  key: string,
  threadKey: T,
  now: number,
  limits: CorrelationLimits,
  messageId?: string,
): void {
  map.delete(key);
  pruneExpiredPrefix(map, now, limits.correlationTtlMs, entry => entry.observedAt);
  map.set(key, { threadKey, messageId, observedAt: now });
  evictOldestBeyondCap(map, limits.maxCorrelationEntries);
}

function enqueuePendingCorrelation(
  map: Map<string, TimedCorrelation<string>[]>,
  key: string,
  threadKey: string,
  now: number,
  limits: CorrelationLimits,
  messageId?: string,
): void {
  const existing = map.get(key) ?? [];
  map.delete(key);
  pruneExpiredPrefix(map, now, limits.correlationTtlMs, entries => entries.at(-1)?.observedAt);
  const fresh = existing.filter((entry) => now - entry.observedAt <= limits.correlationTtlMs);
  fresh.push({ threadKey, messageId, observedAt: now });
  if (fresh.length > limits.maxPendingPerIdentity) {
    fresh.splice(0, fresh.length - limits.maxPendingPerIdentity);
  }
  map.set(key, fresh);
  evictOldestBeyondCap(map, limits.maxCorrelationEntries);
}

function removeMatchingPendingCorrelation(
  map: Map<string, TimedCorrelation<string>[]>,
  key: string,
  threadKey: string,
  messageId: string | undefined,
  now: number,
  ttlMs: number,
): void {
  const existing = map.get(key);
  if (!existing) return;
  const fresh = existing.filter((entry) => now - entry.observedAt <= ttlMs);
  if (messageId !== undefined) {
    const matchIndex = fresh.findIndex((entry) => matchesPendingMessage(entry, threadKey, messageId));
    if (matchIndex !== -1) fresh.splice(matchIndex, 1);
  }
  if (fresh.length === 0) map.delete(key);
  else map.set(key, fresh);
}

function consumeUnambiguousPendingCorrelation(
  map: Map<string, TimedCorrelation<string>[]>,
  key: string,
  now: number,
  ttlMs: number,
): TimedCorrelation<string> | undefined {
  const existing = map.get(key);
  if (!existing) return undefined;
  const fresh = existing.filter((entry) => now - entry.observedAt <= ttlMs);
  if (fresh.length === 0) {
    map.delete(key);
    return undefined;
  }
  const firstThreadKey = fresh[0]!.threadKey;
  if (fresh.some((entry) => entry.threadKey !== firstThreadKey)) {
    map.delete(key);
    return undefined;
  }
  const consumed = fresh.shift()!;
  if (fresh.length === 0) map.delete(key);
  else map.set(key, fresh);
  return consumed;
}

function observedAt(timestamp: number | undefined): string | undefined {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return undefined;
  const date = new Date(timestamp);
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
}

export function renderPeopleWhisper(blurb: string, maxChars: number): string | undefined {
  const normalized = blurb.trim();
  if (!maxChars || normalized.length <= maxChars) return normalized || undefined;
  // The legacy string-only preview cannot safely recover claim boundaries from arbitrary text.
  const preferencesStart = normalized.indexOf(PEOPLE_PREFERENCES_HEADER);
  return normalized.slice(0, preferencesStart < 0 ? maxChars : Math.min(maxChars, preferencesStart)) || undefined;
}

function peopleContext(contribution: string): { appendContext: string } {
  // Escape only at output: durable receipts retain the original dossier text.
  const text = contribution.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  return { appendContext: `<people>${text}</people>` };
}

type PersistedPeopleDedupe = {
  isAlreadyDelivered(personId: string, snapshot: { dossierRevision: string | null; contribution: string }): boolean;
  recordDelivered(personId: string, snapshot: { dossierRevision: string | null; contribution: string }): void;
};

function peopleReceipt(store: PeopleStore, find: () => Person | undefined, threadKey: string, runId: string,
  maxChars: number, busyTimeoutMs: number, persisted?: PersistedPeopleDedupe): WhispererContribution | undefined {
  return store.withBusyTimeout(busyTimeoutMs, () => {
    const person = find();
    if (!person || person.status !== "active" || !person.injectionEnabled) return;
    const personId = person.id;
    const receiptKey = JSON.stringify([threadKey, runId]);
    const receipt = store.getWhisperReceipt(receiptKey, personId);
    const prepared = (() => {
      if (receipt) return;
      const verified = store.getVerifiedDossier(personId);
      if (!verified) return;
      const snapshot = renderPeopleDossierSnapshot(verified.dossier, Date.now(), store.agentLessonMaxTtlMs, maxChars);
      if (!snapshot.contribution) return;
      return { threadKey: receiptKey, personId, runId, dossierRevision: verified.dossierRevision, ...snapshot };
    })();
    const selected = receipt ?? prepared;
    const current = (snapshot: Parameters<PeopleStore["isWhisperReceiptCurrent"]>[1]) => snapshot.runId === runId &&
      (!maxChars || snapshot.contribution.length <= maxChars) && store.isWhisperReceiptCurrent(personId, snapshot);
    if (!selected || !current(selected)) return;
    if (persisted?.isAlreadyDelivered(personId, selected)) return;
    const hint = peopleContext(selected.contribution);
    return Object.defineProperty(hint, "finalize", { value: () => store.withBusyTimeout(busyTimeoutMs, () => {
      const canDeliver: typeof current = snapshot => find()?.id === personId && current(snapshot) &&
        !persisted?.isAlreadyDelivered(personId, snapshot);
      const delivered = prepared ? store.deliverWhisperReceipt(prepared, canDeliver)
        : receipt && canDeliver(receipt) ? receipt : undefined;
      if (!delivered) return undefined;
      persisted?.recordDelivered(personId, delivered);
      return peopleContext(delivered.contribution);
    }) });
  });
}

/** The pinned SDK predates this host-resolved field. Never infer it from message content or directory data. */
export function oodaCorePersonId(principal: Principal & { personId?: unknown }): string | null | undefined {
  return principal.personId === null ? null : nonBlank(principal.personId);
}

export function createOodaPeopleWhisperer(
  stores: PeopleStores,
  config: PeopleConfig,
  options: { maxTrackedSessions?: number } = {},
): PersistedWakeWhisperer {
  const maxTrackedSessions = (options.maxTrackedSessions ?? DEFAULTS.memoryWhisperer.maxTrackedSessions) || Infinity;
  const persistedBySession = new Map<string, Map<string, { dossierRevision: string | null; contribution: string; runId: string }>>();
  const prompt: WhispererPrompt = (_event, { ooda, agentId, runId, sessionId, sessionKey, wakeContextPersisted }) => {
    const principal = ooda?.principal;
    const accountScope = nonBlank(principal?.accountId), externalId = nonBlank(principal?.userId);
    if (!config.whisperer.enabled || !agentId || !runId || !ooda || !principal ||
        principal.isBot !== false || !accountScope || !externalId) return;
    const threadKey = JSON.stringify([ooda.conversationId, principal.threadId]);
    const sessionScope = nonBlank(sessionId) ?? nonBlank(sessionKey) ?? threadKey;
    const persistedKey = JSON.stringify([agentId, sessionScope]);
    if (wakeContextPersisted !== true) {
      // Compaction, reset, or non-persisting wake: clear prior persisted deliveries so the full block is re-injected.
      persistedBySession.delete(persistedKey);
    }
    const persisted: PersistedPeopleDedupe | undefined = wakeContextPersisted === true ? {
      isAlreadyDelivered(personId, snapshot) {
        const prior = persistedBySession.get(persistedKey)?.get(personId);
        return prior !== undefined && prior.runId !== runId &&
          prior.dossierRevision === snapshot.dossierRevision &&
          prior.contribution === snapshot.contribution;
      },
      recordDelivered(personId, snapshot) {
        const existing = persistedBySession.get(persistedKey) ?? new Map();
        persistedBySession.delete(persistedKey);
        existing.set(personId, { dossierRevision: snapshot.dossierRevision, contribution: snapshot.contribution, runId });
        persistedBySession.set(persistedKey, existing);
        if (Number.isFinite(maxTrackedSessions)) evictOldestBeyondCap(persistedBySession, maxTrackedSessions);
      },
    } : undefined;
    const store = stores.get(agentId, { busyTimeoutMs: HOT_PATH_BUSY_TIMEOUT_MS });
    const liveCorePersonId = oodaCorePersonId(principal);
    const find = () => {
      const exact = store.findPersonByIdentity(principal.medium, accountScope, externalId);
      // Re-run the selection at handoff so changes to either person's eligibility or link revoke a prepared whisper.
      if (!exact || exact.status !== "active" || !exact.injectionEnabled || !config.whisperer.siblingChatTypes.includes(principal.chatType) ||
          !liveCorePersonId || exact.corePersonId !== liveCorePersonId || !store.canBorrowSiblingDossier(exact.id)) return exact;
      return store.findPeopleByCorePersonId(liveCorePersonId, { provider: principal.medium, accountScope }).find(sibling =>
        sibling.id !== exact.id && sibling.status === "active" && sibling.injectionEnabled &&
        store.isDossierVerified(sibling.id)) ?? exact;
    };
    return peopleReceipt(store, find, threadKey, runId,
      config.whisperer.maxChars, HOT_PATH_BUSY_TIMEOUT_MS, persisted);
  };
  return Object.assign(prompt, {
    onWakeContextReset(agentId: string, sessionId: string): void {
      const scope = nonBlank(sessionId);
      if (scope) persistedBySession.delete(JSON.stringify([agentId, scope]));
    },
  });
}

/** @param options Hot-path lock wait per message/turn and unchanged-sighting coalescing window (0 = always write). */
export function registerPeopleHooks(
  api: OpenClawPluginApi,
  stores: PeopleStores,
  config: PeopleConfig,
  options: { busyTimeoutMs?: number; observationCoalesceMs?: number;
    sessionAgentId?: (key?: string) => string | undefined } & Partial<CorrelationLimits> = {},
): WhispererPrompt | undefined {
  const busyTimeoutMs = options.busyTimeoutMs ?? HOT_PATH_BUSY_TIMEOUT_MS;
  const limits: CorrelationLimits = {
    maxCorrelationEntries: (options.maxCorrelationEntries ?? MAX_CORRELATION_ENTRIES) || Infinity,
    maxPendingPerIdentity: (options.maxPendingPerIdentity ?? MAX_PENDING_PER_IDENTITY) || Infinity,
    correlationTtlMs: (options.correlationTtlMs ?? CORRELATION_TTL_MS) || Infinity,
  };
  const threadByRun = new Map<string, TimedCorrelation<string>>();
  const pendingThreadByIdentity = new Map<string, TimedCorrelation<string>[]>();
  const sessionAgentId = options.sessionAgentId ?? (key => /^agent:([^:]+):[^:]/iu.exec(key?.trim() ?? "")?.[1]?.toLowerCase());

  api.on("message_received", (event, context) => {
    if (context.channelId !== "slack") return;
    const agentId = sessionAgentId(context.sessionKey);
    if (!agentId) return;

    const accountScope = nonBlank(context.accountId);
    const externalId = nonBlank(context.senderId);
    const conversationId = nonBlank(context.conversationId);
    const runId = nonBlank(event.runId) ?? nonBlank(context.runId);
    const sessionKey = nonBlank(context.sessionKey);
    if (config.whisperer.enabled && accountScope && externalId && conversationId && sessionKey) {
      const threadKey = resolveSlackThreadKey(event, accountScope, conversationId, sessionKey);
      if (threadKey) {
        const now = Date.now();
        const messageId = identifier(event.messageId) ?? identifier(event.metadata?.messageId);
        const identityKey = promptIdentityKey(sessionKey, accountScope, externalId);
        if (runId) {
          setBoundedCorrelation(threadByRun, runId, threadKey, now, limits, messageId);
          removeMatchingPendingCorrelation(
            pendingThreadByIdentity,
            identityKey,
            threadKey,
            messageId,
            now,
            limits.correlationTtlMs,
          );
        } else {
          enqueuePendingCorrelation(pendingThreadByIdentity, identityKey, threadKey, now, limits, messageId);
        }
      }
    }

    try {
      const store = stores.get(agentId, { busyTimeoutMs });
      store.withBusyTimeout(busyTimeoutMs, () => {
        if (!accountScope || !externalId) {
          store.upsertTodo({
            deduplicationKey:
              `incomplete-slack-identity:${accountScope ?? "missing"}:${externalId ?? "missing"}:` +
              `${conversationId ?? "unknown"}`,
            kind: "incomplete_slack_identity",
            context: {
              accountId: accountScope ?? null,
              senderId: externalId ?? null,
              conversationId: conversationId ?? null,
            },
          });
          return;
        }
        store.observeIdentity({
          provider: "slack",
          accountScope,
          externalId,
          displayName: nonBlank(event.metadata?.senderName),
          handle: nonBlank(event.metadata?.senderUsername),
          seenAt: observedAt(event.timestamp),
        }, options.observationCoalesceMs === undefined ? {} : { coalesceMs: options.observationCoalesceMs });
      });
    } catch (error) {
      api.logger.warn(`unblock-memory people observation failed: ${String(error)}`);
    }
  });

  if (!config.whisperer.enabled) return;

  const beforePrompt: WhispererPrompt = (_event, context, surface) => {
    if ((!surface && context.trigger !== "user") || context.messageProvider !== "slack") return;
    const userSurface = (surface ?? context.trigger) === "user";
    const origin = context.inputProvenance?.kind;
    const allowedOrigin = origin === "external_user" || (userSurface && origin === undefined);
    if (!allowedOrigin) return;
    const sessionKey = nonBlank(context.sessionKey);
    const agentId = sessionAgentId(sessionKey);
    const accountScope = nonBlank(context.accountId);
    const externalId = nonBlank(context.senderId);
    const runId = nonBlank(context.runId);
    if (!sessionKey || !agentId || !accountScope || !externalId || !runId) return;
    const now = Date.now();
    const identityKey = promptIdentityKey(sessionKey, accountScope, externalId);
    const mapped = getFreshCorrelation(threadByRun, runId, now, limits.correlationTtlMs);
    let threadKey: string | undefined;
    if (mapped) {
      threadKey = mapped.threadKey;
      removeMatchingPendingCorrelation(
        pendingThreadByIdentity,
        identityKey,
        mapped.threadKey,
        mapped.messageId,
        now,
        limits.correlationTtlMs,
      );
    } else if (userSurface) {
      // Only primary user turns may claim a pending inbound message without a run match.
      const pending = consumeUnambiguousPendingCorrelation(pendingThreadByIdentity, identityKey, now, limits.correlationTtlMs);
      threadKey = pending?.threadKey;
      if (threadKey) {
        setBoundedCorrelation(threadByRun, runId, threadKey, now, limits, pending?.messageId);
      }
    }
    if (!threadKey) return;

    try {
      const store = stores.get(agentId, { busyTimeoutMs });
      return peopleReceipt(store, () => store.findPersonByIdentity("slack", accountScope, externalId),
        threadKey, runId, config.whisperer.maxChars, busyTimeoutMs);
    } catch (error) {
      api.logger.warn(`unblock-memory people whisperer lookup failed: ${String(error)}`);
      return;
    }
  };

  api.on("agent_end", (event, context) => {
    const runId = nonBlank(event.runId) ?? nonBlank(context.runId);
    if (runId) threadByRun.delete(runId);
  });
  api.on("gateway_stop", () => {
    threadByRun.clear();
    pendingThreadByIdentity.clear();
  });
  return beforePrompt;
}
