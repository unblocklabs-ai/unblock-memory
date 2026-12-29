import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
// @ts-expect-error — ESM script without a declaration file
import { checkInvariants, PACKAGE_LAYERS } from "../scripts/check-invariants.mjs";
import { classifyStewardFailure, createStewardBreaker } from "../src/steward-pass.js";
import { STEWARD_ERROR_CODES, type StewardErrorCode } from "../src/steward-runner.js";

type InvariantResult = {
  ok: boolean;
  checkedFiles: number;
  program: unknown;
  graph: { layers: number; packages: number; references: number; inversions: number };
  violations: Array<{ rule: string; file: string; line: number; column: number; message: string }>;
};

test("classifyStewardFailure and createStewardBreaker cover every StewardErrorCode, overload promotion, unknown fallback, and 0=unlimited", () => {
  for (const code of STEWARD_ERROR_CODES) {
    const c = classifyStewardFailure(code);
    assert.equal(c.code, code);
    assert.equal(typeof c.stopImmediately, "boolean");
    assert.equal(typeof c.countsForBreaker, "boolean");
  }
  assert.equal(classifyStewardFailure("missing_credentials").stopImmediately, true);
  assert.equal(classifyStewardFailure("auth_denied").stopImmediately, true);
  assert.equal(classifyStewardFailure("aborted").stopImmediately, true);
  assert.equal(classifyStewardFailure("provider_error", "HTTP 400 bad schema").providerWide, false);
  assert.equal(classifyStewardFailure("provider_error", "HTTP 400 bad schema").countsForBreaker, true);
  assert.equal(classifyStewardFailure("provider_error", "503 server_is_overloaded").providerWide, true);
  assert.equal(classifyStewardFailure("provider_error", "503 server_is_overloaded").kind, "provider_wide");
  // Open-set runtime fallback: unknown code fails safe as ambiguous_provider (counts for breaker, strikeable).
  const unknown = classifyStewardFailure("brand_new_code" as StewardErrorCode);
  assert.equal(unknown.kind, "ambiguous_provider");
  assert.equal(unknown.countsForBreaker, true);
  assert.equal(unknown.strikeable, true);

  const unlimited = createStewardBreaker(0);
  for (let i = 0; i < 5; i++) assert.equal(unlimited.recordFailure(), false);
  assert.equal(unlimited.tripped, false);

  const bounded = createStewardBreaker(2);
  assert.equal(bounded.recordFailure(), false);
  assert.equal(bounded.count, 1);
  assert.equal(bounded.recordFailure(), true);
  assert.equal(bounded.tripped, true);
  bounded.recordSuccess();
  assert.equal(bounded.count, 0);
  assert.equal(bounded.tripped, false);
});

test("check-invariants passes on the live repo and fires positive controls for every rule and missing owner", () => {
  const clean = checkInvariants() as InvariantResult;
  assert.equal(clean.ok, true, JSON.stringify(clean.violations));
  assert.ok(clean.checkedFiles > 100, "checked the live src/ tree");
  assert.equal(clean.graph.inversions, 0);
  assert.ok(clean.graph.references > 500, "resolved the live cross-package references");
  const run = (overrides: Record<string, string>, packageLayers = PACKAGE_LAYERS): InvariantResult =>
    checkInvariants({ overrides, packageLayers, oldProgram: clean.program });
  // One L3 probe package, plus a stale entry and a module two packages claim.
  const probeLayers = (PACKAGE_LAYERS as Record<string, string[]>[]).map((packages, layer) =>
    layer === 3 ? { ...packages, probe: ["layer-probe", "layer-gone", "guards"] } : packages);

  // Positive controls 1–7 + negative control for unrelated 3-state status union in one incremental program reuse.
  const combined = run({
    "src/cycle-a.ts": 'import "./cycle-b.js"; export const value = 1;',
    "src/cycle-b.ts": 'export { value } from "./cycle-a.js";',
    "src/steward-pass.ts": readFileSync(new URL("../src/steward-pass.ts", import.meta.url), "utf8") +
      "\nlet consecutiveInvalidOutput = 0;",
    "src/layer-probe.ts": [
      'import type { UnblockMemoryConfig } from "./config.js";',
      'import { type PeopleStore } from "./people-database.js";',
      'import { DEFAULT_CORPORA } from "./config.js";',
      'export { type StewardConfig } from "./steward-config.js";',
      'export type Plugin = typeof import("./plugin.js");',
      'export const load = () => import("./runtime.js");',
      'export const worker = new URL("./steward-transcript-worker.ts", import.meta.url);',
      'import "../dist/src/config.js";',
      'import "@unblocklabs/unblock-memory/ooda";',
      'import type { ChatType } from "./session-chat-type.js";',
      'import { DEFAULTS } from "./defaults.js";',
      'import manifest from "../ooda.plugin.json" with { type: "json" };',
      'export const text = "./not-a-module.js";',
      'export const example = "./config.js";', // Same path as the upward imports, used only as data.
    ].join("\n"),
    "src/invalid-probe.ts": "let consecutiveInvalidOutput = 0; let consecutiveSuccesses = 0;",
    "src/invariant-probe.ts": `
      import type { StewardErrorCode } from "./steward-runner.js";
      import type { DeepThoughtOutcome } from "./deep-thought.js";
      export const okPrompt = "Reply with NO_REPLY when silent.";
      export const badList = ["NO_REPLY", "HEARTBEAT_OK"];
      const TIMEOUT = "timeout" as const;
      export function unrelatedStatus(job: { status: "complete" | "failed" | "running" }) {
        return job.status === "failed";
      }
      export function bad(
        code: StewardErrorCode,
        outcome: DeepThoughtOutcome,
        msg: { openclawDisplayContent?: unknown; channel?: string },
      ) {
        let consecutiveProviderFailures = 0;
        if (code === TIMEOUT) consecutiveProviderFailures += 1;
        if (code == "aborted") return 0;
        if (["provider_error", "aborted"].includes(code)) return consecutiveProviderFailures;
        switch (code) { case "timeout": return 4; default: break; }
        if (outcome.status === "busy") return 3;
        if (msg.channel === "analysis") return undefined;
        const { openclawDisplayContent } = msg;
        return openclawDisplayContent;
      }
    `,
    "src/ooda-transcript-reader.ts": `
      export function renamedWrapper() {
        function callVisit<R>(fn: (x: unknown) => R, x: unknown): R { return fn(x); }
        return callVisit;
      }
      export class FakeReader {
        #withPreviewSnapshot<T>(fn: () => T): T { return fn(); }
        scan(visit: (x: unknown) => void) {
          return this.#withPreviewSnapshot(() => { visit(1); });
        }
      }
    `,
  }, probeLayers);
  // 7. package-layer: every reference form crossing up or sideways fails; downward ones, JSON and plain strings do not.
  const layerHits = combined.violations.filter(v => v.rule === "package-layer");
  const probeHits = layerHits.filter(v => v.file === "src/layer-probe.ts").sort((a, b) => a.line - b.line);
  assert.deepEqual(probeHits.map(v => [v.line, v.message.split(/ via |[:;] | resolves | bypasses /u, 2).join(" | ")]), [
    [1, "Type-only reference upward | probe (L3) -> config (L7)"],
    [2, "Type-only reference sideways | probe (L3) -> people (L3)"],
    [3, "Runtime reference upward | probe (L3) -> config (L7)"],
    [4, "Type-only reference upward | probe (L3) -> steward-kernel (L4)"],
    [5, "Type-only reference upward | probe (L3) -> host-openclaw (L8)"],
    [6, "Runtime reference upward | probe (L3) -> retrieval (L5)"],
    [7, "Runtime reference upward | probe (L3) -> steward-jobs (L7)"],
    [8, '"../dist/src/config.js" | outside the layered graph (src/ and index.ts)'],
    [9, 'Self-import "@unblocklabs/unblock-memory/ooda" | the layered graph'],
  ]);
  const layerMessage = (file: string) => layerHits.find(v => v.file === file)?.message ?? "";
  assert.match(layerMessage("src/invariant-probe.ts"), /Not assigned to a package/u);
  assert.match(layerMessage("src/layer-gone.ts"), /no longer exists/u);
  assert.match(layerMessage("src/guards.ts"), /both core and probe/u);
  const cycles = combined.violations.filter(v => v.rule === "runtime-cycle");
  assert.equal(cycles.length, 1, JSON.stringify(cycles));
  assert.match(cycles[0].message, /cycle-a\.ts/u);
  assert.match(cycles[0].message, /cycle-b\.ts/u);
  const closedHits = combined.violations.filter(v => v.rule === "closed-union-policy" && v.file === "src/invariant-probe.ts");
  assert.equal(closedHits.length, 5, JSON.stringify(closedHits));
  assert.ok(!closedHits.some(v => v.line === 8), "unrelated 3-state status union must not false-positive");
  assert.ok(combined.violations.some(v => v.rule === "single-breaker-owner" && v.file === "src/invariant-probe.ts"));
  const invalidHits = combined.violations.filter(v => v.rule === "single-breaker-owner" && v.file !== "src/invariant-probe.ts");
  assert.deepEqual(invalidHits.map(v => v.file), ["src/invalid-probe.ts"]);
  assert.match(invalidHits[0].message, /consecutiveInvalidOutput/u);
  assert.equal(combined.violations.filter(v => v.rule === "single-control-token-owner" && v.file === "src/invariant-probe.ts").length, 2);
  assert.equal(combined.violations.filter(v => v.rule === "display-content-owner" && v.file === "src/invariant-probe.ts").length, 2);
  assert.ok(combined.violations.some(v => v.rule === "snapshot-visitor-wrapper" && v.file === "src/ooda-transcript-reader.ts"));
  // Fail-closed: nested local `callVisit` must NOT satisfy top-level owner symbol requirement.
  assert.ok(combined.violations.some(v => v.rule === "owner-symbol-missing" && v.file === "src/ooda-transcript-reader.ts"));

  // Fail-closed control: renaming/removing a required owner symbol must fail loudly instead of blinding the checker.
  const missingOwner = run({
    "src/cycle-a.ts": 'import "./cycle-b.js"; export type A = string; export const value = 1;',
    "src/cycle-b.ts": `
      import type { A } from "./cycle-a.js";
      import { type A as B, value } from "./cycle-a.js";
      export type C = [A, B, typeof value];
      export const load = () => import("./cycle-a.js");
    `,
    "src/synthetic-input.ts": `export const renamedHelper = () => false;`,
  });
  assert.ok(!missingOwner.violations.some(v => v.rule === "runtime-cycle"));
  assert.ok(missingOwner.violations.some(v => v.rule === "owner-symbol-missing" && v.file === "src/synthetic-input.ts"));
});
