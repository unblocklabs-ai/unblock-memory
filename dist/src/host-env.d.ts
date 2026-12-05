import type { TranscriptSourceDescriptor } from "./transcript-source.js";
export interface AgentEnv {
    host: "openclaw" | "ooda";
    agentId: string;
    workspaceDir: string;
    stateDir: string;
    indexPath: string;
    /** Unblock Memory's durable state database, separate from the host transcript. */
    dbPath: string;
    timezone?: string;
    transcriptSource: TranscriptSourceDescriptor;
}
