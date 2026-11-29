import assert from "node:assert/strict";
import { mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExtractionStore, readExtractedKeys, readExtractedRecords } from "../src/extraction-store.js";

test("read-only extraction readers refuse a symlinked database instead of disclosing its target", async () => {
  const root = await mkdtemp(join(tmpdir(), "extraction-store-"));
  const other = join(root, "other-agent.sqlite");
  new ExtractionStore(other).close();
  assert.deepEqual(readExtractedRecords(other), [], "a regular, initialized store reads normally");
  const link = join(root, "unblock-memory.sqlite");
  await symlink(other, link);
  assert.throws(() => readExtractedRecords(link), /symlink/u);
  assert.throws(() => readExtractedKeys(link), /symlink/u);
  assert.deepEqual(readExtractedRecords(join(root, "missing.sqlite")), [], "a missing store still reads as empty");
});
