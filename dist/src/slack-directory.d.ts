import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { type SlackDirectoryReader } from "./people-directory.js";
export { syncSlackDirectory, type SlackDirectoryReader } from "./people-directory.js";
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
