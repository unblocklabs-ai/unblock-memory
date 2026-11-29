import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import type { PeopleStore } from "./people-store.js";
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
    listUsers(params: {
        accountId: string;
        limit: number;
        cursor?: string;
        signal?: AbortSignal;
        onPage?: (entries: readonly SlackDirectoryEntry[]) => void | Promise<void>;
    }): Promise<{
        entries: readonly SlackDirectoryEntry[];
        nextCursor: string | null;
    }>;
};
type SlackAccountInspector = (params: {
    channelId: "slack";
    cfg: OpenClawConfig;
    accountId: string;
}) => Promise<Record<string, unknown> | null>;
type SlackRequest = (input: string | URL, init: {
    headers: {
        authorization: string;
    };
    signal: AbortSignal;
}) => Promise<Pick<Response, "json" | "ok" | "status">>;
export declare function createOpenClawSlackDirectory(params: {
    getConfig: () => OpenClawConfig | undefined;
    inspectAccount?: SlackAccountInspector;
    request?: SlackRequest;
}): SlackDirectoryReader;
export declare function syncSlackDirectory(params: {
    store: PeopleStore;
    reader: SlackDirectoryReader;
    accountId: string;
    limit: number;
    cursor?: string;
    signal?: AbortSignal;
    syncedAt?: string;
}): Promise<{
    created: number;
    updated: number;
    unchanged: number;
    skipped: number;
    failed: number;
    status: "ok";
    accountId: string;
    received: number;
    nextCursor: string | null;
}>;
export {};
