import assert from "node:assert/strict";
import test from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig } from "../src/config.js";
import { DecisionRequestError } from "../src/decision-client.js";
import { registerSkillWhisperer } from "../src/skill-whisperer.js";

test("routing and fallback refresh warnings identify their own failure without logging secrets", async () => {
  const warnings: string[] = [];
  const api = { config: {}, on() {}, logger: { warn: (line: string) => warnings.push(line) } } as unknown as OpenClawPluginApi;
  const config = resolveConfig({ decisionModel: { enabled: false } });
  const entry = { name: "release", description: "Release workflow", path: "/skills/release/SKILL.md", score: 1 };
  let failure: Error | undefined;
  const before = registerSkillWhisperer(api, {
    async listSkills() { if (failure) throw failure; return [entry]; },
    async searchSkills() { return [entry]; },
    resolveSkillPath() {
      if (failure) throw new Error("path resolver unavailable: password=refresh-secret");
      return entry.path;
    },
  }, { ...config.skillWhisperer, enabled: true }, config.decisionModel)!;
  const run = (runId: string) => before({ prompt: "Release", messages: [] },
    { agentId: "main", sessionId: "thread", trigger: "user", runId });
  assert.ok((await run("seed"))?.appendContext?.includes("release"));
  failure = Object.assign(new TypeError("catalog unavailable: Bearer route-secret echoed prompt\nprivate provider details"), { code: "ECONNRESET" });
  await run("broken");
  assert.match(warnings[0], /could not route new skills.*TypeError.*code=ECONNRESET/);
  assert.match(warnings[1], /could not refresh active skills.*Error/);
  failure = new DecisionRequestError("provider payload", "http_error", 503);
  await run("unavailable");
  assert.match(warnings[2], /could not route new skills.*http_error.*503/);
  assert.doesNotMatch(warnings.join(" "), /route-secret|refresh-secret|private provider details|provider payload|echoed prompt|catalog unavailable|path resolver/);
});
