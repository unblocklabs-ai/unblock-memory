#!/usr/bin/env node
// Deterministic CI test lanes: one isolated clock-sensitive `perf` lane plus N LPT-balanced shards.
//
//   node scripts/ci-test-shard.mjs --lane perf  [--mode compiled|source] [--compiler auto|ts7|ts5] [--concurrency <n>]
//   node scripts/ci-test-shard.mjs --shard i/N  [--mode compiled|source] [--compiler auto|ts7|ts5] [--concurrency <n>]
//   node scripts/ci-test-shard.mjs --verify-partition N
//   node scripts/ci-test-shard.mjs --verify-emit-parity
//   node scripts/ci-test-shard.mjs (--lane perf | --shard i/N) --list
//
// Options (each flag has an environment fallback; nothing here is a hidden cap):
//   --mode <compiled|source>   compiled (default, CI): emit tsconfig.json into a private temp workspace and run the
//                              emitted JS with plain `node --test` (no tsx anywhere); the working tree is never written.
//                              source: `node --import tsx --test` on the checked-out .ts/.mjs files.     [CI_TEST_MODE]
//   --compiler <auto|ts7|ts5>  Compiled mode's test-only emitter. ts7: the `typescript-fast` devDependency (TypeScript 7,
//                              emitted with --noCheck; type checking stays with `npm run typecheck` on pinned TS 5).
//                              ts5: the pinned `typescript` (emits and type checks). auto (default): ts7 when installed,
//                              else ts5. A named compiler that is not installed fails the lane.          [CI_TEST_COMPILER]
//   --verify-emit-parity       Emit tsconfig.json with ts7 and ts5 into a private temp dir and fail unless both produce
//                              the same file set with byte-identical contents (run after any compiler or tsconfig bump).
//   --concurrency <n>          `--test-concurrency` for the lane; 0 = Node's own default. Default 1 for perf, 2 for
//                              shards.                                                            [CI_TEST_CONCURRENCY]
//   --test-timeout <ms>        Per-test `--test-timeout`; unset/0 = Node's default (none).        [CI_TEST_TIMEOUT_MS]
//   --timings <file>           LPT weights (default scripts/ci-test-timings.json).                   [CI_TEST_TIMINGS]
//   --record-timings <file>    After a fully green run, merge this lane's measured per-file wall times into <file>
//                              (created from --timings if absent). Use a file other than --timings while recording
//                              several lanes, so every lane of the run is partitioned with the same weights.
//   --keep-workspace           Compiled mode: keep the temp workspace for debugging (path is printed).
//   --list                     Print the lane's files and exit without running.
//
// A lane passes only if node exits 0 AND the structured event stream shows: tests > 0, failed = cancelled = skipped =
// todo = 0, and exactly the assigned files each reported a per-file summary with at least one test.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, symlink, writeFile, constants as fsConstants } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const TESTS_DIR = "tests";
const TEST_FILE = /\.test\.(?:ts|mjs)$/u;
/** Clock-bound files (`<20ms` / `<200ms` assertions): never share a CPU with other test files. */
const PERF_FILES = ["tests/expectations-store.test.ts", "tests/query-contract.test.ts"];
const DEFAULT_TIMINGS = "scripts/ci-test-timings.json";
const DEFAULT_CONCURRENCY = { perf: 1, shard: 2 };
/**
 * Test-only emitters for compiled mode. ts7 skips type checking (--noCheck): its JS emit is verified byte-identical to
 * ts5's by --verify-emit-parity, and the authoritative type check (`npm run typecheck`), `build` and `dist:check` keep
 * using the pinned `typescript`.
 */
const COMPILERS = {
  ts7: { pkg: "typescript-fast", flags: ["--noCheck"] },
  ts5: { pkg: "typescript", flags: [] },
};

class UsageError extends Error {}
class LaneError extends Error {}

/** Throws (never exits directly) so an in-flight lane's `finally` still removes its temp workspace. */
function fail(message) {
  throw new LaneError(message);
}

// ---------------------------------------------------------------------------------------------------------------- CLI

function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      lane: { type: "string" },
      shard: { type: "string" },
      "verify-partition": { type: "string" },
      "verify-emit-parity": { type: "boolean" },
      compiler: { type: "string" },
      mode: { type: "string" },
      concurrency: { type: "string" },
      "test-timeout": { type: "string" },
      timings: { type: "string" },
      "record-timings": { type: "string" },
      "keep-workspace": { type: "boolean", default: false },
      list: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return { help: true };
  const selectors = ["lane", "shard", "verify-partition", "verify-emit-parity"].filter(key => values[key] !== undefined);
  if (selectors.length !== 1) {
    throw new UsageError("pass exactly one of --lane perf, --shard i/N, --verify-partition N, --verify-emit-parity");
  }
  if (values["verify-emit-parity"] !== undefined) return { verifyEmitParity: true, keepWorkspace: values["keep-workspace"] };

  const timings = values.timings ?? process.env.CI_TEST_TIMINGS ?? DEFAULT_TIMINGS;
  if (values["verify-partition"] !== undefined) {
    return { verify: positiveInt(values["verify-partition"], "--verify-partition"), timings };
  }

  let lane;
  if (values.lane !== undefined) {
    if (values.lane !== "perf") throw new UsageError(`unknown --lane ${JSON.stringify(values.lane)} (only "perf")`);
    lane = { kind: "perf", label: "perf" };
  } else {
    const match = /^(\d+)\/(\d+)$/u.exec(values.shard);
    if (!match) throw new UsageError(`--shard must look like i/N, got ${JSON.stringify(values.shard)}`);
    const index = positiveInt(match[1], "shard index"), count = positiveInt(match[2], "shard count");
    if (index > count) throw new UsageError(`shard index ${index} exceeds shard count ${count}`);
    lane = { kind: "shard", index, count, label: `shard ${index}/${count}` };
  }

  const mode = values.mode ?? process.env.CI_TEST_MODE ?? "compiled";
  if (mode !== "compiled" && mode !== "source") throw new UsageError(`--mode must be compiled or source, got ${mode}`);
  const compiler = values.compiler ?? process.env.CI_TEST_COMPILER ?? "auto";
  if (!["auto", ...Object.keys(COMPILERS)].includes(compiler)) {
    throw new UsageError(`--compiler must be auto, ts7 or ts5, got ${JSON.stringify(compiler)}`);
  }
  const concurrencyText = values.concurrency ?? process.env.CI_TEST_CONCURRENCY;
  const concurrency = concurrencyText === undefined || concurrencyText === ""
    ? DEFAULT_CONCURRENCY[lane.kind]
    : nonNegativeInt(concurrencyText, "--concurrency");
  const timeoutText = values["test-timeout"] ?? process.env.CI_TEST_TIMEOUT_MS;
  const testTimeout = timeoutText === undefined || timeoutText === "" ? 0 : nonNegativeInt(timeoutText, "--test-timeout");
  return {
    lane, mode, compiler, concurrency, testTimeout, timings,
    recordTimings: values["record-timings"], keepWorkspace: values["keep-workspace"], list: values.list,
  };
}

function positiveInt(text, what) {
  const n = nonNegativeInt(text, what);
  if (n === 0) throw new UsageError(`${what} must be at least 1`);
  return n;
}

function nonNegativeInt(text, what) {
  if (!/^\d+$/u.test(String(text))) throw new UsageError(`${what} must be a non-negative integer, got ${JSON.stringify(text)}`);
  return Number(text);
}

// ---------------------------------------------------------------------------------------------- discovery + partition

/** Every `tests/**\/*.test.{ts,mjs}`, as sorted repo-relative POSIX paths (code-unit order, locale independent). */
async function discoverTests() {
  const found = [];
  const walk = async dir => {
    for (const entry of await readdir(join(ROOT, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") await walk(path);
      } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
        found.push(path);
      }
    }
  };
  await walk(TESTS_DIR);
  return found.sort(byPath);
}

function byPath(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function loadTimings(path) {
  const absolute = resolve(ROOT, path);
  if (!existsSync(absolute)) fail(`timings file ${path} is missing`);
  const data = JSON.parse(readFileSync(absolute, "utf8"));
  if (!Number.isFinite(data.defaultMs) || data.defaultMs <= 0) fail(`${path}: defaultMs must be a positive number`);
  if (data.files === null || typeof data.files !== "object") fail(`${path}: files must be an object`);
  for (const [file, ms] of Object.entries(data.files)) {
    if (!Number.isFinite(ms) || ms < 0) fail(`${path}: ${file} has invalid weight ${JSON.stringify(ms)}`);
  }
  return { path: absolute, data };
}

/**
 * Perf lane = the clock-bound files; every other file goes to exactly one of `count` shards by longest-processing-time
 * first: heaviest file first (ties: path order) onto the currently lightest shard (ties: lowest index). Unknown (new)
 * files weigh `defaultMs`. Deterministic for a given file set and timings file.
 */
function partition(files, timings, count) {
  const missingPerf = PERF_FILES.filter(file => !files.includes(file));
  if (missingPerf.length) fail(`perf-lane file(s) not found: ${missingPerf.join(", ")} (update PERF_FILES)`);
  const weight = file => timings.files[file] ?? timings.defaultMs;
  const rest = files.filter(file => !PERF_FILES.includes(file));
  const ordered = [...rest].sort((a, b) => weight(b) - weight(a) || byPath(a, b));
  const shards = Array.from({ length: count }, (_, i) => ({ index: i + 1, files: [], load: 0 }));
  for (const file of ordered) {
    let target = shards[0];
    for (const shard of shards) if (shard.load < target.load) target = shard;
    target.files.push(file);
    target.load += weight(file);
  }
  // Run order inside a lane is heaviest first too, so its longest file starts at once instead of becoming the tail.
  const runOrder = (a, b) => weight(b) - weight(a) || byPath(a, b);
  for (const shard of shards) shard.files.sort(runOrder);
  const perfFiles = [...PERF_FILES].sort(runOrder);
  return { perf: { files: perfFiles, load: perfFiles.reduce((sum, f) => sum + weight(f), 0) }, shards, weight };
}

function verifyPartition(files, timings, count) {
  const { perf, shards, weight } = partition(files, timings.data, count);
  const seen = new Map();
  const problems = [];
  for (const [label, lane] of [["perf", perf], ...shards.map(s => [`${s.index}/${count}`, s])]) {
    if (lane.files.length === 0) problems.push(`lane ${label} is empty`);
    for (const file of lane.files) {
      if (seen.has(file)) problems.push(`${file} is in both ${seen.get(file)} and ${label}`);
      else seen.set(file, label);
    }
  }
  for (const file of files) if (!seen.has(file)) problems.push(`${file} is in no lane`);
  for (const file of seen.keys()) if (!files.includes(file)) problems.push(`${file} is assigned but was not discovered`);

  const unknown = files.filter(file => timings.data.files[file] === undefined);
  const stale = Object.keys(timings.data.files).filter(file => !files.includes(file)).sort(byPath);
  const loads = shards.map(s => s.load);
  const max = Math.max(...loads), min = Math.min(...loads), mean = loads.reduce((a, b) => a + b, 0) / loads.length;
  console.log(`Discovered ${files.length} test files; perf lane ${perf.files.length} + ${count} shards.`);
  console.log("lane   files  sum of file walls s");
  console.log(`perf   ${String(perf.files.length).padStart(5)}  ${(perf.load / 1000).toFixed(1).padStart(19)}`);
  for (const shard of shards) {
    console.log(`${`${shard.index}/${count}`.padEnd(6)} ${String(shard.files.length).padStart(5)}  ${(shard.load / 1000).toFixed(1).padStart(19)}`);
  }
  console.log(`Shard balance: max ${(max / 1000).toFixed(1)}s, min ${(min / 1000).toFixed(1)}s, ` +
    `max/mean ${(max / mean).toFixed(3)}; heaviest single file ${(Math.max(...files.map(weight)) / 1000).toFixed(1)}s.`);
  if (unknown.length) console.log(`New files at default weight ${timings.data.defaultMs}ms: ${unknown.join(", ")}`);
  if (stale.length) console.log(`Note: timings list files that no longer exist (ignored): ${stale.join(", ")}`);
  if (problems.length) {
    for (const problem of problems) console.error(`  ✗ ${problem}`);
    fail(`partition into perf + ${count} shards is NOT an exact disjoint cover of ${files.length} files`);
  }
  console.log(`OK: perf + ${count} shards are an exact disjoint union of all ${files.length} discovered test files.`);
}

// ------------------------------------------------------------------------------------------------- compiled workspace

/** Repo files a test may read or spawn: tracked plus untracked-but-not-ignored (never `.env`, reports, node_modules). */
function repoFiles() {
  const run = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: ROOT, encoding: "buffer", maxBuffer: 256 * 1024 * 1024,
  });
  if (run.status !== 0) fail(`git ls-files failed (compiled mode mirrors the git file set): ${run.stderr}`);
  return run.stdout.toString("utf8").split("\0").filter(Boolean);
}

/**
 * Builds `<workspace>/compiled`: the selected compiler's emit of tsconfig.json (index, src, tests and helpers as JS), then
 * every other repo file copied in beside it (TS sources for explicit tsx child launches, fixtures, scripts, docs,
 * package metadata, tracked dist/), plus a node_modules symlink. Copies, not symlinks, so `import.meta.url` of every
 * module stays inside the workspace. Emitted files win over same-named repo files.
 */
async function buildCompiledWorkspace(workspace, compiler) {
  const compiled = join(workspace, "compiled");
  const started = performance.now();
  emitTests(compiler, compiled);
  const emitMs = performance.now() - started;

  let copied = 0;
  for (const file of repoFiles()) {
    const source = join(ROOT, file), target = join(compiled, file);
    if (!existsSync(source) || existsSync(target)) continue; // Deleted-but-tracked, or emitted by tsc.
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target, fsConstants.COPYFILE_FICLONE);
    copied += 1;
  }
  await symlink(join(ROOT, "node_modules"), join(compiled, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  return { compiled, emitMs, copied, setupMs: performance.now() - started - emitMs };
}

/** The installed compiler for `id` (ts7 | ts5), or undefined when its package or bin/tsc is absent. */
function findCompiler(id) {
  const { pkg, flags } = COMPILERS[id];
  let dir;
  try {
    dir = dirname(createRequire(join(ROOT, "package.json")).resolve(`${pkg}/package.json`));
  } catch {
    return undefined;
  }
  const tsc = join(dir, "bin", "tsc");
  if (!existsSync(tsc)) return undefined;
  return { id, pkg, flags, tsc, version: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version };
}

function resolveCompiler(choice) {
  if (choice === "auto") return findCompiler("ts7") ?? findCompiler("ts5") ?? fail("no TypeScript compiler is installed");
  return findCompiler(choice) ?? fail(`--compiler ${choice}: ${COMPILERS[choice].pkg} is not installed (run npm ci)`);
}

/** Emits tsconfig.json (index, src, tests and helpers) as JS under `outDir`, mirroring the repo layout. */
function emitTests(compiler, outDir) {
  const emit = spawnSync(process.execPath, [
    compiler.tsc, "-p", "tsconfig.json", ...compiler.flags,
    "--noEmit", "false", "--declaration", "false", "--rootDir", ".", "--outDir", outDir,
  ], { cwd: ROOT, stdio: "inherit" });
  if (emit.status !== 0) fail(`${compiler.id} (${compiler.pkg} ${compiler.version}) emit failed (exit ${emit.status ?? emit.signal})`);
}

async function listFiles(root) {
  const found = [];
  const walk = async dir => {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else found.push(path);
    }
  };
  await walk("");
  return found.sort(byPath);
}

/** ts7 and ts5 must emit the same file set with byte-identical contents, or compiled lanes would test different JS. */
async function verifyEmitParity(options) {
  const compilers = [resolveCompiler("ts7"), resolveCompiler("ts5")];
  const workspace = realpathSync(await mkdtemp(join(tmpdir(), "unblock-memory-emit-parity-")));
  try {
    const trees = [];
    for (const compiler of compilers) {
      const out = join(workspace, compiler.id), started = performance.now();
      emitTests(compiler, out);
      const files = await listFiles(out);
      console.log(`${compiler.id} (${compiler.pkg} ${compiler.version}): ${files.length} files emitted in ` +
        `${((performance.now() - started) / 1000).toFixed(1)}s`);
      trees.push({ out, files });
    }
    const [a, b] = trees, problems = [];
    const inB = new Set(b.files), inA = new Set(a.files);
    for (const file of a.files) if (!inB.has(file)) problems.push(`only ts7 emitted ${file}`);
    for (const file of b.files) if (!inA.has(file)) problems.push(`only ts5 emitted ${file}`);
    const manifest = createHash("sha256");
    let js = 0;
    for (const file of a.files.filter(file => inB.has(file))) {
      const left = readFileSync(join(a.out, file)), right = readFileSync(join(b.out, file));
      if (!left.equals(right)) problems.push(`${file} differs (ts7 ${left.length} bytes, ts5 ${right.length} bytes)`);
      manifest.update(`${file}\0${createHash("sha256").update(right).digest("hex")}\n`);
      if (file.endsWith(".js")) js += 1;
    }
    if (problems.length) {
      for (const problem of problems) console.error(`  ✗ ${problem}`);
      fail(`ts7 and ts5 emits differ in ${problems.length} place(s)`);
    }
    console.log(`OK: ts7 and ts5 emitted the same ${a.files.length} files (${js} .js), all byte-identical; ` +
      `manifest sha256 ${manifest.digest("hex")}.`);
  } finally {
    if (options.keepWorkspace) console.log(`Workspace kept: ${workspace}`);
    else rmSync(workspace, { recursive: true, force: true });
  }
}

function compiledPath(file) {
  return file.endsWith(".test.ts") ? file.replace(/\.ts$/u, ".js") : file;
}

// ------------------------------------------------------------------------------------------------------------ running

/** node:test reporter: one JSON line per pass/fail/complete/summary event (written into the private temp dir). */
const EVENT_REPORTER = `
export default async function* events(source) {
  for await (const event of source) {
    if (!["test:pass", "test:fail", "test:complete", "test:summary"].includes(event.type)) continue;
    const d = event.data, error = d.details?.error;
    yield JSON.stringify({
      type: event.type, name: d.name, nesting: d.nesting, file: d.file, entryFile: d.entryFile,
      skip: d.skip !== undefined && d.skip !== false, todo: d.todo !== undefined && d.todo !== false,
      durationMs: d.details?.duration_ms ?? d.duration_ms, passed: d.details?.passed, counts: d.counts, success: d.success,
      error: error ? String(error.cause?.message ?? error.cause ?? error.message ?? error).slice(0, 2000) : undefined,
    }) + "\\n";
  }
}
`;

async function runLane(options) {
  const files = await discoverTests();
  const timings = loadTimings(options.timings);
  const { perf, shards } = partition(files, timings.data, options.lane.kind === "shard" ? options.lane.count : 1);
  const assigned = options.lane.kind === "perf" ? perf.files : shards[options.lane.index - 1].files;
  if (options.list) {
    for (const file of assigned) console.log(file);
    return;
  }
  if (assigned.length === 0) fail(`${options.lane.label} has no test files`);
  if (options.mode === "compiled" && hasTsxLoader()) {
    fail("compiled mode must run without tsx, but NODE_OPTIONS/execArgv load it; unset it");
  }

  // Real path: node:test reports resolved file paths (macOS /tmp and /var are symlinks into /private).
  const workspace = realpathSync(await mkdtemp(join(tmpdir(), "unblock-memory-ci-")));
  let child;
  const cleanup = () => {
    if (options.keepWorkspace) console.log(`Workspace kept: ${workspace}`);
    else rmSync(workspace, { recursive: true, force: true });
  };
  const onSignal = signal => {
    child?.kill(signal);
    cleanup();
    process.exit(128 + (signal === "SIGINT" ? 2 : 15));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const started = performance.now();
    let cwd = ROOT, emitMs = 0, setupMs = 0, fileArgs = assigned, loader = ["--import", "tsx"], compiler;
    if (options.mode === "compiled") {
      compiler = resolveCompiler(options.compiler);
      const built = await buildCompiledWorkspace(workspace, compiler);
      ({ emitMs, setupMs } = built);
      cwd = built.compiled;
      fileArgs = assigned.map(compiledPath);
      const missing = fileArgs.filter(file => !existsSync(join(cwd, file)));
      if (missing.length) fail(`compiled workspace lacks: ${missing.join(", ")}`);
      loader = [];
      console.log(`Compiled workspace ${cwd}: ${compiler.id} (${compiler.pkg} ${compiler.version}) emit ${(emitMs / 1000).toFixed(1)}s, ` +
        `${built.copied} repo files copied in ${(setupMs / 1000).toFixed(1)}s.`);
    }
    const reporter = join(workspace, "events-reporter.mjs"), eventsFile = join(workspace, "events.jsonl");
    await writeFile(reporter, EVENT_REPORTER);
    const args = [
      ...loader, "--test",
      ...(options.concurrency > 0 ? [`--test-concurrency=${options.concurrency}`] : []),
      ...(options.testTimeout > 0 ? [`--test-timeout=${options.testTimeout}`] : []),
      "--test-reporter=spec", "--test-reporter-destination=stdout",
      `--test-reporter=${pathToFileURL(reporter).href}`, `--test-reporter-destination=${eventsFile}`,
      ...fileArgs,
    ];
    console.log(`${options.lane.label} [${options.mode}, concurrency ${options.concurrency || "node default"}]: ` +
      `${assigned.length} files\n$ node ${args.filter(a => !a.startsWith("--test-reporter")).join(" ")}`);
    const runStarted = performance.now();
    child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "inherit", "inherit"], env: process.env });
    const exit = await new Promise(done => {
      child.once("exit", (code, signal) => done({ code, signal }));
      child.once("error", error => done({ code: null, signal: error.message }));
    });
    child = undefined;
    const runMs = performance.now() - runStarted;
    const events = [], malformed = [];
    for (const line of existsSync(eventsFile) ? readFileSync(eventsFile, "utf8").split("\n").filter(Boolean) : []) {
      try { events.push(JSON.parse(line)); } catch { malformed.push(line.slice(0, 200)); }
    }
    const result = verify(events, assigned, cwd, fileArgs.map(file => join(cwd, file)), exit);
    for (const line of malformed) result.problems.push(`malformed reporter event: ${line}`);
    report(options, result, { emitMs, setupMs, runMs, totalMs: performance.now() - started, compiler: compiler?.id });
    if (result.problems.length) {
      for (const problem of result.problems) console.error(`  ✗ ${problem}`);
      process.exitCode = 1;
      return;
    }
    if (options.recordTimings) recordTimings(timings, options.recordTimings, result.perFile, files);
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    cleanup();
  }
}

function hasTsxLoader() {
  return (process.env.NODE_OPTIONS ?? "").includes("tsx") || process.execArgv.some(flag => flag.includes("tsx"));
}

/** Never trusts the exit code alone: checks totals and that each assigned file (and only those) reported real tests. */
function verify(events, assigned, cwd, absolute, exit) {
  const problems = [];
  if (exit.code !== 0) problems.push(`node --test exited ${exit.code ?? `by signal ${exit.signal}`}`);
  const byAbsolute = new Map(absolute.map((path, i) => [resolve(path), assigned[i]]));
  const original = file => (file === undefined ? undefined : byAbsolute.get(resolve(file)));
  const perFile = new Map(assigned.map(file => [file, { tests: 0, wallMs: undefined, summary: undefined }]));
  const failures = [];
  let total;
  for (const event of events) {
    if (event.type === "test:summary") {
      if (event.file === undefined) total = event;
      else if (original(event.file) === undefined) problems.push(`unexpected file reported: ${event.file}`);
      else perFile.get(original(event.file)).summary = event;
    } else if (event.type === "test:complete" && event.entryFile === undefined && event.nesting === 0
      && event.file !== undefined && resolve(cwd, event.name) === resolve(event.file)) {
      const file = original(event.file); // The runner's per-file wrapper: wall time including process start/exit.
      if (file !== undefined) perFile.get(file).wallMs = event.durationMs;
    } else if (event.type === "test:fail") {
      failures.push(`${original(event.file) ?? event.file ?? "?"} › ${event.name}: ${event.error ?? "failed"}`);
    } else if (event.type === "test:pass" && (event.skip || event.todo)) {
      failures.push(`${original(event.file) ?? event.file ?? "?"} › ${event.name}: ${event.skip ? "skipped" : "todo"}`);
    }
  }
  if (!total) problems.push("no final test:summary event (runner crashed or reporter missing)");
  const counts = total?.counts ?? {};
  if (!(counts.tests > 0)) problems.push(`tests = ${counts.tests ?? 0} (expected > 0)`);
  for (const key of ["failed", "cancelled", "skipped", "todo"]) {
    if (counts[key] !== 0) problems.push(`${key} = ${counts[key] ?? "unknown"} (expected 0)`);
  }
  for (const [file, entry] of perFile) {
    const c = entry.summary?.counts;
    if (!c) problems.push(`${file}: no per-file summary (did not load or crashed)`);
    else if (!(c.tests > 0)) problems.push(`${file}: reported no tests`);
    else if (c.failed || c.cancelled || c.skipped || c.todo) {
      problems.push(`${file}: failed ${c.failed}, cancelled ${c.cancelled}, skipped ${c.skipped}, todo ${c.todo}`);
    }
    entry.tests = c?.tests ?? 0;
  }
  for (const failure of failures) problems.push(failure);
  return { problems, counts, perFile };
}

function report(options, result, time) {
  const rows = [...result.perFile].sort((a, b) => (b[1].wallMs ?? 0) - (a[1].wallMs ?? 0) || byPath(a[0], b[0]));
  const lines = [`\n${options.lane.label} — per-file wall (child process incl. startup), slowest first:`];
  for (const [file, entry] of rows) {
    lines.push(`  ${((entry.wallMs ?? NaN) / 1000).toFixed(2).padStart(8)}s  ${String(entry.tests).padStart(4)} tests  ${file}`);
  }
  const c = result.counts;
  const status = result.problems.length ? "FAILED" : "PASSED";
  lines.push(`${options.lane.label} ${status}: files ${result.perFile.size}, tests ${c.tests ?? 0}, passed ${c.passed ?? 0}, ` +
    `failed ${c.failed ?? "?"}, cancelled ${c.cancelled ?? "?"}, skipped ${c.skipped ?? "?"}, todo ${c.todo ?? "?"}`);
  lines.push(`${options.lane.label} timing: emit ${(time.emitMs / 1000).toFixed(1)}s + workspace ${(time.setupMs / 1000).toFixed(1)}s ` +
    `+ tests ${(time.runMs / 1000).toFixed(1)}s = lane ${(time.totalMs / 1000).toFixed(1)}s ` +
    `[${time.compiler ? `${options.mode} ${time.compiler}` : options.mode}, concurrency ${options.concurrency || "node default"}]`);
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [`### ${options.lane.label} — ${status}`, "",
      `${c.tests ?? 0} tests, ${c.passed ?? 0} passed, ${c.failed ?? "?"} failed, ${c.cancelled ?? "?"} cancelled, ` +
      `${c.skipped ?? "?"} skipped, ${c.todo ?? "?"} todo. Lane ${(time.totalMs / 1000).toFixed(1)}s ` +
      `(emit${time.compiler ? ` ${time.compiler}` : ""} ${(time.emitMs / 1000).toFixed(1)}s, tests ${(time.runMs / 1000).toFixed(1)}s).`, "",
      "| File | Tests | Wall s |", "|---|---:|---:|",
      ...rows.map(([file, e]) => `| ${file} | ${e.tests} | ${((e.wallMs ?? NaN) / 1000).toFixed(2)} |`),
      ...result.problems.map(p => `- ✗ ${p}`), ""];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join("\n"));
  }
}

/** Merges this lane's measured walls into `out`; drops files that no longer exist; default weight = upper quartile. */
function recordTimings(timings, out, perFile, discovered) {
  const path = resolve(ROOT, out);
  const base = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : timings.data;
  const files = { ...base.files };
  for (const [file, entry] of perFile) if (Number.isFinite(entry.wallMs)) files[file] = Math.round(entry.wallMs);
  const kept = Object.fromEntries(Object.keys(files).filter(f => discovered.includes(f)).sort(byPath).map(f => [f, files[f]]));
  const weights = Object.values(kept).sort((a, b) => a - b);
  const defaultMs = weights.length ? Math.ceil(weights[Math.floor(weights.length * 0.75)] / 100) * 100 : base.defaultMs;
  const next = { ...base, node: process.version, defaultMs, files: kept };
  writeFileSyncAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Recorded ${perFile.size} file timings into ${relative(ROOT, path).split(sep).join("/")}.`);
}

function writeFileSyncAtomic(path, text) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

// --------------------------------------------------------------------------------------------------------------- main

try {
  const options = parseCli(process.argv.slice(2));
  if (options.help) {
    const header = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
    console.log(header.slice(0, header.findIndex(line => !line.startsWith("//"))).map(l => l.replace(/^\/\/ ?/u, "")).join("\n"));
  } else if (options.verifyEmitParity) {
    await verifyEmitParity(options);
  } else if (options.verify !== undefined) {
    verifyPartition(await discoverTests(), loadTimings(options.timings), options.verify);
  } else {
    await runLane(options);
  }
} catch (error) {
  if (!(error instanceof LaneError) && !(error instanceof UsageError) && !String(error?.code).startsWith("ERR_PARSE_ARGS")) throw error;
  console.error(`ci-test-shard: ${error.message}`);
  process.exitCode = error instanceof LaneError ? 1 : 2;
}
