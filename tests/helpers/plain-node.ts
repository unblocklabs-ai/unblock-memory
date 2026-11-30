import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);

/**
 * `file:` URL of the compiled `dist/` twin of source module `source` (a `src/*.ts` URL). Plain-Node checks load the build,
 * never `src/*.ts`, so a missing build fails loudly instead of silently testing something else.
 */
export function compiledModule(source: URL): string {
  const path = relative(fileURLToPath(root), fileURLToPath(source));
  if (!/^src\/.+\.ts$/u.test(path)) throw new Error(`${source.href} is not a src/*.ts module`);
  const compiled = `dist/${path.replace(/\.ts$/u, ".js")}`;
  const url = new URL(compiled, root);
  if (!existsSync(url)) {
    throw new Error(`${compiled} is missing: run \`npm run build\` first (\`npm run preflight\` builds before testing)`);
  }
  return url.href;
}

/**
 * Runs ES module `body` in a fresh plain-Node process: no `--import tsx` (nor any inherited `NODE_OPTIONS` loader), so a
 * `.ts` specifier cannot load, and the OpenClaw SDK (`openclaw`, `openclaw/*`, `@openclaw/*`) is unresolvable. The body
 * should `await import(compiledModule(...))` and exercise it; any throw fails the calling test.
 */
export function runPlainNode(body: string): void {
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "--eval", `
    import { registerHooks } from "node:module";
    const flags = process.execArgv.slice(0, process.execArgv.indexOf("--eval")); // Not this script's own text.
    if (flags.some(flag => flag.includes("tsx")) || (process.env.NODE_OPTIONS ?? "").includes("tsx")) {
      throw new Error("plain Node check is running under tsx");
    }
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier === "openclaw" || specifier.startsWith("openclaw/") || specifier.startsWith("@openclaw/")) {
        throw new Error("Unexpected host SDK import");
      }
      if (specifier === "tsx" || specifier.startsWith("tsx/") || /\\.[cm]?tsx?$/u.test(specifier)) {
        throw new Error("Unexpected TypeScript import " + specifier);
      }
      return nextResolve(specifier, context);
    } });
    ${body}
  `], { env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"] });
}
