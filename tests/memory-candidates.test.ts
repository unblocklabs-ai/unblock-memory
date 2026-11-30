import assert from "node:assert/strict";
import test from "node:test";
import type { QMDStore } from "@unblocklabs/qmd";
import { discoverLaneCandidates } from "../src/memory-candidates.js";

test("lane discovery depth defaults to 10, is configurable, and 0 asks for the backend maximum", async () => {
  const limits: number[] = [];
  const qmd = { async discoverCandidates(options: { limit: number }) {
    limits.push(options.limit);
    return [{ method: "bm25", rank: 0, score: -3, file: "qmd://m/a.md", body: "body", bestChunk: "chunk", bestChunkPos: 4 }];
  } } as unknown as QMDStore;
  const [hit] = await discoverLaneCandidates(qmd, "q", "m", "lex");
  assert.deepEqual(hit, { file: "qmd://m/a.md", body: "body", bestChunk: "chunk", bestChunkPos: 4, bm25: { score: -3, rank: 1 } });
  await discoverLaneCandidates(qmd, "q", "m", "lex", { candidatesPerLane: 25 });
  await discoverLaneCandidates(qmd, "q", "m", "lex", { candidatesPerLane: 0 });
  await discoverLaneCandidates(qmd, "q", "m", "lex", { candidatesPerLane: 10_000 });
  // Literal contract: default 10, explicit 25, and both 0 and oversized requests resolve to the 1500 backend maximum.
  assert.deepEqual(limits, [10, 25, 1500, 1500]);
  await assert.rejects(discoverLaneCandidates(qmd, "q", "m", "lex", { candidatesPerLane: -1 }), RangeError);
});
