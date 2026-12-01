import type { FallbackTool, RecallLedgerWriter, TurnSource, WhispererState } from "./recall-ledger.js";
import type { SyntheticInputFamily } from "./synthetic-input.js";
/**
 * Who started a turn. Session-key cues come first (`:subagent:` / `:cron:` keys are host-assigned), then the host trigger
 * (`cron` / `heartbeat`), then the synthetic-input family of the turn's own text (cron wrappers, heartbeat controls,
 * inter-session / subagent hand-offs). Anything else is a person: `interactive`.
 */
export declare function classifyTurnSource(cues: {
    sessionKey?: unknown;
    trigger?: unknown;
    inputFamily?: SyntheticInputFamily;
}): TurnSource;
/** Secret-redacted, whitespace-collapsed preview of at most `maxChars` code points (`0` = unlimited); blank = undefined. */
export declare function fallbackPreview(text: string | undefined, maxChars: number): string | undefined;
/** What Memory Whisperer did on one turn, joined to later manual memory tool calls in the same run or session. */
export type TurnContext = {
    turnSource: TurnSource;
    whispererState: WhispererState;
    recipeHash: string;
    injectedPaths: readonly string[];
};
/**
 * Memory Whisperer's telemetry for ONE delivered prompt build: `injected` with exactly the sources that build's finalized
 * contribution carries, else `skipped`. It travels on the contribution itself and is read at combined-prompt delivery, so
 * it can never leak into another build's prompt or expire before delivery. A turn without one was never considered
 * (`not_run`).
 */
export type WhispererTurnOutcome = {
    whispererState: Exclude<WhispererState, "not_run">;
    injectedPaths: readonly string[];
};
type TurnIdentity = {
    agentId: string;
    runId?: string;
    sessionKey?: string;
    sessionId?: string;
};
/**
 * Host-supplied sender of a turn or tool call, normalized like recall-ledger erasure keys (provider and account lowercased,
 * sender verbatim). Stored locally so person erasure reaches turn and fallback rows; never exported to telemetry.
 */
export type SenderAttribution = {
    provider?: string;
    accountId?: string;
    senderId?: string;
};
export type FallbackSearchTrackerOptions = {
    writer: Pick<RecallLedgerWriter, "recordTurn" | "recordFallbackSearch">;
    dbPathForAgent: (agentId: string) => string;
    /** Active retrieval recipe label stamped on every turn and tool call (e.g. `brightness:actr_v1`, `default`). */
    recipeHash: string;
    /** `recallLedger.fallbackPreviewMaxChars`; `0` = unlimited. */
    previewMaxChars: number;
    /** `recallLedger.turnContextTtlMs`; `0` = never expires. */
    ttlMs: number;
    /** `recallLedger.maxTurnContexts`; `0` = unlimited. */
    maxEntries: number;
    now?: () => number;
};
/**
 * Joins each turn's Memory Whisperer context to the manual `memory_search` / `memory_get` calls made during it, and records
 * both to the recall ledger. Every call is synchronous, O(1) amortized and never throws into the caller; ledger I/O stays
 * on the writer's background worker. Turn contexts and the observed-run set are both bounded by `maxEntries` (oldest
 * first) and `ttlMs`, swept on each access; an observed run is pinned past `ttlMs` while any prompt build of it is still in
 * flight (`beginTurn`), so a late overlapping build never re-opens its run, and its marker is swept once the last releases.
 */
export declare class FallbackSearchTracker {
    #private;
    constructor(options: FallbackSearchTrackerOptions);
    /** Current tracked turn-context entries (excluding the observed-run set); for tests and diagnostics. */
    get size(): number;
    /** Observed-run markers currently held (pinned or not); for tests and diagnostics. */
    get seenRunCount(): number;
    /**
     * Pins `agentId + runId` for one prompt build: until the returned release runs (exactly once; later calls are no-ops),
     * the run's observed marker outlives `ttlMs` and the `maxEntries` cap, so an overlapping build of the same run that
     * finishes late is still ignored. The last release sweeps the marker if it already expired. Never throws.
     */
    beginTurn(agentId: string | undefined, runId: string | undefined): () => void;
    /**
     * One delivered prompt build, with the Memory Whisperer outcome of exactly THAT build's finalized contribution (absent
     * when Memory Whisperer never considered the turn: `not_run`). Records the turn once per run: the first delivered build
     * wins, and a later delivery of the same run (an overlapping prompt rebuild) is not a new turn.
     */
    observeTurn(turn: TurnIdentity & SenderAttribution & {
        trigger?: unknown;
        inputFamily?: SyntheticInputFamily;
        whisperer?: WhispererTurnOutcome;
    }): TurnContext | undefined;
    /**
     * The latest turn context for this run, else this session key, else this session id. A session-level entry is only
     * joined when it cannot belong to another run: its recorded run id (and session id) must be absent or equal to the
     * caller's, so an unobserved run in a shared session (e.g. `agent:main:main`) never inherits a sibling run's context.
     */
    lookup(identity: TurnIdentity): TurnContext | undefined;
    /**
     * One manual memory tool call. Unjoinable calls (no observed turn, or it expired) still count, attributed to the
     * session's own source cues, `not_run` and the active recipe. `query` is redacted and bounded before it is queued.
     * A call joined to its OWN run's turn completes missing sender keys from that turn when they do not conflict, so person
     * erasure matches it; a session-level join (another run, or no run id) never lends a sender.
     */
    recordToolCall(call: TurnIdentity & SenderAttribution & {
        tool: FallbackTool;
        eventKey: string;
        createdAtMs: number;
        query?: string;
        resultCount: number;
        resultPaths?: readonly string[];
    }): void;
}
export {};
