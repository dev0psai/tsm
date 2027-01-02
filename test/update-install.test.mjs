// An update must leave a working tsm whatever happens to it (stability run 2027-01-02).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { handoffPending } from "../src/platform.mjs";
import { installInto, lockPrefix, pkgDirOf, swapInstall } from "../src/update.mjs";

const box = (win) => { const p = mkdtempSync(join(tmpdir(), "tsm-upd-")); mkdirSync(pkgDirOf(p, win), { recursive: true }); return p; };
const lockFile = (p) => join(dirname(pkgDirOf(p)), ".tsm-update.lock");

test("update lock: a second update is refused, a dead or ancient one is taken over", () => {
  const p = box(), unlock = lockPrefix(p);
  assert.throws(() => lockPrefix(p), /another tsm update is running/);
  unlock();
  assert.ok(!existsSync(lockFile(p)));
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(lockFile(p), String(dead));
  lockPrefix(p)();
  writeFileSync(lockFile(p), String(process.pid));
  const old = new Date(Date.now() - 3600_000); utimesSync(lockFile(p), old, old);
  lockPrefix(p)();
  lockPrefix(box(true), true)(); // Windows: <prefix>\\node_modules, no lib
  lockPrefix(box(false), false)();
});

test("update swap: the new install replaces the old one; a failed swap keeps the old one", () => {
  const p = box(), mods = dirname(pkgDirOf(p)), cur = join(mods, "tsm"), staged = join(mods, "staged");
  writeFileSync(join(cur, "v"), "old");
  assert.throws(() => swapInstall(join(mods, "missing"), cur));
  assert.equal(readFileSync(join(cur, "v"), "utf8"), "old");
  mkdirSync(staged); writeFileSync(join(staged, "v"), "new");
  swapInstall(staged, cur);
  assert.equal(readFileSync(join(cur, "v"), "utf8"), "new");
  assert.deepEqual(readdirSync(mods), ["tsm"]);
});

test("handoff: pending while a server of it lives, over at once when both are gone", () => {
  const d = mkdtempSync(join(tmpdir(), "tsm-ho-")), h = join(d, "handoff"), fs = { existsSync, statSync };
  mkdirSync(h);
  assert.equal(handoffPending(d, fs), false);
  writeFileSync(join(h, "meta.json"), "{}");
  assert.equal(handoffPending(d, fs), true, "no owner file (older server): the age decides");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(join(h, "owner"), `${dead} ${process.pid}`);
  assert.equal(handoffPending(d, fs), true, "the new server lives");
  writeFileSync(join(h, "owner"), String(dead));
  assert.equal(handoffPending(d, fs), false, "both gone");
  const old = new Date(Date.now() - 60_000); utimesSync(join(h, "owner"), old, old);
  assert.equal(handoffPending(d, fs), true, "an owner file of an earlier handoff says nothing");
});

test("update install: a real tarball goes into this system's npm prefix and runs", { timeout: 300000 }, async () => {
  const root = fileURLToPath(new URL("..", import.meta.url)), W = mkdtempSync(join(tmpdir(), "tsm-upd-")), p = box();
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  writeFileSync(join(pkgDirOf(p), "old"), "");
  const r = spawnSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", `"${W}"`], { cwd: root, shell: true, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  await installInto(p, join(W, `tsm-${version}.tgz`), version, W);
  assert.ok(!existsSync(join(pkgDirOf(p), "old")), "replaced");
  assert.deepEqual(readdirSync(dirname(pkgDirOf(p))).filter((f) => f.startsWith(".tsm")), [], "no lock, staging or old copy left");
  const v = spawnSync(process.execPath, [join(pkgDirOf(p), "bin", "tsm.mjs"), "--version"], { encoding: "utf8" });
  assert.equal(v.stdout.trim(), `tsm ${version}`, v.stderr);
});
