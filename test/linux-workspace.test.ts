// A successful copy is not enough: the minute-old seed must not undo fresher Boat changes on return.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { linuxWorkspace, workspaceFiles } from "../src/linux-workspace.ts";

function workspacePair(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "return-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "backup"), target = join(root, "boat"), base = join(root, "base");
  const run = (...args: string[]) => execFileSync("python3", ["-I", "-c", workspaceFiles, source, base,
    ...args.length ? args : [JSON.stringify({ id: "seed", at: 200 })]], { timeout: 10000 });
  return { root, source, target, run };
}

test("a stale seed, concurrent edits, and deletions reconcile without overwriting later Boat changes", t => {
  const { root, source, target, run } = workspacePair(t);
  for (const tree of [source, target]) {
    mkdirSync(join(tree, "sub"), { recursive: true });
    for (const name of ["sub/unchanged", "changed", "deleted", "both", "kept"]) writeFileSync(join(tree, name), "seed");
  }
  run();
  for (const name of ["sub/unchanged", "both", "kept"]) writeFileSync(join(target, name), "newer");
  for (const name of ["changed", "both"]) writeFileSync(join(source, name), "backup");
  for (const name of ["deleted", "kept"]) unlinkSync(join(source, name));
  mkdirSync(join(source, "link"));
  writeFileSync(join(source, "link", "result"), "new");
  symlinkSync(root, join(target, "link"));
  run(target, "merge");
  const read = (name: string) => readFileSync(join(target, name), "utf8");
  assert.equal(read("sub/unchanged"), "newer");
  assert.equal(read("changed"), "backup");
  assert.equal(read("both"), "backup");
  assert.equal(read(readdirSync(target).find(name => name.startsWith(".boat-") && name.endsWith("-both"))!), "newer");
  assert.equal(read("kept"), "newer");
  assert.ok(!readdirSync(target).includes("deleted"));
  assert.equal(read("link/result"), "new");
  assert.ok(!readdirSync(root).includes("result"));
});

test("a seeded file or symlink can become a directory without blocking the return", t => {
  const { source, target, run } = workspacePair(t);
  for (const tree of [source, target]) {
    mkdirSync(tree);
    writeFileSync(join(tree, "file"), "seed");
    symlinkSync("file", join(tree, "link"));
  }
  run();
  for (const name of ["file", "link"]) {
    unlinkSync(join(source, name));
    mkdirSync(join(source, name));
    writeFileSync(join(source, name, "result"), name);
  }
  run(target, "merge");
  assert.deepEqual(readdirSync(target).sort(), ["file", "link"]);
  for (const name of ["file", "link"]) assert.equal(readFileSync(join(target, name, "result"), "utf8"), name);
});

test("read-only directories on either disk allow edits, deletions and conflicts without leaking write access", t => {
  const { source, target, run } = workspacePair(t);
  for (const tree of [source, target]) {
    mkdirSync(join(tree, "existing"), { recursive: true });
    for (const name of ["file", "removed", "both"]) writeFileSync(join(tree, "existing", name), "seed");
  }
  run();
  unlinkSync(join(source, "existing", "removed"));
  mkdirSync(join(source, "added"));
  writeFileSync(join(source, "added", "file"), "backup");
  const existing = join(target, "existing");
  const locked = [join(source, "existing"), existing, join(source, "added")];
  for (const dir of locked) chmodSync(dir, 0o555);
  try {
    writeFileSync(join(source, "existing", "file"), "backup");
    writeFileSync(join(source, "existing", "both"), "backup");
    writeFileSync(join(existing, "both"), "boat");
    run(target, "merge");
    for (const name of ["existing", "added"]) assert.equal(readFileSync(join(target, name, "file"), "utf8"), "backup");
    assert.ok(!readdirSync(existing).includes("removed"));
    assert.equal(readFileSync(join(existing, "both"), "utf8"), "backup");
    const conflict = readdirSync(existing).find(name => name.startsWith(".boat-") && name.endsWith("-both"));
    assert.equal(readFileSync(join(existing, conflict!), "utf8"), "boat");
    assert.equal(lstatSync(existing).mode & 0o777, 0o555);
    assert.equal(lstatSync(join(source, "existing")).mode & 0o777, 0o555);
    assert.equal(lstatSync(join(target, "added")).mode & 0o777, 0o555);
  } finally {
    for (const tree of [source, target]) for (const name of readdirSync(tree)) chmodSync(join(tree, name), 0o755);
  }
});

test("deleting a tree preserves only newer Boat edits and additions inside it", t => {
  const { source, target, run } = workspacePair(t);
  for (const tree of [source, target]) {
    mkdirSync(join(tree, "reports", "old"), { recursive: true });
    for (const name of ["changed", "unchanged", "old/stale"]) writeFileSync(join(tree, "reports", name), "seed");
  }
  run();
  rmSync(join(source, "reports"), { recursive: true });
  for (const name of ["changed", "added"]) writeFileSync(join(target, "reports", name), "new");
  run(target, "merge");
  assert.deepEqual(readdirSync(join(target, "reports")).sort(), ["added", "changed"]);
  assert.equal(readFileSync(join(target, "reports", "changed"), "utf8"), "new");
});

test("an edit inside a Boat-deleted tree restores only E2B changes", t => {
  const { source, target, run } = workspacePair(t);
  mkdirSync(target);
  const reports = join(source, "reports");
  mkdirSync(join(reports, "old"), { recursive: true });
  for (const name of ["changed", "unchanged", "old/stale"]) writeFileSync(join(reports, name), "seed");
  run();
  writeFileSync(join(reports, "changed"), "backup");
  mkdirSync(join(reports, "added"));
  run(target, "merge");
  assert.deepEqual(readdirSync(join(target, "reports")).sort(), ["added", "changed"]);
  assert.equal(readFileSync(join(target, "reports", "changed"), "utf8"), "backup");
});

test("a named pipe returns with regular files without waiting for a reader or writer", t => {
  const { source, target, run } = workspacePair(t);
  mkdirSync(source);
  mkdirSync(target);
  execFileSync("mkfifo", [join(source, "seeded")]);
  run();
  execFileSync("mkfifo", [join(source, "pipe")]);
  writeFileSync(join(source, "result"), "backup");
  run(target, "merge");
  assert.ok(lstatSync(join(target, "pipe")).isFIFO());
  assert.deepEqual(readdirSync(target).sort(), ["pipe", "result"]);
  assert.equal(readFileSync(join(target, "result"), "utf8"), "backup");
});

test("a retained disk older than the seed cannot silently lose untouched E2B files", t => {
  for (const older of [true, false]) {
    const { source, target, run } = workspacePair(t);
    mkdirSync(join(source, "reports"), { recursive: true });
    mkdirSync(target);
    writeFileSync(join(source, "reports", "result"), "seed");
    writeFileSync(join(source, "version"), "seed");
    run();
    const retained = older ? "old" : "new";
    writeFileSync(join(target, "version"), retained);
    run(target, "restore", JSON.stringify({ id: retained, at: older ? 100 : 300 }));
    assert.equal(readFileSync(join(target, "version"), "utf8"), older ? "seed" : "new");
    if (older) {
      assert.equal(readFileSync(join(target, "reports", "result"), "utf8"), "seed");
      const conflict = readdirSync(target).find(name => name.startsWith(".boat-") && name.endsWith("-version"));
      assert.equal(readFileSync(join(target, conflict!), "utf8"), "old");
    } else assert.deepEqual(readdirSync(target), ["version"]);
  }
});

test("privileged transfer commands reject ambiguous paths and overlapping accounts", () => {
  const config = { root: "/srv/homes", dedicatedUid: 2200, transportUid: 1200 };
  const ops = linuxWorkspace(config);
  assert.throws(() => linuxWorkspace({ ...config, dedicatedUid: 1200 }));
  assert.throws(() => linuxWorkspace({ ...config, dedicatedUid: 0 }));
  assert.throws(() => ops.packCommand("/srv/homes/user", "/tmp/file;exit"));
  assert.throws(() => ops.mergeCommand("/tmp/file", "/srv/homes/user", ["/srv/homes/../etc"], "merge"));
  assert.throws(() => ops.seedCommand("/tmp/file", "/other/user", { folder: "/srv/homes/user", id: "s", at: null }));
  assert.match(ops.packCommand("/srv/homes/user", "/tmp/file"), /pkill -STOP -u 2200/);
});

test("a source named work keeps its original outside the scratch tree cleared on retry", () => {
  const ops = linuxWorkspace({ root: "/srv/homes", dedicatedUid: 2200, transportUid: 1200 });
  const merge = (key: string) => ops.mergeCommand("/tmp/in", "/srv/homes/" + key, ["/srv/homes/live"], "merge");
  assert.ok(merge("work").includes('original="$state/.original-work"'));
  assert.ok(merge("original-work").includes('original="$state/original-work"'));
  assert.throws(() => merge(".original-work"));
});

test("later changes to exclusion lists cannot alter a privileged command", () => {
  const exclude = ["cache"];
  const ops = linuxWorkspace({ root: "/srv/homes", dedicatedUid: 2200, transportUid: 1200, exclude });
  const pack = () => ops.packCommand("/srv/homes/user", "/tmp/file");
  const original = pack();
  exclude[0] = "invalid;name";
  assert.equal(pack(), original);
});

test("return preserves destination-only chmod and applies backup chmod even without file edits", t => {
  for (const mode of ["merge", "replace"]) {
    const { source, target, run } = workspacePair(t);
    for (const root of [source, target]) {
      mkdirSync(join(root, "parent", "private"), { recursive: true });
      chmodSync(join(root, "parent"), 0o755);
      chmodSync(join(root, "parent", "private"), 0o755);
    }
    run();
    chmodSync(join(source, "parent", "private"), 0o700);
    chmodSync(join(target, "parent"), 0o750);
    run(target, mode);
    assert.equal(lstatSync(join(target, "parent", "private")).mode & 0o777, 0o700);
    assert.equal(lstatSync(join(target, "parent")).mode & 0o777, mode === "merge" ? 0o750 : 0o755);
  }
});

test("a retried seed never exposes the tree before its baseline or packs a half-published baseline", () => {
  const ops = linuxWorkspace({ root: "/srv/homes", dedicatedUid: 2200, transportUid: 1200 });
  const seed = ops.seedCommand("/tmp/in", "/srv/homes/b", { folder: "/srv/homes/a", id: "s", at: null });
  assert.ok(seed.includes("rm -f /srv/homes/b.base\nrm -rf /srv/homes/b.seeding"));
  assert.match(seed, /flock -x 9[\s\S]*mv -T "\$tree" \/srv\/homes\/b\.seeding\nmv -T "\$stage\/base" \/srv\/homes\/b\.base\nmv -Tn \/srv\/homes\/b\.seeding \/srv\/homes\/b/);
  assert.match(ops.packCommand("/srv/homes/b", "/tmp/out"), /test -f b\.base && test ! -e b\.seeding/);
});
