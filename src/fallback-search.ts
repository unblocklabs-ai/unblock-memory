import { randomUUID } from "node:crypto";
import { redactSecrets } from "./expectations-store.js";
import type {
  FallbackTool, RecallLedgerWriter, TurnSource, WhispererState,
} from "./recall-ledger.js";
import type { SyntheticInputFamily } from "./synthetic-input.js";

// Plain Node: no `openclaw` imports, so offline tools and tests can drive the tracker directly.

/**
 * Who started a turn. Session-key cues come first (`:subagent:` / `:cron:` keys are host-assigned), then the host trigger
 * (`cron` / `heartbeat`), then the synthetic-input family of the turn's own text (cron wrappers, heartbeat controls,
 * inter-session / subagent hand-offs). Anything else is a person: `interactive`.
 */
export function classifyTurnSource(cues: { sessionKey?: unknown; trigger?: unknown; inputFamily?: SyntheticInputFamily }): TurnSource {
  const sessionKey = typeof cues.sessionKey === "string" ? cues.sessionKey.toLowerCase() : "";
  if (sessionKey.includes(":subagent:")) return "subagent";
  if (sessionKey.includes(":cron:") || cues.trigger === "cron" || cues.trigger === "heartbeat") return "cron";
  if (cues.inputFamily === "intersession_subagent") return "subagent";
  if (cues.inputFamily === "cron_wrapper" || cues.inputFamily === "heartbeat_control") return "cron";
  return "interactive";
}

/** Secret-redacted, whitespace-collapsed preview of at most `maxChars` code points (`0` = unlimited); blank = undefined. */
export function fallbackPreview(text: string | undefined, maxChars: number): string | undefined {
  if (!text?.trim()) return undefined;
  // Redact the whole text BEFORE bounding it, so truncation can never leave a credential fragment the scanner misses.
  const clean = redactSecrets(text).replace(/\s+/gu, " ").trim();
  if (!clean) return undefined;
  if (!maxChars) return clean;
  const points = Array.from(clean);
  return points.length > maxChars ? points.slice(0, maxChars).join("") : clean;
}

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

type TurnIdentity = { agentId: string; runId?: string; sessionKey?: string; sessionId?: string };

/**
 * Host-supplied sender of a turn or tool call, normalized like recall-ledger erasure keys (provider and account lowercased,
 * sender verbatim). Stored locally so person erasure reaches turn and fallback rows; never exported to telemetry.
 */
export type SenderAttribution = { provider?: string; accountId?: string; senderId?: string };

/**
 * A turn context plus the run and session it was observed in (so a session-level fallback never crosses runs) and the
 * turn's host-supplied sender (so a same-run tool call missing part of its attribution is completed from it).
 */
type StoredContext = { context: TurnContext; eventKey: string; runId?: string; sessionId?: string; sender: SenderAttribution };

type Entry = { at: number; value: StoredContext };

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

/** Only present attribution keys, so records without a sender keep their exact shape. */
function senderOf({ provider, accountId, senderId }: SenderAttribution): SenderAttribution {
  return { ...provider ? { provider } : {}, ...accountId ? { accountId } : {}, ...senderId ? { senderId } : {} };
}

const SENDER_KEYS = ["provider", "accountId", "senderId"] as const;

/**
 * A tool call's sender completed from its own run's turn: missing keys (e.g. `provider` when the host omits
 * `messageChannel`) are filled from the turn only when every key both carry agrees; any conflict keeps the call's own.
 */
function completeSender(call: SenderAttribution, turn: SenderAttribution | undefined): SenderAttribution {
  const own = senderOf(call);
  if (!turn || SENDER_KEYS.some(field => own[field] && turn[field] && own[field] !== turn[field])) return own;
  return senderOf({ ...turn, ...own });
}

const key = (kind: string, agentId: string, id: string | undefined) => id ? `${kind}\u0000${agentId}\u0000${id}` : undefined;

/**
 * Joins each turn's Memory Whisperer context to the manual `memory_search` / `memory_get` calls made during it, and records
 * both to the recall ledger. Every call is synchronous, O(1) amortized and never throws into the caller; ledger I/O stays
 * on the writer's background worker. Turn contexts and the observed-run set are both bounded by `maxEntries` (oldest
 * first) and `ttlMs`, swept on each access; an observed run is pinned past `ttlMs` while any prompt build of it is still in
 * flight (`beginTurn`), so a late overlapping build never re-opens its run, and its marker is swept once the last releases.
 */
export class FallbackSearchTracker {
  readonly #options: FallbackSearchTrackerOptions;
  readonly #now: () => number;
  /** Insertion order is age order: every write re-inserts at the tail, so sweeps only inspect the head. */
  readonly #entries = new Map<string, Entry>();
  /**
   * `agentId + runId` of every observed turn → when it was first observed, oldest first (never re-inserted). Expired by
   * `ttlMs` and FIFO-bounded by `maxEntries`, except while the run is pinned in `#activeBuilds`: a late overlapping build
   * of an already-observed run must never be recorded as a new turn, however long it was held.
   */
  readonly #seenRuns = new Map<string, number>();
  /** In-flight prompt builds per `agentId + runId` (`beginTurn` → release); a key is deleted when its count reaches 0. */
  readonly #activeBuilds = new Map<string, number>();

  constructor(options: FallbackSearchTrackerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** Current tracked turn-context entries (excluding the observed-run set); for tests and diagnostics. */
  get size(): number {
    return this.#entries.size;
  }

  /** Observed-run markers currently held (pinned or not); for tests and diagnostics. */
  get seenRunCount(): number {
    return this.#seenRuns.size;
  }

  #expired(at: number, now: number): boolean {
    const { ttlMs } = this.#options;
    return ttlMs > 0 && now - at >= ttlMs;
  }

  #sweep(now: number): void {
    const { maxEntries } = this.#options;
    for (const [entryKey, entry] of this.#entries) {
      if (this.#expired(entry.at, now) || (maxEntries && this.#entries.size > maxEntries)) this.#entries.delete(entryKey);
      else break;
    }
    // Oldest first; a pinned marker is skipped (never evicted) and swept by its last release instead. Pinned markers are
    // bounded by in-flight builds, so the walk past them stays O(1) amortized.
    for (const [seenKey, at] of this.#seenRuns) {
      const overCap = maxEntries > 0 && this.#seenRuns.size > maxEntries;
      if (!overCap && !this.#expired(at, now)) break;
      if (!this.#activeBuilds.has(seenKey)) this.#seenRuns.delete(seenKey);
    }
  }

  /**
   * Pins `agentId + runId` for one prompt build: until the returned release runs (exactly once; later calls are no-ops),
   * the run's observed marker outlives `ttlMs` and the `maxEntries` cap, so an overlapping build of the same run that
   * finishes late is still ignored. The last release sweeps the marker if it already expired. Never throws.
   */
  beginTurn(agentId: string | undefined, runId: string | undefined): () => void {
    const seen = agentId ? key("seen", agentId, runId) : undefined;
    if (!seen) return () => {};
    this.#activeBuilds.set(seen, (this.#activeBuilds.get(seen) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.#activeBuilds.get(seen) ?? 1) - 1;
      if (remaining > 0) {
        this.#activeBuilds.set(seen, remaining);
        return;
      }
      this.#activeBuilds.delete(seen);
      this.#sweep(this.#now());
    };
  }

  #set(entryKey: string | undefined, value: Entry["value"], now: number): void {
    if (!entryKey) return;
    this.#entries.delete(entryKey);
    this.#entries.set(entryKey, { at: now, value });
    this.#sweep(now);
  }

  #get(entryKey: string | undefined, now: number): Entry["value"] | undefined {
    this.#sweep(now);
    return entryKey ? this.#entries.get(entryKey)?.value : undefined;
  }

  /**
   * One delivered prompt build, with the Memory Whisperer outcome of exactly THAT build's finalized contribution (absent
   * when Memory Whisperer never considered the turn: `not_run`). Records the turn once per run: the first delivered build
   * wins, and a later delivery of the same run (an overlapping prompt rebuild) is not a new turn.
   */
  observeTurn(turn: TurnIdentity & SenderAttribution & {
    trigger?: unknown; inputFamily?: SyntheticInputFamily; whisperer?: WhispererTurnOutcome;
  }): TurnContext | undefined {
    const { agentId, runId, sessionKey, sessionId, whisperer } = turn;
    if (!agentId) return undefined;
    const now = this.#now();
    const seen = key("seen", agentId, runId);
    // A later delivery of an observed run (an overlapping prompt rebuild, pinned by its own `beginTurn`) is ignored even
    // once its context expired: it neither overwrites the recorded context nor inserts a fresh one.
    this.#sweep(now);
    if (seen && this.#seenRuns.has(seen)) return this.lookup(turn);
    const context: TurnContext = {
      turnSource: classifyTurnSource(turn),
      whispererState: whisperer?.whispererState ?? "not_run",
      recipeHash: this.#options.recipeHash,
      injectedPaths: [...whisperer?.injectedPaths ?? []],
    };
    if (seen) this.#seenRuns.set(seen, now);
    const eventKey = `turn:${agentId}:${runId ?? `${sessionId ?? sessionKey ?? "unscoped"}:${randomUUID()}`}`;
    const stored: StoredContext = { context, eventKey, runId, sessionId, sender: senderOf(turn) };
    for (const entryKey of [key("run", agentId, runId), key("sessionKey", agentId, sessionKey), key("sessionId", agentId, sessionId)]) {
      this.#set(entryKey, stored, now);
    }
    this.#options.writer.recordTurn(this.#options.dbPathForAgent(agentId), {
      eventKey, createdAtMs: now, agentId, sessionKey, sessionId, runId, ...stored.sender, ...context,
      injectedPaths: context.injectedPaths,
    });
    return context;
  }

  /**
   * The latest turn context for this run, else this session key, else this session id. A session-level entry is only
   * joined when it cannot belong to another run: its recorded run id (and session id) must be absent or equal to the
   * caller's, so an unobserved run in a shared session (e.g. `agent:main:main`) never inherits a sibling run's context.
   */
  lookup(identity: TurnIdentity): TurnContext | undefined {
    return this.#lookupStored(identity)?.context;
  }

  #lookupStored({ agentId, runId, sessionKey, sessionId }: TurnIdentity): StoredContext | undefined {
    const now = this.#now();
    const byRun = this.#get(key("run", agentId, runId), now);
    if (byRun) return sessionId && byRun.sessionId && sessionId !== byRun.sessionId ? undefined : byRun;
    for (const entryKey of [key("sessionKey", agentId, sessionKey), key("sessionId", agentId, sessionId)]) {
      const found = this.#get(entryKey, now);
      if (!found) continue;
      if (runId && found.runId && found.runId !== runId) continue;
      if (sessionId && found.sessionId && found.sessionId !== sessionId) continue;
      return found;
    }
    return undefined;
  }

  /**
   * One manual memory tool call. Unjoinable calls (no observed turn, or it expired) still count, attributed to the
   * session's own source cues, `not_run` and the active recipe. `query` is redacted and bounded before it is queued.
   * A call joined to its OWN run's turn completes missing sender keys from that turn when they do not conflict, so person
   * erasure matches it; a session-level join (another run, or no run id) never lends a sender.
   */
  recordToolCall(call: TurnIdentity & SenderAttribution & {
    tool: FallbackTool; eventKey: string; createdAtMs: number; query?: string; resultCount: number; resultPaths?: readonly string[];
  }): void {
    const stored = this.#lookupStored(call);
    const context = stored?.context ?? {
      turnSource: classifyTurnSource({ sessionKey: call.sessionKey }), whispererState: "not_run",
      recipeHash: this.#options.recipeHash, injectedPaths: [],
    } satisfies TurnContext;
    const verified = call.runId && stored?.runId === call.runId &&
      (!stored.sessionId || !call.sessionId || stored.sessionId === call.sessionId) ? stored : undefined;
    const sender = completeSender(call, verified?.sender);
    this.#options.writer.recordFallbackSearch(this.#options.dbPathForAgent(call.agentId), {
      eventKey: call.eventKey, createdAtMs: call.createdAtMs, agentId: call.agentId,
      sessionKey: call.sessionKey, sessionId: call.sessionId, runId: call.runId, ...sender,
      turnEventKey: verified?.eventKey,
      tool: call.tool, turnSource: context.turnSource, whispererState: context.whispererState, recipeHash: context.recipeHash,
      queryPreview: fallbackPreview(call.query, this.#options.previewMaxChars),
      resultCount: call.resultCount, whispererPaths: context.injectedPaths, resultPaths: call.resultPaths ?? [],
    });
  }
}
