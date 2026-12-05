import type { OodaHostContext } from "@unblocklabs/ooda-sdk";
import type { SlackDirectoryReader } from "./people-directory.js";
/** ooda-slack owns auth and the network request; PeopleSQL owns paging and enrichment. */
export declare function oodaSlackDirectory(host: OodaHostContext, callerAccountId?: string): SlackDirectoryReader | undefined;
