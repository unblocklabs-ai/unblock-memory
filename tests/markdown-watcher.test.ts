import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FSWatcher } from "chokidar";
import { DEFAULTS } from "../src/defaults.js";
import { QmdMemoryManager, type ManagerStore } from "../src/manager.js";
import { markdownWatcher, NativeMarkdownWatcher } from "../src/markdown-watcher.js";
import { resolveSource, resolveSources } from "../src/sources.js";
import { tempDir } from "./helpers/temp-dir.js";

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(10);
  }
}

async function write(path: string, body = "body\n"): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}

/** Records the manager-facing events of a ready native watcher. */
async function open(t: TestContext, roots: string[], workspace?: string) {
  const watcher = new NativeMarkdownWatcher(roots, workspace);
  t.after(() => watcher.close());
  const events: string[] = [], errors: unknown[] = [];
  watcher.on("all", (event, path) => events.push(`${event} ${path}`));
  watcher.on("error", error => errors.push(error));
  await new Promise<void>(resolve => watcher.once("ready", resolve));
  const expect = async (...wanted: string[]) => {
    await waitFor(() => wanted.every(event => events.includes(event)), wanted.join(", "));
    events.length = 0;
  };
  return { watcher, events, errors, expect };
}

type Listener = (event: string, filename: string | null) => void;
class FakeWatch extends EventEmitter {
  closed = false;
  constructor(readonly path: string, readonly recursive: boolean, readonly listener: Listener) { super(); }
  close() { this.closed = true; }
}

/** Replaces the platform watch, so event shapes, failures and handle counts are exact on every platform. */
function fakeWatch(t: TestContext, onOpen: (watch: FakeWatch) => void = () => {}): FakeWatch[] {
  const opened: FakeWatch[] = [];
  t.mock.method(fs, "watch", ((path: string, options: { recursive: boolean }, listener: Listener) => {
    const watch = new FakeWatch(path, options.recursive, listener);
    opened.push(watch);
    onOpen(watch);
    return watch;
  }) as unknown as typeof fs.watch);
  return opened;
}

function fakeStore(updates: string[][]): ManagerStore {
  return {
    async update(options?: { collections?: string[] }) {
      updates.push(options?.collections ?? []);
      return { collections: 1, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 };
    },
    async getStatus() { return { totalDocuments: 1, needsEmbedding: 0, hasVectorIndex: true, collections: [] }; },
    async listCollections() { return []; },
    async close() {},
  } as unknown as ManagerStore;
}

test("only macOS uses the native watcher; other platforms keep Chokidar", async t => {
  const root = await tempDir(t, "unblock-memory-watch-platform-");
  const mac = markdownWatcher.watch([root], undefined, "darwin"), linux = markdownWatcher.watch([root], undefined, "linux");
  t.after(() => Promise.all([mac.close(), linux.close()]));
  assert.ok(mac instanceof NativeMarkdownWatcher);
  assert.ok(linux instanceof FSWatcher);
});

test("opens one watch per deduplicated root however many files it holds, and closes them all", async t => {
  const opened = fakeWatch(t);
  const root = await realpath(await tempDir(t, "unblock-memory-watch-dedupe-"));
  for (let i = 0; i < 50; i++) await write(join(root, "memory", `d${i % 5}`, `${i}.md`));
  await write(join(root, "memory-other", "a.md"));
  await write(join(root, "MEMORY.md"));
  const { watcher } = await open(t, [
    join(root, "memory", "d1"), join(root, "memory"), join(root, "memory", "d2", "2.md"), join(root, "memory-other"), join(root, "MEMORY.md"),
  ]);
  assert.deepEqual(opened.map(({ path, recursive }) => [path, recursive]).sort(), [
    [root, false], [join(root, "memory"), true], [join(root, "memory-other"), true],
  ]);
  await watcher.close();
  assert.ok(watcher.closed && opened.every(watch => watch.closed));
  assert.equal(watcher.listenerCount("all"), 0);
  opened[0]!.listener("rename", "MEMORY.md");
  await delay(1_100);
  assert.equal(opened.length, 3, "neither a late event nor the settling rescan reopens a watch");
});

test("reports nested creates, edits, deletes and directory moves, ignoring everything else", async t => {
  const root = await tempDir(t, "unblock-memory-watch-tree-");
  const memory = join(root, "memory"), at = (...parts: string[]) => join(memory, ...parts);
  await write(at("a", "one.md"));
  await write(at("a", "deep", "two.md"));
  const { events, expect, errors } = await open(t, [memory]);
  await write(at("b", "c", "new.md"));
  await expect(`change ${at("b", "c", "new.md")}`);
  await writeFile(at("a", "one.md"), "edited\n");
  await expect(`change ${at("a", "one.md")}`);
  await rm(at("b", "c", "new.md"));
  await expect(`unlink ${at("b", "c", "new.md")}`);
  // FSEvents names only the moved directory, never the files inside it.
  await rename(at("a"), at("moved"));
  await expect(`unlink ${at("a", "one.md")}`, `unlink ${at("a", "deep", "two.md")}`,
    `change ${at("moved", "one.md")}`, `change ${at("moved", "deep", "two.md")}`);
  await rename(at("moved"), join(root, "outside"));
  await expect(`unlink ${at("moved", "one.md")}`, `unlink ${at("moved", "deep", "two.md")}`);

  await write(at("notes.txt"));
  await write(at("node_modules", "pkg", "README.md"));
  await write(at(".cache", "x.md"));
  await write(at("sentinel.md"));
  await waitFor(() => events.some(event => event.endsWith("sentinel.md")), "sentinel");
  assert.deepEqual([...new Set(events)], [`change ${at("sentinel.md")}`]);
  assert.deepEqual(errors, []);
});

test("watches a single file through atomic replacement, deletion and recreation, without its siblings", async t => {
  const root = await tempDir(t, "unblock-memory-watch-file-");
  const file = join(root, "MEMORY.md");
  await write(file);
  const { events, expect } = await open(t, [file]);
  await write(join(root, "OTHER.md"));
  await write(join(root, ".tmp"), "replaced\n");
  await rename(join(root, ".tmp"), file);
  await expect(`change ${file}`);
  await rm(file);
  await expect(`unlink ${file}`);
  await write(file);
  await waitFor(() => events.length > 0, "recreation");
  assert.deepEqual([...new Set(events)], [`change ${file}`]);
});

test("picks up a root that is created late, removed, and recreated", async t => {
  const root = await tempDir(t, "unblock-memory-watch-missing-");
  const memory = join(root, "not", "yet", "memory"), file = join(memory, "a.md");
  const { expect, errors } = await open(t, [memory], root);
  await write(file);
  await expect(`change ${file}`);
  await writeFile(file, "edited\n");
  await expect(`change ${file}`);
  await rm(join(root, "not"), { recursive: true });
  await expect(`unlink ${file}`);
  await write(file);
  await expect(`change ${file}`);
  assert.deepEqual(errors, []);
});

test("follows symlinked directories and files, and survives link cycles", async t => {
  const root = await tempDir(t, "unblock-memory-watch-links-");
  const skills = join(root, "skills"), shared = join(root, "shared");
  await write(join(shared, "deploy", "SKILL.md"));
  await write(join(root, "single", "real.md"));
  await mkdir(skills);
  await symlink(join(shared, "deploy"), join(skills, "deploy"));
  await symlink(join(root, "single", "real.md"), join(skills, "linked.md"));
  await symlink(skills, join(skills, "loop"));
  const { expect } = await open(t, [skills]);
  await writeFile(join(shared, "deploy", "SKILL.md"), "edited\n");
  await expect(`change ${join(skills, "deploy", "SKILL.md")}`);
  await writeFile(join(root, "single", "real.md"), "edited\n");
  await expect(`change ${join(skills, "linked.md")}`);
  await rm(join(skills, "deploy"));
  await expect(`unlink ${join(skills, "deploy", "SKILL.md")}`);
});

test("a null filename reconciles every root, and replayed events change nothing", async t => {
  const opened = fakeWatch(t);
  const root = await realpath(await tempDir(t, "unblock-memory-watch-null-"));
  const nested = join(root, ".hidden", "approved");
  await write(join(root, "a.md"));
  await write(join(root, "gone.md"));
  await write(join(nested, "b.md"));
  const { events, expect } = await open(t, [root, nested]);
  assert.deepEqual(opened.map(watch => watch.path), [root]);
  opened[0]!.listener("rename", "a.md");
  opened[0]!.listener("change", null);
  await delay(100);
  assert.deepEqual(events, []);
  await writeFile(join(root, "a.md"), "edited\n");
  await writeFile(join(nested, "b.md"), "edited\n");
  await rm(join(root, "gone.md"));
  opened[0]!.listener("change", null);
  await expect(`change ${join(root, "a.md")}`, `change ${join(nested, "b.md")}`, `unlink ${join(root, "gone.md")}`);
});

test("a failed watch is reported, reopened, and reconciled with what it missed", async t => {
  const opened = fakeWatch(t);
  const root = await realpath(await tempDir(t, "unblock-memory-watch-error-"));
  await write(join(root, "a.md"));
  const { errors, expect } = await open(t, [root]);
  opened[0]!.emit("error", new Error("stream died"));
  assert.equal(opened[0]!.closed, true);
  assert.equal((errors[0] as Error).message, "stream died");
  await writeFile(join(root, "a.md"), "missed\n");
  await expect(`change ${join(root, "a.md")}`);
  await waitFor(() => opened.length === 2, "reopened watch");
  assert.equal(opened[1]!.closed, false);
});

test("becomes ready while events never stop, then reports live changes", async t => {
  const root = await realpath(await tempDir(t, "unblock-memory-watch-busy-"));
  const file = join(root, "a.md");
  await write(file);
  let noisy = true, noise = 0;
  t.after(() => { noisy = false; });
  fakeWatch(t, watch => {
    const tick = () => {
      if (!noisy) return;
      noise++;
      watch.listener("change", "server.log");
      setImmediate(tick);
    };
    tick();
  });
  const watcher = new NativeMarkdownWatcher([root]);
  t.after(() => watcher.close());
  const events: string[] = [];
  watcher.on("all", (event, path) => events.push(`${event} ${path}`));
  let ready = false;
  watcher.once("ready", () => { ready = true; });
  await waitFor(() => ready, "ready under continuous events");
  assert.ok(noise > 0, "events arrived before readiness");
  assert.equal(events.length, 0, "the baseline itself is silent");
  await writeFile(file, "edited\n");
  // Nothing names the file: the settling rescan finds it while the noise continues.
  await waitFor(() => events.includes(`change ${file}`), "live change");
});

test("healthy sibling events never reopen a failing watch early or past its retry cap", async t => {
  const root = await realpath(await tempDir(t, "unblock-memory-watch-bounded-"));
  const bad = join(root, "bad"), good = join(root, "good");
  await write(join(bad, "a.md"));
  await write(join(good, "b.md"));
  let attempts = 0;
  const opened = fakeWatch(t, watch => {
    if (watch.path !== bad) return;
    attempts++;
    throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
  });
  // Real time drives the filesystem work; only the backoff timers are advanced by hand.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { watcher, errors, events } = await open(t, [bad, good]);
  const healthy = opened.find(watch => watch.path === good)!;
  let edits = 0;
  /** Delivers real sibling edits, each fully processed (its change was emitted, and the watches re-armed after it). */
  const siblingActivity = async () => {
    for (let i = 0; i < 6; i++) {
      const seen = events.length;
      await writeFile(join(good, "b.md"), `${"x".repeat(++edits)}\n`);
      healthy.listener("change", "b.md");
      while (events.length === seen) await new Promise(resolve => setImmediate(resolve));
    }
    const quiet = performance.now() + 50;
    while (performance.now() < quiet) await new Promise(resolve => setImmediate(resolve));
  };
  assert.equal(attempts, 1);
  for (let retry = 1; retry <= 5; retry++) {
    const backoff = DEFAULTS.sqlite.watchRetryMs * 2 ** (retry - 1);
    t.mock.timers.tick(backoff - 1);
    await siblingActivity();
    assert.equal(attempts, retry, `no attempt before backoff ${retry} elapses`);
    t.mock.timers.tick(1);
    await siblingActivity();
    assert.equal(attempts, retry + 1, `exactly one attempt after backoff ${retry}`);
  }
  t.mock.timers.tick(10 * 60_000);
  await siblingActivity();
  assert.equal(attempts, 6, "the cap is final");
  assert.equal(errors.length, attempts);
  assert.equal(healthy.closed, false);
  await watcher.close();
});

test("the first sync waits for healthy baselines when another root fails to watch", async t => {
  const root = await realpath(await tempDir(t, "unblock-memory-watch-partial-"));
  for (let i = 0; i < 40; i++) await write(join(root, "good", `d${i}`, "note.md"));
  await write(join(root, "bad", "a.md"));
  fakeWatch(t, watch => { if (watch.path === join(root, "bad")) throw new Error("cannot watch bad"); });
  const order: string[] = [];
  const watch = markdownWatcher.watch;
  t.mock.method(markdownWatcher, "watch", (paths: readonly string[], workspace?: string) => {
    const watcher = watch(paths, workspace, "darwin");
    watcher.on("error", () => order.push("error"));
    watcher.once("ready", () => order.push("ready"));
    return watcher;
  });
  const store = fakeStore([]);
  const update = store.update;
  store.update = async options => { order.push("sync"); return update(options); };
  const manager = new QmdMemoryManager({
    dbPath: join(root, "index.sqlite"), workspaceDir: root, embeddings: false,
    sources: [resolveSource(root, "bad/**/*.md"), resolveSource(root, "good/**/*.md")],
    storeFactory: async () => store,
  });
  t.after(() => manager.close());
  await manager.start();
  assert.deepEqual(order, ["error", "ready", "sync"]);
  assert.match(JSON.stringify(manager.status()), /cannot watch bad/);
});

test("the manager debounces native events per collection, invalidates skills, and opens no per-file watch", async t => {
  const origWatch = markdownWatcher.watch;
  t.mock.method(markdownWatcher, "watch", (paths: readonly string[], workspace?: string) => origWatch(paths, workspace, "darwin"));
  const watch = t.mock.method(fs, "watch");
  const root = await tempDir(t, "unblock-memory-watch-manager-");
  for (let i = 0; i < 30; i++) await write(join(root, "memory", "topics", `${i}.md`));
  const skill = (description: string) => `---\nname: deploy\ndescription: ${description}\n---\n`;
  await write(join(root, "skills", "deploy", "SKILL.md"), skill("before"));
  await write(join(root, "MEMORY.md"));
  const memory = resolveSource(root, "memory/**/*.md"), single = resolveSource(root, "MEMORY.md");
  const updates: string[][] = [];
  const manager = new QmdMemoryManager({
    dbPath: join(root, "index.sqlite"), workspaceDir: root, embeddings: false,
    sources: [memory, single, ...resolveSources(root, [{ name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] }])],
    storeFactory: async () => fakeStore(updates),
  });
  t.after(() => manager.close());
  await manager.start();
  if (process.platform === "darwin") {
    assert.equal(watch.mock.callCount(), 3, "memory/, skills/, and MEMORY.md's directory");
  } else {
    assert.ok(watch.mock.callCount() >= 3 && watch.mock.callCount() < 15, `expected directory-only watches, got ${watch.mock.callCount()}`);
    assert.ok(watch.mock.calls.every(call => !String(call.arguments[0]).endsWith(".md")), "never watches individual .md files");
  }
  assert.equal((await manager.listSkills())[0]?.description, "before");

  updates.length = 0;
  await writeFile(join(root, "MEMORY.md"), "edited\n");
  await waitFor(() => updates.length > 0, "single-file refresh");
  assert.deepEqual(updates[0], [single.collection]);

  updates.length = 0;
  for (let i = 0; i < 30; i++) await writeFile(join(root, "memory", "topics", `${i}.md`), "edited\n");
  await write(join(root, "memory", "added", "new.md"));
  await waitFor(() => updates.length > 0, "debounced refresh");
  await delay(DEFAULTS.sqlite.watchDebounceMs * 2);
  assert.ok(updates.length <= 2, `a burst coalesces, got ${updates.length} refreshes`);
  assert.ok(updates.every(collections => collections.length === 1 && collections[0] === memory.collection));
  assert.equal(manager.status().dirty, false);

  updates.length = 0;
  await writeFile(join(root, "skills", "deploy", "SKILL.md"), skill("after"));
  let description: string | undefined;
  for (const deadline = Date.now() + 8_000; description !== "after" && Date.now() < deadline; await delay(20)) {
    description = (await manager.listSkills())[0]?.description;
  }
  assert.equal(description, "after");
  assert.deepEqual(updates, [], "a skill edit refreshes no memory collection");
  await manager.close();
});
