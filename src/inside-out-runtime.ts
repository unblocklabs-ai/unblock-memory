import { DEFAULTS } from "./defaults.js";
import { emitFleetEvent } from "./fleet-events.js";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import type { OpenClawConfig, OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { resolveAgentDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { listAgentIds } from "openclaw/plugin-sdk/agent-runtime";
import type { InsideOutPluginConfig } from "./inside-out-config.js";
import { MEMORY_DATABASE } from "./memory-database.js";
import { dateOption } from "./date-option.js";
import { interruptInsideOut, linkInsideOutPeople, purgeInsideOutPerson, repairInsideOutIdentities, reportInsideOut, runInsideOut, refreshInsideOutBaselinesAsync, reportInsideOutBaselineOverview, reportInsideOutBaselines, reportInsideOutDrift } from "./inside-out.js";
import { SENTIMENT_DRIFT_METRICS, type SentimentDriftMetric, type SentimentDriftOptions } from "./emotion-baselines.js";

type DriftCliOptions = { person?: string; rubric?: string; cohort?: string; recentWeeks?: string; anchorWeeks?: string;
  minWeeklySamples?: string; minAnchorSamples?: string; minRecentSamples?: string; minResponseConfidence?: string;
  threshold: string[]; level: string[] };

const collect = (value: string, previous: string[]) => [...previous, value];

/** `metric=value`; `metric=off` disables that flag. */
function thresholdFlags(entries: string[], flag: string): Partial<Record<SentimentDriftMetric, number | null>> {
  return Object.fromEntries(entries.map(entry => {
    const [metric, raw] = entry.split("=");
    if (!SENTIMENT_DRIFT_METRICS.includes(metric as SentimentDriftMetric) || raw === undefined || raw === "") {
      throw new Error(`--${flag} expects <${SENTIMENT_DRIFT_METRICS.join("|")}>=<number|off>`);
    }
    const value = raw === "off" ? null : Number(raw);
    if (value !== null && !Number.isFinite(value)) throw new Error(`--${flag} ${metric} must be a number or off`);
    return [metric, value];
  }));
}

function driftOptions(opts: DriftCliOptions): SentimentDriftOptions {
  const number = (value: string | undefined) => value === undefined ? undefined : Number(value);
  return { personId: opts.person, rubric: opts.rubric, responseCohort: opts.cohort,
    recentWeeks: number(opts.recentWeeks), anchorWeeks: number(opts.anchorWeeks), minWeeklySamples: number(opts.minWeeklySamples),
    minAnchorSamples: number(opts.minAnchorSamples), minRecentSamples: number(opts.minRecentSamples),
    minResponseConfidence: number(opts.minResponseConfidence),
    driftThresholds: thresholdFlags(opts.threshold, "threshold"), levelThresholds: thresholdFlags(opts.level, "level") };
}

// Commander's option chain is not exported by the SDK types; this only adds the shared drift flags.
type OptionChain = { option(flags: string, description: string, ...rest: unknown[]): OptionChain };
function withDriftOptions<T extends OptionChain>(command: T): T {
  return command
    .option("--rubric <rubric>", "Only Inside Out grades from this presence rubric (default: all)")
    .option("--cohort <cohort>", "Only this Response Audit cohort (default: latest assessment per episode)")
    .option("--recent-weeks <n>", "Recent window in weeks ending now (default 3)")
    .option("--anchor-weeks <n>", "Earliest stable weeks forming the anchored baseline (default 4)")
    .option("--min-weekly-samples <n>", "Samples a week needs to count as stable (default 1)")
    .option("--min-anchor-samples <n>", "Samples the anchor needs (default 5)")
    .option("--min-recent-samples <n>", "Samples the recent window needs (default 3)")
    .option("--min-response-confidence <p>", "Minimum audit confidence for dissatisfaction scores, 0–1 (default 0.8)")
    .option("--threshold <metric=value>", "Drift threshold per metric; repeatable; 'off' disables", collect, [])
    .option("--level <metric=value>", "Sustained absolute level per metric; repeatable; 'off' disables", collect, []) as T;
}
import { agentStateDir, agentTranscriptDatabase } from "./agent-paths.js";
import { afterStartupJitter } from "./startup-jitter.js";
import { setPeriodicTimer, type LongTimeout } from "./long-timer.js";

export function registerInsideOut(api: OpenClawPluginApi, config: InsideOutPluginConfig) {
  const paths = (cfg: OpenClawConfig, agentId: string) => {
    if (!listAgentIds(cfg).includes(agentId)) throw new Error("Unknown Inside Out agent");
    const agentDir = resolveAgentDir(cfg, agentId);
    return { agentId, databasePath: agentTranscriptDatabase(cfg, agentId), sessionsDir: join(dirname(agentDir), "sessions"),
      reasoningModule: "openclaw/plugin-sdk/text-chunking",
      storePath: join(agentStateDir(agentId), MEMORY_DATABASE) };
  };
  api.registerCli(({ program, config: cfg }) => {
    const root = program.command("memory-emotions").description("Inside Out: review human replies and analyze emotion probabilities");
    root.command("link-people").description("Backfill or refresh People identity links without the decision model")
      .option("--agent <id>", "Agent id", "main")
      .option("--repair-identities", "Recover legacy sender/channel metadata for unlinked reviews")
      .action(async (opts: { agent: string; repairIdentities?: boolean }) => {
        const p = paths(cfg, opts.agent);
        const repair = opts.repairIdentities ? await repairInsideOutIdentities({ ...p, syntheticInput: config.syntheticInput }) : undefined;
        console.log(JSON.stringify({ ...repair, ...linkInsideOutPeople(p.storePath) }, null, 2));
        await refreshInsideOutBaselinesAsync(p.storePath, { minInteractions: config.insideOut.baselineMinInteractions, link: false });
        if (repair?.errors.length) process.exitCode = 1;
      });
    root.command("run").option("--agent <id>", "Agent id", "main").option("--retry", "Retry failed judgments immediately")
      .option("--session <id>", "Review only this session")
      .action(async (opts: { agent: string; retry?: boolean; session?: string }) => {
        // Explicit operator pass: run now unless another process holds the live lease.
        const result = await runInsideOut({ ...paths(cfg, opts.agent), config, retry: opts.retry, sessionId: opts.session, manual: true });
        console.log(JSON.stringify(result, null, 2));
        if ("failed" in result && (result.failed || result.errors.length || result.baselineError)) process.exitCode = 1;
      });
    root.command("baseline-refresh").description("Update local weekly baselines and missing comparisons; no inference")
      .option("--agent <id>", "Agent id", "main")
      .option("--recompare", "Append revised comparisons using newly available historical grades; preserve earlier results")
      .action(async (opts: { agent: string; recompare?: boolean }) => {
        console.log(JSON.stringify(await refreshInsideOutBaselinesAsync(paths(cfg, opts.agent).storePath,
          { minInteractions: config.insideOut.baselineMinInteractions, recompare: opts.recompare }), null, 2));
      });
    withDriftOptions(root.command("baselines")
      .description("Read person-linked weekly and cumulative baseline history (--with-drift adds intensity profiles and the drift summary)")
      .option("--agent <id>", "Agent id", "main").option("--person <id>", "Exact PeopleSQL person ID")
      .option("--since <date>", "Inclusive UTC period-end date YYYY-MM-DD")
      .option("--before <date>", "Only weeks starting before this UTC date YYYY-MM-DD (page older history)")
      .option("--limit <n>", "Maximum weekly snapshots (0 = all)", "100").option("--offset <n>", "Skip this many newest snapshots", "0")
      .option("--with-drift", "Print { baselines, intensity, drift } instead of the baseline array; drift flags apply only with it"))
      .action((opts: DriftCliOptions & { agent: string; since?: string; before?: string; limit: string; offset: string; withDrift?: boolean }) => {
        const storePath = paths(cfg, opts.agent).storePath;
        const history = { personId: opts.person, since: opts.since ? dateOption(opts.since, 0) : undefined,
          before: opts.before ? dateOption(opts.before, 0) : undefined, limit: Number(opts.limit), offset: Number(opts.offset) };
        // The default stays the original array so existing scripts never break.
        console.log(JSON.stringify(opts.withDrift
          ? reportInsideOutBaselineOverview(storePath, { ...history, drift: driftOptions(opts) })
          : reportInsideOutBaselines(storePath, history), null, 2));
      });
    withDriftOptions(root.command("drift")
      .description("Flag long-term sentiment drift against each person's anchored early weeks; read-only, no inference")
      .option("--agent <id>", "Agent id", "main").option("--person <id>", "Exact PeopleSQL person ID")
      .option("--flagged-only", "Print only flagged entries"))
      .action((opts: DriftCliOptions & { agent: string; flaggedOnly?: boolean }) => {
        const reports = reportInsideOutDrift(paths(cfg, opts.agent).storePath, driftOptions(opts));
        console.log(JSON.stringify(opts.flaggedOnly ? reports.filter(report => report.flagged) : reports, null, 2));
      });
    root.command("purge").description("Delete one person's emotion baselines and assessment history; no inference")
      .requiredOption("--person <id>", "Exact PeopleSQL person ID").option("--agent <id>", "Agent id", "main")
      .option("--grades", "Also erase this person's raw emotion grades; tombstones keep those replies from being regraded")
      .action((opts: { agent: string; person: string; grades?: boolean }) => {
        console.log(JSON.stringify(purgeInsideOutPerson(paths(cfg, opts.agent).storePath, opts.person, { grades: opts.grades }), null, 2));
      });
    for (const command of ["report", "export"] as const) {
      root.command(command).option("--agent <id>", "Agent id", "main")
        .option("--session <id>", "Filter one session")
        .option("--sender <id>", "Human sender ID").option("--since <date>", "Inclusive UTC date YYYY-MM-DD")
        .option("--person <id>", "Exact PeopleSQL person ID").option("--deviation-history", "Include previous personal comparisons (export)")
        .option("--emotion <name>", "Filter an emotion probability").option("--min <probability>", "Minimum probability", "0")
        .option("--bucket <period>", "day or week (report)", "day")
        .action((opts: { agent: string; session?: string; sender?: string; since?: string; emotion?: string; min: string; bucket: string; person?: string; deviationHistory?: boolean }) => {
          console.log(JSON.stringify(reportInsideOut(paths(cfg, opts.agent).storePath, { ...opts,
            sessionId: opts.session, personId: opts.person, personal: command === "export",
            minInteractions: config.insideOut.baselineMinInteractions,
            since: opts.since ? dateOption(opts.since, 0) : undefined, min: Number(opts.min), summary: command === "report" }), null, 2));
        });
    }
  }, { descriptors: [{ name: "memory-emotions", description: "Inside Out emotion reviews and reports", hasSubcommands: true }] });
  if (api.registrationMode === "cli-metadata" || !config.insideOut.enabled) return;
  let timer: LongTimeout | undefined, baselineTimer: NodeJS.Timeout | undefined, running: Promise<void> | undefined;
  let refreshing: Promise<void> | undefined;
  let lifetime = new AbortController();
  // One lease owner per registration: hot-replaced instances contend through the shared work row.
  const owner = `inside-out:${process.pid}:${randomUUID()}`;
  let cancelStart = () => {};
  const clearTimers = () => {
    cancelStart();
    if (timer) { timer.clear(); timer = undefined; }
    if (baselineTimer) { clearInterval(baselineTimer); baselineTimer = undefined; }
  };
  const staleStreak = new Map<string, number>();
  const tick = () => {
    if (running || lifetime.signal.aborted) return;
    const { signal } = lifetime;
    running = (async () => {
      for (const agentId of listAgentIds(api.config)) {
        if (signal.aborted) break;
        try {
          // Scheduled passes respect the persisted due time, so restarts inside the interval do not re-run.
          const result = await runInsideOut({ ...paths(api.config, agentId), config, signal, owner });
          if ("sourceUnavailable" in result) {
            const { cold, stale, oversized, unreadable } = result.sourceUnavailable;
            const repeatedStale = stale > 0 ? (staleStreak.get(agentId) ?? 0) + 1 : 0;
            if (repeatedStale) staleStreak.set(agentId, repeatedStale); else staleStreak.delete(agentId);
            const counts = { failedReviews: result.failed, unreadableSources: unreadable, oversizedSources: oversized, staleSources: stale, coldSources: cold };
            if (result.failed || unreadable || oversized || repeatedStale >= 2) emitFleetEvent(api, "inside_out_degraded", counts);
            else if (cold || stale) emitFleetEvent(api, "inside_out_deferred", counts);
          }
          if ("baselineError" in result && result.baselineError) emitFleetEvent(api, "inside_out_baseline_failed", {});
        } catch (error) { if (!signal.aborted) emitFleetEvent(api, "inside_out_pass_failed", { error }); }
      }
    })().finally(() => { running = undefined; });
  };
  const refresh = () => {
    if (refreshing || lifetime.signal.aborted) return;
    const { signal } = lifetime;
    refreshing = (async () => {
      for (const agentId of listAgentIds(api.config)) {
        if (signal.aborted) break;
        try { await refreshInsideOutBaselinesAsync(paths(api.config, agentId).storePath, { minInteractions: config.insideOut.baselineMinInteractions }, signal); }
        catch (error) { if (!signal.aborted) emitFleetEvent(api, "inside_out_baseline_failed", { error }); }
      }
    })().finally(() => { refreshing = undefined; });
  };
  api.on("gateway_start", () => {
    clearTimers();
    if (lifetime.signal.aborted) lifetime = new AbortController();
    // Staggered against the other schedulers so a gateway boot doesn't stampede SQLite.
    cancelStart = afterStartupJitter("insideOut", () => {
      // Local statistics remain available when inference is manual-only or lacks a key.
      baselineTimer = setInterval(refresh, DEFAULTS.insideOut.baselineRefreshMs); baselineTimer.unref(); refresh();
      if (config.decisionModel.enabled && config.insideOut.intervalMinutes) {
        timer = setPeriodicTimer(tick, config.insideOut.intervalMinutes * 60_000, { unref: true }); tick();
      }
    });
  });
  // Abort active passes and baseline workers, and release leases in the same synchronous step (graceful stop
  // adds no strikes; the bumped attempt fences out any late write). A held lock costs at most 200ms: the
  // release is skipped and the lease expires instead of stalling shutdown.
  api.on("gateway_stop", async () => {
    clearTimers();
    lifetime.abort();
    interruptInsideOut(owner);
    await Promise.all([running, refreshing]);
  });
}
