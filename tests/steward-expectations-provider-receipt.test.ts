import assert from "node:assert/strict";
import test from "node:test";
import { createStewardRunner } from "../src/steward-runner.js";
import { resolveStewardConfig } from "../src/steward-config.js";
import { fixture, START } from "../tests/helpers/steward-expectations.js";

test("a staged extraction retry records HTTP status and upstream code, not the response body or credential", async t => {
  const f = fixture(t, { extract: () => Response.json({ error: { code: "bad_gateway", message: "private prompt sk-secret" } },
    { status: 502 }) });
  f.seed("work", "We will ship the release tomorrow.");
  const result = await f.run({ sweep: false });
  assert.equal(result.status, "failed");
  assert.equal(f.item()?.lastError, "provider_error(extraction, backend=responses_api, transient_provider, http=502, code=bad_gateway)");
});

test("a host exception reaches the sweep retry receipt with its status, code, and error class — never raw body text", async t => {
  const f = fixture(t);
  f.expect({ dueAtMs: START });
  f.seed("work", "We shipped the fix.");
  const runner = createStewardRunner({ config: resolveStewardConfig(undefined), resolveApiKey: async () => undefined,
    useHostLlm: true, hostLlmComplete: async () => {
      throw Object.assign(new Error("Upstream refused Bearer privatecredential echoed prompt text\nprivate trace"), { status: 503, code: "EUPSTREAM" });
    } });
  const result = await f.run({ runner, extract: false });
  assert.equal(result.status, "failed");
  assert.equal(f.item()?.lastError, "provider_error(sweep, backend=host_llm, http=503, code=EUPSTREAM, type=Error)");
});
