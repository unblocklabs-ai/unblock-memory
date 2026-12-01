import assert from "node:assert/strict";
import test from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig } from "../src/config.js";
import { registerWhispererPrompt, type WhispererContribution } from "../src/whisperer-prompt.js";

type Contributions = Parameters<typeof registerWhispererPrompt>[1];
type PromptHook = NonNullable<Contributions["memory"]>;

function harness(contributions: Contributions, triggers?: unknown) {
  let before: PromptHook | undefined;
  const warnings: string[] = [];
  const api = {
    on(name: string, handler: PromptHook) {
      assert.equal(name, "before_prompt_build");
      assert.equal(before, undefined);
      before = handler;
    },
    logger: { warn(message: string) { warnings.push(message); } },
  } as unknown as OpenClawPluginApi;
  registerWhispererPrompt(api, contributions, resolveConfig({ whispererTriggers: triggers }).whispererTriggers);
  return { before, warnings };
}

test("only opted-in whisperers run on background surfaces, with subagent taking precedence", async () => {
  const names = ["memory", "skill", "people", "myTurn", "safety"] as const;
  const calls: string[] = [];
  const contributions = Object.fromEntries(names.map(name => [name, () => {
    calls.push(name);
    return { appendContext: name };
  }]));
  const event = { prompt: "task", messages: [] };
  const subagent = { sessionKey: "agent:main:subagent:child" };
  const defaults = harness(contributions);
  const restricted = harness(contributions, { cron: ["skill"], subagent: ["skill"] });
  const heartbeat = harness(contributions, { heartbeat: ["safety", "skill"] });
  for (const [context, selected] of [
    [{ trigger: "user" }, names],
    [{ trigger: "cron" }, ["skill"]],
    [{ trigger: "user", ...subagent }, ["skill"]],
    [{ trigger: "heartbeat", ...subagent }, ["skill"]],
    [{ trigger: "heartbeat" }, []],
    [{ trigger: "memory" }, []],
    [{}, []],
  ] as const) {
    calls.length = 0;
    await defaults.before!(event, context);
    assert.deepEqual(calls, "trigger" in context && context.trigger === "user" && !("sessionKey" in context) ? names : []);
    calls.length = 0;
    assert.deepEqual(await restricted.before!(event, context),
      selected.length ? { appendContext: `<unblock_memory>\n${selected.join("\n")}\n</unblock_memory>` } : undefined);
    assert.deepEqual(calls, selected);
  }
  assert.deepEqual(await heartbeat.before!(event, { trigger: "heartbeat" }),
    { appendContext: "<unblock_memory>\nskill\nsafety\n</unblock_memory>" });
});

test("one appended wrapper orders memory before skill and people regardless of completion order", async () => {
  let finishMemory!: (value: { appendContext: string }) => void;
  const memory = new Promise<{ appendContext: string }>(resolve => { finishMemory = resolve; });
  let skillStarted = false;
  const h = harness({
    memory: () => memory,
    skill: () => { skillStarted = true; return { appendContext: '<skill>This skill may be relevant: "/skills/deploy/SKILL.md"</skill>' }; },
    people: () => ({ appendContext: "<people>Project owner.</people>" }),
  });
  const event = { prompt: "Deploy this", messages: [] };
  const pending = h.before!(event, { trigger: "user" });
  assert.equal(skillStarted, true, "skill selection must not wait for memory retrieval");
  finishMemory({ appendContext: '<memory>\n[{"source":"qmd://memory/note.md","lines":"1-2","body":"Approved."}]\n</memory>' });
  const result = await pending;
  assert.deepEqual(result, { appendContext: '<unblock_memory>\n<memory>\n[{"source":"qmd://memory/note.md","lines":"1-2","body":"Approved."}]\n</memory>\n<skill>This skill may be relevant: "/skills/deploy/SKILL.md"</skill>\n<people>Project owner.</people>\n</unblock_memory>' });
  assert.deepEqual(await h.before!(event, { trigger: "user" }), result);
  assert.equal(event.prompt, "Deploy this");
});

test("empty sections are omitted, including the outer wrapper when nothing qualifies", async () => {
  for (let mask = 0; mask < 8; mask++) {
    const names = ["memory", "skill", "people"] as const;
    const contributions = Object.fromEntries(names.map((name, i) => [name,
      () => mask & (1 << i) ? { appendContext: `<${name}>content</${name}>` } : undefined,
    ]));
    const h = harness(contributions);
    const sections = names.flatMap((name, i) => mask & (1 << i) ? [`<${name}>content</${name}>`] : []);
    assert.deepEqual(await h.before!({ prompt: "task", messages: [] }, { trigger: "user" }),
      mask ? { appendContext: `<unblock_memory>\n${sections.join("\n")}\n</unblock_memory>` } : undefined);
  }
  assert.equal(harness({}).before, undefined);
});

test("a failed contribution does not discard another whisperer or leak errors", async () => {
  const h = harness({
    memory: () => { throw new Error("private source text"); },
    skill: () => ({ appendContext: '<skill>This skill may be relevant: "/skills/deploy/SKILL.md"</skill>' }),
  });
  assert.deepEqual(await h.before!({ prompt: "task", messages: [] }, { trigger: "user" }), {
    appendContext: '<unblock_memory>\n<skill>This skill may be relevant: "/skills/deploy/SKILL.md"</skill>\n</unblock_memory>',
  });
  assert.deepEqual(h.warnings, ["unblock-memory memory whisperer contribution failed"]);
});

test("the turn observer sees each whisperer-surface turn after every admitted whisperer settles, and never breaks it", async () => {
  const order: string[] = [];
  let before: PromptHook | undefined;
  const warnings: string[] = [];
  const api = {
    on(_name: string, handler: PromptHook) { before = handler; },
    logger: { warn(message: string) { warnings.push(message); } },
  } as unknown as OpenClawPluginApi;
  let fail = false;
  registerWhispererPrompt(api, {
    memory: async () => { await new Promise(resolve => setTimeout(resolve, 5)); order.push("memory"); return { appendContext: "m" }; },
  }, resolveConfig({}).whispererTriggers, (_event, context, surface) => {
    order.push(`observe:${String(context.runId)}:${surface}`);
    if (fail) throw new Error("telemetry down");
  });
  const event = { prompt: "task", messages: [] };
  assert.deepEqual(await before!(event, { trigger: "user", runId: "r1" }), { appendContext: "<unblock_memory>\nm\n</unblock_memory>" });
  // Cron is a whisperer surface with no admitted whisperer here: still observed (the denominator counts every turn).
  await before!(event, { trigger: "cron", runId: "r2" });
  await before!(event, { trigger: "memory", runId: "r3" }); // not a whisperer surface: not a turn
  assert.deepEqual(order, ["memory", "observe:r1:user", "observe:r2:cron"]);
  fail = true;
  assert.deepEqual(await before!(event, { trigger: "user", runId: "r4" }), { appendContext: "<unblock_memory>\nm\n</unblock_memory>" });
  assert.deepEqual(warnings, ["unblock-memory turn telemetry failed"]);

  // With no whisperers at all, the observer alone still registers the hook; without either, nothing registers.
  const observed: string[] = [];
  let lone: PromptHook | undefined;
  registerWhispererPrompt({ on: (_name: string, handler: PromptHook) => { lone = handler; } } as unknown as OpenClawPluginApi, {},
    resolveConfig({}).whispererTriggers, (_event, context) => { observed.push(String(context.runId)); });
  assert.equal(await lone!(event, { trigger: "user", runId: "solo" }), undefined);
  assert.deepEqual(observed, ["solo"]);
  assert.equal(harness({}).before, undefined);
});

test("the observer gets the telemetry of exactly the contribution each prompt delivers, read after finalize", async () => {
  let before: PromptHook | undefined;
  const warnings: string[] = [];
  const api = {
    on(_name: string, handler: PromptHook) { before = handler; },
    logger: { warn(message: string) { warnings.push(message); } },
  } as unknown as OpenClawPluginApi;
  const injected = (path: string) => ({ whispererState: "injected" as const, injectedPaths: [path] });
  const skipped = { whispererState: "skipped" as const, injectedPaths: [] };
  const byRun: Record<string, WhispererContribution | undefined> = {
    // Delivered as rendered.
    plain: { appendContext: "a", telemetry: injected("qmd://memory/a.md") },
    // Finalize re-renders: the delivered render's telemetry, never the pre-finalization one.
    rerendered: { appendContext: "a", telemetry: injected("qmd://memory/a.md"),
      finalize: () => ({ appendContext: "b", telemetry: injected("qmd://memory/b.md") }) },
    // Finalize drops it, or throws: nothing delivered, so skipped.
    dropped: { appendContext: "a", telemetry: injected("qmd://memory/a.md"), finalize: () => undefined },
    thrown: { appendContext: "a", telemetry: injected("qmd://memory/a.md"), finalize: () => { throw new Error("recheck"); } },
    // An empty considered build is skipped and adds no text.
    empty: { appendContext: "", telemetry: skipped },
    // Never considered: no telemetry at all (`not_run`).
    absent: undefined,
  };
  const seen: [string, unknown][] = [];
  registerWhispererPrompt(api, {
    memory: async (_event, context) => byRun[String(context.runId)],
    skill: async () => ({ appendContext: "<skill/>" }),
  }, resolveConfig({}).whispererTriggers, (_event, context, _surface, delivered) => { seen.push([String(context.runId), delivered]); });
  const event = { prompt: "task", messages: [] };
  const delivered: Record<string, string | undefined> = {};
  for (const runId of Object.keys(byRun)) delivered[runId] = (await before!(event, { trigger: "user", runId }) as { appendContext?: string } | undefined)?.appendContext;
  assert.deepEqual(seen, [
    ["plain", { memory: injected("qmd://memory/a.md") }],
    ["rerendered", { memory: injected("qmd://memory/b.md") }],
    ["dropped", { memory: skipped }],
    ["thrown", { memory: skipped }],
    ["empty", { memory: skipped }],
    ["absent", {}],
  ]);
  assert.equal(delivered.rerendered, "<unblock_memory>\nb\n<skill/>\n</unblock_memory>");
  for (const runId of ["dropped", "thrown", "empty", "absent"]) assert.equal(delivered[runId], "<unblock_memory>\n<skill/>\n</unblock_memory>", runId);
  assert.deepEqual(warnings, ["unblock-memory memory whisperer contribution failed"]);
});

test("the turn pin holds for the whole whisperer-surface build and is released after observation, even when a step throws", async () => {
  const log: string[] = [];
  let before: PromptHook | undefined;
  const warnings: string[] = [];
  const api = {
    on(_name: string, handler: PromptHook) { before = handler; },
    logger: { warn(message: string) { warnings.push(message); } },
  } as unknown as OpenClawPluginApi;
  let throwObserver = false;
  registerWhispererPrompt(api, {
    memory: async (_event, ctx) => { log.push(`memory:${ctx.runId}`); return { appendContext: "m" }; },
    skill: async () => { throw new Error("down"); },
  }, resolveConfig({}).whispererTriggers, (_event, ctx) => {
    log.push(`observe:${ctx.runId}`);
    if (throwObserver) throw new Error("observer");
  }, ctx => {
    log.push(`pin:${ctx.runId}`);
    return () => { log.push(`release:${ctx.runId}`); };
  });
  const event = { prompt: "task", messages: [] };
  assert.deepEqual(await before!(event, { trigger: "user", runId: "r1" }), { appendContext: "<unblock_memory>\nm\n</unblock_memory>" });
  assert.deepEqual(log, ["pin:r1", "memory:r1", "observe:r1", "release:r1"]);
  log.length = 0;
  throwObserver = true;
  await before!(event, { trigger: "user", runId: "r2" });
  assert.deepEqual(log, ["pin:r2", "memory:r2", "observe:r2", "release:r2"], "released after a throwing observer");
  log.length = 0;
  await before!(event, { trigger: "memory", runId: "r3" });
  assert.deepEqual(log, [], "a non-whisperer surface is never pinned");
  assert.ok(warnings.length >= 2);
});
