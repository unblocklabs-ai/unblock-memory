#!/usr/bin/env node
// Fail-closed integrity probe for an installed node_modules (CI runs it on a restored cache before trusting it, and after
// every fresh `npm ci` so only a verified tree is ever saved). Exits non-zero, listing every problem, unless:
//   0. package.json and package-lock.json are in sync exactly as `npm ci` demands (dependency ranges, overrides): npm's
//      own validation, run offline as `npm ci --dry-run` on copies of the two files in a private temp dir, so a cache hit
//      that skips `npm ci` never skips its manifest check;
//   1. every package-lock.json entry npm installed (per node_modules/.package-lock.json) is on disk at its locked
//      version, every non-optional entry is installed, and nothing extraneous is installed;
//   2. both compilers run: the pinned `typescript` (build/typecheck/dist:check) and `typescript-fast` (compiled test
//      emit), each reporting its locked version, and node_modules/.bin/tsc exists and links one of them;
//   3. the native SQLite stack loads in this Node: node:sqlite, and a real QMD store whose connection answers
//      sqlite-vec's vec_version() (better-sqlite3 + sqlite-vec) opens, reports status and closes.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const COMPILERS = [["typescript", "node_modules/typescript/bin/tsc"], ["typescript-fast", "node_modules/typescript-fast/bin/tsc"]];
const readJson = path => JSON.parse(readFileSync(join(ROOT, path), "utf8"));

/** 0. The manifest and the lockfile agree as `npm ci` requires (it refuses to install otherwise). */
async function checkManifestSync(scratch, problems) {
  const dir = join(scratch, "manifest");
  await mkdir(dir);
  for (const file of ["package.json", "package-lock.json"]) await copyFile(join(ROOT, file), join(dir, file));
  const ci = spawnSync("npm", ["ci", "--dry-run", "--ignore-scripts", "--offline", "--no-audit", "--no-fund"], {
    cwd: dir, encoding: "utf8", shell: process.platform === "win32",
  });
  if (ci.status !== 0) {
    const detail = `${ci.stdout ?? ""}${ci.stderr ?? ""}`.split("\n").filter(line => /npm error/u.test(line)).slice(0, 8);
    problems.push(`package.json and package-lock.json are not in sync for npm ci ` +
      `(exit ${ci.status ?? ci.signal ?? ci.error?.message}): ${detail.join(" | ") || "no npm error output"}`);
  }
}

/** 1. The installed tree is exactly the lockfile's (for this platform). Returns the number of installed entries. */
function checkTree(lock, problems) {
  const hiddenPath = "node_modules/.package-lock.json";
  if (!existsSync(join(ROOT, hiddenPath))) {
    problems.push(`${hiddenPath} is missing (node_modules was not written by npm ci)`);
    return 0;
  }
  const hidden = readJson(hiddenPath);
  let installed = 0;
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === "") continue;
    const actual = hidden.packages[path];
    if (!actual) {
      if (!entry.optional && !entry.devOptional) problems.push(`${path} is locked but not installed`);
      continue;
    }
    installed += 1;
    if (entry.link) {
      if (actual.resolved !== entry.resolved) problems.push(`${path} links to ${actual.resolved}, locked ${entry.resolved}`);
      continue;
    }
    if (actual.version !== entry.version) problems.push(`${path}: installed record ${actual.version}, locked ${entry.version}`);
    const manifest = join(ROOT, path, "package.json");
    if (!existsSync(manifest)) {
      problems.push(`${path}/package.json is missing`);
    } else {
      const version = JSON.parse(readFileSync(manifest, "utf8")).version;
      if (version !== entry.version) problems.push(`${path} is ${version} on disk, locked ${entry.version}`);
    }
  }
  for (const path of Object.keys(hidden.packages)) {
    if (!(path in lock.packages)) problems.push(`${path} is installed but not in package-lock.json`);
  }
  return installed;
}

/**
 * 2. Both compilers run at their locked versions. Each is invoked through its own package path: the two packages both
 * declare a `tsc` bin, so node_modules/.bin/tsc may link either one (package scripts never rely on it).
 */
function checkCompilers(lock, problems) {
  for (const [pkg, bin] of COMPILERS) {
    const locked = lock.packages[`node_modules/${pkg}`]?.version;
    if (!locked) problems.push(`${pkg} is not in package-lock.json`);
    if (!existsSync(join(ROOT, bin))) {
      problems.push(`${bin} is missing`);
      continue;
    }
    const run = spawnSync(process.execPath, [join(ROOT, bin), "--version"], { cwd: ROOT, encoding: "utf8" });
    const output = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
    if (run.status !== 0 || output !== `Version ${locked}`) {
      problems.push(`${pkg}: \`${bin} --version\` exited ${run.status ?? run.signal} with ${JSON.stringify(output)}, ` +
        `expected "Version ${locked}"`);
    }
  }
  const binTsc = join(ROOT, "node_modules/.bin/tsc");
  if (!existsSync(binTsc)) problems.push("node_modules/.bin/tsc is missing");
  else if (!COMPILERS.some(([, bin]) => existsSync(join(ROOT, bin)) && realpathSync(binTsc) === realpathSync(join(ROOT, bin)))) {
    problems.push(`node_modules/.bin/tsc resolves to ${realpathSync(binTsc)}, not a locked compiler`);
  }
}

/** 3. The native SQLite stack loads under this Node ABI. Returns sqlite-vec's version. */
async function checkSqlite(scratch, problems) {
  try {
    const db = new DatabaseSync(":memory:");
    db.prepare("SELECT 1").get();
    db.close();
  } catch (error) {
    problems.push(`node:sqlite failed: ${error?.message ?? error}`);
  }
  try {
    const { createStore } = await import("@unblocklabs/qmd");
    const store = await createStore({ dbPath: join(scratch, "index.sqlite"), config: { collections: {} } });
    try {
      await store.getStatus();
      // QMD degrades to BM25-only (a console warning) when sqlite-vec cannot load, so probe the extension directly.
      const vec = store.internal.db.prepare("SELECT vec_version() AS version").get();
      if (typeof vec?.version !== "string" || vec.version === "") throw new Error("vec_version() returned no version");
      return vec.version;
    } finally {
      await store.close();
    }
  } catch (error) {
    problems.push(`QMD store (better-sqlite3 + sqlite-vec) failed: ${error?.message ?? error}`);
    return undefined;
  }
}

const problems = [];
const lock = readJson("package-lock.json");
const scratch = await mkdtemp(join(tmpdir(), "unblock-memory-node-modules-check-"));
let installed, vecVersion;
try {
  await checkManifestSync(scratch, problems);
  installed = checkTree(lock, problems);
  checkCompilers(lock, problems);
  vecVersion = await checkSqlite(scratch, problems);
} finally {
  await rm(scratch, { recursive: true, force: true });
}

if (problems.length) {
  for (const problem of problems) console.error(`  ✗ ${problem}`);
  console.error(`node_modules integrity check FAILED (${problems.length} problem(s))`);
  process.exitCode = 1;
} else {
  console.log(`node_modules OK: package.json/package-lock.json in sync; ${installed} locked packages installed at their ` +
    `locked versions; ${COMPILERS.map(([pkg]) => `${pkg} ${lock.packages[`node_modules/${pkg}`].version}`).join(" + ")} ` +
    `run; node:sqlite and QMD (better-sqlite3 + sqlite-vec ${vecVersion}) load under Node ${process.version} ` +
    `(${process.platform}-${process.arch}).`);
}
