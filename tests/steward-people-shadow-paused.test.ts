import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { jsonHash } from "../src/json-hash.js";
import { dossierAssertions, privateJson, type ReviewManifest } from "../src/people-learning-inventory.js";
import { PeopleLearningStore } from "../src/people-learning-store.js";
import { reviewWindow } from "../src/people-learning-time.js";
import { PeopleStore } from "../src/people-store.js";
import { PEOPLE_SHADOW_KIND, runPeopleShadowPass } from "../src/steward-people-shadow.js";
import type { StewardRunner } from "../src/steward-runner.js";
import { WorkStore } from "../src/work-store.js";

async function weekly(t: TestContext, count: number) {
  const dir = await mkdtempDisposable(join(tmpdir(), "weekly-pause-"));
  const dbPath = join(dir.path, "memory.sqlite");
  const people = new PeopleStore(dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  const ledger = new PeopleLearningStore(dbPath, "main");
  const store = new WorkStore(dbPath);
  t.after(async () => { store.close(); ledger.close(); people.close(); await dir.remove(); });
  const identity = { provider: "slack", accountScope: "team", externalId: "U1" };
  const { person } = people.upsertIdentity({ ...identity, displayName: "Fred" });
  const dossier = { schemaVersion: 1 as const, blurb: Array.from({ length: count }, (_, i) => `Fred owns project ${i}.`).join(" "), sections: [] };
  people.replaceDossier(person.id, "setup", dossier);
  const session = { sessionId: "s1", provider: "slack", accountId: "team", messages: [
    { seq: 1, role: "user", personId: person.id, accountScope: "team", text: "I still own those projects." },
  ] };
  const window = reviewWindow(Date.now(), "UTC", "weekly");
  const manifest: ReviewManifest = {
    id: `weekly:${window.localDay}`, kind: "weekly", window, agentId: "main", fullValidation: true,
    createdAt: new Date().toISOString(), sourceGaps: [], assertions: dossierAssertions(person.id, dossier),
    roster: [{ personId: person.id, name: "Fred", status: "active", injectionEnabled: true, identities: [identity], sessionIds: ["s1"] }],
    sessions: [{ sessionId: "s1", revision: jsonHash(session), file: privateJson(join(dir.path, "exports"), "s1.json", session) }],
  };
  ledger.begin(manifest);
  let calls = 0;
  const runner: Pick<StewardRunner, "complete"> = {
    async complete<T>() {
      calls++;
      return { ok: true, backend: "responses_api", usage: { requests: 1 },
        data: { disposition: "revalidated", reason: "Owner confirmed", citedHandles: ["ev_1"], confidence: "high" } as T };
    },
  };
  const pass = (useRunner = runner) => runPeopleShadowPass({ mode: "publish", dbPath, agentId: "main", owner: "worker",
    workStore: store, runner: useRunner, exportRoot: join(dir.path, "exports"), analysisApproved: false });
  return { pass, calls: () => calls, store, people, person, ledger, manifest };
}

test("weekly assertions for paused or archived people are never enqueued", async t => {
  const f = await weekly(t, 1);
  f.people.setInjection(f.person.id, false);
  await f.pass();
  assert.deepEqual(f.store.list(PEOPLE_SHADOW_KIND), []);
  f.store.db.prepare("UPDATE people SET injection_enabled=1, status='archived' WHERE id=?").run(f.person.id);
  await f.pass();
  assert.deepEqual(f.store.list(PEOPLE_SHADOW_KIND), []);
  assert.equal(f.calls(), 0);
});

test("15 already-due weekly assertions at attempt 20 stay untouched until reactivation", async t => {
  const f = await weekly(t, 15);
  // A provider outage leaves all 15 real scopes pending under the current manifest revision and recipe.
  await f.pass({ async complete() { return { ok: false, code: "missing_credentials", error: "offline",
    retryable: false, usage: { requests: 0 } }; } });
  f.store.db.prepare("UPDATE work_items SET attempt=20, due_at=0 WHERE kind=? AND status='pending'").run(PEOPLE_SHADOW_KIND);
  const before = f.store.list(PEOPLE_SHADOW_KIND);
  assert.equal(before.length, 15);
  assert.ok(before.every(row => row.status === "pending" && row.attempt === 20));
  const revision = f.people.getDossierRevision(f.person.id);
  f.people.setInjection(f.person.id, false);
  await f.pass();
  await f.pass();
  assert.deepEqual(f.store.list(PEOPLE_SHADOW_KIND), before);
  assert.equal(f.calls(), 0);
  assert.equal(f.people.getDossierRevision(f.person.id), revision);
  assert.deepEqual(f.ledger.get(f.manifest.id)?.receipt?.assertionReviews ?? [], []);

  f.people.setInjection(f.person.id, true);
  await f.pass();
  assert.equal(f.calls(), 15);
  assert.equal(f.ledger.get(f.manifest.id)?.receipt?.assertionReviews.filter(r => r.disposition === "revalidated").length, 15);
});

test("a pause racing the claim parks it without a review or strike; the same revision can resume", async t => {
  const f = await weekly(t, 1);
  const revision = f.people.getDossierRevision(f.person.id);
  // Pause as the claim becomes running, strictly after the admission check and before dispatch.
  f.store.db.exec(`CREATE TEMP TRIGGER pause_on_first_claim AFTER UPDATE OF status ON work_items
    WHEN NEW.kind='people_shadow' AND NEW.status='running' AND NEW.attempt=1
    BEGIN UPDATE people SET injection_enabled=0; END`);
  await f.pass();
  const [parked] = f.store.list(PEOPLE_SHADOW_KIND);
  assert.equal(parked.attempt, 1);
  assert.equal(parked.strikes, 0);
  assert.equal(parked.owner, null);
  assert.equal(f.store.claim({ kind: PEOPLE_SHADOW_KIND, scope: parked.scope, owner: "next", leaseMs: 1000 }), undefined);
  await f.pass();
  assert.deepEqual(f.store.get(PEOPLE_SHADOW_KIND, parked.scope), parked);
  assert.equal(f.calls(), 0);
  assert.equal(f.people.getDossierRevision(f.person.id), revision);
  assert.deepEqual(f.ledger.get(f.manifest.id)?.receipt?.assertionReviews ?? [], []);
  f.people.setInjection(f.person.id, true);
  await f.pass();
  assert.equal(f.calls(), 1);
  assert.equal(f.ledger.get(f.manifest.id)?.receipt?.assertionReviews[0]?.disposition, "revalidated");
});
