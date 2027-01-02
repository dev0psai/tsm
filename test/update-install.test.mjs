// An update must leave a working tsm whatever happens to it (stability run 2027-01-02).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockPrefix, swapInstall } from "../src/update.mjs";

const box = () => { const p = mkdtempSync(join(tmpdir(), "tsm-upd-")); mkdirSync(join(p, "lib", "node_modules", "tsm"), { recursive: true }); return p; };
const lockFile = (p) => join(p, "lib", "node_modules", ".tsm-update.lock");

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
});

test("update swap: the new install replaces the old one; a failed swap keeps the old one", () => {
  const p = box(), mods = join(p, "lib", "node_modules"), cur = join(mods, "tsm"), staged = join(mods, "staged");
  writeFileSync(join(cur, "v"), "old");
  assert.throws(() => swapInstall(join(mods, "missing"), cur));
  assert.equal(readFileSync(join(cur, "v"), "utf8"), "old");
  mkdirSync(staged); writeFileSync(join(staged, "v"), "new");
  swapInstall(staged, cur);
  assert.equal(readFileSync(join(cur, "v"), "utf8"), "new");
  assert.deepEqual(readdirSync(mods), ["tsm"]);
});
