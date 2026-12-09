import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { emitFleetEvent } from "../src/fleet-events.js";

const counts = { failedReviews: 0, unreadableSources: 1, oversizedSources: 2, staleSources: 3, coldSources: 4 };
const crystal = { count: 3, errcode: 517, primaryErrcode: 5, reason: "contention_exhausted" } as const;
const error = Object.assign(new TypeError("private-message"), { code: "EACCES", filename: "private-file" });
const fields = { ...counts, ...crystal, error, dbPath: "private-db", sessionId: "private-id",
  filename: "private-file", message: "private-message", issue_type: "spoofed" };
const failure = { errorName: "TypeError", errorCode: "EACCES" };
const cases = [
  ["inside_out_degraded", "inside_out", counts], ["inside_out_deferred", "none", counts],
  ["inside_out_baseline_failed", "inside_out", failure], ["inside_out_pass_failed", "inside_out", failure],
  ["crystal_hits_unrecorded", "memory_crystals", crystal], ["recall_ledger_write_failed", "recall_ledger", failure],
  ["recall_ledger_queue_full", "recall_ledger", {}],
] as const;

function samples() {
  return cases.map(([event, group, expected]) => {
    const lines: string[] = [];
    const write = (line: string) => lines.push(line);
    const logger = { warn: write, debug: write, info: assert.fail, error: assert.fail };
    emitFleetEvent({ logger }, event, fields);
    assert.equal(lines.length, 1);
    const line = lines[0]!;
    const { msg, ...data } = JSON.parse(line);
    assert.match(msg, /^(Inside Out: |unblock-memory )/);
    assert.doesNotMatch(line, /private-|[\r\n]/);
    for (const key of ["event_type", "issue_group", "issue_type"]) assert.match(data[key], /^[a-z][a-z0-9_]*$/);
    assert.deepEqual(data, { event_type: event, issue_group: group, issue_type: group === "none" ? "none" : "plugin_warning", ...expected });
    return line;
  });
}

test("each fleet event is one JSON record containing only its own safe fields", () => { samples(); });

test("structured logs retain the legacy message and reject private or malformed values under allowed keys", () => {
  const rows: { msg: string; data?: Record<string, unknown> }[] = [];
  const logger = { warn: (msg: string, data?: Record<string, unknown>) => rows.push({ msg, data }), info: assert.fail, error: assert.fail };
  const host = { logger: { ...logger, warn: assert.fail }, runtime: { logging: { shouldLogVerbose: () => false, getChildLogger: () => logger } } };
  emitFleetEvent(host, "inside_out_pass_failed", { error: { name: "PrivateName", code: "SECRET_TOKEN" } });
  emitFleetEvent(host, "inside_out_baseline_failed", { error: Object.assign(new Error("private-path"), { errcode: 517 }) });
  // Simulate malformed data from an untyped worker.
  emitFleetEvent(host, "crystal_hits_unrecorded", JSON.parse('{"reason":"private","count":"private","errcode":{},"primaryErrcode":-1}'));
  assert.equal(rows.length, 3);
  assert.match(rows[0]!.msg, /^Inside Out:/);
  assert.doesNotMatch(JSON.stringify(rows), /private|SECRET_TOKEN/i);
  assert.equal(rows[1]!.data?.errorCode, 517);
  assert.deepEqual(Object.keys(rows[2]!.data!).sort(), ["event_type", "issue_group", "issue_type", "msg"]);

  const fallbackLines: string[] = [];
  emitFleetEvent(
    {
      logger: { warn: assert.fail, info: assert.fail, error: assert.fail, debug: line => fallbackLines.push(line) },
      runtime: { logging: { shouldLogVerbose: () => false, getChildLogger: () => ({ warn: assert.fail, info: assert.fail, error: assert.fail }) } },
    },
    "inside_out_deferred",
    counts,
  );
  assert.equal(fallbackLines.length, 1);
  assert.equal(JSON.parse(fallbackLines[0]!).event_type, "inside_out_deferred");
});

if (process.env.FLEET_OBSERVABILITY_SRC) {
  test("replay emitted lines against the fleet classifier", t => {
    const replay = spawnSync("python3", ["-B", "-c", `
import json, sys
from fleet_observability.log_classification import classify_record, sample_records, is_safe_taxonomy_label
for line in sys.stdin:
    line = line.rstrip("\\n")
    row = json.loads(line)
    assert all(is_safe_taxonomy_label(row[k]) for k in ("event_type", "issue_type", "issue_group"))
    labels = {"severity_text": "DEBUG" if row["issue_group"] == "none" else "WARN"}
    native, = sample_records([{"stream": labels, "values": [["1", line]]}])
    body = classify_record(*native).classification
    flat = classify_record("1", labels, row).classification
    assert (flat.event_type, flat.issue_group, flat.issue_type) == (row["event_type"], row["issue_group"], row["issue_type"])
    assert flat.confidence == "source" and body.confidence == "source", (flat, body)
    print(f"{row['event_type']}: flattened={flat.confidence}, native={body.confidence}")
`], { input: samples().join("\n"), encoding: "utf8", env: { ...process.env, PYTHONPATH: process.env.FLEET_OBSERVABILITY_SRC } });
    assert.equal(replay.status, 0, replay.error?.message ?? replay.stderr);
    t.diagnostic(replay.stdout.trim());
  });
}
