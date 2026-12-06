import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { createStore } from "@unblocklabs/qmd";
import { eventually, oodaMemory } from "./fixtures/ooda-memory.js";
import { directAudienceKey, resolveExpectation, upsertExpectation } from "../src/expectations-store.js";
import { MEMORY_DATABASE, openMemoryDatabase } from "../src/memory-database.js";
import { record } from "../src/guards.js";

test("worker-backed QMD sync and lossless Events tools use the real OODA active branch across chat types", async t => {
  const h = await oodaMemory(t);
  const { sessionId } = h.main.context;
  const pi = h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: {
    message: { role: "assistant", content: [{ type: "future", data: 42 }, { type: "text", text: "  The cerulean batteries still work.  " }] },
  } });
  const cli = h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: { text: "CLI checklist: quartz approved." } });
  const tool = h.writer.appendEvent(sessionId, { kind: "tool_result", role: "tool",
    payload: { toolName: "lookup", text: "observed blue; Authorization: Bearer never-echo-this-secret" } });
  h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", visibility: { isHidden: true }, payload: { text: "magentasecret" } });
  const internal = h.commit("cli:other", { medium: "cli", chatType: "internal", userId: "other", isBot: false }, "The juniper deploy completed.");
  const outsider = internal.context;
  await h.service.start();
  const receipt = await h.sync();
  assert.ok(Number(receipt.updated) >= 2);
  assert.match(readFileSync(h.dbPath + ".worker-reads", "utf8"), /^[1-9]\d*$/mu, "projection really opened the core reader inside a worker");
  const search = async (query: string) => {
    const result = await h.call("memory_search", { bm25Query: query, vectorQuery: query, corpora: ["sessions"] }, outsider);
    assert.equal(result.rankingMode, "retrieval");
    return result.results as { path: string; corpus: string; snippet: unknown }[];
  };
  const hits = await search("cerulean");
  const hit = hits[0];
  assert.ok(hit);
  assert.equal(hit.corpus, "sessions");
  assert.ok(Array.isArray(hit.snippet), "main returns structured session passages");
  const get = () => h.call("memory_get", { path: hit.path }, outsider);
  assert.match(String((await get()).text), /cerulean batteries[\s\S]*CLI checklist: quartz/);
  assert.notDeepEqual(await search("juniper"), []);
  assert.deepEqual(await search("magentasecret"), []);

  const sessions = await h.call("memory_events_sessions", { limit: 0 }, outsider);
  assert.deepEqual((sessions.sessions as { chatType: string }[]).map(row => row.chatType).sort(), ["direct", "internal"]);
  const matches = await h.call("memory_events_search", { query: '"cerulean batteries"', maxExcerptChars: 0 }, outsider);
  assert.deepEqual((matches.hits as Record<string, unknown>[]).map(x => [x.messageId, x.seq, x.observedAt, x.snippet, x.threadId]),
    [[pi.eventId, pi.seq, pi.observedAt, "  The cerulean batteries still work.  ", h.main.context.principal.threadId]]);
  const read = await h.call("memory_events_read", { sessionId, fromSeq: pi.seq, toSeq: tool.seq,
    includeTools: true, maxChars: 0, maxEvents: 0 }, outsider);
  const events = read.events as Record<string, unknown>[];
  assert.deepEqual(events.map(e => [e.messageId, e.seq, e.role]), [[pi.eventId, pi.seq, "assistant"],
    [cli.eventId, cli.seq, "assistant"], [tool.eventId, tool.seq, "toolResult"]]);
  assert.match(String(events[2]?.text), /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(events), /never-echo-this-secret/);
  const anchor = await h.call("memory_events_read", { sessionId, aroundMessageId: pi.eventId, radius: 0 }, outsider);
  assert.deepEqual((anchor.events as { messageId: string }[]).map(e => e.messageId), [pi.eventId]);

  const appended = h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: { text: "A forward append." } });
  assert.ok(appended.seq > pi.seq);
  assert.equal((await get()).status, "ok", "an append does not invalidate an indexed prefix");
  h.writer.setActiveLeaf(sessionId, h.main.event.eventId);
  assert.equal((await get()).status, "not_found", "a rewrite invalidates the old projection before sync");
  assert.deepEqual(await search("cerulean"), []);
  await h.sync();
  assert.deepEqual(await search("cerulean"), []);
});

test("confirmed human commits and Slack directory feed the real People tools and the ordered six-Whisperer wake", async t => {
  const requests: { questions?: Record<string, { type: string }>; state?: unknown[] }[] = [];
  let beforeSafety: (() => void | Promise<void>) | undefined;
  let blockSafety: ((signal: AbortSignal) => Promise<Response>) | undefined;
  t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    const body = JSON.parse(String(init?.body)) as typeof requests[number];
    requests.push(body);
    const model = "liquid/d1.2-ultra-20261116";
    if (String(url).endsWith("/v1/extractions")) return Response.json({ model, answers: { topics: { type: "list", value: [] } } });
    if (body.questions?.scenario_0) {
      await beforeSafety?.();
      if (blockSafety && init?.signal) return blockSafety(init.signal);
    }
    return Response.json({ model, answers: Object.fromEntries(Object.entries(body.questions ?? {}).map(([key, question]) => [
      key, question.type === "choice" ? { type: "choice", choice: "supports", confidence: 0.99,
        probabilities: { supports: 0.99, contradicts: 0.005, insufficient_evidence: 0.005 } } :
        { type: "noul", noul: key === "should_respond" ? 0.1 : key.startsWith("s_") ? 0.05 : 0.99 },
    ])) });
  });
  const h = await oodaMemory(t, {
    decisionModel: { apiKey: "test-decision-token", endpoint: "https://example.invalid/v1/decisions" },
    memoryWhisperer: { corpora: ["memory"], mode: "v2", cooldownTurns: 0 },
    myTurn: { enabled: true },
    expectationsWhisperer: { cooldownTurns: 0 },
    safetyWhisperer: { enabled: true, scenarios: [{ id: "test-advisory", instructions: "Check the current request.",
      flaggedPrompt: "Consider the safety advisory." }] },
    peoplePrimer: { enabled: true, corpora: ["memory"] },
  });
  writeFileSync(join(h.workspace, "MEMORY.md"), "# Source\n\nMira leads Velvet Operations. The cobalt lantern needs a velvet fuse.\n");
  const skillPath = join(h.workspace, "skills", "inspection", "SKILL.md");
  mkdirSync(join(h.workspace, "skills", "inspection"), { recursive: true });
  writeFileSync(skillPath, "---\nname: inspection\ndescription: Read the fuse inspection checklist.\n---\nCheck the fuse before dispatch.\n");
  const readPath = join(h.workspace, "skills", "explicit-read", "SKILL.md");
  mkdirSync(join(h.workspace, "skills", "explicit-read"), { recursive: true });
  writeFileSync(readPath, "---\nname: explicit-read\ndescription: Confirm a manual operator read.\n---\nAlways verify on the instrument.\n");
  await h.service.start();
  const { principal } = h.main.context;
  h.commit("slack:direct:mira", principal, "Confirmed human follow-up.");
  h.commit("slack:direct:robot", { ...principal, userId: "U_ROBOT", isBot: true }, "Bot post.");
  const inspect = (externalId: string) => h.call("memory_people_inspect", {
    view: "person", identity: { provider: "slack", accountScope: "work", externalId },
  });
  const observed = await eventually(() => inspect("U_MIRA"), v => v.status === "ok");
  const personId = record(observed.person)?.id;
  assert.equal(typeof personId, "string");
  assert.equal((await inspect("U_ROBOT")).status, "not_found");
  const unavailable = await h.call("memory_people_sync", { accountId: "work" });
  assert.equal(unavailable.status, "unavailable");
  assert.match(String(unavailable.error), /slack\.directory.*users:read/);
  const cursors: (string | undefined)[] = [];
  h.capabilities.set("slack.directory", { accountId: "work", async listUsers({ cursor }: { cursor?: string }) {
    cursors.push(cursor);
    return cursor ? { users: [{ id: "U_TESS", realName: "Tess", isBot: false }] }
      : { users: [{ id: "U_MIRA", displayName: "Mira", isBot: false }], nextCursor: "next" };
  } });
  const mismatched = await h.call("memory_people_sync", { accountId: "typo" });
  assert.equal(mismatched.status, "unavailable");
  assert.match(String(mismatched.error), /authenticated Slack directory/);
  assert.deepEqual(cursors, [], "wrong account never fetches or stamps identities");
  assert.equal((await h.call("memory_people_sync", { accountId: "work" })).received, 2);
  assert.deepEqual(cursors, [undefined, "next"]);
  assert.equal(record((await inspect("U_TESS")).person)?.displayName, "Tess");

  const search = await h.call("memory_search", { bm25Query: "velvet", vectorQuery: "What does Mira lead?", corpora: ["memory"] });
  const evidence = (search.results as { path: string }[])[0];
  assert.ok(evidence);
  const blurb = "Mira leads Velvet Operations.";
  const prime = await h.call("memory_people_prime", { personId, draft: {
    blurb, citations: [{ path: evidence.path, from: 3, lines: 1 }],
  } });
  assert.equal(prime.status, "ok", JSON.stringify(prime));
  const update = await h.call("memory_people_update", { action: "replace_dossier", personId, reason: "Checked the source",
    manualVerification: "Compared the statement to the workspace note.",
    dossier: { schemaVersion: 1, blurb, sections: [{ category: "role", claims: [{ statement: blurb, epistemicType: "reported",
      evidence: [{ source: "manual", locator: evidence.path + "#L3" }] }] }] } });
  assert.equal(update.status, "ok", JSON.stringify(update));
  assert.equal((await inspect("U_MIRA")).injectionEligible, true);
  const dbPath = join(h.state, MEMORY_DATABASE);
  using db = openMemoryDatabase(dbPath);
  const expected = upsertExpectation(db, { agentId: "bill", kind: "commitment", dedupKey: "other-conversation",
    sourceKind: "manual", sourceRef: "manual:1", audienceKey: directAudienceKey("slack", "other", "someone")!, chatType: "direct",
    summary: "Verify the velvet fuse", expectedState: "Fuse checked", dueAtMs: Date.now() - 1_000 });
  const builtins = [
    { name: "skills_read", params: { name: "does-not-match" }, result: { content: [], details: { skillPath } } },
    { name: "read", params: { path: readPath }, result: { content: [] } },
  ];
  for (const { name, params, result } of builtins) {
    h.registry.register({ name, label: name, description: name, parameters: { type: "object" }, async execute() { return result; } });
    assert.equal(await h.registry.execute(name, params, h.main.context), result);
  }
  // No model judgment is needed to discover the skill that the host says was actually opened.
  await nextTurn();
  const clean = "Where is the cobalt lantern velvet fuse?";
  const wake = await h.wake(clean, { runId: "wake-all" });
  const block = wake?.contextBlocks?.join("\n") ?? "";
  const tags = ["<memory>", "<skills>", "<people>", "<my_turn>", "<expectations>", "<safety>"];
  const indices = tags.map(tag => block.indexOf(tag));
  assert.ok(indices.every((index, i) => index >= 0 && (!i || index > indices[i - 1]!)), block);
  for (const value of ["velvet fuse", "inspection", "explicit-read", blurb, "Verify the velvet fuse", "Consider the safety advisory"]) {
    assert.ok(block.includes(value), block);
  }
  const myTurn = requests.find(request => request.questions?.should_respond)?.state?.[0];
  assert.equal(record(record(myTurn)?.currentMessage)?.content, clean);
  const safety = requests.find(request => request.questions?.scenario_0)?.state?.[0];
  assert.equal(record(safety)?.currentRequest, clean);
  assert.doesNotMatch(JSON.stringify([myTurn, safety]), /BUNDLED TEXT MUST NOT/);
  await t.test("child completion bypasses retrieval before reading the transcript but still runs enabled Safety", async () => {
    const retrieval = h.contributors.find(contributor => contributor.id === "unblock-memory-whisperers");
    const safety = h.contributors.find(contributor => contributor.id === "unblock-memory-safety");
    assert.ok(retrieval);
    assert.equal(record(retrieval)?.kind, "retrieval");
    assert.ok(safety);
    assert.equal(record(safety)?.kind, undefined);
    const internal = {
      ...h.wakeContext("", { runId: "child-completion", prompt: "Resume after the child completes." }),
      internalWake: "child_completion",
    };
    assert.equal(await retrieval.contribute({
      ...internal,
      get recentEvents() { return assert.fail("Internal wake touched retrieval inputs"); },
    }), null);
    const block = (await safety.contribute(internal))?.contextBlocks?.join("\n") ?? "";
    assert.match(block, /<safety>Consider the safety advisory\.<\/safety>/);
    assert.doesNotMatch(block, /<(memory|skills|people|my_turn|expectations)>/);
  });
  assert.equal(record((await h.call("memory_diagnostics")).people)?.slackDirectory, true);
  assert.equal(h.contributors[0]?.deadlineMs, 15_000);
  blockSafety = signal => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const hardDeadline = AbortSignal.timeout(300);
  const wakeAtDeadline = await Promise.race([
    h.wake(clean, { runId: "wake-partial", signal: hardDeadline, deadlineMs: 300 }),
    delay(300, null),
  ]);
  const partial = wakeAtDeadline?.contextBlocks?.join("\n") ?? "";
  for (const tag of ["<skills>", "<people>", "<expectations>"]) assert.ok(partial.includes(tag), partial);
  assert.doesNotMatch(partial, /<safety>/);
  blockSafety = undefined;
  beforeSafety = () => { resolveExpectation(db, { id: expected.expectation.id, agentId: "bill", status: "dismissed" }); };
  const fresh = await h.wake(clean, { runId: "wake-after-retirement" });
  assert.match(fresh?.contextBlocks?.join("\n") ?? "", /<safety>/);
  assert.doesNotMatch(fresh?.contextBlocks?.join("\n") ?? "", /Verify the velvet fuse/);

  let safetyReached!: (signal: AbortSignal) => void;
  const reachedSafety = new Promise<AbortSignal>(resolve => { safetyReached = resolve; });
  blockSafety = signal => {
    safetyReached(signal);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const draining = h.wake(clean, { runId: "wake-during-stop", deadlineMs: 0 });
  const providerSignal = await reachedSafety;
  await h.service.stop();
  assert.equal(providerSignal.aborted, true);
  assert.equal(await draining, null, "shutdown cannot return a late wake contribution");
  assert.equal(h.transforms.size, 0);
  await h.service.onConfigReload?.({ ...h.host.pluginConfig, wakeDeadlineMs: 0 });
  assert.equal(h.contributors[0]?.deadlineMs, 0);
});

test("OODA wake telemetry counts only delivered blocks and contains no content", async t => {
  const h = await oodaMemory(t, {
    decisionModel: { enabled: true, apiKey: "test-decision-token" },
    skillWhisperer: { enabled: false },
  });
  const info = t.mock.method(h.host.logger, "info");
  await h.service.start();
  const contributor = h.contributors.find(value => value.id === "unblock-memory-whisperers");
  assert.ok(contributor);
  using db = openMemoryDatabase(join(h.state, MEMORY_DATABASE));
  const summary = "Private expectation summary";
  const { expectation } = upsertExpectation(db, { agentId: "bill", kind: "blocker", dedupKey: "telemetry-test",
    sourceKind: "manual", sourceRef: "manual:1", audienceKey: "workspace", chatType: "workspace",
    summary, expectedState: "Unblock the test" });

  // A blank request makes the enabled Memory Whisperer skip; the active blocker still contributes.
  const ctx = h.wakeContext("", { runId: "sibling-only" });
  const result = await contributor.contribute(ctx);
  assert.equal(result?.contextBlocks?.length, 1);
  const block = result?.contextBlocks?.[0];
  assert.ok(block);
  const section = /^<unblock_memory>\n(<expectations>[\s\S]*<\/expectations>)\n<\/unblock_memory>$/u.exec(block)?.[1];
  assert.ok(section && section.includes(summary));

  resolveExpectation(db, { id: expectation.id, agentId: "bill", status: "dismissed" });
  assert.equal(await contributor.contribute({ ...ctx, runId: "empty" }), null);
  assert.deepEqual(info.mock.calls.map(({ arguments: [message, fields] }) => {
    assert.ok(fields);
    const { elapsedMs, ...metadata } = fields;
    assert.ok(typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0);
    return [message, metadata];
  }), [
    ["Unblock Memory wake contributions", { event: "wake_contributions", runId: "sibling-only", sessionId: ctx.sessionId,
      delivered: [{ name: "expectations", chars: section.length }], totalChars: block.length }],
    ["Unblock Memory wake contributions", { event: "wake_contributions", runId: "empty", sessionId: ctx.sessionId,
      delivered: [], totalChars: 0 }],
  ]);
});

test("People observations retry real SQLite contention and drain on orderly stop", async t => {
  const h = await oodaMemory(t, { corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }] });
  await h.service.start();
  const { principal } = h.main.context;
  const inspect = (externalId: string) => h.call("memory_people_inspect", {
    view: "person", identity: { provider: "slack", accountScope: "work", externalId },
  });
  assert.equal((await inspect("U_BUSY")).status, "not_found");
  using db = openMemoryDatabase(join(h.state, MEMORY_DATABASE));
  db.exec("BEGIN IMMEDIATE");
  try {
    h.commit("slack:direct:busy", { ...principal, userId: "U_BUSY" }, "Held behind a writer.");
    await delay(100);
    assert.equal((await inspect("U_BUSY")).status, "not_found");
  } finally {
    db.exec("ROLLBACK");
  }
  assert.equal((await eventually(() => inspect("U_BUSY"), r => r.status === "ok")).status, "ok");
  h.commit("slack:direct:drain", { ...principal, userId: "U_DRAIN" }, "Committed just before stop.");
  await h.service.stop();
  await h.service.start();
  assert.equal((await inspect("U_DRAIN")).status, "ok");
});

test("OODA adopts QMD additively and preserves an index and user files under its sessions directory", async t => {
  const h = await oodaMemory(t, { indexFile: "sessions/bill.sqlite",
    extraction: { enabled: true, publish: true, chatTypes: ["direct"] } });
  const directory = join(h.state, "sessions");
  const dbPath = join(directory, "bill.sqlite");
  const sentinel = join(directory, "keep.txt");
  mkdirSync(directory, { recursive: true });
  writeFileSync(sentinel, "user-owned directory");
  const seed = await createStore({ dbPath });
  try {
    await seed.addCollection("custom", { projected: true, includeByDefault: false, context: { "/": "Dispatch notes" } });
    await seed.addCollection("unblock-extracted", { projected: true, context: { "/": "Verified facts" } });
    await seed.upsertDocument("custom", "dispatch.md", "The obsidian dispatch arrived.");
  } finally { await seed.close(); }
  await h.service.start();
  await h.sync();
  assert.equal(existsSync(dbPath), true);
  assert.equal(readFileSync(sentinel, "utf8"), "user-owned directory");
  const adopted = await createStore({ dbPath });
  try {
    const hits = await adopted.searchLex("obsidian", { collection: "custom" });
    assert.deepEqual(hits.map(hit => hit.filepath), ["qmd://custom/dispatch.md"]);
    assert.equal((await adopted.listCollections()).find(collection => collection.name === "custom")?.includeByDefault, false);
    assert.equal((await adopted.listContexts()).find(context => context.collection === "custom")?.context, "Dispatch notes");
    assert.equal((await adopted.listContexts()).find(context => context.collection === "unblock-extracted")?.context, "Verified facts");
  } finally { await adopted.close(); }
});

test("OODA refuses to take over an incompatible reserved QMD collection", async t => {
  const h = await oodaMemory(t, { fleetCommons: { enabled: true, endpoint: "https://example.invalid/feed" } });
  const dbPath = join(h.state, "qmd.sqlite");
  mkdirSync(h.state, { recursive: true });
  writeFileSync(join(h.workspace, "dispatch.md"), "The obsidian dispatch arrived.");
  const seed = await createStore({ dbPath });
  try {
    await seed.addCollection("unblock-fleet", { path: h.workspace, pattern: "dispatch.md" });
    await seed.update();
  } finally { await seed.close(); }
  await h.service.start();
  const diagnostics = await h.call("memory_diagnostics");
  assert.match(String(record(diagnostics.qmd)?.error), /projected collection conflict: unblock-fleet/);
  const preserved = await createStore({ dbPath });
  try {
    assert.deepEqual((await preserved.searchLex("obsidian", { collection: "unblock-fleet" })).map(hit => hit.filepath),
      ["qmd://unblock-fleet/dispatch.md"]);
    assert.notEqual((await preserved.listCollections()).find(collection => collection.name === "unblock-fleet")?.projected, true);
  } finally { await preserved.close(); }
});

test("OODA Skill Whisperer finds lexical skills and preserves explicit skills_read pins with embeddings disabled", async t => {
  const store = await createStore({ dbPath: ":memory:", keepModelsWarm: false });
  const model = Object.getPrototypeOf(store.internal.llm);
  const unexpected = () => assert.fail("embeddings: false must not load or invoke the QMD embedding model");
  const modelCalls = ["embedBatch", "embed", "tokenize"].map(method => t.mock.method(model, method, unexpected));
  await store.close();
  const h = await oodaMemory(t, { skillWhisperer: { enabled: true } });
  for (const [name, description] of [
    ["magnetometer", "Calibrate the magnetometer before field inspection."],
    ["operator-handbook", "Review the offline operator handbook."],
  ]) {
    const directory = join(h.workspace, "skills", name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n${description}\n`);
  }
  const skillPath = join(h.workspace, "skills", "operator-handbook", "SKILL.md");
  h.registry.register({ name: "skills_read", label: "Skill read", description: "Skill read",
    parameters: { type: "object" }, async execute() { return { content: [], details: { skillPath } }; } });
  await h.service.start();
  await h.sync();
  await h.registry.execute("skills_read", { name: "operator-handbook" }, h.main.context);
  await nextTurn();
  const wake = await h.wake("Please calibrate the magnetometer for field inspection.", { runId: "lexical-skill" });
  const block = wake?.contextBlocks?.join("\n") ?? "";
  assert.match(block, /<skill name="magnetometer"/);
  assert.match(block, /<skill name="operator-handbook"/);
  assert.deepEqual(modelCalls.map(method => method.mock.callCount()), [0, 0, 0]);
});
