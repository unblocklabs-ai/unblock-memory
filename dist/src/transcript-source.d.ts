export type OpenClawTranscriptSourceDescriptor = {
    kind: "openclaw";
    dbPath: string;
    agentId: string;
    sessionsDir?: string;
};
/** @public Worker input for the off-thread OODA reader. */
export type OodaTranscriptSourceDescriptor = {
    kind: "ooda";
    moduleUrl: string;
    dbPath: string;
    agentId: string;
};
/** Structured-cloneable worker input; no host runtime or open database handles. */
export type TranscriptSourceDescriptor = OpenClawTranscriptSourceDescriptor | OodaTranscriptSourceDescriptor;
