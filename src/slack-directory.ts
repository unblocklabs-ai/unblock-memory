import { DEFAULTS } from "./defaults.js";
import { inspectReadOnlyChannelAccount } from "openclaw/plugin-sdk/directory-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { displayName, opaqueValue, slackAvatarUrl, type SlackDirectoryReader, type SlackDirectoryEntry } from "./people-directory.js";
export { syncSlackDirectory, type SlackDirectoryReader } from "./people-directory.js";
import { nonBlank, record } from "./guards.js";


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
