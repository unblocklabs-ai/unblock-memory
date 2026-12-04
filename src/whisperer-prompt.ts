import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { WHISPERER_NAMES as ORDER, type WhispererName, type WhispererTriggersConfig } from "./config.js";
import type { WhispererTurnOutcome } from "./fallback-search.js";
import { nonBlank } from "./guards.js";

declare const apiTypes: OpenClawPluginApi;
type PromptHook = Parameters<typeof apiTypes.on<"before_prompt_build">>[1];
export type WhispererSurface = "user" | keyof WhispererTriggersConfig;
type PromptCredential = () => Promise<string | undefined>;
export type WhispererPrompt = (...args: [...Parameters<PromptHook>, surface?: WhispererSurface, credential?: PromptCredential]) => ReturnType<PromptHook>;

/**
 * One whisperer's contribution. `finalize` is an optional, synchronous re-render invoked once every admitted whisperer has
 * settled, right before the combined prompt is emitted: it returns the contribution as it may be delivered NOW (e.g.
 * without a Fleet Commons hit retired while slower siblings were still finishing), or `undefined` to drop it.
 *
 * `telemetry` is the build's own turn outcome, carried ON the contribution (never reported out-of-band): the combined
 * prompt reads it from exactly the contribution it delivers, after `finalize`, and hands it to the turn observer. So one
 * build's outcome can never be consumed by another build's delivery, nor expire before its own. A contribution that
 * declares `telemetry` but whose `finalize` drops it (returns `undefined` or throws) delivered nothing: `skipped`.
 */
export type WhispererContribution = {
  appendContext: string;
  telemetry?: WhispererTurnOutcome;
  finalize?: () => { appendContext: string; telemetry?: WhispererTurnOutcome } | undefined;
};

const SKIPPED: WhispererTurnOutcome = { whispererState: "skipped", injectedPaths: [] };

/** Direct calls lack a dispatcher surface, so only the host's user trigger admits them. */
export function hasWhispererTrigger(trigger: Parameters<PromptHook>[1]["trigger"], surface?: WhispererSurface): boolean {
  return Boolean(surface) || trigger === "user";
}

/** Normalize only host-supplied identifiers, never claims in the prompt. */
export function trustedWhispererOrigin(context: Record<string, unknown>) {
  const provider = nonBlank(context.messageProvider)?.toLowerCase();
  const accountId = nonBlank(context.accountId)?.toLowerCase();
  const senderId = nonBlank(context.senderId);
  const rawChannel = nonBlank(context.chatId) ?? nonBlank(context.channelId);
  const lower = rawChannel?.toLowerCase();
  const thread = lower?.lastIndexOf(":thread:") ?? -1;
  const topic = lower?.lastIndexOf(":topic:") ?? -1;
  const split = Math.max(thread, topic);
  const channel = split > 0 ? rawChannel!.slice(0, split).toLowerCase() : lower;
  const threadId = split > 0 ? nonBlank(rawChannel!.slice(split + (split === thread ? ":thread:".length : ":topic:".length))) : undefined;
  // The host can fall back to the provider name when there is no channel.
  const channelId = channel && channel !== provider ? channel : undefined;
  return { provider, accountId, senderId, channelId, threadId };
}

export function whispererSurface(context: Pick<Parameters<PromptHook>[1], "sessionKey" | "trigger">): WhispererSurface | undefined {
  if (typeof context.sessionKey === "string" && context.sessionKey.includes(":subagent:")) return "subagent";
  const { trigger } = context;
  if (trigger === "cron" || trigger === "heartbeat" || trigger === "user") return trigger;
}

/**
 * Observes every whisperer-surface prompt delivery once all admitted whisperers have settled and finalized, before the
 * combined prompt is returned, with the `telemetry` of exactly the contributions this prompt delivers (by whisperer;
 * absent for a whisperer that did not consider the turn). Synchronous and best-effort: a throw is logged, never surfaced.
 */
export type WhispererTurnObserver = (
  event: Parameters<PromptHook>[0], context: Parameters<PromptHook>[1], surface: WhispererSurface,
  delivered: Partial<Record<WhispererName, WhispererTurnOutcome>>,
) => void;

/**
 * Pins one whisperer-surface prompt build for its whole lifetime: called before any whisperer runs, and the returned
 * release runs once the build finished (delivered, observed or failed). Best-effort: a throw is logged, never surfaced.
 */
export type WhispererTurnPin = (context: Parameters<PromptHook>[1]) => () => void;

/** One host contribution keeps every whisperer after the user in a stable order; safety stays closest to the reply. */
export function registerWhispererPrompt(
  api: OpenClawPluginApi,
  whisperers: Partial<Record<WhispererName, WhispererPrompt>>,
  triggers: WhispererTriggersConfig,
  observeTurn?: WhispererTurnObserver,
  pinTurn?: WhispererTurnPin,
  credentialForBuild?: () => PromptCredential,
): void {
  const ordered = ORDER.flatMap(name => {
    const handler = whisperers[name];
    return handler ? [{ name, handler }] : [];
  });
  if (!ordered.length && !observeTurn) return;
  api.on("before_prompt_build", async (event, context) => {
    const surface = whispererSurface(context);
    if (!surface) return;
    let release: (() => void) | undefined;
    try { release = pinTurn?.(context); }
    catch { api.logger.warn("unblock-memory turn telemetry failed"); }
    try {
      return await buildPrompt(surface, event, context);
    } finally {
      try { release?.(); }
      catch { api.logger.warn("unblock-memory turn telemetry failed"); }
    }
  });

  async function buildPrompt(surface: WhispererSurface, event: Parameters<PromptHook>[0], context: Parameters<PromptHook>[1]) {
    const admitted = surface === "user" ? ordered : ordered.filter(({ name }) => triggers[surface].includes(name));
    const credential = credentialForBuild?.();
    const settled = await Promise.all(admitted.map(async ({ name, handler }) => {
      try {
        return { name, result: await handler(event, context, surface, credential) as WhispererContribution | undefined | void };
      } catch {
        // One unavailable whisperer must not discard the others' context. Safety records its own failures first.
        api.logger.warn(`unblock-memory ${name} whisperer contribution failed`);
        return undefined;
      }
    }));
    // Final delivery boundary: every contribution is re-rendered as of NOW, after the slowest sibling settled, and its
    // telemetry is taken from exactly what is delivered.
    const delivered: Partial<Record<WhispererName, WhispererTurnOutcome>> = {};
    const results = settled.map(entry => {
      const result = entry?.result;
      if (!result) return undefined;
      let final: { appendContext: string; telemetry?: WhispererTurnOutcome } | undefined = result;
      if (result.finalize) {
        try { final = result.finalize(); }
        catch {
          api.logger.warn(`unblock-memory ${entry.name} whisperer contribution failed`);
          final = undefined;
        }
      }
      const telemetry = final ? final.telemetry : result.telemetry && SKIPPED;
      if (telemetry) delivered[entry.name] = { whispererState: telemetry.whispererState, injectedPaths: [...telemetry.injectedPaths] };
      return final?.appendContext;
    });
    // After finalization, so whisperer reports describe the finalized (delivered) contributions only.
    if (observeTurn) {
      try { observeTurn(event, context, surface, delivered); }
      catch { api.logger.warn("unblock-memory turn telemetry failed"); }
    }
    const content = results.filter(Boolean).join("\n");
    if (content) return { appendContext: `<unblock_memory>\n${content}\n</unblock_memory>` };
    return undefined;
  }
}
