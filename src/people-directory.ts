import type { PeopleStore } from "./people-database.js";
import { DEFAULTS } from "./defaults.js";
import { nonBlank } from "./guards.js";

export function displayName(value: unknown): string | undefined {
  return nonBlank(value)?.slice(0, DEFAULTS.people.slackDisplayNameMaxChars)
    .replace(/\p{Cs}/gu, "").trimEnd() || undefined;
}

export function opaqueValue(value: unknown, maxChars: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maxChars &&
    !/[\s\p{Cc}\p{Cs}]/u.test(value) ? value : undefined;
}

export function slackAvatarUrl(value: unknown): string | undefined {
  const url = opaqueValue(value, DEFAULTS.people.slackAvatarUrlMaxChars);
  if (!url || !/^https?:\/\//iu.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? undefined : url;
  } catch {
    return undefined;
  }
}

export type SlackDirectoryEntry = {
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
