#!/usr/bin/env node
// Rebuilds tsconfig.build.json into a fresh, empty temp --outDir (the tracked dist/ is never written) and requires the
// result to equal dist/ exactly: same relative file set, byte-identical contents. Only dist/defaults.json, a generated
// file that is gitignored and excluded from the package ("!dist/defaults.json"), is ignored. With git available it also
// requires dist/ on disk to match the files git tracks, so output that only exists locally cannot pass here and then
// be missing from a clean checkout. Exits 1 with a diff list on any mismatch.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DIST = "dist";
const IGNORED = new Set(["defaults.json"]); // Relative to dist/; mirrors package.json "files": "!dist/defaults.json".

/** Relative POSIX paths of every file under `dir` (symlinks count as files, so they show up as differences). */
function listFiles(dir) {
  const out = [];
  const walk = rel => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else out.push(path);
    }
  };
  if (existsSync(dir)) walk("");
  return out.filter(path => !IGNORED.has(path)).sort();
}

function gitTrackedDist() {
  const run = spawnSync("git", ["ls-files", "-z", "--", DIST], { cwd: ROOT, encoding: "utf8" });
  if (run.error || run.status !== 0) return undefined;
  return run.stdout.split("\0").filter(Boolean).map(path => path.slice(DIST.length + 1)).filter(path => !IGNORED.has(path));
}

const outDir = mkdtempSync(join(tmpdir(), "unblock-memory-dist-"));
let problems = [];
try {
  const tsc = join(dirname(createRequire(join(ROOT, "package.json")).resolve("typescript/package.json")), "bin", "tsc");
  const build = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--outDir", outDir], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error(`tsc -p tsconfig.build.json failed (exit ${build.status ?? build.signal})`);

  const fresh = listFiles(outDir), tracked = listFiles(join(ROOT, DIST));
  if (fresh.length === 0) throw new Error("the fresh build emitted no files");
  const freshSet = new Set(fresh), trackedSet = new Set(tracked);
  for (const path of fresh) {
    if (!trackedSet.has(path)) problems.push(`missing: dist/${path} (the build emits it)`);
    else if (!readFileSync(join(outDir, path)).equals(readFileSync(join(ROOT, DIST, path)))) problems.push(`differs: dist/${path}`);
  }
  for (const path of tracked) if (!freshSet.has(path)) problems.push(`stale: dist/${path} (the build no longer emits it)`);

  const git = gitTrackedDist();
  if (git === undefined) {
    console.log("check-dist-parity: git unavailable; skipped the tracked-by-git cross-check");
  } else {
    const gitSet = new Set(git);
    for (const path of tracked) if (!gitSet.has(path)) problems.push(`not tracked by git: dist/${path} (git add it)`);
    for (const path of git) if (!trackedSet.has(path)) problems.push(`tracked by git but absent on disk: dist/${path}`);
  }

  if (problems.length) {
    problems = [...new Set(problems)].sort();
    console.error(`check-dist-parity: dist/ does NOT match a fresh build (${problems.length} problem(s)):`);
    for (const problem of problems) console.error(`  ✗ ${problem}`);
    console.error("Run `npm run build` and commit dist/.");
    process.exitCode = 1;
  } else {
    console.log(`check-dist-parity: OK — ${fresh.length} files in dist/ are byte-identical to a fresh build` +
      ` (ignored: ${[...IGNORED].map(p => `dist/${p}`).join(", ")}).`);
  }
} catch (error) {
  console.error(`check-dist-parity: ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
