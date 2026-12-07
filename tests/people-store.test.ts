import assert from "node:assert/strict";
import { access, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DossierConflictError, PeopleStore, PeopleStores } from "../src/people-store.js";
import {
  AGENT_LESSON_MAX_TTL_MS,
  INTERACTION_DOSSIER_CATEGORIES,
  isInteractionCategory,
  isRenderableInteractionClaim,
  renderPeopleDossier,
} from "../src/people-background.js";
import { tempDir, type AfterContext } from "./helpers/temp-dir.js";

const options = { maxOpenTodos: 2, maxBlurbChars: 1200 };

test("persists scoped preferences, expires provisional lessons, and rejects unbounded inferred claims", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    const person = store.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U123" }).person;
    const dossier: import("../src/people-store.js").PersonDossier = {
      schemaVersion: 1, blurb: "Mira leads ExampleCo.", sections: [
        { category: "preferences", claims: [{ statement: "Give the recommendation first.", scope: "Status updates", reviewedAt: "2026-11-16T12:00:00Z",
          epistemicType: "reported", evidence: [{ source: "manual", locator: "Slack default/U123 message 1" }] }] },
        { category: "workingStyle", claims: [{ statement: "Offer one next step when progress is blocked.", scope: "Mira's blocked requests",
          epistemicType: "agent_assessment", reviewedAt: "2026-11-16T12:00:00Z", expiresAt: "2026-11-23T12:00:00Z",
          evidence: [{ source: "manual", locator: "Slack default/U123 exchange 2" }] }] },
      ],
    };
    store.replaceDossier(person.id, "Verified feedback and a limited trial", dossier);
    const saved = store.getDossier(person.id)!.dossier;
    const unreviewedLegacy = structuredClone(saved);
    delete unreviewedLegacy.sections[0]!.claims[0]!.reviewedAt;
    assert.doesNotMatch(renderPeopleDossier(unreviewedLegacy, Date.parse("2026-11-17T00:00:00Z")), /Give the recommendation first/);
    assert.match(renderPeopleDossier(saved, Date.parse("2026-11-17T00:00:00Z")), /Provisional agent lesson/);
    const afterExpiry = renderPeopleDossier(saved, Date.parse("2026-11-24T00:00:00Z"));
    assert.match(afterExpiry, /Give the recommendation first.*Scope: Status updates/);
    assert.doesNotMatch(afterExpiry, /Offer one next step/);
    const claim = dossier.sections[1]!.claims[0]!;
    delete claim.expiresAt;
    assert.throws(() => store.replaceDossier(person.id, "Unbounded trial", dossier), /expiresAt/);
    claim.expiresAt = "2027-01-01T00:00:00Z";
    assert.throws(() => store.replaceDossier(person.id, "Too long", dossier), /30 days/);
    claim.expiresAt = "2026-11-23T12:00:00Z";
    dossier.sections[1]!.category = "role";
    assert.throws(() => store.replaceDossier(person.id, "Inferred title", dossier), /preference\/workingStyle/);
    store.softDeletePerson(person.id);
    assert.equal(store.listActivePeople(100).length, 0);
    assert.equal(store.listActivePeople(100, 0, true).length, 1, "full review includes inactive records without restoring them");
  } finally { store.close(); }
});

async function temporaryPath(t: AfterContext, name = "people.sqlite"): Promise<string> {
  const root = await tempDir(t, "unblock-memory-people-");
  return join(root, name);
}

test("creates people tables with component metadata and secure SQLite settings", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  store.close();

  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const db = new DatabaseSync(path);
  try {
    const tables = db
      .prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `)
      .all()
      .map((row) => (row as { name: string }).name);
    assert.deepEqual(tables, [
      "companies",
      "memory_schema",
      "people",
      "people_todos",
      "person_dossier_changes",
      "person_dossiers",
      "person_identities",
      "person_whisper_receipts",
    ]);
    assert.equal(
      db.prepare("SELECT version FROM memory_schema WHERE component='people'").get()?.version,
      5,
    );
    assert.equal(
      (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode,
      "wal",
    );
  } finally {
    db.close();
  }

  const reopened = new PeopleStore(path, options);
  reopened.close();
});

test("opens one store lazily per agent and preserves it across reopen", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-people-owner-");
  const path = join(stateRoot, "agents", "bill", "unblock-memory", "unblock-memory.sqlite");
  const stores = new PeopleStores({ stateRoot, ...options });
  await assert.rejects(access(path));

  const first = stores.get("bill");
  assert.equal(stores.get("bill"), first);
  assert.equal(
    first.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U123",
      displayName: "Bek",
    }).created,
    true,
  );
  await access(path);
  stores.closeAll();

  const reopened = new PeopleStores({ stateRoot, ...options });
  assert.equal(
    reopened.get("bill").findPersonByIdentity("slack", "default", "U123")?.displayName,
    "Bek",
  );
  reopened.closeAll();
});

test("primer cache retains the newest 2000 judgments across reopen", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  try {
    const person = store.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U123" }).person;
    for (let i = 0; i < 2002; i++) {
      // Lower keys break equal-millisecond timestamps in favor of newer entries.
      store.cachePrimerJudgment(person.id, `key-${String(2001 - i).padStart(4, "0")}`, { score: i });
    }
    assert.equal(store.getPrimerJudgment("key-2001"), undefined);
    assert.equal(store.getPrimerJudgment("key-2000"), undefined);
    assert.deepEqual(store.getPrimerJudgment("key-1999"), { score: 2 });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM person_primer_judgments").get()?.n, 2000);
    } finally { db.close(); }
  } finally { store.close(); }
  const reopened = new PeopleStore(path, options);
  try {
    assert.deepEqual(reopened.getPrimerJudgment("key-0000"), { score: 2001 });
  } finally { reopened.close(); }
});

test("existing people stores gain indexed per-person identity lookups without changing their records", async t => {
  const path = await temporaryPath(t);
  const original = new PeopleStore(path, options);
  const saved = original.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U123" });
  original.close();
  const oldDb = new DatabaseSync(path);
  try { oldDb.exec("DROP INDEX IF EXISTS person_identities_person"); }
  finally { oldDb.close(); }
  const reopened = new PeopleStore(path, options);
  try { assert.deepEqual(reopened.listIdentities(saved.person.id), [saved.identity]); }
  finally { reopened.close(); }
  const db = new DatabaseSync(path);
  try {
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT * FROM person_identities WHERE person_id = ? ORDER BY provider, account_scope, external_id")
      .all(saved.person.id).map(row => String(row.detail)).join("\n");
    assert.match(plan, /SEARCH person_identities/);
    assert.doesNotMatch(plan, /SCAN person_identities/);
  } finally { db.close(); }
});

test("rejects agent ids that could escape the state root", async t => {
  const stateRoot = await tempDir(t, "unblock-memory-people-owner-");
  const stores = new PeopleStores({ stateRoot, ...options });
  try {
    assert.throws(() => stores.get("../../outside"), /invalid agent id/);
  } finally {
    stores.closeAll();
  }
});

test("deduplicates exact identities and enables injection for new people", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    const first = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-a",
      externalId: "U123",
      displayName: "First Name",
    });
    const second = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-a",
      externalId: "U123",
      displayName: "Current Slack Name",
    });
    const otherAccount = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-b",
      externalId: "U123",
    });

    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.person.id, first.person.id);
    assert.equal(second.identity.displayName, "Current Slack Name");
    assert.equal(second.person.displayName, "First Name");
    assert.equal(second.person.injectionEnabled, true);
    assert.notEqual(otherAccount.person.id, first.person.id);
  } finally {
    store.close();
  }
});

test("directory enrichment repairs an ID placeholder but leaves its todo open", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    const initial = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-a",
      externalId: "U123",
    });
    const enriched = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-a",
      externalId: "U123",
      displayName: "Directory Name",
      syncedAt: "2026-08-28T12:00:00.000Z",
    });

    assert.equal(enriched.person.displayName, "Directory Name");
    assert.equal(enriched.person.id, initial.person.id);
    assert.equal(enriched.person.lastSeenAt, initial.person.lastSeenAt);
    const key = "needs-enrichment:slack:workspace-a:U123";
    assert.equal(store.listTodos().find((todo) => todo.deduplicationKey === key)?.status, "open");
    assert.equal(store.resolveTodoByKey(key)?.status, "resolved");
  } finally {
    store.close();
  }
});

test("observation repairs only unpreferred active placeholders with a non-placeholder name", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  t.after(() => store.close());
  const identity = { provider: "slack", accountScope: "default", externalId: "U123" };
  const initial = store.upsertIdentity(identity).person;
  store.setInjection(initial.id, false);
  const dossier = { schemaVersion: 1, blurb: "Mira is a founder.", sections: [] };
  store.replaceDossier(initial.id, "Verified background", dossier);
  const history = store.listDossierChanges(initial.id);
  for (const metadata of [{}, { displayName: " " }, { displayName: "U123", realName: "U123" }]) {
    assert.equal(store.upsertIdentity({ ...identity, ...metadata }).person.displayName, "U123");
  }
  const repaired = store.upsertIdentity({ ...identity, displayName: "U123", realName: " Mira Example " }).person;
  assert.equal(repaired.displayName, "Mira Example");
  assert.equal(repaired.id, initial.id);
  assert.equal(repaired.injectionEnabled, false);
  assert.deepEqual(store.getDossier(initial.id)?.dossier, dossier);
  assert.deepEqual(store.listDossierChanges(initial.id), history);

  const preferred = store.upsertIdentity({ ...identity, externalId: "U456" }).person;
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE people SET preferred_name = ? WHERE id = ?").run("Chosen Name", preferred.id);
  } finally { db.close(); }
  const unchanged = store.upsertIdentity({ ...identity, externalId: "U456", displayName: "Directory Name" }).person;
  assert.equal(unchanged.preferredName, "Chosen Name");
  assert.equal(unchanged.displayName, "U456");

  const unavailable = store.upsertIdentity({ ...identity, externalId: "U789" }).person;
  store.softDeletePerson(unavailable.id);
  const skipped = store.upsertIdentity({ ...identity, externalId: "U789", displayName: "Directory Name" }).person;
  assert.equal(skipped.status, "unavailable");
  assert.equal(skipped.displayName, "U789");
});

test("does not update identities after a person becomes unavailable", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    const first = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-a",
      externalId: "U123",
      displayName: "Original Name",
      seenAt: "2026-08-28T12:00:00.000Z",
    });
    store.softDeletePerson(first.person.id);

    const repeated = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-a",
      externalId: "U123",
      displayName: "Changed Name",
      seenAt: "2026-08-29T12:00:00.000Z",
    });

    assert.equal(repeated.person.status, "unavailable");
    assert.equal(repeated.identity.displayName, "Original Name");
    assert.equal(repeated.identity.lastSeenAt, "2026-08-28T12:00:00.000Z");
  } finally {
    store.close();
  }
});

test("deduplicates todos and caps open rows with one overflow counter", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    store.upsertTodo({
      deduplicationKey: "missing:a",
      kind: "missing_identity",
      context: { sender: "a" },
    });
    store.upsertTodo({
      deduplicationKey: "missing:a",
      kind: "missing_identity",
      context: { sender: "a" },
    });
    store.upsertTodo({ deduplicationKey: "missing:b", kind: "missing_identity" });
    store.upsertTodo({ deduplicationKey: "missing:c", kind: "missing_identity" });
    store.upsertTodo({ deduplicationKey: "missing:d", kind: "missing_identity" });

    const todos = store.listTodos();
    assert.equal(todos.filter((todo) => todo.status === "open").length, 2);
    assert.equal(todos.find((todo) => todo.deduplicationKey === "missing:a")?.occurrenceCount, 2);
    const overflow = todos.filter((todo) => todo.status === "overflow");
    assert.equal(overflow.length, 1);
    assert.equal(overflow[0]?.occurrenceCount, 2);
  } finally {
    store.close();
  }
});

test("reopens a recurring resolved todo", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    store.upsertTodo({ deduplicationKey: "missing:a", kind: "missing_identity" });
    store.resolveTodoByKey("missing:a", "fixed");
    const reopened = store.upsertTodo({ deduplicationKey: "missing:a", kind: "missing_identity" });

    assert.equal(reopened.status, "open");
    assert.equal(reopened.occurrenceCount, 2);
    assert.equal(reopened.resolvedAt, null);
    assert.equal(reopened.resolutionNote, null);
  } finally {
    store.close();
  }
});

test("lists actionable todos before applying the requested limit", async t => {
  const store = new PeopleStore(await temporaryPath(t), { ...options, maxOpenTodos: 0 });
  try {
    store.upsertTodo({ deduplicationKey: "missing:resolved", kind: "missing_identity" });
    assert.equal(store.resolveTodoByKey("missing:resolved")?.status, "resolved");
    const open = store.upsertTodo({ deduplicationKey: "missing:open", kind: "missing_identity" });

    assert.deepEqual(
      store.listTodos(1).map((todo) => todo.deduplicationKey),
      [open.deduplicationKey],
    );
    store.upsertTodo({ deduplicationKey: "missing:second", kind: "missing_identity" });
    const all = store.listTodos();
    assert.equal(all.length, 2);
    assert.deepEqual(store.listTodos(1, 1), all.slice(1));
  } finally {
    store.close();
  }
});

test("aggregates recurring resolved todos to overflow when the open cap is full", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  try {
    store.upsertTodo({ deduplicationKey: "missing:a", kind: "missing_identity" });
    assert.equal(store.resolveTodoByKey("missing:a")?.status, "resolved");
    store.upsertTodo({ deduplicationKey: "missing:b", kind: "missing_identity" });
    store.upsertTodo({ deduplicationKey: "missing:c", kind: "missing_identity" });

    const overflow = store.upsertTodo({ deduplicationKey: "missing:a", kind: "missing_identity" });
    assert.equal(overflow.status, "overflow");
    assert.equal(overflow.occurrenceCount, 1);
    assert.equal(store.resolveTodoByKey("missing:a"), undefined);

    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const resolved = db
        .prepare("SELECT status FROM people_todos WHERE deduplication_key = 'missing:a'")
        .get() as { status: string };
      assert.equal(resolved.status, "resolved");
    } finally {
      db.close();
    }
  } finally {
    store.close();
  }
});

test("resolves each actionable todo once and reopens recurring overflow", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    store.upsertTodo({ deduplicationKey: "missing:a", kind: "missing_identity" });
    assert.equal(store.resolveTodoByKey("missing:a")?.status, "resolved");
    assert.equal(store.resolveTodoByKey("missing:a"), undefined);

    store.upsertTodo({ deduplicationKey: "missing:b", kind: "missing_identity" });
    store.upsertTodo({ deduplicationKey: "missing:c", kind: "missing_identity" });
    const overflow = store.upsertTodo({ deduplicationKey: "missing:d", kind: "missing_identity" });
    assert.equal(overflow.status, "overflow");
    assert.equal(store.resolveTodoByKey(overflow.deduplicationKey)?.status, "resolved");
    assert.equal(store.resolveTodoByKey(overflow.deduplicationKey), undefined);
    const recurring = store.upsertTodo({ deduplicationKey: "missing:e", kind: "missing_identity" });
    assert.equal(recurring.status, "overflow");
    assert.equal(recurring.occurrenceCount, 2);
  } finally {
    store.close();
  }
});

test("validates dossier storage independently of the whisperer display budget", async t => {
  const store = new PeopleStore(await temporaryPath(t), { ...options, maxBlurbChars: 20 });
  try {
    const { person } = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U123",
    });
    const dossier = {
      schemaVersion: 1,
      blurb: "Mira is CEO of ExampleCo.",
      sections: [
        {
          category: "role",
          claims: [
            {
              statement: "Mira is CEO.",
              evidence: [{ source: "session", locator: "session-1#message-4" }],
              epistemicType: "observed",
              confidence: "high",
            },
          ],
        },
      ],
    };
    assert.deepEqual(store.replaceDossier(person.id, "test setup", dossier), dossier);
    assert.deepEqual(store.getDossier(person.id)?.dossier, dossier);
    assert.equal(store.getDossierBlurb(person.id), dossier.blurb);

    assert.throws(() => store.replaceDossier(person.id, "test setup", { ...dossier, blurb: "   " }));
    assert.throws(() =>
      store.replaceDossier(person.id, "test setup", {
        ...dossier,
        sections: [{ ...dossier.sections[0], category: "custom:sales" }],
      }),
    );
    assert.throws(
      () =>
        store.replaceDossier(person.id, "test setup", {
          ...dossier,
          sections: [dossier.sections[0], dossier.sections[0]],
        }),
      /unique categories/,
    );
    assert.throws(() => store.replaceDossier(person.id, "   ", dossier), /reason/);
    assert.throws(() => store.replaceDossier(person.id, "x".repeat(1001), dossier), /1000/);
    assert.throws(
      () =>
        store.replaceDossier(person.id, "test setup", {
          ...dossier,
          sections: [
            {
              category: "role",
              claims: Array.from({ length: 70 }, (_, index) => ({
                statement: `Claim ${index}`,
                evidence: [{ source: "manual", locator: "x".repeat(1000) }],
                epistemicType: "observed",
              })),
            },
          ],
        }),
      /65536 bytes/,
    );
    assert.equal(store.listDossierChanges(person.id).length, 1);
  } finally {
    store.close();
  }
});

test("new background writes reject long blurbs, legacy categories and inferred profiles", async t => {
  const store = new PeopleStore(await temporaryPath(t), { ...options, maxBlurbChars: 1200 });
  try {
    const { person } = store.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U123" });
    const claim = { statement: "Mira is CEO.", evidence: [{ source: "manual", locator: "human correction" }], epistemicType: "reported" };
    const dossier = { schemaVersion: 1, blurb: "Mira is CEO.", sections: [{ category: "role", claims: [claim] }] };
    assert.throws(() => store.replaceDossier(person.id, "test", { ...dossier, blurb: "word ".repeat(71) }), /70 words/);
    assert.throws(() => store.replaceDossier(person.id, "test", { ...dossier, sections: [{ category: "priorities", claims: [claim] }] }));
    assert.throws(() => store.replaceDossier(person.id, "test", { ...dossier,
      sections: [{ category: "role", claims: [{ ...claim, epistemicType: "inferred" }] }] }));
    assert.equal(store.getDossier(person.id), undefined);
    assert.equal(store.listDossierChanges(person.id).length, 0);
    assert.equal(store.replaceDossier(person.id, "test", { ...dossier, blurb: "word ".repeat(70).trim() })?.blurb.split(" ").length, 70);
  } finally { store.close(); }
});

test("correcting a claim at 50 evidence references preserves its new citation and history", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    const { person } = store.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U123" });
    const claim = { statement: "Mira leads support.", epistemicType: "reported" as const,
      evidence: Array.from({ length: 50 }, (_, i) => ({ source: "manual" as const, locator: `source-${i}` })) };
    const dossier = { schemaVersion: 1, blurb: "Mira leads support.", sections: [{ category: "role", claims: [claim] }] };
    store.replaceDossier(person.id, "Original review", dossier);
    claim.statement = "Mira now leads operations.";
    claim.evidence.push({ source: "manual", locator: "correction" });
    store.replaceDossier(person.id, "Verified correction", { ...dossier, blurb: claim.statement });
    assert.equal(store.getDossier(person.id)?.dossier.sections[0]?.claims[0]?.evidence.length, 51);
    const [change] = store.listDossierChanges(person.id);
    assert.ok(change);
    assert.equal(store.getDossierChange(person.id, change.id)?.beforeDossier?.sections[0]?.claims[0]?.evidence.length, 50);
    assert.equal(store.getDossierChange(person.id, change.id)?.afterDossier?.sections[0]?.claims[0]?.evidence.at(-1)?.locator, "correction");
  } finally { store.close(); }
});

test("records authoritative create, replace, and delete dossier snapshots newest first", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    const { person } = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U123",
    });
    const first = { schemaVersion: 1, blurb: "First context.", sections: [] } as const;
    const second = { schemaVersion: 1, blurb: "Better context.", sections: [] } as const;

    store.replaceDossier(person.id, "Initial useful context", first);
    store.replaceDossier(person.id, "Learned a durable preference", second);
    assert.equal(store.deleteDossier(person.id, "Claims became unreliable"), true);
    assert.equal(store.deleteDossier(person.id, "Already absent"), false);

    const changes = store.listDossierChanges(person.id);
    assert.deepEqual(
      changes.map(({ action, reason }) => ({ action, reason })),
      [
        { action: "delete", reason: "Claims became unreliable" },
        { action: "replace", reason: "Learned a durable preference" },
        { action: "replace", reason: "Initial useful context" },
      ],
    );
    assert.deepEqual(
      changes.map((change) => store.getDossierChange(person.id, change.id)),
      [
        { ...changes[0], beforeDossier: second, afterDossier: null },
        { ...changes[1], beforeDossier: first, afterDossier: second },
        { ...changes[2], beforeDossier: null, afterDossier: first },
      ].map(({ beforeDossierBytes: _before, afterDossierBytes: _after, ...change }) => change),
    );
    assert.equal(store.listDossierChanges(person.id, 1).length, 1);
    assert.equal(store.listDossierChanges(person.id, 1, 1)[0]?.reason, "Learned a durable preference");
  } finally {
    store.close();
  }
});

test("reads dossier metadata without parsing the dossier body", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  try {
    const { person } = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U123",
    });
    store.replaceDossier(person.id, "test setup", {
      schemaVersion: 1,
      blurb: "Useful context.",
      sections: [],
    });

    const db = new DatabaseSync(path);
    db.prepare("UPDATE person_dossiers SET dossier_json = 'not-json' WHERE person_id = ?").run(
      person.id,
    );
    db.close();

    assert.equal(typeof store.getDossierReviewedAt(person.id), "string");
    assert.throws(() => store.getDossier(person.id));
  } finally {
    store.close();
  }
});

test("can read, replace, audit, and delete dossiers written before the byte limit", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  try {
    const people = ["U123", "U456"].map(
      (externalId) =>
        store.upsertIdentity({ provider: "slack", accountScope: "default", externalId }).person,
    );
    const initial = { schemaVersion: 1, blurb: "Initial.", sections: [] } as const;
    for (const person of people) store.replaceDossier(person.id, "test setup", initial);

    const legacy = {
      schemaVersion: 1,
      blurb: "Legacy dossier.",
      sections: [
        {
          category: "preferences",
          claims: Array.from({ length: 70 }, (_, index) => ({
            statement: `Legacy claim ${index}`,
            evidence: [{ source: "manual", locator: "x".repeat(1000) }],
            epistemicType: "inferred",
          })),
        },
      ],
    } as const;
    const legacyJson = JSON.stringify(legacy);
    assert.ok(Buffer.byteLength(legacyJson, "utf8") > 64 * 1024);
    const db = new DatabaseSync(path);
    for (const person of people) {
      db.prepare("UPDATE person_dossiers SET dossier_json = ?, blurb = ? WHERE person_id = ?").run(
        legacyJson,
        legacy.blurb,
        person.id,
      );
    }
    db.close();

    assert.deepEqual(store.getDossier(people[0]!.id)?.dossier, legacy);
    store.replaceDossier(people[0]!.id, "Bound future writes", initial);
    const replacement = store.listDossierChanges(people[0]!.id)[0]!;
    assert.deepEqual(store.getDossierChange(people[0]!.id, replacement.id)?.beforeDossier, legacy);
    assert.equal(store.deleteDossier(people[1]!.id, "Remove legacy dossier"), true);
    const deletion = store.listDossierChanges(people[1]!.id)[0]!;
    assert.deepEqual(store.getDossierChange(people[1]!.id, deletion.id)?.beforeDossier, legacy);
  } finally {
    store.close();
  }
});

test("rolls back dossier mutations when their audit insert fails", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  try {
    const { person } = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U123",
    });
    const dossier = { schemaVersion: 1, blurb: "Original context.", sections: [] } as const;
    store.replaceDossier(person.id, "Initial context", dossier);

    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TRIGGER fail_dossier_audit BEFORE INSERT ON person_dossier_changes
      BEGIN SELECT RAISE(FAIL, 'audit unavailable'); END;
    `);
    db.close();

    assert.throws(
      () =>
        store.replaceDossier(person.id, "Should roll back", {
          ...dossier,
          blurb: "Uncommitted context.",
        }),
      /audit unavailable/,
    );
    assert.deepEqual(store.getDossier(person.id)?.dossier, dossier);
    assert.throws(() => store.deleteDossier(person.id, "Should roll back"), /audit unavailable/);
    assert.deepEqual(store.getDossier(person.id)?.dossier, dossier);
    assert.equal(store.listDossierChanges(person.id).length, 1);
  } finally {
    store.close();
  }
});

test("replaceVerifiedDossier rolls back dossier and history atomically when verification write fails", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  try {
    const existingPerson = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U123",
    }).person;
    const freshPerson = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U456",
    }).person;
    const v1 = { schemaVersion: 1, blurb: "Verified v1.", sections: [] } as const;
    const v2 = { schemaVersion: 1, blurb: "Should roll back.", sections: [] } as const;

    const first = store.replaceVerifiedDossier(
      existingPerson.id,
      "Initial verified dossier",
      v1,
      "Verified v1 against original source",
      null,
    );
    assert.ok(first);
    assert.equal(store.getDossierRevision(existingPerson.id), first.changeId);
    assert.deepEqual(store.getVerifiedDossier(existingPerson.id)?.dossier, v1);

    const db = new DatabaseSync(path);
    try {
      db.exec(`
        CREATE TRIGGER fail_verification_update BEFORE UPDATE ON person_dossier_verification
        BEGIN SELECT RAISE(FAIL, 'verification update unavailable'); END;
      `);
    } finally {
      db.close();
    }

    assert.throws(
      () =>
        store.replaceVerifiedDossier(
          existingPerson.id,
          "Attempted verified update",
          v2,
          "Verified v2",
          first.changeId,
        ),
      /verification update unavailable/,
    );
    assert.deepEqual(store.getDossier(existingPerson.id)?.dossier, v1);
    assert.deepEqual(store.getVerifiedDossier(existingPerson.id)?.dossier, v1);
    assert.equal(store.getDossierRevision(existingPerson.id), first.changeId);
    assert.equal(store.listDossierChanges(existingPerson.id).length, 1);

    const dbInsert = new DatabaseSync(path);
    try {
      dbInsert.exec(`
        CREATE TRIGGER fail_verification_insert BEFORE INSERT ON person_dossier_verification
        BEGIN SELECT RAISE(FAIL, 'verification insert unavailable'); END;
      `);
    } finally {
      dbInsert.close();
    }

    assert.throws(
      () =>
        store.replaceVerifiedDossier(
          freshPerson.id,
          "Attempted initial verified write",
          v2,
          "Verified fresh",
          null,
        ),
      /verification insert unavailable/,
    );
    assert.equal(store.getDossier(freshPerson.id), undefined);
    assert.equal(store.getVerifiedDossier(freshPerson.id), undefined);
    assert.equal(store.getDossierRevision(freshPerson.id), null);
    assert.deepEqual(store.listDossierChanges(freshPerson.id), []);
  } finally {
    store.close();
  }
});

test("competing writes never inherit approval and getVerifiedDossier reads one consistent snapshot", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  try {
    const person = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U123",
    }).person;
    const v1 = { schemaVersion: 1, blurb: "Verified v1.", sections: [] } as const;
    const v2 = { schemaVersion: 1, blurb: "Competing unverified v2.", sections: [] } as const;
    const v3 = { schemaVersion: 1, blurb: "Verified v3.", sections: [] } as const;
    const v4 = { schemaVersion: 1, blurb: "Uncommitted unverified v4.", sections: [] } as const;
    const v5 = { schemaVersion: 1, blurb: "Committed verified v5.", sections: [] } as const;

    const first = store.replaceVerifiedDossier(person.id, "Initial verified", v1, "Verified v1", null)!;
    assert.equal(store.isDossierVerified(person.id), true);
    assert.deepEqual(store.getVerifiedDossier(person.id)?.dossier, v1);

    // Competing unverified write advances the revision and must not inherit v1 approval.
    store.replaceDossier(person.id, "Competing unverified write", v2);
    assert.equal(store.isDossierVerified(person.id), false);
    assert.equal(store.getVerifiedDossier(person.id), undefined);

    // A stale verified write targeting rev1 fails with conflict and leaves v2 unverified.
    assert.throws(
      () => store.replaceVerifiedDossier(person.id, "Stale approval", v3, "Approved v3", first.changeId),
      DossierConflictError,
    );
    assert.deepEqual(store.getDossier(person.id)?.dossier, v2);
    assert.equal(store.isDossierVerified(person.id), false);
    assert.equal(store.getVerifiedDossier(person.id), undefined);

    const third = store.replaceVerifiedDossier(
      person.id,
      "Re-verified after inspection",
      v3,
      "Verified v3",
      store.getDossierRevision(person.id),
    )!;
    assert.deepEqual(store.getVerifiedDossier(person.id)?.dossier, v3);

    // Verify single-snapshot isolation against an in-flight writer on a second connection.
    const writer = new DatabaseSync(path);
    try {
      writer.exec("BEGIN IMMEDIATE");
      writer
        .prepare("UPDATE person_dossiers SET dossier_json = ?, blurb = ?, reviewed_at = ? WHERE person_id = ?")
        .run(JSON.stringify(v4), v4.blurb, "2026-11-24T12:00:00.000Z", person.id);
      writer
        .prepare(`INSERT INTO person_dossier_changes
          (id, person_id, action, before_dossier_json, after_dossier_json, reason, changed_at)
          VALUES (?, ?, 'replace', ?, ?, ?, ?)`)
        .run("rev-v4", person.id, JSON.stringify(v3), JSON.stringify(v4), "Unverified v4", "2026-11-24T12:00:00.000Z");

      // Before commit, reader sees the complete committed v3 snapshot.
      assert.deepEqual(store.getVerifiedDossier(person.id)?.dossier, v3);
      assert.equal(store.getDossierRevision(person.id), third.changeId);
      writer.exec("COMMIT");

      // After commit, reader sees v4 body + unverified revision atomically.
      assert.deepEqual(store.getDossier(person.id)?.dossier, v4);
      assert.equal(store.getVerifiedDossier(person.id), undefined);

      // Concurrent verified v5 update is invisible until both dossier and verification commit.
      writer.exec("BEGIN IMMEDIATE");
      writer
        .prepare("UPDATE person_dossiers SET dossier_json = ?, blurb = ?, reviewed_at = ? WHERE person_id = ?")
        .run(JSON.stringify(v5), v5.blurb, "2026-11-24T12:01:00.000Z", person.id);
      writer
        .prepare(`INSERT INTO person_dossier_changes
          (id, person_id, action, before_dossier_json, after_dossier_json, reason, changed_at)
          VALUES (?, ?, 'replace', ?, ?, ?, ?)`)
        .run("rev-v5", person.id, JSON.stringify(v4), JSON.stringify(v5), "Verified v5", "2026-11-24T12:01:00.000Z");
      writer
        .prepare(`INSERT INTO person_dossier_verification (person_id, revision, verification, verified_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(person_id) DO UPDATE SET
            revision = excluded.revision, verification = excluded.verification, verified_at = excluded.verified_at`)
        .run(person.id, "rev-v5", "Verified v5", "2026-11-24T12:01:00.000Z");
      assert.equal(store.getVerifiedDossier(person.id), undefined);
      writer.exec("COMMIT");

      assert.deepEqual(store.getVerifiedDossier(person.id)?.dossier, v5);
    } finally {
      writer.close();
    }
  } finally {
    store.close();
  }
});

test("deleteDossier enforces optional expectedRevision compare-and-swap", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  try {
    const person = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U123",
    }).person;
    const v1 = { schemaVersion: 1, blurb: "First dossier.", sections: [] } as const;
    const v2 = { schemaVersion: 1, blurb: "Second dossier.", sections: [] } as const;

    store.replaceDossier(person.id, "v1", v1);
    const rev1 = store.getDossierRevision(person.id)!;
    store.replaceDossier(person.id, "v2", v2);
    const rev2 = store.getDossierRevision(person.id)!;

    assert.throws(
      () => store.deleteDossier(person.id, "Stale delete", rev1),
      DossierConflictError,
    );
    assert.deepEqual(store.getDossier(person.id)?.dossier, v2);
    assert.equal(store.listDossierChanges(person.id).length, 2);

    assert.equal(store.deleteDossier(person.id, "Exact revision delete", rev2), true);
    assert.equal(store.getDossier(person.id), undefined);
    const deleteRev = store.getDossierRevision(person.id)!;
    assert.notEqual(deleteRev, rev2);

    // Repeating with the pre-delete revision conflicts; matching the post-delete revision reports absent.
    assert.throws(
      () => store.deleteDossier(person.id, "Stale retry", rev2),
      DossierConflictError,
    );
    assert.equal(store.deleteDossier(person.id, "Already deleted at latest rev", deleteRev), false);

    // Legacy pre-v4 dossier with null revision honors expectedRevision = null.
    const legacy = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U456",
    }).person;
    const db = new DatabaseSync(path);
    try {
      db.prepare("INSERT INTO person_dossiers (person_id, dossier_json, blurb, reviewed_at) VALUES (?, ?, ?, ?)")
        .run(legacy.id, JSON.stringify(v1), v1.blurb, "2026-11-01T00:00:00.000Z");
    } finally {
      db.close();
    }
    assert.equal(store.getDossierRevision(legacy.id), null);
    assert.throws(
      () => store.deleteDossier(legacy.id, "Mismatched legacy rev", "some-rev"),
      DossierConflictError,
    );
    assert.equal(store.deleteDossier(legacy.id, "Delete legacy baseline", null), true);
    assert.equal(store.getDossier(legacy.id), undefined);
  } finally {
    store.close();
  }
});

test("recordDossierVerification rejects verifying a deleted dossier change ID and keeps isDossierVerified false", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  try {
    const person = store.upsertIdentity({
      provider: "slack",
      accountScope: "default",
      externalId: "U123",
    }).person;
    const v1 = { schemaVersion: 1, blurb: "Verified v1.", sections: [] } as const;
    const v2 = { schemaVersion: 1, blurb: "Recreated v2.", sections: [] } as const;

    store.replaceVerifiedDossier(person.id, "Initial verified dossier", v1, "Verified v1", null);
    assert.equal(store.isDossierVerified(person.id), true);

    assert.equal(store.deleteDossier(person.id, "No longer accurate"), true);
    const deleteRev = store.getDossierRevision(person.id);
    assert.ok(deleteRev);
    assert.equal(store.listDossierChanges(person.id)[0]?.action, "delete");
    assert.equal(store.isDossierVerified(person.id), false);
    assert.equal(store.getVerifiedDossier(person.id), undefined);

    assert.throws(
      () =>
        store.recordDossierVerification(
          person.id,
          deleteRev,
          "Attempt to verify deleted dossier revision",
        ),
      DossierConflictError,
    );
    assert.equal(store.isDossierVerified(person.id), false);
    assert.equal(store.getVerifiedDossier(person.id), undefined);

    // Even if a verification row points at the delete revision directly in SQLite,
    // verification queries still require an active dossier row and a non-delete latest change.
    const db = new DatabaseSync(path);
    try {
      db.prepare(`
        INSERT INTO person_dossier_verification (person_id, revision, verification, verified_at)
        VALUES (?, ?, 'Injected delete verification', '2026-11-24T12:00:00.000Z')
        ON CONFLICT(person_id) DO UPDATE SET
          revision = excluded.revision,
          verification = excluded.verification,
          verified_at = excluded.verified_at
      `).run(person.id, deleteRev);
    } finally {
      db.close();
    }
    assert.equal(store.isDossierVerified(person.id), false);
    assert.equal(store.getVerifiedDossier(person.id), undefined);

    // Recreating an active dossier allows verifying its new replace revision.
    store.replaceDossier(person.id, "Recreated dossier", v2);
    const recreatedRev = store.getDossierRevision(person.id);
    assert.ok(recreatedRev && recreatedRev !== deleteRev);
    store.recordDossierVerification(person.id, recreatedRev, "Verified recreated v2");
    assert.equal(store.isDossierVerified(person.id), true);
    assert.deepEqual(store.getVerifiedDossier(person.id)?.dossier, v2);
  } finally {
    store.close();
  }
});

test("interaction claim helpers enforce shared categories, single timestamp checks, and 30-day lesson TTL", () => {
  assert.deepEqual(INTERACTION_DOSSIER_CATEGORIES, ["preferences", "workingStyle"]);
  assert.equal(AGENT_LESSON_MAX_TTL_MS, 30 * 86400_000);
  assert.equal(isInteractionCategory("preferences"), true);
  assert.equal(isInteractionCategory("workingStyle"), true);
  assert.equal(isInteractionCategory("role"), false);

  const now = Date.parse("2026-11-20T00:00:00Z");
  const baseClaim = {
    statement: "Lead with the recommendation.",
    scope: "Status updates",
    reviewedAt: "2026-11-16T00:00:00Z",
    epistemicType: "reported" as const,
    evidence: [{ source: "manual" as const, locator: "Slack note" }],
  };
  assert.equal(isRenderableInteractionClaim(baseClaim, now), true);
  assert.equal(isRenderableInteractionClaim({ ...baseClaim, reviewedAt: "2026-11-25T00:00:00Z" }, now), false);
  assert.equal(isRenderableInteractionClaim({ ...baseClaim, scope: undefined }, now), false);
  assert.equal(isRenderableInteractionClaim({ ...baseClaim, expiresAt: "2026-11-20T00:00:00Z" }, now), false);
  assert.equal(
    isRenderableInteractionClaim(
      { ...baseClaim, epistemicType: "agent_assessment", expiresAt: "2026-12-16T00:00:00Z" },
      now,
    ),
    true,
  );
  assert.equal(
    isRenderableInteractionClaim(
      { ...baseClaim, epistemicType: "agent_assessment", expiresAt: "2026-12-17T00:00:00Z" },
      now,
    ),
    false,
  );
});

test("restores an unavailable person without restoring injection or deleting related records", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    const { person } = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-a",
      externalId: "U123",
    });
    store.setInjection(person.id, true);
    const company = store.setCompany(person.id, { name: "Unblock Labs" });
    const dossier = {
      schemaVersion: 1,
      blurb: "Prefers concise decisions.",
      sections: [],
    } as const;
    store.replaceDossier(person.id, "test setup", dossier);
    assert.equal(store.softDeletePerson(person.id)?.status, "unavailable");

    const restored = store.restorePerson(person.id);
    assert.equal(restored?.status, "active");
    assert.equal(restored?.injectionEnabled, false);
    assert.equal(restored?.companyId, company?.id);
    assert.equal(store.listIdentities(person.id).length, 1);
    assert.deepEqual(store.getDossier(person.id)?.dossier, dossier);
    assert.equal(
      store.listTodos().find((todo) => todo.deduplicationKey === `soft-delete-review:${person.id}`)
        ?.status,
      "open",
    );
    assert.equal(store.restorePerson(person.id), undefined);
    assert.equal(store.restorePerson("missing"), undefined);
  } finally {
    store.close();
  }
});

test("stores one durable whisper receipt per thread and person", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    const first = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-a",
      externalId: "U123",
    }).person;
    const second = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace-a",
      externalId: "U456",
    }).person;

    const receipt = store.recordWhisperReceipt({
      threadKey: "slack:workspace-a:C1:1.0",
      personId: first.id,
      runId: "run-1",
      contribution: "first contribution",
      dossierRevision: "first revision",
      validUntil: 123,
    });
    assert.equal(receipt.runId, "run-1");
    assert.deepEqual(store.getWhisperReceipt("slack:workspace-a:C1:1.0", first.id), receipt);
    assert.deepEqual(
      store.recordWhisperReceipt({
        threadKey: "slack:workspace-a:C1:1.0",
        personId: first.id,
        runId: "run-2",
        contribution: "replacement",
        dossierRevision: "second revision",
        validUntil: null,
      }),
      receipt,
    );
    assert.equal(
      store.recordWhisperReceipt({
        threadKey: "slack:workspace-a:C1:1.0",
        personId: second.id,
        runId: "run-3",
        contribution: "second person",
        dossierRevision: "third revision",
        validUntil: null,
      }).runId,
      "run-3",
    );
  } finally {
    store.close();
  }
});

test("adds the core identity link to a v5 database without changing its people or handles", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  const identity = { provider: "slack", accountScope: "unblock", externalId: "U_UNBLOCK" };
  const { person, identity: before } = store.upsertIdentity(identity);
  store.setInjection(person.id, false);
  store.close();

  // Reproduce the previous release's v5 schema, including its real indexes and FK relationships.
  {
    using db = new DatabaseSync(path);
    db.exec("DROP INDEX IF EXISTS idx_people_core_person_id");
    if (db.prepare("SELECT 1 FROM pragma_table_info('people') WHERE name = 'core_person_id'").get()) {
      db.exec("ALTER TABLE people DROP COLUMN core_person_id");
    }
  }

  for (let opens = 0; opens < 2; opens++) {
    const migrated = new PeopleStore(path, options);
    try {
      assert.equal(migrated.findPersonByIdentity(identity.provider, identity.accountScope, identity.externalId)?.id, person.id);
      assert.deepEqual(migrated.listIdentities(person.id), [before]);
      assert.equal(migrated.getPerson(person.id)?.injectionEnabled, false);
      using db = new DatabaseSync(path, { readOnly: true });
      assert.equal(db.prepare("SELECT core_person_id FROM people WHERE id = ?").get(person.id)?.core_person_id, null);
      assert.deepEqual(db.prepare("SELECT name FROM pragma_index_info('idx_people_core_person_id')").all().map(row => row.name),
        ["core_person_id"]);
    } finally { migrated.close(); }
  }
});

test("migrates version 1 people directly to current agent-owned semantics", async t => {
  const path = await temporaryPath(t);
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, primary_domain TEXT,
      status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
    CREATE TABLE people (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, preferred_name TEXT,
      status TEXT NOT NULL, company_id TEXT REFERENCES companies(id),
      refinement_enabled INTEGER NOT NULL DEFAULT 0, injection_enabled INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
    CREATE TABLE person_identities (person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      provider TEXT NOT NULL, account_scope TEXT NOT NULL, external_id TEXT NOT NULL,
      display_name TEXT, real_name TEXT, handle TEXT, avatar_url TEXT, title TEXT, is_bot INTEGER,
      is_deactivated INTEGER NOT NULL DEFAULT 0, first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL, last_synced_at TEXT,
      PRIMARY KEY (provider, account_scope, external_id)) STRICT;
    CREATE TABLE person_dossiers (person_id TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
      dossier_json TEXT NOT NULL, blurb TEXT NOT NULL, reviewed_at TEXT NOT NULL) STRICT;
    CREATE TABLE people_todos (id TEXT PRIMARY KEY, deduplication_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL, context_json TEXT NOT NULL, status TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      resolved_at TEXT, resolution_note TEXT) STRICT;
    CREATE INDEX people_policy_seen ON people(refinement_enabled, last_seen_at);
    INSERT INTO people VALUES
      ('active', 'Active', NULL, 'active', NULL, 0, 0, NULL, 'now', 'now'),
      ('archived', 'Archived', NULL, 'archived', NULL, 1, 0, NULL, 'now', 'now');
    PRAGMA user_version = 1;
  `);
  db.close();

  const store = new PeopleStore(path, options);
  try {
    assert.equal(store.getPerson("active")?.injectionEnabled, true);
    assert.equal(store.getPerson("archived")?.injectionEnabled, false);
    const migrated = new DatabaseSync(path, { readOnly: true });
    try {
      const columns = migrated
        .prepare("PRAGMA table_info(people)")
        .all()
        .map((row) => (row as { name: string }).name);
      assert.equal(columns.includes("refinement_enabled"), false);
      assert.equal(
        migrated.prepare("SELECT version FROM memory_schema WHERE component='people'").get()?.version,
        5,
      );
    } finally {
      migrated.close();
    }
  } finally {
    store.close();
  }
});

test("migrates version 2 without losing dossiers or historical whisper receipts", async t => {
  const path = await temporaryPath(t);
  const initial = new PeopleStore(path, options);
  const person = initial.upsertIdentity({
    provider: "slack",
    accountScope: "workspace-a",
    externalId: "U123",
    displayName: "Bek",
  }).person;
  const dossier = {
    schemaVersion: 1,
    blurb: "Prefers concise decisions.",
    sections: [],
  } as const;
  initial.replaceDossier(person.id, "test setup", dossier);
  const receipt = initial.recordWhisperReceipt({
    threadKey: "slack:workspace-a:C1:1.0",
    personId: person.id,
    runId: "run-1",
    contribution: dossier.blurb,
    dossierRevision: "revision",
    validUntil: 123,
  });
  initial.close();

  const version2 = new DatabaseSync(path);
  version2.exec(`
    DROP TABLE person_dossier_changes;
    ALTER TABLE person_whisper_receipts DROP COLUMN dossier_revision;
    ALTER TABLE person_whisper_receipts DROP COLUMN valid_until;
    CREATE TABLE person_evidence_receipts (
      person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      locator TEXT NOT NULL,
      processed_at TEXT NOT NULL,
      PRIMARY KEY (person_id, source, locator)
    ) STRICT;
  `);
  version2
    .prepare("INSERT INTO person_evidence_receipts VALUES (?, 'session', ?, 'now')")
    .run(person.id, "session:one:event:1");
  version2.exec("DROP TABLE memory_schema; PRAGMA user_version = 2");
  version2.close();

  const migrated = new PeopleStore(path, options);
  try {
    assert.equal(migrated.getPerson(person.id)?.displayName, "Bek");
    assert.deepEqual(migrated.getDossier(person.id)?.dossier, dossier);
    assert.deepEqual(
      migrated.getWhisperReceipt("slack:workspace-a:C1:1.0", person.id),
      { ...receipt, dossierRevision: null, validUntil: null },
    );
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get("person_evidence_receipts"),
        undefined,
      );
      assert.equal(
        db.prepare("SELECT version FROM memory_schema WHERE component='people'").get()?.version,
        5,
      );
    } finally {
      db.close();
    }
  } finally {
    migrated.close();
  }
});

test("migrates version 3 without changing existing people data", async t => {
  const path = await temporaryPath(t);
  const initial = new PeopleStore(path, options);
  const person = initial.upsertIdentity({
    provider: "slack",
    accountScope: "workspace-a",
    externalId: "U123",
    displayName: "Bek",
  }).person;
  const dossier = {
    schemaVersion: 1,
    blurb: "Prefers concise decisions.",
    sections: [],
  } as const;
  initial.replaceDossier(person.id, "Existing dossier", dossier);
  initial.close();

  const version3 = new DatabaseSync(path);
  version3.exec(`DROP TABLE person_dossier_changes; DROP TABLE memory_schema; PRAGMA user_version = 3;
    ALTER TABLE person_whisper_receipts DROP COLUMN dossier_revision;
    ALTER TABLE person_whisper_receipts DROP COLUMN valid_until;`);
  version3.close();

  const migrated = new PeopleStore(path, options);
  try {
    assert.equal(migrated.getPerson(person.id)?.displayName, "Bek");
    assert.deepEqual(migrated.getDossier(person.id)?.dossier, dossier);
    assert.deepEqual(migrated.listDossierChanges(person.id), []);
    assert.equal(migrated.isDossierVerified(person.id), false);
    assert.equal(migrated.getDossierRevision(person.id), null);
    migrated.recordDossierVerification(person.id, null, "Complete validation of original legacy evidence and newer corrections");
    assert.equal(migrated.isDossierVerified(person.id), true);
    assert.deepEqual(migrated.getDossier(person.id)?.dossier, dossier, "verification establishes a revision without rewriting the old dossier");
    assert.equal(migrated.deleteDossier(person.id, "No longer useful"), true);
    assert.equal(migrated.listDossierChanges(person.id)[0]?.action, "delete");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        db.prepare("SELECT version FROM memory_schema WHERE component='people'").get()?.version,
        5,
      );
    } finally {
      db.close();
    }
  } finally {
    migrated.close();
  }
});

test("observeIdentity coalesces unchanged repeat sightings without a write and keeps changes and inactive people atomic", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  const db = new DatabaseSync(path);
  try {
    const base = { provider: "slack", accountScope: "workspace", externalId: "U1", displayName: "Mira", handle: "mira" };
    assert.equal(store.observeIdentity({ ...base, seenAt: "2026-11-29T12:00:00.000Z" }), "created");
    // `data_version` moves on this observer connection whenever another connection commits.
    const commits = () => Number(db.prepare("PRAGMA data_version").get()!.data_version);
    const seen = () => db.prepare("SELECT p.last_seen_at person, i.last_seen_at identity FROM people p JOIN person_identities i ON i.person_id=p.id").get();
    const writesBefore = commits();
    // Same metadata inside the window, including an out-of-order older event: no write lock, no row change.
    assert.equal(store.observeIdentity({ ...base, seenAt: "2026-11-29T12:00:30.000Z" }), "coalesced");
    assert.equal(store.observeIdentity({ ...base, seenAt: "2026-11-29T11:59:00.000Z" }), "coalesced");
    assert.equal(store.observeIdentity({ provider: "slack", accountScope: "workspace", externalId: "U1", seenAt: "2026-11-29T12:00:40.000Z" }), "coalesced");
    assert.deepEqual({ ...seen() }, { person: "2026-11-29T12:00:00.000Z", identity: "2026-11-29T12:00:00.000Z" });
    assert.equal(commits(), writesBefore, "coalesced sightings never commit");
    // Changed metadata or an elapsed window still writes.
    assert.equal(store.observeIdentity({ ...base, handle: "mira.new", seenAt: "2026-11-29T12:00:45.000Z" }), "updated");
    assert.equal(store.findIdentity("slack", "workspace", "U1")?.handle, "mira.new");
    assert.equal(store.observeIdentity({ ...base, handle: "mira.new", seenAt: "2026-11-29T12:02:00.000Z" }), "updated");
    assert.deepEqual({ ...seen() }, { person: "2026-11-29T12:02:00.000Z", identity: "2026-11-29T12:02:00.000Z" });
    assert.equal(store.observeIdentity({ ...base, handle: "mira.new", seenAt: "2026-11-29T12:03:00.000Z" }, { coalesceMs: 0 }), "updated");
    assert.notEqual(commits(), writesBefore);
    // Inactive people are checked under the write lock and never touched.
    const person = store.findPersonByIdentity("slack", "workspace", "U1")!;
    store.softDeletePerson(person.id);
    assert.equal(store.observeIdentity({ ...base, handle: "other", seenAt: "2026-11-29T13:00:00.000Z" }), "inactive");
    assert.equal(store.findIdentity("slack", "workspace", "U1")?.handle, "mira.new");
    // A placeholder name still gets repaired even when everything else matches.
    store.observeIdentity({ provider: "slack", accountScope: "workspace", externalId: "U2", seenAt: "2026-11-29T12:00:00.000Z" });
    store.observeIdentity({ provider: "slack", accountScope: "workspace", externalId: "U2", displayName: "Ravi", seenAt: "2026-11-29T12:00:10.000Z" });
    assert.equal(store.findPersonByIdentity("slack", "workspace", "U2")?.displayName, "Ravi");
  } finally {
    db.close();
    store.close();
  }
});

test("observeIdentity unlinks on null and preserves a link when the host omits it", async t => {
  const store = new PeopleStore(await temporaryPath(t), options);
  try {
    const key = { provider: "slack", accountScope: "work", externalId: "U1" };
    const person = () => store.findPersonByIdentity(key.provider, key.accountScope, key.externalId);
    const sighting = { ...key, seenAt: "2026-11-29T12:00:00.000Z" };
    store.observeIdentity(sighting, { corePersonId: "mira" });
    const id = person()?.id;
    store.observeIdentity(sighting, { corePersonId: undefined, coalesceMs: 0 });
    assert.equal(person()?.corePersonId, "mira");
    store.observeIdentity(sighting, { corePersonId: null });
    assert.equal(person()?.corePersonId, undefined);
    assert.equal(person()?.id, id);
  } finally {
    store.close();
  }
});

test("listActivePeople and the latest dossier revision are served by indexes without a temp B-tree sort", async t => {
  const path = await temporaryPath(t);
  const store = new PeopleStore(path, options);
  const db = new DatabaseSync(path);
  try {
    const plan = (sql: string, ...args: (string | number)[]) =>
      db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => String(row.detail)).join("\n");
    for (const sql of ["SELECT * FROM people ORDER BY last_seen_at DESC, id LIMIT 50 OFFSET 0",
      "SELECT * FROM people WHERE status = 'active' ORDER BY last_seen_at DESC, id LIMIT 50 OFFSET 0",
      "SELECT id FROM person_dossier_changes WHERE person_id = 'p' ORDER BY rowid DESC LIMIT 1"]) {
      assert.doesNotMatch(plan(sql), /TEMP B-TREE/u, sql);
      assert.match(plan(sql), /USING (COVERING )?INDEX/u, sql);
    }
    const seen = (externalId: string, seenAt: string) => store.upsertIdentity({ provider: "slack", accountScope: "w", externalId, seenAt }).person;
    const old = seen("U1", "2026-11-01T00:00:00.000Z");
    seen("U2", "2026-11-03T00:00:00.000Z");
    seen("U3", "2026-11-02T00:00:00.000Z");
    store.softDeletePerson(old.id);
    assert.deepEqual(store.listActivePeople().map(person => person.lastSeenAt), ["2026-11-03T00:00:00.000Z", "2026-11-02T00:00:00.000Z"]);
    assert.deepEqual(store.listActivePeople(50, 0, true).map(person => person.lastSeenAt),
      ["2026-11-03T00:00:00.000Z", "2026-11-02T00:00:00.000Z", "2026-11-01T00:00:00.000Z"]);
  } finally {
    db.close();
    store.close();
  }
});

test("a hot-path cold open fails fast behind a writer and skips the write lock once the schema is current", async t => {
  const path = await temporaryPath(t);
  const locker = new DatabaseSync(path);
  locker.exec("PRAGMA journal_mode=WAL; CREATE TABLE lock_probe(x); BEGIN IMMEDIATE; INSERT INTO lock_probe VALUES (0)");
  try {
    const started = performance.now();
    assert.throws(() => new PeopleStore(path, { ...options, busyTimeoutMs: 20 }), /locked|busy/iu, "an unmigrated store needs the lock");
    assert.ok(performance.now() - started < 2_000, "the hot-path timeout, not the 5 s main default, bounds the wait");
  } finally { locker.exec("ROLLBACK"); }
  new PeopleStore(path, options).close(); // migrate once
  locker.exec("BEGIN IMMEDIATE; INSERT INTO lock_probe VALUES (1)");
  try {
    const store = new PeopleStore(path, { ...options, busyTimeoutMs: 20 });
    try {
      assert.equal(store.findPersonByIdentity("slack", "default", "U404"), undefined,
        "a current schema opens without BEGIN IMMEDIATE and reads behind the writer");
    } finally { store.close(); }
  } finally { locker.exec("ROLLBACK"); locker.close(); }
  const stores = new PeopleStores({ stateRoot: await tempDir(t, "people-stores-"), ...options });
  try {
    const store = stores.get("main", { busyTimeoutMs: 20 });
    assert.equal(stores.get("main"), store, "cached after the cold open");
  } finally { stores.closeAll(); }
});

test("dossier write bounds follow steward.peopleShadow limits, with 0 = unlimited", async t => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const directory = mkdtempSync(join(tmpdir(), "unblock-people-limits-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const overrides = join(directory, "overrides.json");
  writeFileSync(overrides, JSON.stringify({ steward: { peopleShadow: { maxClaimChars: 0, maxScopeChars: 300, maxDossierReasonChars: 0 } } }));
  const script = `
    import { PeopleStore } from "./src/people-store.ts";
    const store = new PeopleStore(${JSON.stringify(join(directory, "people.sqlite"))}, { maxOpenTodos: 0 });
    const claim = (statement, scope) => ({ schemaVersion: 1, blurb: "Mira leads ExampleCo.", sections: [{ category: "role",
      claims: [{ statement, scope, evidence: [{ source: "session", locator: "s#1" }], epistemicType: "observed" }] }] });
    const ok = f => { try { f(); return true; } catch { return false; } };
    const { person } = store.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U1" });
    console.log(JSON.stringify([
      ok(() => store.validateDossier(claim("x".repeat(5000), "s".repeat(300)))),
      ok(() => store.validateDossier(claim("x", "s".repeat(301)))),
      ok(() => store.replaceDossier(person.id, "r".repeat(5000), claim("x", "team"))),
    ]));
    store.close();`;
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script],
    { env: { ...process.env, UNBLOCK_MEMORY_DEFAULTS_FILE: overrides }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").at(-1)!), [true, false, true],
    "unlimited claims and reasons are accepted; a raised scope bound is enforced at its new value");
});

test("lowering write caps leaves historical dossiers inspectable, replaceable, and deletable", async t => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const directory = mkdtempSync(join(tmpdir(), "unblock-people-lowered-limits-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const overrides = join(directory, "overrides.json");
  const setup = `
    import assert from "node:assert/strict";
    import { PeopleStore } from "./src/people-store.ts";
    const store = new PeopleStore(${JSON.stringify(join(directory, "people.sqlite"))}, { maxOpenTodos: 0 });
    const person = externalId => store.upsertIdentity({ provider: "slack", accountScope: "default", externalId }).person;
    const dossier = length => ({ schemaVersion: 1, blurb: "Mira leads ExampleCo.", sections: [{ category: "role",
      claims: [{ statement: "x".repeat(length), scope: "s".repeat(length), evidence: [{ source: "session", locator: "s#1" }],
        epistemicType: "observed" }] }] });
    const replace = person("replace"), remove = person("remove");
  `;
  const run = (max: number, code: string) => {
    writeFileSync(overrides, JSON.stringify({ steward: { peopleShadow: { maxClaimChars: max, maxScopeChars: max } } }));
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", setup + code + "store.close();"],
      { env: { ...process.env, UNBLOCK_MEMORY_DEFAULTS_FILE: overrides }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  run(300, `
    for (const p of [replace, remove]) assert.ok(store.replaceDossier(p.id, "Original", dossier(300)));
  `);
  run(200, `
    assert.deepEqual(store.getDossier(replace.id)?.dossier, dossier(300));
    assert.throws(() => store.replaceDossier(replace.id, "Still too large", dossier(201)));
    assert.ok(store.replaceDossier(replace.id, "Shorter", dossier(200)));
    assert.deepEqual(store.getDossier(replace.id)?.dossier, dossier(200));
    assert.deepEqual(store.getDossierChange(replace.id, store.getDossierRevision(replace.id))?.beforeDossier, dossier(300));
    assert.equal(store.deleteDossier(remove.id, "Remove legacy dossier"), true);
    assert.equal(store.getDossier(remove.id), undefined);
  `);
});
