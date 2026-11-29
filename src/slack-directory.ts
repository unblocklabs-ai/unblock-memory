import { DEFAULTS } from "./defaults.js";
import { inspectReadOnlyChannelAccount } from "openclaw/plugin-sdk/directory-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import type { PeopleStore } from "./people-store.js";
import { nonBlank, record } from "./guards.js";

type SlackDirectoryEntry = {
  id: string;
  name?: string;
  handle?: string;
  avatarUrl?: string;
  isBot?: boolean;
  isDeactivated?: boolean;
};

export type SlackDirectoryReader = {
  /**
   * With `onPage`, each validated page is handed over as it arrives (and not returned in `entries`), so an unlimited
   * directory is never buffered whole and cancelling between pages keeps what was already written.
   */
  listUsers(params: { accountId: string; limit: number; cursor?: string; signal?: AbortSignal;
    onPage?: (entries: readonly SlackDirectoryEntry[]) => void | Promise<void> }): Promise<{
    entries: readonly SlackDirectoryEntry[];
    nextCursor: string | null;
  }>;
};

// Slack recommends at most 200 users per HTTP request; a sync can follow multiple pages.
const SLACK_PAGE_SIZE = 200;
type SlackAccountInspector = (params: {
  channelId: "slack";
  cfg: OpenClawConfig;
  accountId: string;
}) => Promise<Record<string, unknown> | null>;

type SlackRequest = (
  input: string | URL,
  init: { headers: { authorization: string }; signal: AbortSignal },
) => Promise<Pick<Response, "json" | "ok" | "status">>;

function displayName(value: unknown): string | undefined {
  return nonBlank(value)?.slice(0, DEFAULTS.people.slackDisplayNameMaxChars)
    .replace(/\p{Cs}/gu, "").trimEnd() || undefined;
}

function opaqueValue(value: unknown, maxChars: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maxChars &&
    !/[\s\p{Cc}\p{Cs}]/u.test(value) ? value : undefined;
}

function slackAvatarUrl(value: unknown): string | undefined {
  const url = opaqueValue(value, DEFAULTS.people.slackAvatarUrlMaxChars);
  if (!url || !/^https?:\/\//iu.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? undefined : url;
  } catch {
    return undefined;
  }
}

function slackToken(account: Record<string, unknown>): string | undefined {
  const key = account.userToken === undefined ? "botToken" : "userToken";
  const value = account[key];
  if (value === undefined) return undefined;
  const token = opaqueValue(value, DEFAULTS.people.slackTokenMaxChars);
  if (!token || !/^[!-~]+$/u.test(token)) {
    throw new Error(`Slack directory account has an invalid ${key}`);
  }
  return token;
}

function paginationCursor(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const metadata = record(value);
  const cursor = metadata?.next_cursor;
  if (metadata && (cursor === undefined || cursor === "")) return undefined;
  const next = opaqueValue(cursor, DEFAULTS.people.slackCursorMaxChars);
  if (!next) throw new Error("Slack directory returned an invalid cursor");
  return next;
}

function slackEntry(value: unknown): SlackDirectoryEntry | undefined {
  const member = record(value);
  const id = opaqueValue(member?.id, DEFAULTS.people.slackIdMaxChars);
  if (!id) return undefined;
  const profile = record(member?.profile);
  return {
    id,
    name:
      displayName(profile?.display_name) ??
      displayName(profile?.real_name) ??
      displayName(member?.real_name) ??
      displayName(member?.name),
    handle: opaqueValue(member?.name, DEFAULTS.people.slackHandleMaxChars),
    avatarUrl:
      slackAvatarUrl(profile?.image_512) ??
      slackAvatarUrl(profile?.image_192) ??
      slackAvatarUrl(profile?.image_72),
    isBot: typeof member?.is_bot === "boolean" ? member.is_bot : undefined,
    isDeactivated: typeof member?.deleted === "boolean" ? member.deleted : undefined,
  };
}

export function createOpenClawSlackDirectory(params: {
  getConfig: () => OpenClawConfig | undefined;
  inspectAccount?: SlackAccountInspector;
  request?: SlackRequest;
}): SlackDirectoryReader {
  const inspectAccount = params.inspectAccount ?? inspectReadOnlyChannelAccount;
  const request: SlackRequest = params.request ?? fetch;
  return {
    async listUsers({ accountId, limit, cursor: startCursor, signal, onPage }) {
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid Slack directory limit");
      let cursor = startCursor === undefined ? undefined : opaqueValue(startCursor, DEFAULTS.people.slackCursorMaxChars);
      if (startCursor !== undefined && !cursor) throw new Error("Invalid Slack directory cursor");
      const cfg = params.getConfig();
      if (!cfg) throw new Error("OpenClaw runtime config is unavailable");
      const account = await inspectAccount({ channelId: "slack", cfg, accountId }).catch(() => {
        throw new Error("OpenClaw could not inspect the Slack directory account");
      });
      const token = account ? slackToken(account) : undefined;
      if (!token) {
        throw new Error("Slack credentials are unavailable in the active runtime snapshot");
      }

      const entries: SlackDirectoryEntry[] = [];
      const cursors = new Set<string>();
      if (cursor) cursors.add(cursor);
      let received = 0;
      while (limit === 0 || received < limit) {
        signal?.throwIfAborted();
        const url = new URL(DEFAULTS.people.slackApiUrl);
        const pageSize = limit === 0 ? SLACK_PAGE_SIZE : Math.min(limit - received, SLACK_PAGE_SIZE);
        url.searchParams.set("limit", String(pageSize));
        if (cursor) url.searchParams.set("cursor", cursor);
        const deadline = AbortSignal.timeout(DEFAULTS.people.slackTimeoutMs);
        const response = await request(url, {
          headers: { authorization: `Bearer ${token}` },
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        }).catch(() => {
          throw new Error("Slack directory request failed before receiving a response");
        });
        const payload = record(await response.json().catch(() => {
          throw new Error("Slack directory returned an invalid response");
        }));
        if (!response.ok || payload?.ok !== true) {
          // Do not reflect arbitrary response content back to the tool caller.
          const detail = ["invalid_auth", "not_authed", "missing_scope", "token_revoked", "account_inactive"]
            .find(code => code === payload?.error) ?? `HTTP ${response.status}`;
          throw new Error(`Slack directory request failed: ${detail}`);
        }
        const next = paginationCursor(payload.response_metadata);
        if (next && cursors.has(next)) throw new Error("Slack directory returned a repeated cursor");
        const members = Array.isArray(payload.members) ? payload.members : [];
        if (members.length > pageSize) throw new Error("Slack directory returned more members than requested");
        const page = members.flatMap(member => slackEntry(member) ?? []);
        received += page.length;
        if (onPage) await onPage(page);
        else entries.push(...page);
        cursor = next;
        if (!next) break;
        cursors.add(next);
        // Let cancellation and other work run between pages of an unlimited sync.
        await new Promise(resolve => setImmediate(resolve));
      }
      return { entries, nextCursor: cursor ?? null };
    },
  };
}

export async function syncSlackDirectory(params: {
  store: PeopleStore;
  reader: SlackDirectoryReader;
  accountId: string;
  limit: number;
  cursor?: string;
  signal?: AbortSignal;
  syncedAt?: string;
}) {
  const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  const syncedAt = params.syncedAt ?? new Date().toISOString();
  let received = 0;
  const writeEntry = (entry: SlackDirectoryEntry) => {
    const externalId = opaqueValue(entry.id, DEFAULTS.people.slackIdMaxChars);
    if (!externalId) {
      counts.skipped += 1;
      return;
    }
    const name = displayName(entry.name);
    const handle = opaqueValue(entry.handle, DEFAULTS.people.slackHandleMaxChars);
    const avatarUrl = slackAvatarUrl(entry.avatarUrl);
    try {
      const existing = params.store.findIdentity("slack", params.accountId, externalId);
      const existingPerson = existing ? params.store.getPerson(existing.personId) : undefined;
      if (existing && existingPerson?.status !== "active") {
        counts.skipped += 1;
        return;
      }
      const changed =
        existing !== undefined &&
        ((name !== undefined && name !== existing.displayName) ||
          (handle !== undefined && handle !== existing.handle) ||
          (avatarUrl !== undefined && avatarUrl !== existing.avatarUrl) ||
          (entry.isBot !== undefined && entry.isBot !== existing.isBot) ||
          (entry.isDeactivated !== undefined && entry.isDeactivated !== existing.isDeactivated));
      const result = params.store.upsertIdentity({
        provider: "slack",
        accountScope: params.accountId,
        externalId,
        displayName: name,
        handle,
        avatarUrl,
        isBot: entry.isBot,
        isDeactivated: entry.isDeactivated,
        syncedAt,
      });
      if (result.created) counts.created += 1;
      else if (changed || result.person.displayName !== existingPerson?.displayName) counts.updated += 1;
      else counts.unchanged += 1;
    } catch {
      counts.failed += 1;
    }
  };
  const write = async (entries: readonly SlackDirectoryEntry[]) => {
    let sinceYield = 0;
    for (const entry of entries) {
      params.signal?.throwIfAborted();
      received += 1;
      const before = Date.now();
      const prevFailed = counts.failed;
      writeEntry(entry);
      sinceYield += 1;
      // Yield promptly on lock contention/failures or periodically so cancellation and gateway I/O never stall for a full page.
      if (sinceYield >= 8 || counts.failed > prevFailed || Date.now() - before >= 15) {
        sinceYield = 0;
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  };
  // Pages are written as they arrive; a reader that does not stream returns its entries instead.
  const { entries, nextCursor } = await params.reader.listUsers({
    accountId: params.accountId,
    limit: params.limit,
    cursor: params.cursor,
    signal: params.signal,
    onPage: write,
  });
  params.signal?.throwIfAborted();
  await write(entries);
  return {
    status: "ok" as const,
    accountId: params.accountId,
    received,
    nextCursor,
    ...counts,
  };
}
