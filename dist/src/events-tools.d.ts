import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { type EventAccess, type EventsToolsConfig } from "./events-reader.js";
export declare function registerEventsTools(api: Pick<OpenClawPluginApi, "registerTool"> & Partial<Pick<OpenClawPluginApi, "logger">>, config: EventsToolsConfig, access: (ctx: OpenClawPluginToolContext) => EventAccess | undefined, alwaysRegister?: boolean): void;
