// Steward expectations, part 2 of 2: the paged resolution-sweep window, source availability (stale, cold-archived and
// missing transcript DBs) and its watermarks, chronological verdict merging, and rewrite / publication-boundary races.
// Part 1 (extraction, due sweep, sweep scoping, Captain's Log resolver) is tests/steward-expectations.test.ts.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { EXPECTATIONS_KIND, type ExpectationSweep } from "../src/steward-expectations.js";
import { insertSession } from "./helpers/session-database.js";
import { fixture, INTERVAL, MINUTE, noEvidence, START, type SweepPrompt } from "./helpers/steward-expectations.js";

test("an empty or ungrounded sweep retries a newly active item's unjudged evidence", async t => {
  let attempt = 0;
  const f = fixture(t, { sweep: prompt => {
    if (++attempt === 1) return { judgments: [] };
    const session = prompt.sessions[0]!;
    return { judgments: [{ ref: "e1", verdict: "kept", surpriseScore: 0, resolutionNote: "Shipped.",
      sessionRefs: [attempt === 2 ? "missing" : session.ref], evidenceTimestamp: session.messages[0]!.at }] };
  } });
  const item = f.expect({ nowMs: START - 60 * MINUTE, audienceKey: "channel:slack:workspace:native-ops", chatType: "channel" });
  f.seed("ops", "Shipped.", "channel", START - MINUTE);
  for (let pass = 0; pass < 2; pass++) {
    await f.run({ sweepAfterMinutes: 24 * 60 });
    const watermark = JSON.parse(f.item()!.artifactJson!);
    assert.equal(watermark.sweptAtMs[item.id], undefined);
    assert.deepEqual(watermark.heldItems, [item.id]);
    assert.equal(f.rows().find(row => row.id === item.id)?.status, "open");
    f.advance(INTERVAL);
  }
  await f.run({ sweepAfterMinutes: 24 * 60 });
  assert.equal(attempt, 3, "the item was retried without fresh transcript activity or a deadline");
  assert.equal(f.rows().find(row => row.id === item.id)?.status, "kept");
  assert.equal(JSON.parse(f.item()!.artifactJson!).heldItems, undefined);
});

test("ambiguous sweep judgments keep their evidence marks and yield the next capped slot", async t => {
  for (const invalid of ["no_evidence first", "no_evidence last", "nonexistent timestamp"] as const) {
    await t.test(invalid, async t => {
      const attempts: string[] = [];
      const f = fixture(t, { sweep: prompt => {
        const [item] = prompt.expectations;
        const session = prompt.sessions[0]!;
        attempts.push(item!.summary);
        const kept = { ref: item!.ref, verdict: "kept", surpriseScore: 0, resolutionNote: "Shipped.",
          sessionRefs: [session.ref], evidenceTimestamp: session.messages[0]!.at } as const;
        const judgment = { ...kept, sessionRefs: [...kept.sessionRefs] };
        if (item!.summary === "Later item") return { judgments: [judgment] };
        if (invalid === "nonexistent timestamp") {
          return { judgments: [{ ...judgment, evidenceTimestamp: new Date(START - 2 * MINUTE).toISOString() }] };
        }
        const [absent] = noEvidence(prompt).judgments;
        return { judgments: invalid === "no_evidence first" ? [absent!, judgment] : [judgment, absent!] };
      } });
      const first = f.expect({ summary: "Earlier item", dueAtMs: START - 10 * MINUTE });
      const later = f.expect({ dedupKey: "manual:later", summary: "Later item", dueAtMs: START - 5 * MINUTE });
      f.seed("ops", "Shipped.", "channel", START - MINUTE);
      await f.run({ extract: false, maxSweepItems: 1 });
      assert.equal(f.rows().find(row => row.id === first.id)?.status, "open");
      assert.equal(JSON.parse(f.item()!.artifactJson!).sweptAtMs[first.id], undefined);
      f.advance(INTERVAL);
      await f.run({ extract: false, maxSweepItems: 1 });
      assert.deepEqual(attempts, ["Earlier item", "Later item"]);
      assert.equal(f.rows().find(row => row.id === later.id)?.status, "kept");
    });
  }
});

test("the resolution sweep pages its complete window under maxCharsPerSession before sweptAtMs advances", async t => {
  const tail = "Shipped the Acme invoice fix; invoices render correctly now.";
  const f = fixture(t, { sweep: noEvidence });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", `${"A".repeat(200)} unrelated preamble`, "channel", START - 30 * MINUTE);
  f.seed("ops", tail, "channel", START - 5 * MINUTE, 2);
  await f.run({ extract: false, maxCharsPerSession: 20 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.ok(sweeps.length > 1, "the window is judged in several budget-sized pages");
  for (const sweep of sweeps) {
    const chars = sweep.sessions.flatMap(session => session.messages).reduce((sum, message) => sum + message.text.length, 0);
    assert.ok(chars <= 20, `each page honors the configured budget (${chars})`);
  }
  assert.ok(sweeps.flatMap(sweep => sweep.sessions.flatMap(session => session.messages.map(m => m.text))).join("").includes(tail),
    "the tail message past the budget is still judged, page by page");
  assert.equal(JSON.parse(f.item()!.artifactJson!).sweptAtMs[item.id], START, "advanced only after the whole window was judged");
});

test("a stale session defers sweptAtMs for its own audience's items only, until its window is readable", async t => {
  const f = fixture(t, { sweep: noEvidence });
  const ops = f.expect({ dedupKey: "ops", summary: "Ship the ops fix", dueAtMs: START - 10 * MINUTE,
    audienceKey: "channel:slack:workspace:native-ops", chatType: "channel" });
  const quiet = f.expect({ dedupKey: "quiet", summary: "Quiet item", dueAtMs: START - 10 * MINUTE,
    audienceKey: "channel:slack:workspace:native-quiet", chatType: "channel" });
  const db = f.database();
  db.exec("CREATE TABLE session_transcript_index_state (session_id TEXT PRIMARY KEY, indexed_seq INTEGER, needs_rebuild INTEGER)");
  f.seed("ops", "Shipped the ops fix.", "channel", START - 5 * MINUTE);
  db.exec("INSERT INTO session_transcript_index_state VALUES ('ops',1,1)");
  assert.equal((await f.run({ extract: false })).swept, 0);
  const marks = () => JSON.parse(f.item()!.artifactJson!).sweptAtMs as Record<string, number>;
  assert.deepEqual(marks(), { [quiet.id]: START }, "the unreadable audience's item keeps its mark");

  f.advance(INTERVAL);
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 0");
  assert.equal((await f.run({ extract: false })).swept, 1);
  const sweep = f.prompts.find(prompt => prompt.kind === "sweep");
  assert.match(JSON.stringify(sweep), /Shipped the ops fix/u, "the deferred evidence is judged once readable");
  assert.equal(marks()[ops.id], START + INTERVAL);
});

test("a negative capture time is never persisted, and one already on disk is recovered as the epoch", async t => {
  const f = fixture(t);
  f.seed("ops", "We will ship the Acme invoice fix by Friday.");
  // A lookback reaching before the epoch opens the window at 0, never at a negative time.
  const lookbackMinutes = Math.ceil(START / MINUTE) + 60 * 24 * 365;
  assert.equal((await f.run({ lookbackMinutes, maxSessionsPerRun: 1 })).status !== "failed", true);
  const persisted = JSON.parse(f.item()!.artifactJson!);
  assert.ok(persisted.lastCapturedAtMs >= 0);
  f.workStore.db.prepare("UPDATE work_items SET artifact_json=? WHERE kind=?").run(JSON.stringify({ ...persisted,
    lastCapturedAtMs: -42, sweptAtMs: { legacy: -7 } }), EXPECTATIONS_KIND);
  f.advance(INTERVAL);
  const recovered = await f.run({ lookbackMinutes, maxSessionsPerRun: 1 });
  assert.notEqual(recovered.status, "failed");
  assert.ok(JSON.parse(f.item()!.artifactJson!).lastCapturedAtMs >= 0);
});

test("a cold-archived session with zero hot rows holds capture time and its audience's sweptAtMs", async t => {
  const f = fixture(t);
  const frozen = f.expect({ dedupKey: "frozen", summary: "Ship the frozen fix", dueAtMs: START - 10 * MINUTE,
    audienceKey: "channel:slack:workspace:native-frozen", chatType: "channel" });
  const quiet = f.expect({ dedupKey: "quiet", summary: "Quiet item", dueAtMs: START - 10 * MINUTE,
    audienceKey: "channel:slack:workspace:native-quiet", chatType: "channel" });
  const db = f.database();
  // OpenClaw's cold-storage archiver moved every event of `frozen` out of the hot tables.
  db.exec("CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY, last_seq INTEGER, archived_at INTEGER)");
  insertSession(db, { sessionId: "frozen", chatType: "channel" });
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('frozen', 5, ?)").run(START - 30 * MINUTE);
  db.prepare("UPDATE session_windows SET ended_at = ? WHERE session_id = 'frozen'").run(START - 40 * MINUTE);
  f.seed("live", "Unrelated chatter.", "channel", START - 5 * MINUTE);
  const result = await f.run();
  assert.equal(result.swept, 0);
  const watermark = JSON.parse(f.item()!.artifactJson!);
  assert.equal(watermark.lastCapturedAtMs, START - 70 * MINUTE, "capture time holds at the window the archive may still owe");
  assert.deepEqual(watermark.sweptAtMs, { [quiet.id]: START }, "the cold audience's item keeps its mark");
  assert.equal(Object.hasOwn(watermark.sweptAtMs, frozen.id), false);
});

test("a configured but missing transcript DB is source-unavailable: sweptAtMs and capture time never advance", async t => {
  const f = fixture(t, { sweep: noEvidence });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  const first = await f.run();
  assert.equal(f.prompts.length, 0, "nothing was read, so nothing was judged");
  assert.notEqual(first.status, "failed");
  const watermark = JSON.parse(f.item()!.artifactJson!);
  assert.deepEqual(watermark.sweptAtMs, {}, "the open item is not certified as checked");
  assert.equal(watermark.lastCapturedAtMs, 0, "capture time does not advance over an unread source");
  // Once the source exists, the held window is judged.
  f.seed("public", "Shipped the Acme invoice fix.", "channel", START - 5 * MINUTE);
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.ok(f.prompts.some(prompt => prompt.kind === "sweep"));
  assert.equal(JSON.parse(f.item()!.artifactJson!).sweptAtMs[item.id], START + INTERVAL);
});

test("page verdicts stay provisional until the audience window drains: a later correction supersedes an early 'kept'", async t => {
  const f = fixture(t, { sweep: ruleJudge([[/failed/u, "broken"], [/shipped/u, "kept"]]) });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE, audienceKey: "channel:slack:workspace:native-ops", chatType: "channel" });
  f.seed("ops", "We shipped.", "channel", START - 30 * MINUTE);
  f.seed("ops", "Correction: failed.", "channel", START - 5 * MINUTE, 2);
  await f.run({ extract: false, maxCharsPerSession: 11 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.ok(sweeps.length >= 2, "the later page of the same window is judged for the same item");
  assert.equal(JSON.stringify(sweeps[0]).includes("provisionalVerdict"), false);
  assert.match(JSON.stringify(sweeps[1]), /"provisionalVerdict":\{"verdict":"kept"/u, "later pages see the provisional verdict");
  const row = f.rows().find(candidate => candidate.id === item.id)!;
  assert.equal(row.status, "broken", "the terminal verdict reflects the whole window");
});

test("a missing transcript DB persists its first missed window: restored at T+60m, a message from T-60m is still extracted", async t => {
  const f = fixture(t);
  assert.notEqual((await f.run({ sweep: false })).status, "failed");
  const held = JSON.parse(f.item()!.artifactJson!);
  assert.equal(held.lastCapturedAtMs, 0, "capture time is unchanged");
  assert.equal(held.resumeAtMs, START - 70 * MINUTE, "the first missed window start is persisted");
  // Restored at T+60m with a message from T-60m: a fresh 70-minute lookback would open at T-10m and miss it.
  f.seed("restored", "We will ship the Acme invoice fix by Friday.", "channel", START - 60 * MINUTE);
  f.advance(INTERVAL);
  await f.run({ sweep: false });
  const extraction = f.prompts.find(prompt => prompt.kind === "extract");
  assert.match(JSON.stringify(extraction), /We will ship the Acme invoice fix by Friday/u);
  const watermark = JSON.parse(f.item()!.artifactJson!);
  assert.equal(watermark.resumeAtMs, undefined, "the completed read spends the hold");
  assert.equal(watermark.lastCapturedAtMs, START + INTERVAL);
});

type JudgeVerdict = Exclude<ExpectationSweep["judgments"][number]["verdict"], "no_evidence">;
/**
 * A naive page judge: the first rule whose keyword is on the page wins, citing the session and the "at" of the message
 * that holds it. With no match it explicitly checks the page without offering a new verdict.
 */
function ruleJudge(rules: readonly (readonly [RegExp, JudgeVerdict])[]) {
  return (prompt: SweepPrompt): ExpectationSweep => {
    for (const [pattern, verdict] of rules) {
      for (const session of prompt.sessions) {
        const message = session.messages.find(candidate => pattern.test(candidate.text));
        if (message) return { judgments: [{ ref: "e1", verdict, surpriseScore: 0.5, resolutionNote: `Judged ${verdict}.`,
          sessionRefs: [session.ref], evidenceTimestamp: message.at }] };
      }
    }
    return noEvidence(prompt);
  };
}
const keywordJudge = ruleJudge([[/Rolled back/u, "broken"], [/Shipped/u, "kept"]]);

test("paged sweep verdicts merge chronologically: an earlier-timestamped 'Shipped' on page 2 never overrides a later 'Rolled back'", async t => {
  const f = fixture(t, { sweep: keywordJudge });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  // Page 1 (12-char budget): "Plan noted." (T-50m) and "Rolled back." (T-5m); page 2: "Shipped." (T-40m).
  f.seed("ops-b", "Plan noted.", "channel", START - 50 * MINUTE);
  f.seed("ops-b", "Shipped.", "channel", START - 40 * MINUTE, 2);
  f.seed("ops-a", "Rolled back.", "channel", START - 5 * MINUTE);
  await f.run({ extract: false, maxCharsPerSession: 12 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.equal(sweeps.length, 2);
  assert.match(JSON.stringify(sweeps[0]), /Rolled back/u);
  assert.match(JSON.stringify(sweeps[1]), /Shipped/u);
  assert.deepEqual((sweeps[1]!.expectations[0] as { provisionalVerdict?: unknown }).provisionalVerdict,
    { verdict: "broken", evidenceTimestamp: new Date(START - 5 * MINUTE).toISOString(), summary: "Judged broken." },
    "later pages carry the provisional verdict's evidence time");
  assert.ok(f.systems.some(system => /decide by message "at" timestamps, never by the order sessions are supplied/u.test(system)),
    "the prompt orders evidence by message time, not page order");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the later event (T-5m) holds");
});

test("a session rewritten between sweep pages discards its audience's provisional verdicts and holds sweptAtMs", async t => {
  let rewrite: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { rewrite?.(); rewrite = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  f.seed("ops", "Unrelated chatter.", "channel", START - 5 * MINUTE, 2);
  // During page 1's judgment the host replaces seq 1 and advances the session's rewrite generation.
  rewrite = () => {
    const db = f.database();
    db.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'ops' AND seq = 1").run(JSON.stringify(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Rolled back." }] } }));
    db.prepare("INSERT OR REPLACE INTO transcript_rewrite_watermarks VALUES ('ops', 'generation-2')").run();
  };
  await f.run({ extract: false, maxCharsPerSession: 12 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.match(JSON.stringify(sweeps[0]), /Shipped/u, "page 1 judged the pre-rewrite evidence");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' on evidence that no longer exists is not committed");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  // The next pass re-reads the window from scratch and judges the rewritten evidence.
  f.advance(INTERVAL);
  await f.run({ extract: false, maxCharsPerSession: 12 });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken");
});

/** Runs a 12-char paged sweep over `seeds` (`[session, text, minutesBeforeStart, seq]`) and returns the item's status. */
async function pagedVerdict(t: TestContext, rules: readonly (readonly [RegExp, JudgeVerdict])[],
  seeds: readonly (readonly [string, string, number, number])[], pages: readonly RegExp[]) {
  const f = fixture(t, { sweep: ruleJudge(rules) });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  for (const [session, text, minutes, seq] of seeds) f.seed(session, text, "channel", START - minutes * MINUTE, seq);
  await f.run({ extract: false, maxCharsPerSession: 12 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, pages.length);
  for (const [i, page] of pages.entries()) assert.match(sweeps[i]!, page, `page ${i + 1} holds ${page}`);
  return f.rows().find(row => row.id === item.id)!.status;
}

const RULES = [[/Rolled back/u, "broken"], [/Shipped/u, "kept"], [/Pending/u, "still_open"]] as const;

test("a grounded still_open@T-5m on page 1 is never overridden by an earlier kept@T-40m on page 2", async t => {
  assert.equal(await pagedVerdict(t, RULES,
    [["ops-b", "Plan noted.", 50, 1], ["ops-b", "Shipped.", 40, 2], ["ops-a", "Pending.", 5, 1]],
    [/Pending/u, /Shipped/u]), "open", "the later still_open holds: kept is not committed");
});

test("a conflicting terminal verdict at the same evidence timestamp never overwrites the provisional one", async t => {
  assert.equal(await pagedVerdict(t, RULES,
    [["ops-b", "Plan noted.", 50, 1], ["ops-b", "Shipped.", 5, 2], ["ops-a", "Rolled back.", 5, 1]],
    [/Rolled back/u, /Shipped/u]), "broken", "a tie keeps the earlier-judged verdict");
});

test("still_open citing T-40m never erases broken@T-20m because unrelated chatter on its page is at T-5m", async t => {
  assert.equal(await pagedVerdict(t, RULES,
    [["ops-b", "Plan noted.", 50, 1], ["ops-b", "Pending.", 40, 2], ["ops-a", "Rolled back.", 20, 1], ["ops-a", "Chatter.", 5, 2]],
    [/Rolled back/u, /Pending.*Chatter|Chatter.*Pending/u]), "broken", "the cited message time decides, not the page maximum");
});

test("a rewrite landing during the final page's judgment discards its audience's verdict and holds sweptAtMs", async t => {
  let rewrite: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { rewrite?.(); rewrite = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  // The only (so final) page's model call: the host replaces the supporting message and advances the generation.
  rewrite = () => {
    const db = f.database();
    db.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'ops' AND seq = 1").run(JSON.stringify(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Rolled back." }] } }));
    db.prepare("INSERT OR REPLACE INTO transcript_rewrite_watermarks VALUES ('ops', 'generation-2')").run();
  };
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [prompt.prompt] : []);
  assert.equal(sweeps.length, 1);
  assert.match(JSON.stringify(sweeps[0]), /Shipped/u, "the final page judged the pre-rewrite evidence");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' on replaced evidence is not committed");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the rewritten evidence");
});

test("an undated same-status corroboration on a later page never overwrites the dated winner's note or score", async t => {
  const f = fixture(t, { sweep: prompt => {
    const page = prompt.sessions.flatMap((session, i) => session.messages.map(message => ({ ...message, ref: `s${i + 1}` })));
    const shipped = page.find(message => /Shipped/u.test(message.text));
    if (shipped) return { judgments: [{ ref: "e1", verdict: "kept", surpriseScore: 0, resolutionNote: "Current release shipped.",
      sessionRefs: [shipped.ref], evidenceTimestamp: shipped.at }] };
    const old = page.find(message => /Old attempt/u.test(message.text));
    return { judgments: old ? [{ ref: "e1", verdict: "kept", surpriseScore: 1, resolutionNote: "Old attempt.", sessionRefs: [old.ref] }] : [] };
  } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  // Page 1 (12-char budget): "Plan noted." (T-50m) and "Shipped." (T-5m); page 2: "Old attempt." (T-40m).
  f.seed("ops-b", "Plan noted.", "channel", START - 50 * MINUTE);
  f.seed("ops-b", "Old attempt.", "channel", START - 40 * MINUTE, 2);
  f.seed("ops-a", "Shipped.", "channel", START - 5 * MINUTE);
  await f.run({ extract: false, maxCharsPerSession: 12 });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 2);
  assert.match(sweeps[0]!, /Shipped/u);
  assert.match(sweeps[1]!, /Old attempt/u);
  const row = f.rows().find(candidate => candidate.id === item.id)!;
  assert.deepEqual([row.status, row.resolutionNote, row.surpriseScore], ["kept", "Current release shipped.", 0],
    "the dated winner is one atomic record: the undated corroboration adds no note or score");
});

/** A one-page sweep whose host snapshot changes between its boundary scan and freshness check. */
async function rewriteBeforeCommit(t: TestContext, text: string) {
  const f = fixture(t, { sweep: ruleJudge(RULES) });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", text, "channel", START - 30 * MINUTE);
  const prepare = DatabaseSync.prototype.prepare;
  let rewrites = 0;
  const mocked = t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql === "PRAGMA data_version" && this !== f.workStore.db) {
      const get = statement.get.bind(statement);
      let reads = 0;
      t.mock.method(statement, "get", () => {
        assert.equal(f.workStore.db.isTransaction, false, "no host DB read under the memory write lock");
        if (++reads === 2 && rewrites === 0) {
          const db = f.database();
          db.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'ops' AND seq = 1").run(JSON.stringify(
            { type: "message", message: { role: "user", content: [{ type: "text", text: "Rolled back." }] } }));
          db.prepare("INSERT OR REPLACE INTO transcript_rewrite_watermarks VALUES ('ops', 'generation-2')").run();
          rewrites++;
        }
        return get();
      });
    }
    return statement;
  });
  await f.run({ extract: false });
  mocked.mock.restore();
  assert.equal(rewrites, 1, "the rewrite landed after the boundary snapshot was read");
  assert.equal(f.prompts.filter(prompt => prompt.kind === "sweep").length, 1);
  return { f, item };
}

test("a rewrite during boundary validation never commits 'kept' or advances sweptAtMs", async t => {
  const { f, item } = await rewriteBeforeCommit(t, "Shipped.");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' on replaced evidence is not committed");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the rewritten evidence");
});

test("a rewrite during boundary validation holds a still_open item's sweptAtMs", async t => {
  const { f, item } = await rewriteBeforeCommit(t, "Pending.");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
});

test("a higher-sequence in-window 'Rolled back' appended during the final model call never lets 'kept' commit", async t => {
  let append: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { append?.(); append = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  // Same generation: the host appends seq 2, timestamped after "Shipped." and within the window, mid-judgment.
  append = () => f.seed("ops", "Rolled back.", "channel", START - 5 * MINUTE, 2);
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 1);
  assert.doesNotMatch(sweeps[0]!, /Rolled back/u, "the final page was judged without the appended event");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' is not committed past unjudged evidence");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the complete evidence");
});

/**
 * Astra's Round-7 #3: the publication-boundary verifier applies the page reader's stale-index and cold-archive rules, not
 * only its hot active-index probe. `land` runs during the only (so final) page's model call.
 */
async function landsDuringFinalJudgment(t: TestContext, setup: (f: ReturnType<typeof fixture>) => void,
  land: (f: ReturnType<typeof fixture>) => void) {
  let pending: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { pending?.(); pending = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  setup(f);
  pending = () => land(f);
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 1);
  assert.match(sweeps[0]!, /Shipped/u);
  assert.doesNotMatch(sweeps[0]!, /Rolled back/u, "the final page was judged without the landed evidence");
  return { f, item };
}

test("an unindexed hot 'Rolled back' at seq 2 (active index still covers seq 1) appended during the final model call never lets 'kept' commit", async t => {
  const { f, item } = await landsDuringFinalJudgment(t, f => {
    f.database().exec(`CREATE TABLE session_transcript_index_state (session_id TEXT PRIMARY KEY, indexed_seq INTEGER, needs_rebuild INTEGER);
      INSERT INTO session_transcript_index_state VALUES ('ops', 1, 0);`);
  }, f => {
    // The host appends seq 2 to `transcript_events` before its active index catches up: no active row, indexed_seq = 1.
    f.database().prepare("INSERT INTO transcript_events VALUES ('ops', 2, ?, ?)").run(JSON.stringify(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Rolled back." }] } }), START - 5 * MINUTE);
  });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' is not committed past unindexed evidence");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  // Once the host's index catches up, the next pass judges the complete evidence.
  f.database().exec(`INSERT INTO session_transcript_active_events VALUES ('ops', 1, 2, 1);
    UPDATE session_transcript_index_state SET indexed_seq = 2 WHERE session_id = 'ops';`);
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the complete evidence");
});

test("a cold archive with an outstanding sequence arriving during the final model call never lets 'kept' commit", async t => {
  const { f, item } = await landsDuringFinalJudgment(t, f => {
    f.database().exec("CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY, last_seq INTEGER, archived_at INTEGER)");
  }, f => {
    // The host archives through seq 2 (never seen by the sweep), in the window.
    f.database().prepare("INSERT INTO session_transcript_cold_archives VALUES ('ops', 2, ?)").run(START - 2 * MINUTE);
    f.database().prepare("UPDATE session_windows SET ended_at = ? WHERE session_id = 'ops'").run(START - 3 * MINUTE);
  });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' is not committed past archived evidence");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
});

test("a cold archive the sweep already consumed past never holds the boundary", async t => {
  const { f, item } = await landsDuringFinalJudgment(t, f => {
    f.database().exec("CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY, last_seq INTEGER, archived_at INTEGER)");
    // An unrelated session archived before the window: provably nothing owed.
    insertSession(f.database(), { sessionId: "old", chatType: "channel" });
    f.database().prepare("INSERT INTO session_transcript_cold_archives VALUES ('old', 9, ?)").run(START - 10 * 24 * 60 * MINUTE);
  }, () => {});
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "kept");
});

test("a changed session whose audience was unknown when read holds every due item (Astra's channel id populated mid-judgment)", async t => {
  let pending: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { pending?.(); pending = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  // A channel session with no native channel id yet: no audience key, so the sweep consumes it unread.
  f.seed("pending-channel", "Chatter.", "channel", START - 20 * MINUTE);
  f.database().prepare("UPDATE conversations SET native_channel_id = NULL WHERE conversation_id = 'conversation-pending-channel'").run();
  pending = () => {
    f.database().prepare("UPDATE conversations SET native_channel_id = 'native-pending-channel' WHERE conversation_id = 'conversation-pending-channel'").run();
    f.seed("pending-channel", "Rolled back.", "channel", START - 5 * MINUTE, 2);
  };
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 1);
  assert.doesNotMatch(sweeps[0]!, /Rolled back|Chatter/u, "the audience-less session was never judged");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "the workspace item is not committed 'kept'");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass judges the now-attributed evidence");
});

test("an unattributed channel's unread 'Rolled back' is never consumed: its id assigned mid-judgment (no new event) never lets 'kept' commit", async t => {
  let pending: (() => void) | undefined;
  const f = fixture(t, { sweep: prompt => { pending?.(); pending = undefined; return keywordJudge(prompt); } });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops-a", "Shipped.", "channel", START - 30 * MINUTE);
  // Channel B's unread in-window evidence has no native channel id yet, so no audience key.
  f.seed("ops-b", "Rolled back.", "channel", START - 5 * MINUTE);
  f.database().prepare("UPDATE conversations SET native_channel_id = NULL WHERE conversation_id = 'conversation-ops-b'").run();
  // Its id is assigned during the final judgment, with no new event appended.
  pending = () => f.database().prepare("UPDATE conversations SET native_channel_id = 'native-ops-b' WHERE conversation_id = 'conversation-ops-b'").run();
  await f.run({ extract: false });
  const sweeps = f.prompts.flatMap(prompt => prompt.kind === "sweep" ? [JSON.stringify(prompt.prompt)] : []);
  assert.equal(sweeps.length, 1);
  assert.match(sweeps[0]!, /Shipped/u);
  assert.doesNotMatch(sweeps[0]!, /Rolled back/u, "the unattributed session was never judged");
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "open", "'kept' is not committed past unread evidence");
  assert.equal(Object.hasOwn(JSON.parse(f.item()!.artifactJson!).sweptAtMs, item.id), false, "sweptAtMs does not advance");
  f.advance(INTERVAL);
  await f.run({ extract: false });
  assert.equal(f.rows().find(row => row.id === item.id)!.status, "broken", "the next pass reads B and judges the complete evidence");
});

/** One sweep whose host snapshot looks unstable (a changed `data_version`) for the first `unstable` verifications. */
async function churningSnapshots(t: TestContext, maxVerifyAttempts: number, unstable: number) {
  const f = fixture(t, { sweep: keywordJudge });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE });
  f.seed("ops", "Shipped.", "channel", START - 30 * MINUTE);
  const prepare = DatabaseSync.prototype.prepare;
  let snapshots = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql === "PRAGMA data_version" && this !== f.workStore.db) {
      const get = statement.get.bind(statement), churning = ++snapshots <= unstable;
      let reads = 0;
      t.mock.method(statement, "get", () => ++reads > 1 && churning ? { data_version: -1 } : get());
    }
    return statement;
  });
  await f.run({ extract: false, maxVerifyAttempts });
  return [snapshots, f.rows().find(row => row.id === item.id)!.status];
}

test("maxVerifyAttempts caps sweep snapshot re-verification; 0 re-verifies until the snapshot is stable", async t => {
  await t.test("a capped churn holds the verdict", async t => {
    assert.deepEqual(await churningSnapshots(t, 2, Infinity), [2, "open"]);
  });
  await t.test("0 = until stable commits it", async t => {
    assert.deepEqual(await churningSnapshots(t, 0, 4), [5, "kept"]);
  });
});
