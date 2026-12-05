import type { OodaPluginApi } from "@unblocklabs/ooda-sdk";
declare function register(api: OodaPluginApi): void;
declare const _default: {
    manifest: {
        id: string;
        name: string;
        version: string;
        sdkApiVersion: number;
        entry: string;
    };
    register: typeof register;
};
export default _default;
