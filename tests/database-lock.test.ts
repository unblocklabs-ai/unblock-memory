import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openMemoryDatabase } from "../src/memory-database.js";
import { tempDir } from "./helpers/temp-dir.js";

const posix = { skip: process.platform === "win32" };

// Only a different process can observe locks lost from under SQLite's inode bookkeeping.
function sharedLock(path: string) {
  return execFileSync("python3", ["-c",
    `import errno, fcntl, sys
with open(sys.argv[1], 'r+b') as f:
    try:
        fcntl.lockf(f, fcntl.LOCK_EX | fcntl.LOCK_NB, 510, 0x40000002)
        print('unlocked')
    except OSError as e:
        if e.errno not in (errno.EACCES, errno.EAGAIN):
            raise
        print('locked')`, path], { encoding: "utf8" }).trim();
}

test("opening another store preserves SQLite's POSIX shared lock across external opens", posix, async t => {
  const path = join(await tempDir(t, "memory-lock-"), "shared.sqlite");
  {
    using a = openMemoryDatabase(path);
    a.exec("CREATE TABLE probe(n); INSERT INTO probe VALUES (42)");
    const wal = fs.statSync(path + "-wal").ino;
    assert.equal(sharedLock(path), "locked");
    fs.chmodSync(path, 0o644);
    {
      using b = openMemoryDatabase(path);
      assert.equal(b.prepare("SELECT n FROM probe").get()?.n, 42);
      assert.equal(fs.statSync(path).mode & 0o7777, 0o600);
      assert.equal(sharedLock(path), "locked");
      execFileSync(process.execPath, ["-e",
        "const d = new (require('node:sqlite').DatabaseSync)(process.argv[1]); d.exec('SELECT * FROM probe'); d.close()", path]);
      assert.equal(fs.statSync(path + "-wal").ino, wal);
    }
    assert.equal(sharedLock(path), "locked");
  }
  assert.equal(sharedLock(path), "unlocked");
  using reopened = openMemoryDatabase(path);
  assert.equal(reopened.prepare("SELECT n FROM probe").get()?.n, 42);
});

// Schedule a real filesystem change after the opener's snapshot, before it can act on it.
function afterSnapshot(t: TestContext, path: string, change: () => void) {
  const original = fs.lstatSync;
  const hook = t.mock.method(fs, "lstatSync", (name: fs.PathLike, options?: fs.StatSyncOptions) => {
    const snapshot = original(name, options);
    if (name === path) {
      hook.mock.restore();
      syncBuiltinESMExports();
      change();
    }
    return snapshot;
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
}

test("the EEXIST loser of concurrent first creation retains the winner's rows and lock and removes its temp file", posix, async t => {
  const root = await tempDir(t, "memory-create-"), path = join(root, "shared.sqlite");
  let winnerFiles: string[] = [];
  afterSnapshot(t, path, () => {
    const winner = openMemoryDatabase(path);
    t.after(() => winner.close());
    winner.exec("CREATE TABLE winner(n); INSERT INTO winner VALUES (17)");
    winnerFiles = fs.readdirSync(root).sort();
  });
  using loser = openMemoryDatabase(path);
  assert.equal(loser.prepare("SELECT n FROM winner").get()?.n, 17);
  assert.equal(sharedLock(path), "locked");
  assert.deepEqual(fs.readdirSync(root).sort(), winnerFiles);
});

for (const mode of [0o644, 0o600]) test(`opening a ${mode.toString(8)} database rejects a swapped symlink without changing its target`, posix, async t => {
  const root = await tempDir(t, "memory-swap-"), path = join(root, "shared.sqlite"), target = join(root, "other");
  for (const file of [path, target]) {
    fs.writeFileSync(file, "");
    fs.chmodSync(file, file === path ? mode : 0o644);
  }
  afterSnapshot(t, path, () => {
    fs.unlinkSync(path);
    fs.symlinkSync(target, path);
  });
  assert.throws(() => openMemoryDatabase(path).close());
  assert.equal(fs.statSync(target).mode & 0o7777, 0o644);
  assert.equal(fs.statSync(target).size, 0);
});

function syncMocks(t: TestContext) {
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test("a repaired database needs no further subprocess on reopen", posix, async t => {
  const path = join(await tempDir(t, "memory-mode-"), "shared.sqlite");
  fs.writeFileSync(path, "");
  fs.chmodSync(path, 0o644);
  const repair = t.mock.method(childProcess, "execFileSync");
  syncMocks(t);
  openMemoryDatabase(path).close();
  assert.equal(repair.mock.callCount(), 1);
  assert.equal(fs.statSync(path).mode & 0o7777, 0o600);
  openMemoryDatabase(path).close();
  assert.equal(repair.mock.callCount(), 1);
});

for (const code of ["EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]) test(`SQLite creates the database when link fails with ${code}`, posix, async t => {
  const root = await tempDir(t, "memory-link-"), path = join(root, "shared.sqlite");
  const link = t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error(code), { code }); });
  syncMocks(t);
  const mask = process.umask(0o022);
  try { openMemoryDatabase(path).close(); }
  finally { process.umask(mask); }
  assert.equal(link.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(root), ["shared.sqlite"]);
  assert.equal(fs.statSync(path).mode & 0o7777, 0o600);
});

test("a successful but ineffective chmod warns and permits SQL", posix, async t => {
  const path = join(await tempDir(t, "memory-mode-"), "shared.sqlite");
  fs.writeFileSync(path, "");
  fs.chmodSync(path, 0o644);
  const repair = t.mock.method(childProcess, "execFileSync", () => Buffer.alloc(0));
  const warning = t.mock.method(console, "warn", () => {});
  syncMocks(t);
  using db = openMemoryDatabase(path);
  db.exec("CREATE TABLE probe(n)");
  assert.equal(repair.mock.callCount(), 1);
  assert.equal(warning.mock.callCount(), 1);
  assert.match(warning.mock.calls[0].arguments[0], /644 after chmod 0600/);
  openMemoryDatabase(path).close();
  assert.equal(repair.mock.callCount(), 1);
  assert.equal(warning.mock.callCount(), 1);
  fs.chmodSync(path, 0o640);
  openMemoryDatabase(path).close();
  assert.equal(repair.mock.callCount(), 2);
  assert.equal(warning.mock.callCount(), 2);
});

test("repair failures report only the last diagnostic or terminating signal", posix, async t => {
  const path = join(await tempDir(t, "memory-mode-"), "shared.sqlite");
  fs.writeFileSync(path, "");
  fs.chmodSync(path, 0o644);
  const failure = new Error("inline script");
  t.mock.method(childProcess, "execFileSync", () => { throw failure; });
  syncMocks(t);
  Object.assign(failure, { status: 1, stderr: Buffer.from("context\nEACCES\n") });
  assert.throws(() => openMemoryDatabase(path).close(), { message: "Memory database permission repair failed (EACCES)" });
  Object.assign(failure, { status: null, signal: "SIGKILL" });
  assert.throws(() => openMemoryDatabase(path).close(), { message: "Memory database permission repair failed (SIGKILL)" });
});
