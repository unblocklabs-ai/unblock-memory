import { randomUUID } from "node:crypto";
import { basename, dirname, join, relative, isAbsolute, resolve, sep } from "node:path";
import { existsSync, readFileSync, statSync, realpathSync } from "node:fs";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { OpenClawConfig, OpenClawPluginApi, OpenClawPluginServiceContext } from "openclaw/plugin-sdk/plugin-entry";
import { listAgentIds, jsonResult } from "openclaw/plugin-sdk/agent-runtime";
import { resolveAgentWorkspaceDir, resolveStateDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { agentStateDir, agentTranscriptDatabase } from "./agent-paths.js";
import { resolveConfig, type UnblockMemoryConfig } from "./config.js";
import { PeopleStores, peopleStoreOptions, recordDossierVerificationInTransaction } from "./people-store.js";
import { inventoryPeople, dossierAssertions, privateJson, publishPeopleManifest, type ReviewKind, type ReviewManifest } from "./people-learning-inventory.js";
import { PeopleLearningStore, LEARNING_RECEIPT_SCHEMA, type LearningReceipt } from "./people-learning-store.js";
import { learningForAgent } from "./people-learning-config.js";
import { resolveTimezone } from "./session-projector.js";
import { reconcilePeopleLearning, learningSession, LEARNING_TOOLS, type LearningJob } from "./people-learning-cron.js";
import { MEMORY_DATABASE, hasMemoryTable } from "./memory-database.js";
import { resolveSources } from "./sources.js";
import { auditResponses, responseCohort } from "./response-audit.js";
import { responseLookbackStart } from "./response-config.js";
import { ResponseAuditStore } from "./response-store.js";
import { getContext } from "./tool-context.js";
import { record } from "./guards.js";
import { jsonHash } from "./json-hash.js";
import { reviewWindow, shiftDate } from "./people-learning-time.js";
import { DEFAULTS } from "./defaults.js";

const LEARNING_PARAMETERS = Type.Union([
  Type.Object({ action: Type.Literal("inventory"), kind: Type.Enum(["nightly", "weekly"]) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("inspect"), runId: Type.String() }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("signals"), runId: Type.String() }, { additionalProperties: false }),
  Type.Object({
    action: Type.Literal("checkpoint"),
    runId: Type.String(),
    manifestRevision: Type.String({ pattern: "\\S" }),
    receipt: LEARNING_RECEIPT_SCHEMA,
  }, { additionalProperties: false }),
]);

type SignalsParams = Extract<Static<typeof LEARNING_PARAMETERS>, { action: "signals" }>;
type InspectParams = Extract<Static<typeof LEARNING_PARAMETERS>, { action: "inspect" }>;
type CheckpointParams = Extract<Static<typeof LEARNING_PARAMETERS>, { action: "checkpoint" }>;

type ReviewPaths = ReturnType<typeof reviewPaths>;
type PeopleLearningLimits = Pick<Parameters<typeof inventoryPeople>[0], "maxSessionEvents" | "maxSessionBytes"> & {
  legacyBacklogMaxBytes?: number;
  cachedResponseLookbackDays?: number;
};

function withLearningStore<T>(storePath: string, agentId: string, fn: (ledger: PeopleLearningStore) => T): T {
  const ledger = new PeopleLearningStore(storePath, agentId);
  try { return fn(ledger); }
  finally { ledger.close(); }
}

function resolvePluginConfig(cfg: OpenClawConfig, fallback: unknown): UnblockMemoryConfig {
  const entry = cfg.plugins?.entries?.["unblock-memory"];
  return resolveConfig(entry ? entry.config : fallback);
}

function isLearningEnabled(config: UnblockMemoryConfig, agentId: string, kind?: ReviewKind): boolean {
  if (!config.people.enabled || !config.people.whisperer.enabled) return false;
  const agent = learningForAgent(config.people.learning, agentId);
  return agent.enabled && (kind === undefined || agent[kind]);
}

function isLearningAuthorized(cfg: OpenClawConfig, config: UnblockMemoryConfig, job: LearningJob): boolean {
  return listAgentIds(cfg).includes(job.agentId) && isLearningEnabled(config, job.agentId, job.kind);
}

/** Whether automatic external analysis is approved for People Learning receipts (else receipts record `not_approved`). */
export function isPeopleLearningAnalysisApproved(config: UnblockMemoryConfig): boolean {
  return isAnalysisApproved(config);
}

function isAnalysisApproved(config: UnblockMemoryConfig): boolean {
  return config.responseAudit.enabled && config.decisionModel.enabled && config.responseAudit.intervalMinutes > 0;
}

function auditCohort(config: UnblockMemoryConfig) {
  return responseCohort(config.responseAudit, config.decisionModel.model, config.decisionModel.endpoint);
}

/** Real path of `path`, resolving a not-yet-created tail against its nearest existing ancestor. */
function canonicalPath(path: string): string {
  const tail: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try { return join(realpathSync(current), ...tail); }
    catch { if (dirname(current) === current) return resolve(path); tail.unshift(basename(current)); }
  }
}

function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function reviewPaths(cfg: OpenClawConfig, config: UnblockMemoryConfig, agentId: string, stateRoot: string) {
  if (!listAgentIds(cfg).includes(agentId)) throw new Error("Unknown people-learning agent");
  const state = agentStateDir(agentId, stateRoot), root = join(state, "people-learning");
  const workspace = resolveAgentWorkspaceDir(cfg, agentId);
  const sources = resolveSources(workspace, config.corpora.filter(c => c.kind !== "sessions"));
  // Even unusual absolute (or symlinked) corpora must not ingest private review exports, in either nesting direction.
  const privateRoot = canonicalPath(root);
  for (const source of sources) {
    const corpusRoot = canonicalPath(source.root);
    if (within(corpusRoot, privateRoot) || within(privateRoot, corpusRoot)) {
      throw new Error("People review state overlaps a configured corpus root");
    }
  }
  return {
    state, root, storePath: join(state, MEMORY_DATABASE),
    databasePath: agentTranscriptDatabase(cfg, agentId), workspace, sources,
  };
}

function importLegacyBacklog(
  cfg: OpenClawConfig,
  stores: PeopleStores,
  ledger: PeopleLearningStore,
  agentId: string,
  paths: ReviewPaths,
  manifest: ReviewManifest,
  maxBytes = 1024 * 1024,
) {
  // Carry the original extension's queue forward without modifying its receipts
  // or pretending its free-form entries have already been resolved.
  const legacyPath = join(paths.workspace, "logs", "people-reflection", "backlog.json");
  if (!existsSync(legacyPath)) return;
  let legacy: unknown;
  try {
    if (maxBytes > 0 && statSync(legacyPath).size > maxBytes) throw new Error("Legacy backlog over read budget");
    legacy = JSON.parse(readFileSync(legacyPath, "utf8")) as unknown;
  } catch {
    legacy = { source: legacyPath, unresolved: "Legacy backlog unreadable; inspect original locally" };
  }
  const canonical = (path: string) => existsSync(path) ? realpathSync(path) : path;
  const canonicalWorkspace = canonical(paths.workspace);
  const workspaceOwners = listAgentIds(cfg).filter(id => canonical(resolveAgentWorkspaceDir(cfg, id)) === canonicalWorkspace);
  const declaredOwner = record(legacy)?.agentId;
  const owner = declaredOwner === undefined ? (workspaceOwners.length === 1 ? workspaceOwners[0] : undefined)
    : typeof declaredOwner === "string" && workspaceOwners.includes(declaredOwner) ? declaredOwner : undefined;
  if (!owner) {
    manifest.sourceGaps.push({
      id: jsonHash(["legacy-owner", legacyPath]),
      reason: "Legacy backlog in a shared workspace has no exact agentId; establish ownership before import",
    });
    return;
  }
  if (owner !== agentId) return;
  const hash = jsonHash(legacy), legacyId = `legacy:${hash}`;
  const legacyFile = privateJson(paths.root, `${hash}.legacy.json`, legacy);
  const previous = ledger.get(legacyId);
  // An import has its own first-seen metadata. An unchanged source must not
  // inherit a different day's window or switch kind on the next review.
  if (!previous) {
    ledger.begin({
      ...manifest, id: legacyId, roster: [], assertions: [], sessions: [], fullValidation: true,
      sourceGaps: [{ id: hash, reason: `Imported legacy review backlog; resume every unfinished entry before resolving: ${legacyFile}` }],
    });
  }
  if (previous?.status !== "complete" && record(legacy)?.bootstrapRequired === true) {
    const people = stores.get(agentId);
    manifest.fullValidation = true;
    manifest.assertions = manifest.roster.flatMap(person => {
      const dossier = people.getDossier(person.personId)?.dossier;
      return dossier ? dossierAssertions(person.personId, dossier) : [];
    });
  }
}

function beginReview(
  cfg: OpenClawConfig,
  config: UnblockMemoryConfig,
  stores: PeopleStores,
  agentId: string,
  kind: ReviewKind,
  stateRoot: string,
  { day, resumeTimezone, limits }: { day?: string; resumeTimezone?: string; limits?: PeopleLearningLimits } = {},
) {
  const paths = reviewPaths(cfg, config, agentId, stateRoot);
  const settings = learningForAgent(config.people.learning, agentId);
  return withLearningStore(paths.storePath, agentId, ledger => {
    const requestedTimezone = resumeTimezone ?? settings.timezone ?? resolveTimezone(cfg.agents?.defaults?.userTimezone);
    const priorWindow = ledger.get(`${kind}:${reviewWindow(Date.now(), requestedTimezone, kind, day).localDay}`)?.manifest.window;
    const manifest = inventoryPeople({
      agentId, kind, people: stores.get(agentId), databasePath: paths.databasePath,
      timezone: priorWindow?.timezone ?? requestedTimezone, day: priorWindow?.localDay ?? day,
      exportRoot: join(paths.root, "exports"),
      maxSessionEvents: limits?.maxSessionEvents, maxSessionBytes: limits?.maxSessionBytes,
    });
    importLegacyBacklog(cfg, stores, ledger, agentId, paths, manifest, limits?.legacyBacklogMaxBytes);
    ledger.planMissedWindows(manifest);
    let manifestFile = "";
    const run = ledger.begin(manifest, published => {
      manifestFile = publishPeopleManifest(paths.root, published);
    });
    return { ...run, manifestFile, backlog: ledger.backlog() };
  });
}

function saveErrors(receipt: LearningReceipt, manifest: ReviewManifest, stores: PeopleStores, agentId: string) {
  const people = stores.get(agentId), errors: string[] = [];
  const manifestCreatedAt = Date.parse(manifest.createdAt);
  const changesByPerson = new Map<string, Set<string>>();
  for (const change of receipt.changes) {
    const saved = people.getDossierChange(change.personId, change.changeId);
    if (!saved || Date.parse(saved.changedAt) < manifestCreatedAt) errors.push(`Unconfirmed save: ${change.changeId}`);
    let ids = changesByPerson.get(change.personId);
    if (!ids) { ids = new Set(); changesByPerson.set(change.personId, ids); }
    ids.add(change.changeId);
  }
  const reviewsById = new Map(receipt.assertionReviews.map(r => [r.assertionId, r]));
  const manifestAssertionIds = new Set(manifest.assertions.map(a => a.id));
  const personState = new Map<string, { assertionIds: Set<string>; revision: string | null }>();
  const currentPersonState = (personId: string) => {
    let state = personState.get(personId);
    if (!state) {
      const dossier = people.getDossier(personId)?.dossier;
      const assertionIds = new Set(dossier ? dossierAssertions(personId, dossier).map(a => a.id) : []);
      state = { assertionIds, revision: people.getDossierRevision(personId) };
      personState.set(personId, state);
    }
    return state;
  };
  const hasCurrentChange = (personId: string, revision: string | null) =>
    revision !== null && (changesByPerson.get(personId)?.has(revision) ?? false);

  for (const assertion of manifest.assertions) {
    const review = reviewsById.get(assertion.id);
    if (!review || review.disposition === "unresolved") continue;
    const { assertionIds, revision } = currentPersonState(assertion.personId);
    const retained = assertionIds.has(assertion.id);
    if (review.disposition === "revalidated" && !retained) errors.push(`Revalidated statement no longer present: ${assertion.id}`);
    if (review.disposition !== "revalidated" && retained) errors.push(`Correction/retirement not saved: ${assertion.id}`);
    // The source-verified receipt records this revalidation's actual date.
    // Unchanged claims need not be rewritten or have their original dates renewed.
    if (review.disposition !== "revalidated" && !hasCurrentChange(assertion.personId, revision)) {
      errors.push(`Missing current change receipt: ${assertion.id}`);
    }
  }
  // Concurrent additions must be reviewed, not silently excluded from a weekly/ bootstrap run.
  for (const personId of reviewCohort(manifest)) {
    const { assertionIds, revision } = currentPersonState(personId);
    if (!assertionIds.size) continue;
    let hasNewAssertion = false;
    for (const id of assertionIds) if (!manifestAssertionIds.has(id)) { hasNewAssertion = true; break; }
    if (hasNewAssertion && !hasCurrentChange(personId, revision)) {
      errors.push(`New assertions require current verified save receipts: ${personId}`);
    }
  }
  return errors;
}

function reviewCohort(manifest: ReviewManifest) {
  return new Set([
    ...manifest.assertions.map(a => a.personId),
    ...manifest.roster.filter(p => manifest.kind === "weekly" && p.sessionIds.length > 0).map(p => p.personId),
  ]);
}

function analysisBasis(config: UnblockMemoryConfig, manifest: ReviewManifest) {
  return jsonHash([auditCohort(config), config.responseAudit.lookbackDays, manifest]);
}

async function handleSignalsAction(options: {
  params: SignalsParams;
  agentId: string;
  paths: ReviewPaths;
  analysisConfig: UnblockMemoryConfig;
  analysisGeneration: number;
  analysisSequence: number;
  instanceId: string;
  isCurrent: () => boolean;
  cachedResponseLookbackDays?: number;
  signal?: AbortSignal;
}) {
  const { params, agentId, paths, analysisConfig, analysisGeneration, analysisSequence, instanceId, isCurrent, signal } = options;
  if (!isAnalysisApproved(analysisConfig)) {
    let report: unknown;
    if (analysisConfig.responseAudit.enabled && hasMemoryTable(paths.storePath, "response_results")) {
      const store = new ResponseAuditStore(paths.storePath);
      try { report = store.report(auditCohort(analysisConfig), responseLookbackStart(options.cachedResponseLookbackDays ?? 8, Date.now())); }
      finally { store.close(); }
    }
    return jsonResult({ status: "not_approved", report, reason: "Automatic external analysis is not enabled; cached leads only" });
  }
  const startedAt = Date.now();
  const { since, until, basis, expectedManifestRevision } = withLearningStore(paths.storePath, agentId, ledger => {
    const target = ledger.get(params.runId);
    if (!target || target.manifest.inventoryPending) throw new Error("Inventory this run before analysis");
    return {
      since: target.manifest.window.since,
      until: target.manifest.window.until,
      basis: analysisBasis(analysisConfig, target.manifest),
      expectedManifestRevision: target.manifestRevision,
    };
  });
  const audit = await auditResponses({
    config: analysisConfig, agentId, ...paths,
    indexPath: join(paths.state, "index.sqlite"), peoplePath: paths.storePath,
    sources: paths.sources.filter(s => analysisConfig.responseAudit.memoryCorpora.includes(s.corpus)), signal,
  });
  const pending = "coverage" in audit ? audit.coverage : undefined;
  let unresolved = 0;
  let report: unknown;
  if (hasMemoryTable(paths.storePath, "response_results")) {
    const store = new ResponseAuditStore(paths.storePath);
    try {
      const cohort = auditCohort(analysisConfig);
      unresolved = store.unresolvedWork(cohort, since, until);
      report = store.report(cohort, since, undefined, { until, bucket: "day" });
    } finally { store.close(); }
  } else unresolved++;
  const analysisStatus = !unresolved && since >= responseLookbackStart(analysisConfig.responseAudit.lookbackDays, Date.now()) &&
    audit.status === "ok" && pending && !pending.failed && !pending.deferredByLimit &&
    !pending.sessionsOverBudget && !pending.reconciliationDeferred && !pending.sessionLimitReached && !pending.oversized && !pending.stale
    ? "complete" : "unresolved";
  if (!isCurrent()) {
    return jsonResult({
      status: "unresolved",
      stale: true,
      staleReason: "superseded",
      audit,
      report,
      note: "Analysis configuration or service generation changed while in flight; newer analysis state preserved",
    });
  }
  const recorded = withLearningStore(paths.storePath, agentId, ledger =>
    ledger.recordAnalysis(params.runId, analysisStatus, audit, basis, {
      expectedManifestRevision,
      startedAt,
      generation: analysisGeneration,
      sequence: analysisSequence,
      instanceId,
    }));
  if (!recorded.recorded) {
    return jsonResult({
      status: "unresolved",
      stale: true,
      staleReason: recorded.reason,
      audit,
      report,
      note: "Older or stale in-flight analysis was fenced; newer analysis state preserved",
    });
  }
  return jsonResult({
    status: analysisStatus, audit, report,
    note: "Signals cover only existing approvals and bounded audit work; preserve unassessed/failed analysis as unresolved",
  });
}

function handleInspectAction(options: {
  params: InspectParams;
  cfg: OpenClawConfig;
  config: UnblockMemoryConfig;
  stores: PeopleStores;
  agentId: string;
  stateRoot: string;
  paths: ReviewPaths;
  limits?: PeopleLearningLimits;
}) {
  const { params, cfg, config, stores, agentId, stateRoot, paths } = options;
  return withLearningStore(paths.storePath, agentId, ledger => {
    const prior = ledger.get(params.runId);
    if (prior && prior.status !== "complete" && !params.runId.startsWith("legacy:")) {
      beginReview(cfg, config, stores, agentId, prior.manifest.kind, stateRoot, {
        day: prior.manifest.window.localDay, resumeTimezone: prior.manifest.window.timezone, limits: options.limits,
      });
    }
    const run = ledger.get(params.runId);
    return jsonResult({ run, manifestRevision: run?.manifestRevision, backlog: ledger.backlog() });
  });
}

function handleCheckpointAction(options: {
  params: CheckpointParams;
  config: UnblockMemoryConfig;
  stores: PeopleStores;
  agentId: string;
  paths: ReviewPaths;
}) {
  const { params, config, stores, agentId, paths } = options;
  const people = stores.get(agentId);
  return withLearningStore(paths.storePath, agentId, ledger => {
    let verificationTargets: { personId: string; revision: string | null }[] = [];
    // Validate revision, expand newly acquired dossier assertions (without ever calling
    // ledger.begin() or mutating sessions/roster/sourceGaps), and merge the receipt inside
    // one immediateTransaction; then commit dossier verifications + completion atomically.
    const coverage = ledger.checkpoint(
      params.runId,
      params.receipt,
      Date.now(),
      (receipt, manifest) => {
        verificationTargets = manifest.fullValidation
          ? [...new Set(manifest.assertions.map(a => a.personId))]
              .filter(personId => people.getDossier(personId))
              .map(personId => ({ personId, revision: people.getDossierRevision(personId) }))
          : [];
        const errors = saveErrors(receipt, manifest, stores, agentId);
        const approved = isAnalysisApproved(config);
        const analysis = ledger.analysis(params.runId);
        if (approved && receipt.analysis.status !== "unresolved" &&
            (receipt.analysis.status !== "complete" || analysis?.status !== "complete" || analysis.basis !== analysisBasis(config, manifest))) {
          errors.push("Approved analysis has not completed for this cohort and inventory; preserve unresolved analysis backlog");
        }
        if (!approved && receipt.analysis.status !== "not_approved") {
          errors.push("External analysis is not approved; do not invent analysis results");
        }
        return errors;
      },
      (receiptId, db, manifest) => {
        if (!manifest.fullValidation) return;
        for (const { personId, revision } of verificationTargets) {
          recordDossierVerificationInTransaction(db, personId, revision, `Complete source validation receipt ${receiptId}`);
        }
      },
      params.manifestRevision,
      {
        collectAssertions: manifest => [...reviewCohort(manifest)].flatMap(personId => {
          const dossier = people.getDossier(personId)?.dossier;
          return dossier ? dossierAssertions(personId, dossier) : [];
        }),
        beforeManifestCommit: published => { publishPeopleManifest(paths.root, published); },
        shouldFinalize: manifest => manifest.fullValidation,
      },
    );
    return jsonResult(coverage);
  });
}

export type PeopleManifestEnsureResult = {
  kind: ReviewKind;
  runId?: string;
  manifestRevision?: string;
  status: "fresh" | "created" | "disabled" | "error";
  error?: string;
};

/** A nightly manifest is fresh for the latest completed local day; a weekly one for any of the last 7 completed days. */
function freshRun(ledger: PeopleLearningStore, kind: ReviewKind, timezone: string, now: number) {
  const latest = reviewWindow(now, timezone, kind).localDay;
  const days = kind === "nightly" ? 1 : 7;
  for (let offset = 0; offset < days; offset++) {
    const run = ledger.get(`${kind}:${shiftDate(latest, -offset)}`);
    if (run && !run.manifest.inventoryPending) return run;
  }
  return undefined;
}

/**
 * Self-sufficient Steward publishing: create the immutable nightly/weekly People Learning manifest for the current
 * review window through the same `inventoryPeople` pipeline the cron's `inventory` action uses, but only when no fresh
 * manifest exists. Honors `people.learning` opt-outs exactly like the cron. Never touches cron jobs.
 */
export function ensurePeopleLearningManifests(options: {
  cfg: OpenClawConfig;
  config: UnblockMemoryConfig;
  agentId: string;
  stateRoot?: string;
  stores?: PeopleStores;
  kinds?: readonly ReviewKind[];
  limits?: PeopleLearningLimits;
}): PeopleManifestEnsureResult[] {
  const { cfg, config, agentId } = options;
  const stateRoot = options.stateRoot ?? resolveStateDir();
  const kinds = options.kinds ?? ["nightly", "weekly"];
  const results: PeopleManifestEnsureResult[] = [];
  if (!listAgentIds(cfg).includes(agentId)) {
    return kinds.map(kind => ({ kind, status: "error" as const, error: "Unknown people-learning agent" }));
  }
  const stores = options.stores ?? new PeopleStores({ stateRoot, ...peopleStoreOptions(config.people) });
  try {
    const settings = learningForAgent(config.people.learning, agentId);
    const timezone = settings.timezone ?? resolveTimezone(cfg.agents?.defaults?.userTimezone);
    for (const kind of kinds) {
      if (!isLearningEnabled(config, agentId, kind)) { results.push({ kind, status: "disabled" }); continue; }
      try {
        const paths = reviewPaths(cfg, config, agentId, stateRoot);
        const fresh = withLearningStore(paths.storePath, agentId, ledger => freshRun(ledger, kind, timezone, Date.now()));
        if (fresh) {
          results.push({ kind, runId: fresh.manifest.id, manifestRevision: fresh.manifestRevision, status: "fresh" });
          continue;
        }
        const created = beginReview(cfg, config, stores, agentId, kind, stateRoot, { limits: options.limits });
        results.push({ kind, runId: created.manifest.id, manifestRevision: created.manifestRevision, status: "created" });
      } catch (error) {
        results.push({ kind, status: "error", error: String(error) });
      }
    }
  } finally {
    if (!options.stores) stores.closeAll();
  }
  return results;
}

function isStartupPrepError(error: unknown): boolean {
  return /not completed startup inspection and preparation/i.test(String(error));
}

export type RegisterPeopleLearningOptions = {
  /**
   * When Steward publishes People Learning directly (`steward.peopleShadow.mode: "publish"`), the legacy
   * `unblock-memory:people-learning:*` crons are disabled (history preserved) and never created. Evaluated against the
   * live plugin config on every reconcile so a reload that switches back to `"shadow"` re-enables them.
   */
  stewardOwnsPublishing?: boolean | ((config: UnblockMemoryConfig) => boolean);
  limits?: PeopleLearningLimits;
};

export function registerPeopleLearning(api: OpenClawPluginApi, initial: UnblockMemoryConfig, stores: PeopleStores,
  options: RegisterPeopleLearningOptions = {}) {
  const stewardOwnsPublishing = (current: UnblockMemoryConfig) => typeof options.stewardOwnsPublishing === "function"
    ? options.stewardOwnsPublishing(current) === true : options.stewardOwnsPublishing === true;
  let cfg = api.config, config = initial, stateRoot = resolveStateDir(), live = false;
  // Separate durable cron declaration recognition from current authorization:
  // recognizedJobs persists across transient reconcile/reload failures so private-session
  // hooks keep enforcing tool restrictions, while authorization is checked against live cfg/config.
  let recognizedJobs: LearningJob[] = [];
  let reconciliation: Promise<void> | undefined, followUp: Promise<void> | undefined;
  let rerun = false, startupRetries = 0;
  let getCron: OpenClawPluginServiceContext["getCron"];
  let generation = 0;
  let analysisSeq = 0;
  const instanceId = randomUUID();
  let scheduler: OpenClawPluginServiceContext["scheduler"];
  let retryTask: { cancel?(): void } | undefined;

  const mergeRecognized = (discovered: readonly LearningJob[], replace = false) => {
    const next = new Map<string, LearningJob>(replace ? [] : recognizedJobs.map(j => [`${j.agentId}:${j.id}`, j]));
    for (const job of discovered) next.set(`${job.agentId}:${job.id}`, job);
    recognizedJobs = [...next.values()];
  };
  const clearRetry = () => { retryTask?.cancel?.(); retryTask = undefined; };
  const scheduleRetry = (delayMs: number) => {
    clearRetry();
    if (!live || !scheduler || scheduler.signal?.aborted) return;
    try {
      retryTask = scheduler.schedule({ id: "people-learning-reconcile", delayMs, run: reconcile }) as { cancel?(): void } | undefined;
    } catch {
      // Host scheduler can close concurrently during gateway shutdown or reload.
    }
  };
  const reconcile = (): Promise<void> => {
    if (!live) return Promise.resolve();
    if (reconciliation) {
      rerun = true;
      if (!followUp) {
        const next = () => {
          followUp = undefined;
          if (!live || !rerun) return;
          rerun = false;
          return reconcile();
        };
        followUp = reconciliation.then(next, next);
      }
      return followUp;
    }
    rerun = false;
    const version = generation;
    const learning = config.people.enabled && config.people.whisperer.enabled ? config.people.learning
      : {
          ...config.people.learning,
          enabled: false,
          agents: Object.fromEntries(
            Object.entries(config.people.learning.agents ?? {}).map(([id, agent]) => [id, { ...agent, enabled: false }]),
          ),
        };
    const stewardManaged = stewardOwnsPublishing(config);
    reconciliation = Promise.resolve()
      .then(async () => {
        const cron = getCron?.();
        if (!cron) {
          if (live && version === generation) {
            rerun = false;
            api.logger.warn("unblock-memory people learning incomplete: this host does not expose service getCron; upgrade the host");
            scheduleRetry(DEFAULTS.people.learningReconcileRetryMs);
          }
          return;
        }
        await reconcilePeopleLearning(
          cron,
          cfg,
          learning,
          () => live && version === generation,
          (discovered, replace) => {
            if (live && version === generation) mergeRecognized(discovered, replace);
          },
          { stewardOwnsPublishing: stewardManaged },
        );
        if (live && version === generation) {
          startupRetries = 0;
          clearRetry();
        }
      })
      .catch(error => {
        if (!live || version !== generation) return;
        rerun = false;
        if (isStartupPrepError(error) && scheduler && !scheduler.signal?.aborted &&
            startupRetries < DEFAULTS.people.learningStartupRetryLimit) {
          startupRetries++;
          if (startupRetries === 1) {
            api.logger.info?.("unblock-memory people learning scheduling deferred until agent startup preparation completes");
          }
          scheduleRetry(DEFAULTS.people.learningStartupRetryMs);
          return;
        }
        api.logger.warn(`unblock-memory people learning scheduling incomplete: ${String(error)}`);
        scheduleRetry(DEFAULTS.people.learningReconcileRetryMs);
      })
      .finally(() => { reconciliation = undefined; });
    return reconciliation;
  };
  api.registerService({
    id: "unblock-memory-people-learning",
    reload: { configPrefixes: ["plugins.entries.unblock-memory", "agents"] },
    start(context) {
      cfg = context.config; stateRoot = context.stateDir;
      config = resolvePluginConfig(cfg, api.pluginConfig);
      clearRetry();
      live = true; generation++; startupRetries = 0; rerun = false;
      getCron = context.getCron?.bind(context);
      scheduler = context.scheduler;
      void reconcile();
    },
    async stop() {
      live = false;
      generation++;
      rerun = false;
      startupRetries = 0;
      clearRetry();
      await reconciliation?.catch(() => {});
      await followUp?.catch(() => {});
      // Do NOT clear recognizedJobs here: on service reload (stop -> start),
      // a transient reconcile failure in start() would otherwise leave
      // before_tool_call failing open. recognizedJobs is only replaced on an
      // authoritative full snapshot from reconcilePeopleLearning.
    },
  });
  api.on("gateway_start", () => reconcile());
  api.on("cron_reconciled", (_event, context) => {
    if (context.config) {
      const nextConfig = resolvePluginConfig(context.config, api.pluginConfig);
      generation++;
      cfg = context.config;
      config = nextConfig;
    }
    return reconcile();
  });
  // Defense in depth: cron delivery is none AND these review sessions cannot send,
  // spawn another agent, exec, change configuration, or reactivate a person.
  api.on("before_tool_call", (event, context) => {
    const job = learningSession(context.sessionKey, recognizedJobs);
    if (!job) return;
    if (!isLearningAuthorized(cfg, config, job)) {
      return { block: true, blockReason: "People learning is disabled for this agent" };
    }
    if (!LEARNING_TOOLS.includes(event.toolName) || (event.toolName === "memory_people_update" &&
        !["replace_dossier", "delete_dossier"].includes(String(record(event.params)?.action)))) {
      return { block: true, blockReason: "Private People Whisperer maintenance permits source reads and dossier curation only" };
    }
    if (event.toolName === "memory_people_update") {
      try {
        const person = stores.get(job.agentId).getPerson(String(record(event.params)?.personId));
        if (!person || person.status !== "active" || !person.injectionEnabled) {
          return { block: true, blockReason: "Inactive/paused people are review-only" };
        }
      } catch {
        return { block: true, blockReason: "People source unavailable; preserve unresolved work" };
      }
    }
  });
  api.registerTool(ctx => {
    const active = getContext(ctx), job = learningSession(ctx.sessionKey, recognizedJobs);
    if (!active || !job || active.agentId !== job.agentId || !isLearningAuthorized(cfg, config, job)) return null;
    return {
      name: "memory_people_learning",
      label: "Private People Learning",
      parameters: LEARNING_PARAMETERS,
      description: "Inventory full local exchanges and assertion coverage, inspect resumable private backlog, get approved analysis leads, and checkpoint verified review receipts. Scheduled People Whisperer sessions only.",
      async execute(_id: string, input: unknown, signal?: AbortSignal) {
        const params = Value.Parse(LEARNING_PARAMETERS, input);
        if (!live) return jsonResult({ status: "unavailable" });
        if (!isLearningAuthorized(cfg, config, job)) return jsonResult({ status: "disabled" });
        // The job authorizes the session; the review kind it touches must be enabled too (a nightly job can't drive
        // a disabled weekly review by requesting it, or by naming a stored weekly run id).
        if (params.action === "inventory") {
          if (!isLearningEnabled(config, active.agentId, params.kind)) return jsonResult({ status: "disabled" });
          return jsonResult(beginReview(cfg, config, stores, active.agentId, params.kind, stateRoot, { limits: options.limits }));
        }
        const paths = reviewPaths(cfg, config, active.agentId, stateRoot);
        const runKind = withLearningStore(paths.storePath, active.agentId, ledger => ledger.get(params.runId)?.manifest.kind);
        if (runKind && !isLearningEnabled(config, active.agentId, runKind)) return jsonResult({ status: "disabled" });
        if (params.action === "signals") {
          const analysisGeneration = generation;
          return handleSignalsAction({
            params,
            agentId: active.agentId,
            paths,
            analysisConfig: config,
            analysisGeneration,
            analysisSequence: ++analysisSeq,
            instanceId,
            isCurrent: () => live && generation === analysisGeneration,
            cachedResponseLookbackDays: options.limits?.cachedResponseLookbackDays,
            signal,
          });
        }
        if (params.action === "inspect") {
          return handleInspectAction({ params, cfg, config, stores, agentId: active.agentId, stateRoot, paths, limits: options.limits });
        }
        return handleCheckpointAction({ params, config, stores, agentId: active.agentId, paths });
      },
    };
  }, { names: ["memory_people_learning"] });
}

/** Operator CLI keeps raw review output private; no main-agent default. */
export function registerPeopleLearningCli(api: OpenClawPluginApi, config: UnblockMemoryConfig, limits?: PeopleLearningLimits) {
  api.registerCli(({ program, config: cfg }) => {
    const root = program.command("memory-people-learning").description("Private People Whisperer inventories and durable coverage/backlog");
    root.command("inventory").requiredOption("--agent <id>", "Exact configured agent id")
      .option("--kind <kind>", "nightly or weekly", "nightly").option("--date <date>", "Completed local day YYYY-MM-DD")
      .action((opts: { agent: string; kind: string; date?: string }) => {
        if (opts.kind !== "nightly" && opts.kind !== "weekly") throw new Error("Invalid review kind");
        const stores = new PeopleStores(peopleStoreOptions(config.people));
        try { console.log(JSON.stringify(beginReview(cfg, config, stores, opts.agent, opts.kind, resolveStateDir(), { day: opts.date, limits }), null, 2)); }
        finally { stores.closeAll(); }
      });
    root.command("status").requiredOption("--agent <id>", "Exact configured agent id")
      .option("--run <id>", "Inspect one review and its latest receipt")
      .action((opts: { agent: string; run?: string }) => {
        const paths = reviewPaths(cfg, config, opts.agent, resolveStateDir());
        withLearningStore(paths.storePath, opts.agent, ledger => {
          console.log(JSON.stringify({ backlog: ledger.backlog(), ...(opts.run ? { run: ledger.get(opts.run) } : {}) }, null, 2));
        });
      });
  }, { descriptors: [{ name: "memory-people-learning", description: "Private people-learning coverage and inventories", hasSubcommands: true }] });
}
