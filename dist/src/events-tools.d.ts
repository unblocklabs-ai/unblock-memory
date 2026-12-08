import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import { type EventAccess } from "./events-reader.js";
export declare function registerEventsTools(api: Pick<OpenClawPluginApi, "registerTool"> & Partial<Pick<OpenClawPluginApi, "logger">>, config: UnblockMemoryConfig["eventsTools"], access: (ctx: OpenClawPluginToolContext) => EventAccess | undefined, alwaysRegister?: boolean): void;
