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

/** Memory Whisperer's own report for an admitted turn; a turn without one was never considered (`not_run`). */
export type WhispererTurnOutcome = {
  agentId: string;
  runId: string;
  state: Exclude<WhispererState, "not_run">;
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
type StoredContext = { context: TurnContext; runId?: string; sessionId?: string; sender: SenderAttribution };

type Entry = { at: number; value: StoredContext | WhispererTurnOutcome | true };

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

const isStored = (value: Entry["value"] | undefined): value is StoredContext =>
  typeof value === "object" && value !== null && "context" in value;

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
 * on the writer's background worker. Memory is bounded by `maxEntries` (oldest first) and `ttlMs`, swept on each access.
 */
export class FallbackSearchTracker {
  readonly #options: FallbackSearchTrackerOptions;
  readonly #now: () => number;
  /** Insertion order is age order: every write re-inserts at the tail, so sweeps only inspect the head. */
  readonly #entries = new Map<string, Entry>();

  constructor(options: FallbackSearchTrackerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** Current tracked entries (turn contexts, pending whisperer outcomes and run markers); for tests and diagnostics. */
  get size(): number {
    return this.#entries.size;
  }

  #sweep(now: number): void {
    const { ttlMs, maxEntries } = this.#options;
    for (const [entryKey, entry] of this.#entries) {
      if ((ttlMs && now - entry.at >= ttlMs) || (maxEntries && this.#entries.size > maxEntries)) this.#entries.delete(entryKey);
      else break;
    }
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
   * Memory Whisperer finalized one prompt's delivery: `injected` with exactly the sources it delivered, or `skipped`.
   * Only finalized outcomes are reported (never a provisional render). Once the run's turn has been observed and recorded,
   * a later report (e.g. the original build finalizing after an overlapping same-run rebuild) is dropped: a prompt rebuild
   * is not a new turn, and the recorded turn row and its in-memory context must stay consistent.
   */
  noteWhisperer(outcome: WhispererTurnOutcome): void {
    const now = this.#now();
    if (this.#get(key("seen", outcome.agentId, outcome.runId), now)) return;
    this.#set(key("whisperer", outcome.agentId, outcome.runId), { ...outcome, injectedPaths: [...outcome.injectedPaths] }, now);
  }

  /** One prompt build. Records the turn once per run (prompt rebuilds of the same run are not new turns). */
  observeTurn(turn: TurnIdentity & SenderAttribution & { trigger?: unknown; inputFamily?: SyntheticInputFamily }): TurnContext | undefined {
    const { agentId, runId, sessionKey, sessionId } = turn;
    if (!agentId) return undefined;
    const now = this.#now();
    const seen = key("seen", agentId, runId);
    if (seen && this.#get(seen, now)) return this.lookup(turn);
    const whispered = this.#get(key("whisperer", agentId, runId), now) as WhispererTurnOutcome | undefined;
    const context: TurnContext = {
      turnSource: classifyTurnSource(turn),
      whispererState: whispered?.state ?? "not_run",
      recipeHash: this.#options.recipeHash,
      injectedPaths: whispered?.injectedPaths ?? [],
    };
    this.#entries.delete(key("whisperer", agentId, runId) ?? "");
    this.#set(seen, true, now);
    const stored: StoredContext = { context, runId, sessionId, sender: senderOf(turn) };
    for (const entryKey of [key("run", agentId, runId), key("sessionKey", agentId, sessionKey), key("sessionId", agentId, sessionId)]) {
      this.#set(entryKey, stored, now);
    }
    this.#options.writer.recordTurn(this.#options.dbPathForAgent(agentId), {
      eventKey: `turn:${agentId}:${runId ?? `${sessionId ?? sessionKey ?? "unscoped"}:${randomUUID()}`}`,
      createdAtMs: now, agentId, sessionKey, sessionId, runId, ...senderOf(turn), ...context,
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
    if (isStored(byRun)) return byRun;
    for (const entryKey of [key("sessionKey", agentId, sessionKey), key("sessionId", agentId, sessionId)]) {
      const found = this.#get(entryKey, now);
      if (!isStored(found)) continue;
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
    const sender = completeSender(call, call.runId && stored?.runId === call.runId ? stored.sender : undefined);
    this.#options.writer.recordFallbackSearch(this.#options.dbPathForAgent(call.agentId), {
      eventKey: call.eventKey, createdAtMs: call.createdAtMs, agentId: call.agentId,
      sessionKey: call.sessionKey, sessionId: call.sessionId, runId: call.runId, ...sender,
      tool: call.tool, turnSource: context.turnSource, whispererState: context.whispererState, recipeHash: context.recipeHash,
      queryPreview: fallbackPreview(call.query, this.#options.previewMaxChars),
      resultCount: call.resultCount, whispererPaths: context.injectedPaths, resultPaths: call.resultPaths ?? [],
    });
  }
}
