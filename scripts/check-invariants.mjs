#!/usr/bin/env node
/**
 * Zero-dependency architectural invariant checker for `unblock-memory`.
 * Uses the existing `typescript` compiler API (single `ts.Program` over `tsconfig.build.json`)
 * to keep single-owner abstractions single and fail closed if an owner symbol disappears.
 *
 * Rules:
 *   1. closed-union-policy: No raw `===`, `!==`, `==`, `!=`, `switch`, `.includes()`, or `.has()` on
 *      guarded closed unions (`StewardErrorCode`, `DeepThoughtOutcome["status"]`) outside their owners.
 *   2. single-breaker-owner: No `consecutive*Failures` or `consecutiveInvalid*` identifiers outside `src/steward-pass.ts`.
 *   3. single-control-token-owner: No exact control-token literals (derived from `EXACT_CONTROL_TOKENS`
 *      in `src/synthetic-input.ts`) outside `src/synthetic-input.ts`.
 *   4. display-content-owner: No `openclawDisplayContent` (property, literal, or destructuring) or
 *      `.channel === "analysis"` outside the explicit canonical reader allowlists.
 *   5. snapshot-visitor-wrapper: Inside `#withPreviewSnapshot(...)` callbacks in
 *      `src/ooda-transcript-reader.ts`, call `callVisit(visit, ...)` instead of direct `visit(...)`.
 *   6. runtime-cycle: Static ESM imports and re-exports must be acyclic.
 *   7. package-layer: Every module belongs to exactly one package in `PACKAGE_LAYERS`, and a cross-package reference,
 *      runtime or type-only, may only point to a strictly lower layer. New, stale and doubly assigned modules fail.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const DISPLAY_OVERRIDE_OWNERS = new Set([
  "src/whisperer-context.ts",
  "src/session-projector.ts",
  "src/ooda-transcript-reader.ts",
  "src/people-learning-inventory.ts",
]);

const ANALYSIS_CHANNEL_OWNERS = new Set([
  ...DISPLAY_OVERRIDE_OWNERS,
  "src/inside-out-sources.ts",
  "src/query-generator.ts",
  "src/response-episodes.ts",
  "src/my-turn.ts",
]);

const CLOSED_UNION_GUARDS = [
  {
    name: "StewardErrorCode",
    sourceFile: "src/steward-runner.ts",
    typeSymbol: "StewardErrorCode",
    minSubsetSize: 3,
    owners: new Set([
      "src/steward-runner.ts",
      "src/steward-pass.ts",
      "src/steward-people-shadow.ts",
      "src/deep-thought.ts",
    ]),
  },
  {
    name: 'DeepThoughtOutcome["status"]',
    sourceFile: "src/deep-thought.ts",
    typeSymbol: "DeepThoughtOutcome",
    propertyName: "status",
    // Require >= 4 distinct status literals when not alias-matched so unrelated 3-state enums
    // like `"complete" | "failed" | "running"` never false-positive.
    minSubsetSize: 4,
    owners: new Set([
      "src/deep-thought.ts",
      "src/steward-overnight.ts",
    ]),
  },
];

const REQUIRED_OWNER_SYMBOLS = [
  { file: "src/steward-runner.ts", symbol: "STEWARD_ERROR_CODES" },
  { file: "src/steward-pass.ts", symbol: "classifyStewardFailure" },
  { file: "src/steward-pass.ts", symbol: "createStewardBreaker" },
  { file: "src/steward-pass.ts", symbol: "createSystemicInvalidGuard" },
  { file: "src/synthetic-input.ts", symbol: "isExactControlToken" },
  { file: "src/whisperer-context.ts", symbol: "messageText" },
  { file: "src/ooda-transcript-reader.ts", symbol: "callVisit" },
  { file: "src/deep-thought.ts", symbol: "DeepThoughtOutcome" },
];

/**
 * The canonical package graph: one entry per layer, bottom (L0) first, mapping each package to its `src/` modules
 * (`index` is the root `index.ts`). A package may use any strictly lower layer, never its own layer's peers or above.
 * To place a new module, add it to the package that owns its concern; if that creates an inversion, move the shared
 * type or constant down to its owner (or inject it) instead of raising the module.
 */
export const PACKAGE_LAYERS = [
  // L0: pure utilities, bundled defaults and shared data shapes.
  {
    core: [
      "abortable", "agent-paths", "contracts", "date-option", "defaults", "diagnostics", "fleet-events", "guards", "host-env",
      "json-hash", "local-date", "long-timer", "o200k", "openclaw-sdk.d", "response-text", "retrieval-telemetry",
      "retrieval-timing", "running-rank", "session-chat-type", "skill-frontmatter", "sources", "sqlite-busy",
      "sqlite-write-lane", "startup-jitter", "text-span", "tool-context", "tool-result", "transcript-source",
      "worker-threads", "workspace-path-classifier",
    ],
  },
  // L1: storage engines and external clients.
  {
    storage: [
      "expectation-wake-deliveries", "expectations-store", "memory-database", "skill-proposals-store", "skill-session-store",
      "synthetic-input", "work-store",
    ],
    "qmd-engine": ["qmd-legacy-import", "qmd-purge-debt", "qmd-purge-worker", "qmd-sqlite", "vector-read-worker"],
    decisions: ["decision-client", "decision-packs", "judge-context", "query-contract"],
  },
  // L2: transcript readers and session projection.
  {
    transcripts: [
      "agent-transcript", "events-reader", "loggie-projection", "ooda-transcript-reader", "session-noise", "session-projector",
      "session-sync", "session-sync-state", "session-sync-worker", "whisperer-context",
    ],
  },
  // L3: independent domain verticals.
  {
    emotion: [
      "emotion-baselines", "emotional-salience", "inside-out", "inside-out-config", "inside-out-runtime",
      "inside-out-sources", "inside-out-store", "inside-out-transcript-worker",
    ],
    people: [
      "people-background", "people-database", "people-directory", "people-primer", "people-primer-config", "people-store",
      "people-store-pool", "people-todos-consumer", "slack-directory",
    ],
    extraction: [
      "extraction-chunk", "extraction-config", "extraction-index", "extraction-model", "extraction-runtime",
      "extraction-source", "extraction-store", "extraction-transcript-worker", "extraction-worker",
    ],
    "response-audit": [
      "outcome-signals", "response-audit", "response-config", "response-episodes", "response-episodes-worker",
      "response-identity", "response-judge", "response-memory", "response-outcome", "response-reviews", "response-runtime",
      "response-stages", "response-store",
    ],
  },
  // L4: synthesis stores, learning and the Steward pass kernel.
  {
    "memory-fabric": [
      "deep-thought-store", "fallback-search", "fleet-commons", "memory-brightness", "memory-brightness-worker",
      "memory-crystals", "recall-ledger",
    ],
    // Depends on `response-audit` by design: a review's `signals` action runs the Response Audit itself, and its
    // checkpoint is only valid for the exact audit cohort (`responseCohort`) hashed into the run's analysis basis.
    // A callback would only hide that shared identity, so the L4 -> L3 edge stays direct.
    "people-learning": [
      "people-inventory-worker", "people-learning-config", "people-learning-cron", "people-learning-inventory",
      "people-learning-prompt", "people-learning-runtime", "people-learning-store", "people-learning-time",
    ],
    // The pass runner and resolved Steward settings only: no job may be imported from here (see `steward-defaults`).
    "steward-kernel": ["steward-confidence", "steward-config", "steward-defaults", "steward-pass", "steward-runner"],
  },
  // L5: retrieval and curation, plus fleet telemetry snapshots.
  {
    retrieval: [
      "analysis", "cluster-read-worker", "cluster-review", "curation", "decision-ranking", "decision-review",
      "evidence-review", "manager", "markdown-watcher", "memory-candidates", "memory-passage", "memory-query-v2", "memory-search", "qmd-runtime",
      "quality-audit", "quality-triage", "query-generator", "runtime",
    ],
    "fleet-organism": ["fleet-organism"],
  },
  // L6: runtime intelligence.
  {
    whisperers: [
      "expectations-whisperer", "memory-whisperer", "my-turn", "people-hooks", "safety-config", "safety-whisperer",
      "skill-whisperer", "whisperer-admission", "whisperer-prompt",
    ],
    "deep-thought": ["deep-thought"],
  },
  // L7: agent-facing tools, root config assembly and scheduled Steward jobs.
  {
    tools: [
      "curation-tools", "events-tools", "host-wiring", "memory-tools", "people-dossier-review", "people-primer-tool",
      "people-tools", "review-tools",
    ],
    config: ["config"],
    "steward-jobs": [
      "steward-captains-log", "steward-crystals", "steward-expectations", "steward-maintenance", "steward-overnight",
      "steward-people-shadow", "steward-runtime", "steward-skills", "steward-transcript", "steward-transcript-worker",
    ],
  },
  // L8: hosts and entry points.
  {
    "host-openclaw": ["index", "openclaw-events-tools", "openclaw-steward-runtime", "plugin"],
    "host-ooda": [
      "ooda-cli", "ooda-config", "ooda-operator", "ooda-people-inventory", "ooda-plugin", "ooda-reports",
      "ooda-rpc-methods", "ooda-signals-bridge", "ooda-slack-directory", "ooda-tool-schema",
    ],
    "host-hub": ["fleet-organism-hub"],
  },
];

function normalizeRel(rootDir, fileName) {
  return relative(rootDir, fileName).replace(/\\/gu, "/");
}

function positionOf(sourceFile, node) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: line + 1, column: character + 1 };
}

function stringLiteralMembers(type) {
  const members = new Set();
  const collect = current => {
    if (current.isUnion()) {
      for (const part of current.types) collect(part);
      return;
    }
    if (current.isStringLiteral()) {
      members.add(current.value);
    }
  };
  collect(type);
  return members;
}

/**
 * True when `expr`'s TypeScript type is a closed string-literal union (ignoring undefined/null)
 * whose members are a non-empty subset of `guard.members`, matched by alias name or at least
 * `guard.minSubsetSize` distinct members (avoiding false positives on generic 1-3 word enums).
 */
function isGuardedUnionExpression(checker, expr, guard) {
  if (ts.isStringLiteralLike(expr)) return false;
  const rawType = checker.getTypeAtLocation(expr);
  const nonNullable = checker.getNonNullableType(rawType);
  if (nonNullable.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.String | ts.TypeFlags.Never)) {
    return false;
  }
  const parts = nonNullable.isUnion() ? nonNullable.types : [nonNullable];
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (!part.isStringLiteral() || !guard.members.has(part.value)) return false;
  }
  return nonNullable.aliasSymbol?.name === guard.typeSymbol || parts.length >= guard.minSubsetSize;
}

function isGuardedMemberOperand(checker, expr, guard) {
  if (ts.isStringLiteralLike(expr)) return guard.members.has(expr.text);
  const rawType = checker.getTypeAtLocation(expr);
  const nonNullable = checker.getNonNullableType(rawType);
  return nonNullable.isStringLiteral() && guard.members.has(nonNullable.value);
}

function resolveControlTokens(program, rootDir) {
  const sf = program.getSourceFile(resolve(rootDir, "src/synthetic-input.ts"));
  if (!sf) return null;
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== "EXACT_CONTROL_TOKENS" || !decl.initializer) continue;
      let expr = decl.initializer;
      while (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) {
        expr = expr.expression;
      }
      if (!ts.isArrayLiteralExpression(expr)) continue;
      const tokens = new Set();
      for (const el of expr.elements) {
        if (ts.isStringLiteralLike(el)) tokens.add(el.text);
      }
      if (tokens.size > 0) return tokens;
    }
  }
  return null;
}

function resolveGuardMembers(program, checker, rootDir, guard) {
  const abs = resolve(rootDir, guard.sourceFile);
  const sf = program.getSourceFile(abs);
  if (!sf) return null;
  let declaredType;
  const visit = node => {
    if (declaredType) return;
    if ((ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name.text === guard.typeSymbol) {
      declaredType = checker.getTypeAtLocation(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!declaredType) return null;
  if (guard.propertyName) {
    const prop = declaredType.getProperty(guard.propertyName);
    if (!prop) return null;
    declaredType = checker.getTypeOfSymbolAtLocation(prop, sf);
  }
  const members = stringLiteralMembers(declaredType);
  return members.size > 0 ? members : null;
}

function hasTopLevelSymbol(sf, name) {
  for (const stmt of sf.statements) {
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && stmt.name?.text === name) {
      return true;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) {
          return true;
        }
      }
    }
  }
  return false;
}

function isDisplayOverrideBinding(node) {
  if (ts.isBindingElement(node)) {
    if (node.propertyName) {
      return (ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)) &&
        node.propertyName.text === "openclawDisplayContent";
    }
    return ts.isIdentifier(node.name) && node.name.text === "openclawDisplayContent";
  }
  if (ts.isPropertyAssignment(node)) {
    return (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === "openclawDisplayContent";
  }
  if (ts.isShorthandPropertyAssignment(node)) {
    return node.name.text === "openclawDisplayContent";
  }
  return false;
}

function isAnalysisChannelComparison(node) {
  if (!ts.isBinaryExpression(node)) return false;
  const op = node.operatorToken.kind;
  if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return false;
  const check = (propSide, litSide) =>
    ts.isPropertyAccessExpression(propSide) &&
    propSide.name.text === "channel" &&
    ts.isStringLiteralLike(litSide) &&
    litSide.text === "analysis";
  return check(node.left, node.right) || check(node.right, node.left);
}

// Only static ESM declarations participate in module linking. Dynamic imports
// and worker entry points do not create static edges in the parent realm.
function checkRuntimeCycles(files, program, checker, report) {
  const graph = new Map();
  for (const sf of files.keys()) {
    const edges = new Map();
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue;
      if (!stmt.moduleSpecifier || stmt.isTypeOnly || stmt.importClause?.isTypeOnly) continue;
      const target = checker.getSymbolAtLocation(stmt.moduleSpecifier)?.valueDeclaration;
      if (files.has(target)) edges.set(stmt, target);
    }
    graph.set(sf, edges);
  }

  // Only ask tsc for JS on a potential cycle. It also elides unused bindings
  // and imports used solely as types, even without an explicit `type`.
  const verified = new Set();
  function verify(sf) {
    if (verified.has(sf)) return;
    verified.add(sf);
    const emitted = new Set();
    program.emit(sf, () => {}, undefined, false, { after: [() => js => {
      for (const stmt of js.statements) {
        if (stmt.moduleSpecifier) emitted.add(stmt.moduleSpecifier.text);
      }
      return js;
    }] });
    const edges = graph.get(sf);
    for (const stmt of edges.keys()) {
      if (!emitted.has(stmt.moduleSpecifier.text)) edges.delete(stmt);
    }
  }

  // Restart the search after pruning edges so a discarded path cannot
  // hide another cycle through the same files.
  for (let cycle = findCycle(graph); cycle; cycle = findCycle(graph)) {
    if (cycle.some(sf => !verified.has(sf))) {
      cycle.forEach(verify);
      continue;
    }
    const sf = cycle.at(-1);
    const [stmt] = [...graph.get(sf)].find(([, target]) => target === cycle[0]);
    report("runtime-cycle", files.get(sf), sf, stmt, [...cycle, cycle[0]].map(file => files.get(file)).join(" -> "));
    return;
  }
}

function findCycle(graph) {
  const active = new Set();
  const done = new Set();
  function visit(sf) {
    if (done.has(sf)) return;
    if (active.has(sf)) {
      const path = [...active];
      return path.slice(path.indexOf(sf));
    }
    active.add(sf);
    for (const target of graph.get(sf).values()) {
      const cycle = visit(target);
      if (cycle) return cycle;
    }
    active.delete(sf);
    done.add(sf);
  }
  for (const sf of graph.keys()) {
    const cycle = visit(sf);
    if (cycle) return cycle;
  }
}

/** Whether an import/export declaration is erased entirely (`import type`, or only `type` specifiers). */
function isTypeOnlyDeclaration(decl) {
  if (ts.isImportEqualsDeclaration(decl) || ts.isExportDeclaration(decl)) {
    return decl.isTypeOnly || Boolean(decl.exportClause && ts.isNamedExports(decl.exportClause) &&
      decl.exportClause.elements.length && decl.exportClause.elements.every(element => element.isTypeOnly));
  }
  const clause = decl.importClause;
  if (!clause) return false;
  const named = clause.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : [];
  return clause.isTypeOnly || (!clause.name && named.length > 0 && named.every(element => element.isTypeOnly));
}

/** `"type"` or `"runtime"` when `node` is a module specifier; `undefined` for any other string literal. */
function moduleSpecifierKind(node) {
  const { parent } = node;
  if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) {
    return isTypeOnlyDeclaration(parent) ? "type" : "runtime";
  }
  if (ts.isExternalModuleReference(parent)) return isTypeOnlyDeclaration(parent.parent) ? "type" : "runtime";
  if (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)) return "type";
  if (ts.isModuleDeclaration(parent) && parent.name === node) return "type";
  if (ts.isCallExpression(parent) && parent.arguments[0] === node &&
      (parent.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(parent.expression) && parent.expression.text === "require")) {
    return "runtime";
  }
  // Worker entries resolve a source module relative to the importing module.
  if (ts.isNewExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === "URL" &&
      parent.arguments?.[0] === node) {
    const base = parent.arguments[1];
    if (base && ts.isPropertyAccessExpression(base) && base.name.text === "url" &&
        ts.isMetaProperty(base.expression) && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword) return "runtime";
  }
  return undefined;
}

/**
 * Checks every literal reference to another module: static, type-only, `import("...")` types, dynamic imports and worker
 * entries (`new URL("./x-worker.ts", import.meta.url)`). Specifiers computed at runtime are not visible here.
 */
function checkPackageLayers(program, rootDir, layers, report) {
  const packageOf = new Map();
  layers.forEach((packages, layer) => {
    for (const [name, modules] of Object.entries(packages)) {
      for (const module of modules) {
        const file = module === "index" ? "index.ts" : `src/${module}.ts`;
        const owner = packageOf.get(file);
        if (owner) report("package-layer", file, undefined, undefined, `Assigned to both ${owner.name} and ${name} in PACKAGE_LAYERS`);
        packageOf.set(file, { name, layer });
      }
    }
  });

  const packageName = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8")).name;
  const modules = new Map();
  for (const sf of program.getSourceFiles()) {
    const rel = normalizeRel(rootDir, sf.fileName);
    if (rel.startsWith("src/") || rel === "index.ts") modules.set(rel, sf);
  }
  for (const file of packageOf.keys()) {
    if (!modules.has(file)) report("package-layer", file, undefined, undefined, "Listed in PACKAGE_LAYERS but no longer exists; remove the stale entry");
  }

  const stats = { layers: layers.length, packages: layers.flatMap(Object.keys).length, references: 0, inversions: 0 };
  for (const [rel, sf] of modules) {
    const from = packageOf.get(rel);
    if (!from) {
      report("package-layer", rel, sf, undefined, "Not assigned to a package; add it to PACKAGE_LAYERS in scripts/check-invariants.mjs");
    }
    const visit = node => {
      ts.forEachChild(node, visit);
      if (!ts.isStringLiteralLike(node)) return;
      const kind = moduleSpecifierKind(node);
      if (!kind) return;
      if (node.text === packageName || node.text.startsWith(`${packageName}/`)) {
        report("package-layer", rel, sf, node, `Self-import "${node.text}" bypasses the layered graph; import the source module instead`);
        return;
      }
      if (!/^\.\.?\//u.test(node.text)) return;
      const path = posix.join(posix.dirname(rel), node.text);
      const target = [path, path.replace(/js$/u, "ts"), `${path}.ts`].find(file => modules.has(file));
      if (!target) {
        // Root JSON manifests are data. Anything else out there (built `dist/`, scripts, tests) would dodge the graph.
        if (!path.endsWith(".json")) {
          report("package-layer", rel, sf, node, `"${node.text}" resolves outside the layered graph (src/ and index.ts)`);
        }
        return;
      }
      const to = packageOf.get(target);
      if (!from || !to || from.name === to.name) return;
      stats.references += 1;
      if (to.layer < from.layer) return;
      stats.inversions += 1;
      report("package-layer", rel, sf, node,
        `${kind === "type" ? "Type-only" : "Runtime"} reference ${to.layer === from.layer ? "sideways" : "upward"}: ` +
        `${from.name} (L${from.layer}) -> ${to.name} (L${to.layer}) via ${target}; move the shared type or value to its lower-layer owner, or inject it`);
    };
    visit(sf);
  }
  return stats;
}

/**
 * Run all invariant checks against `rootDir` (optionally applying in-memory `overrides`:
 * `Record<relPath, string>` and `packageLayers` for positive-control tests without mutating disk).
 */
export function checkInvariants({ rootDir = DEFAULT_ROOT, overrides = {}, oldProgram, packageLayers = PACKAGE_LAYERS } = {}) {
  const configPath = resolve(rootDir, "tsconfig.build.json");
  const configFile = ts.readConfigFile(configPath, p => readFileSync(p, "utf8"));
  if (configFile.error) {
    throw new Error(`Failed to read tsconfig.build.json: ${ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n")}`);
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, rootDir);
  const absOverrides = new Map(Object.entries(overrides).map(([rel, text]) => [resolve(rootDir, rel), text]));

  const rootNames = [...new Set([...parsed.fileNames, ...absOverrides.keys()])];
  const host = ts.createCompilerHost(parsed.options, true);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  host.fileExists = fileName => absOverrides.has(resolve(fileName)) || origFileExists(fileName);
  host.readFile = fileName => absOverrides.get(resolve(fileName)) ?? origReadFile(fileName);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const overridden = absOverrides.get(resolve(fileName));
    if (overridden !== undefined) {
      return ts.createSourceFile(fileName, overridden, languageVersion, true);
    }
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
  };

  const program = ts.createProgram({ rootNames, options: { ...parsed.options, noEmit: false, declaration: false }, host, oldProgram });
  const checker = program.getTypeChecker();
  const violations = [];

  const report = (rule, rel, sf, node, message) => {
    const pos = sf && node ? positionOf(sf, node) : { line: 1, column: 1 };
    violations.push({ rule, file: rel, line: pos.line, column: pos.column, message });
  };

  // Fail-closed check: every declared owner file & symbol must still exist.
  for (const req of REQUIRED_OWNER_SYMBOLS) {
    const abs = resolve(rootDir, req.file);
    const sf = program.getSourceFile(abs);
    if (!sf || !hasTopLevelSymbol(sf, req.symbol)) {
      report(
        "owner-symbol-missing",
        req.file,
        sf,
        undefined,
        `Expected owner symbol '${req.symbol}' in ${req.file} (update scripts/check-invariants.mjs if intentionally moved)`,
      );
    }
  }

  // Resolve closed union member sets and canonical control tokens from live source owners.
  const exactControlTokens = resolveControlTokens(program, rootDir);
  if (!exactControlTokens) {
    report("owner-symbol-missing", "src/synthetic-input.ts", undefined, undefined, "Could not resolve EXACT_CONTROL_TOKENS array in src/synthetic-input.ts");
  }
  const activeGuards = [];
  for (const guard of CLOSED_UNION_GUARDS) {
    const members = resolveGuardMembers(program, checker, rootDir, guard);
    if (!members) {
      report("owner-symbol-missing", guard.sourceFile, undefined, undefined, `Could not resolve closed union type '${guard.name}' in ${guard.sourceFile}`);
    } else {
      activeGuards.push({ ...guard, members });
    }
  }

  const files = new Map();
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const rel = normalizeRel(rootDir, sf.fileName);
    if (!rel.startsWith("src/") && rel !== "index.ts") continue;

    files.set(sf, rel);
    const visitAst = (node, insidePreviewSnapshot) => {
      // Rule 1: closed-union-policy (type-aware: ===, !==, ==, !=, switch, .includes, .has)
      if (ts.isBinaryExpression(node) && (
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken
      )) {
        for (const guard of activeGuards) {
          if (guard.owners.has(rel)) continue;
          const leftIsUnion = isGuardedUnionExpression(checker, node.left, guard);
          const rightIsUnion = isGuardedUnionExpression(checker, node.right, guard);
          if ((leftIsUnion && isGuardedMemberOperand(checker, node.right, guard)) ||
              (rightIsUnion && isGuardedMemberOperand(checker, node.left, guard))) {
            report(
              "closed-union-policy",
              rel,
              sf,
              node,
              `Raw comparison on closed union ${guard.name} outside its policy owners; use the shared classifier or an exhaustive Record<${guard.name}, ...> in an owner module`,
            );
          }
        }
      }
      if (ts.isSwitchStatement(node)) {
        for (const guard of activeGuards) {
          if (guard.owners.has(rel)) continue;
          if (isGuardedUnionExpression(checker, node.expression, guard)) {
            report(
              "closed-union-policy",
              rel,
              sf,
              node,
              `Raw switch on closed union ${guard.name} outside its policy owners; use the shared classifier or an exhaustive Record<${guard.name}, ...> in an owner module`,
            );
          }
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === "includes" || node.expression.name.text === "has") &&
          node.arguments.length >= 1) {
        const arg = node.arguments[0];
        for (const guard of activeGuards) {
          if (guard.owners.has(rel)) continue;
          if (isGuardedUnionExpression(checker, arg, guard)) {
            report(
              "closed-union-policy",
              rel,
              sf,
              node,
              `Raw .${node.expression.name.text}() check on closed union ${guard.name} outside its policy owners; use the shared classifier`,
            );
          }
        }
      }

      // Rule 2: single-breaker-owner
      if (rel !== "src/steward-pass.ts" && ts.isIdentifier(node) && /^consecutive(?:\w*Failures|Invalid\w*)$/u.test(node.text)) {
        report(
          "single-breaker-owner",
          rel,
          sf,
          node,
          `Hand-rolled '${node.text}' counter outside src/steward-pass.ts; use createStewardBreaker() or createSystemicInvalidGuard() instead`,
        );
      }

      // Rule 3: single-control-token-owner
      if (exactControlTokens && rel !== "src/synthetic-input.ts" && ts.isStringLiteralLike(node) && exactControlTokens.has(node.text)) {
        report(
          "single-control-token-owner",
          rel,
          sf,
          node,
          `Exact control-token literal "${node.text}" outside src/synthetic-input.ts; import isExactControlToken() instead`,
        );
      }

      // Rule 4a: display-content-owner (`openclawDisplayContent` property, string literal, or destructuring)
      if (!DISPLAY_OVERRIDE_OWNERS.has(rel)) {
        if ((ts.isPropertyAccessExpression(node) && node.name.text === "openclawDisplayContent") ||
            (ts.isStringLiteralLike(node) && node.text === "openclawDisplayContent") ||
            isDisplayOverrideBinding(node)) {
          report(
            "display-content-owner",
            rel,
            sf,
            node,
            `Reference to 'openclawDisplayContent' outside canonical readers; delegate to messageText() or add to DISPLAY_OVERRIDE_OWNERS + hostile-message matrix test`,
          );
        }
      }

      // Rule 4b: display-content-owner (`channel === "analysis"`)
      if (!ANALYSIS_CHANNEL_OWNERS.has(rel) && isAnalysisChannelComparison(node)) {
        report(
          "display-content-owner",
          rel,
          sf,
          node,
          `Check for channel === "analysis" outside canonical readers; delegate to messageText() or register in ANALYSIS_CHANNEL_OWNERS + hostile-message matrix test`,
        );
      }

      // Rule 5: snapshot-visitor-wrapper (OODA preview snapshot rollback safety)
      let nextInsideSnapshot = insidePreviewSnapshot;
      if (rel === "src/ooda-transcript-reader.ts") {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            ts.isPrivateIdentifier(node.expression.name) && node.expression.name.text === "#withPreviewSnapshot") {
          nextInsideSnapshot = true;
        }
        if (insidePreviewSnapshot && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "visit") {
          report(
            "snapshot-visitor-wrapper",
            rel,
            sf,
            node,
            `Direct visit() call inside #withPreviewSnapshot callback swallows visitor errors as "unreadable"; wrap with callVisit(visit, ...)`,
          );
        }
      }

      ts.forEachChild(node, child => visitAst(child, nextInsideSnapshot));
    };

    visitAst(sf, false);
  }

  checkRuntimeCycles(files, program, checker, report);
  const graph = checkPackageLayers(program, rootDir, packageLayers, report);
  return { ok: violations.length === 0, violations, program, checkedFiles: files.size, graph };
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  if (!existsSync(resolve(DEFAULT_ROOT, "tsconfig.build.json"))) {
    console.error("check-invariants: tsconfig.build.json not found");
    process.exit(1);
  }
  const startedAt = Date.now();
  const result = checkInvariants();
  const elapsedMs = Date.now() - startedAt;
  if (!result.ok) {
    console.error(`check-invariants: FAILED (${result.violations.length} violation(s) across ${result.checkedFiles} files in ${elapsedMs}ms):`);
    for (const v of result.violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line}:${v.column} — ${v.message}`);
    }
    process.exit(1);
  }
  const { packages, layers, references, inversions } = result.graph;
  console.log(`check-invariants: OK — 7 architectural invariants verified across ${result.checkedFiles} files (${elapsedMs}ms); ` +
    `${packages} packages in ${layers} layers, ${references} cross-package references, ${inversions} inversions.`);
}
