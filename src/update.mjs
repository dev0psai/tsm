// Release check + self-update, ta's cycle (src/update.ts, src/selfupdate.ts):
//   - a version is package.json "version"; a release is a GitHub Release vX.Y.Z
//     of dev0psai/tsm with tsm-X.Y.Z.tgz + .sha256 (published by
//     .github/workflows/release.yml when a tag is pushed);
//   - the latest tag comes from the tap's formula, then the public API over https
//     (GH_TOKEN / GITHUB_TOKEN if set); failures are silent. No gh needed anywhere;
//   - the answer (a failed lookup too) is cached 1 hour in ~/.cache/tsm/update.json,
//     shared by the server, the CLI and every machine user on the host;
//   - update: brew upgrade (Homebrew), the new setup.exe (Windows installer), or the
//     release tarball over https + sha256 check + npm i -g into every tsm install on
//     PATH (older npm installs); then the server's live restart (agents keep running).
// A git checkout (no npm install, e.g. ~/git/tsm linked as ~/.local/bin/tsm)
// is never overwritten: update says how to switch to a release install.
// TSM_UPDATE_CHECK=0 or config.updateCheck = false turns the check off.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { delimiter, dirname, join } from "node:path";
import { IS_WIN, modPath, exeNames } from "./platform.mjs";

export const REPO = process.env.TSM_REPO || "dev0psai/tsm";
// Where releases and the API live (tests point these at a local server).
const GH_WEB = (process.env.TSM_GITHUB_URL || "https://github.com").replace(/\/$/, "");
const GH_API = (process.env.TSM_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
/** The public tap (brew formula, release tarballs, Windows installer): no GitHub login needed. */
export const TAP = process.env.TSM_TAP ?? "dev0psai/homebrew-tsm"; // TSM_TAP="": don't read the tap (tests)

/**
 * How this tsm was installed:
 *   "brew"   a Homebrew keg: <cellar>/tsm/<version>/libexec/lib/node_modules/tsm
 *   "winget" the Windows installer: %LOCALAPPDATA%\Programs\tsm\node_modules\tsm
 *   "npm"    npm i -g into a prefix (the old way)
 *   "checkout" a git checkout (never overwritten)
 */
export function installKind(pkgDir = runningInstall(), win = IS_WIN) {
  const p = pkgDir.replace(/\\/g, "/");
  if (/\/Cellar\/tsm\/[^/]+\/libexec\/lib\/node_modules\/tsm$/.test(p)) return "brew";
  if (win && /\/Programs\/tsm\/node_modules\/tsm$/i.test(p)) return "winget";
  return prefixOf(pkgDir, win) ? "npm" : "checkout";
}
/** brew executable for a keg dir (<brew prefix>/Cellar/tsm/… -> <brew prefix>/bin/brew), else "brew". */
export function brewFor(pkgDir = runningInstall()) {
  const m = /^(.*)\/Cellar\/tsm\//.exec(pkgDir.replace(/\\/g, "/"));
  const b = m && join(m[1], "bin", "brew");
  return b && existsSync(b) ? b : "brew";
}
/** <brew prefix>/opt/tsm/libexec/lib/node_modules/tsm/src/server.mjs: the server of the newest linked keg. */
export function brewServer(pkgDir = runningInstall()) {
  const m = /^(.*)\/Cellar\/tsm\//.exec(pkgDir.replace(/\\/g, "/"));
  return m ? join(m[1], "opt", "tsm", "libexec", "lib", "node_modules", "tsm", "src", "server.mjs") : "";
}
export const TTL_MS = 3600_000;
const TIMEOUT_MS = 5000;

/** package.json version of this code. */
export const VERSION = (() => { try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version; } catch { return "0.0.0"; } })();

/** -1 / 0 / 1 for dotted numeric versions ("v" prefix and pre-release suffix ignored). */
export function compareVersions(a, b) {
  const p = (v) => String(v).replace(/^v/, "").split(/[-+]/)[0].split(".").map((x) => Number.parseInt(x, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}

const cacheFile = (env) => join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "tsm", "update.json");

function run(cmd, args, o = {}) {
  return new Promise((resolve, reject) => {
    // Windows: npm may be a .cmd shim, which only cmd.exe can run.
    if (IS_WIN && !/\.exe$/i.test(cmd)) { args = ["/d", "/s", "/c", cmd, ...args]; cmd = process.env.ComSpec || "cmd.exe"; }
    execFile(cmd, args, { cwd: o.cwd, windowsHide: true, timeout: o.timeout ?? 180_000, env: { ...process.env, GH_PROMPT_DISABLED: "1" }, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args[0] ?? ""}: ${(stderr || err.message).trim().split("\n").slice(-3).join(" ")}`));
      else resolve(stdout);
    });
  });
}

/** GET a release file (public repo) as a Buffer; a test can point REPO at a local server. */
export async function download(u) {
  const r = await fetch(u, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

/** Latest version from the public tap's formula (url …/tsm-X.Y.Z.tgz): works without any GitHub login. */
async function viaTap(env) {
  if (!TAP) return undefined;
  try {
    const r = await fetch(`https://raw.githubusercontent.com/${TAP}/main/Formula/tsm.rb`, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "Cache-Control": "no-cache" } });
    if (!r.ok) return undefined;
    const m = /url "[^"]*\/tsm-(\d+\.\d+\.\d+[^"]*)\.tgz"/.exec(await r.text());
    return m ? `v${m[1]}` : undefined;
  } catch { return undefined; }
}
async function viaHttps(env) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  try {
    const r = await fetch(`${GH_API}/repos/${REPO}/releases?per_page=1`, { headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) return undefined;
    return (await r.json())[0]?.tag_name;
  } catch { return undefined; }
}

/** Latest release tag ("v0.2.0"), from cache or GitHub; undefined when unknown. */
export async function latestRelease({ env = process.env, fetchers = [viaTap, viaHttps], now = Date.now(), force = false } = {}) {
  const file = cacheFile(env);
  if (!force) try { const c = JSON.parse(readFileSync(file, "utf8")); if (now - c.checked < TTL_MS) return c.latest; } catch { }
  let latest;
  for (const f of fetchers) { latest = await f(env); if (latest) break; }
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ checked: now, latest })); } catch { }
  return latest;
}

/** { version, notice } when a newer release exists, else undefined. Never throws. */
export async function checkUpdate(current = VERSION, o = {}) {
  const env = o.env || process.env;
  if (env.TSM_UPDATE_CHECK === "0" || o.off) return undefined;
  try {
    const latest = await latestRelease({ ...o, env });
    if (!latest || compareVersions(latest, current) <= 0) return undefined;
    const v = latest.replace(/^v/, "");
    return { version: v, notice: `tsm ${v} is available (running ${current}): menu → update tsm, or tsm update` };
  } catch { return undefined; }
}

/** Package dir of this tsm (…/lib/node_modules/tsm, or a checkout). */
export const runningInstall = () => modPath("..", import.meta.url).replace(/[\\/]$/, "");
/**
 * npm prefix of an install dir, or undefined for a checkout.
 * Unix: <prefix>/lib/node_modules/tsm. Windows: <prefix>\node_modules\tsm (no lib).
 */
export function prefixOf(pkgDir, win = IS_WIN) {
  const parts = pkgDir.split(/[\\/]/), n = parts.length;
  const j = (a) => a.join(win ? "\\" : "/");
  if (win) return n >= 3 && parts[n - 1].toLowerCase() === "tsm" && parts[n - 2].toLowerCase() === "node_modules" ? j(parts.slice(0, n - 2)) : undefined;
  return n >= 4 && parts[n - 1] === "tsm" && parts[n - 2] === "node_modules" && parts[n - 3] === "lib" ? j(parts.slice(0, n - 3)) : undefined;
}
/** Where npm puts a package under a prefix. */
export const pkgDirOf = (prefix, win = IS_WIN) => (win ? join(prefix, "node_modules", "tsm") : join(prefix, "lib", "node_modules", "tsm"));
/** npm installs of tsm to update: the running one first, then every other tsm on PATH. */
export function installs(env = process.env) {
  const out = [];
  const add = (dir) => { const p = prefixOf(dir); if (p && !out.includes(p)) out.push(p); };
  add(runningInstall());
  for (const d of (env.PATH || env.Path || "").split(delimiter).filter(Boolean)) {
    if (IS_WIN) {
      // npm's shims (tsm.cmd / tsm.ps1) sit in the prefix itself, next to node_modules.
      if (exeNames("tsm").some((n) => existsSync(join(d, n))) && existsSync(join(d, "node_modules", "tsm", "package.json"))) add(join(d, "node_modules", "tsm"));
      continue;
    }
    const bin = join(d, "tsm");
    if (!existsSync(bin)) continue;
    try { add(dirname(dirname(realpathSync(bin)))); } catch { } // …/tsm/bin/tsm.mjs -> …/tsm
  }
  return out;
}
/**
 * Pinned dependencies. npm ignores a package's npm-shrinkwrap.json when the package itself is
 * installed from a tarball (it resolves the version ranges afresh); `npm ci` inside the installed
 * package follows it, so the tree is exactly the one the release checked. Dependency install
 * scripts stay off except node-pty's (npm rebuild node-pty); tsm's own postinstall runs after.
 * Releases before the shrinkwrap shipped have none: then only the postinstall runs.
 */
export async function pinDependencies(npm, pkgDir) {
  if (existsSync(join(pkgDir, "npm-shrinkwrap.json"))) await run(npm.cmd, [...npm.args, "ci", "--omit=dev", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: pkgDir, timeout: 600_000 });
  // The one install script tsm needs: node-pty's (it ships prebuilt binaries for macOS and Windows
  // only; on Linux it compiles them, and without them no server starts). Only that package.
  await run(npm.cmd, [...npm.args, "rebuild", "node-pty", "--no-fund", "--no-audit"], { cwd: pkgDir, timeout: 600_000 });
  await run(process.execPath, [join(pkgDir, "scripts", "postinstall.mjs")], { cwd: pkgDir, timeout: 300_000 });
}

/** npm for a prefix: its own node + npm-cli.js when there, else npm on PATH. */
function npmFor(prefix) {
  if (IS_WIN) return { cmd: "npm.cmd", args: [] };
  const cli = join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js"), node = join(prefix, "bin", "node");
  return existsSync(cli) ? { cmd: existsSync(node) ? node : process.execPath, args: [cli] } : { cmd: "npm", args: [] };
}

/**
 * One update per prefix at a time: two npm runs in the same folder break each other (stability
 * run 2027-01-02). Returns the release function; throws when a live process holds the lock.
 * A lock whose process is gone, or older than 30 min (its pid may be reused), is taken over.
 */
export function lockPrefix(prefix, win = IS_WIN) {
  const f = join(dirname(pkgDirOf(prefix, win)), ".tsm-update.lock");
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(f, String(process.pid), { flag: "wx" });
      return () => rmSync(f, { force: true });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let pid = 0, age = 0, live = false;
      try { pid = Number(readFileSync(f, "utf8")); age = Date.now() - statSync(f).mtimeMs; } catch { }
      if (pid > 0) try { process.kill(pid, 0); live = true; } catch (x) { live = x.code === "EPERM"; }
      // No pid yet: another update created the file this instant.
      if (age < (pid ? 1800_000 : 5000) && (live || !pid)) break;
      rmSync(f, { force: true });
    }
  }
  throw new Error("another tsm update is running; try again when it is done");
}
/** The version inside a tsm release tarball (package/package.json), whatever the file is called. */
export function tarballVersion(tgz) {
  let pkg;
  try {
    const b = gunzipSync(readFileSync(tgz));
    const str = (o, n) => b.toString("utf8", o, o + n).replace(/\0.*$/s, "");
    for (let o = 0; o + 512 <= b.length && b[o];) {
      const size = parseInt(str(o + 124, 12).trim() || "0", 8);
      if (!(size >= 0)) break;
      if (str(o, 100) === "package/package.json") { pkg = JSON.parse(b.toString("utf8", o + 512, o + 512 + size)); break; }
      o += 512 + Math.ceil(size / 512) * 512;
    }
  } catch (e) { throw new Error(`${tgz} is not a tsm release tarball: ${e.message}`); }
  if (pkg?.name !== "tsm" || !pkg.version) throw new Error(`${tgz} is not a tsm release tarball`);
  return pkg.version;
}
/** Windows: a virus scanner, or a server that is just exiting, holds a file for a moment: wait up to 10 s. */
function renameWait(from, to) {
  for (let i = 0; ; i++) {
    try { return renameSync(from, to); } catch (e) {
      if (!IS_WIN || i >= 40 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}
/** Put a finished install in place of the current one; the current one comes back if that fails. */
export function swapInstall(staged, cur) {
  const old = join(dirname(cur), `.tsm-old-${process.pid}-${Date.now()}`); // never the name of one still in use
  const had = existsSync(cur);
  if (had) renameWait(cur, old);
  try { renameWait(staged, cur); } catch (e) { if (had) renameWait(old, cur); throw e; }
  try { rmSync(old, { recursive: true, force: true }); } catch { } // the next update removes it
}
/**
 * Install the tarball next to the current install, complete and checked, then swap it in with
 * two renames. npm used to replace the live folder first and add the dependencies after: an update
 * killed in between left a tsm that could not start and called itself up to date.
 */
export async function installInto(prefix, tgz, to, cwd, npm = npmFor(prefix)) {
  const cur = pkgDirOf(prefix), mods = dirname(cur);
  mkdirSync(mods, { recursive: true }); // a first install (the Windows installer)
  const unlock = lockPrefix(prefix);
  try {
    // Best effort: on Windows an old copy that a process still runs from cannot be removed yet.
    const drop = (d) => { try { rmSync(d, { recursive: true, force: true }); } catch { } };
    for (const f of readdirSync(mods)) if (/^\.tsm-(staging|old)-/.test(f)) drop(join(mods, f));
    const stage = join(mods, `.tsm-staging-${process.pid}-${Date.now()}`), staged = pkgDirOf(stage);
    try {
      // No dependency runs code at install time; tsm's own postinstall runs after they are pinned.
      await run(npm.cmd, [...npm.args, "i", "-g", "--prefix", stage, "--no-fund", "--no-audit", "--ignore-scripts", tgz], { cwd, timeout: 300_000 });
      await pinDependencies(npm, staged);
      const v = JSON.parse(readFileSync(join(staged, "package.json"), "utf8")).version;
      if (v !== to) throw new Error(`installed version is ${v}`);
      await run(process.execPath, ["-e", "require('node-pty')"], { cwd: staged, timeout: 30_000 });
      swapInstall(staged, cur);
      // Windows: npm's command files sit in the prefix and find the package by a relative path.
      if (IS_WIN) for (const f of ["tsm", "tsm.cmd", "tsm.ps1"]) if (existsSync(join(stage, f))) copyFileSync(join(stage, f), join(prefix, f));
    } finally { drop(stage); }
    // Again in its final place: links <prefix>/bin/tsm to the native CLI.
    await run(process.execPath, [join(cur, "scripts", "postinstall.mjs")], { cwd: cur, timeout: 300_000 });
  } finally { unlock(); }
}

/**
 * Install the latest release into every npm install of tsm (force: reinstall
 * the current one). Returns undefined when up to date; throws when it cannot.
 */
export async function selfUpdate(current = VERSION, o = {}) {
  const env = o.env || process.env, log = o.log || (() => { });
  if (installKind() === "brew" && !o.npm) return brewUpdate(current, o);
  const tag = await latestRelease({ env, force: true });
  if (!tag) throw new Error(`could not find the latest tsm release (${TAP || REPO}); check the network`);
  const to = tag.replace(/^v/, "");
  if (compareVersions(to, current) <= 0 && !o.force) return undefined;
  const targets = installs(env);
  if (!targets.length) throw new Error(`this tsm runs from a checkout (${runningInstall()}), not a release install: install one with  brew install dev0psai/tsm/tsm  (macOS) or  winget install tsm  (Windows)`);
  const dir = mkdtempSync(join(tmpdir(), "tsm-update-"));
  try {
    log(`downloading ${tag}…`);
    // The release tarball and its checksum over https (the repo is public; no gh, no login).
    const tgz = join(dir, `tsm-${to}.tgz`);
    const base = `${GH_WEB}/${REPO}/releases/download/${tag}/`;
    writeFileSync(tgz, await download(base + `tsm-${to}.tgz`));
    const want = String(await download(base + `tsm-${to}.tgz.sha256`)).trim().split(/\s+/)[0].toLowerCase();
    const got = createHash("sha256").update(readFileSync(tgz)).digest("hex");
    if (want !== got) throw new Error(`checksum mismatch for tsm-${to}.tgz`);
    const result = { from: current, to, installed: [], failed: {} };
    // Windows: the running server holds node-pty's conpty.node open, so npm
    // can't replace it (EBUSY). Hand the verified tarball back; the server
    // exits and src/win-update.mjs installs it, then starts tsm again.
    if (o.deferInstall) {
      const keep = join(o.keepDir || tmpdir(), `tsm-${to}.tgz`);
      copyFileSync(tgz, keep);
      return { ...result, deferred: { tgz: keep, prefixes: targets } };
    }
    for (const prefix of targets) {
      log(`installing into ${prefix}…`);
      try {
        await installInto(prefix, tgz, to, dir);
        result.installed.push(prefix);
      } catch (e) { result.failed[prefix] = e.message; }
    }
    if (!result.installed.length) throw new Error(`install failed: ${Object.entries(result.failed).map(([p, e]) => `${p}: ${e}`).join("; ")}`);
    return result;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * Homebrew install: brew upgrade tsm. Cleanup is held back (HOMEBREW_NO_INSTALL_CLEANUP):
 * the running server and windows still load files from the old keg until the live restart
 * has moved them over; cleanupBrew() removes it afterwards.
 */
async function brewUpdate(current, o = {}) {
  const log = o.log || (() => { });
  const brew = brewFor();
  const env = { ...process.env, HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_AUTO_UPDATE: "", HOMEBREW_NO_ENV_HINTS: "1" };
  const sh = (args, timeout = 600_000) => new Promise((resolve, reject) => execFile(brew, args, { env, timeout, maxBuffer: 8 << 20 }, (e, so, se) => (e ? reject(new Error(`brew ${args[0]}: ${(se || e.message).trim().split("\n").slice(-3).join(" ")}`)) : resolve(String(so)))));
  log("brew update (tap dev0psai/tsm)…");
  await sh(["update", "--quiet"]).catch((e) => log(`brew update: ${e.message} (continuing)`));
  const info = JSON.parse(await sh(["info", "--json=v2", "dev0psai/tsm/tsm"], 60_000));
  const to = info.formulae?.[0]?.versions?.stable;
  if (!to) throw new Error("brew info dev0psai/tsm/tsm: no version");
  if (compareVersions(to, current) <= 0 && !o.force) return undefined;
  log(`brew ${o.force && compareVersions(to, current) <= 0 ? "reinstall" : "upgrade"} tsm ${current} -> ${to}…`);
  await sh(o.force && compareVersions(to, current) <= 0 ? ["reinstall", "dev0psai/tsm/tsm"] : ["upgrade", "dev0psai/tsm/tsm"]);
  const server = brewServer();
  if (!existsSync(server)) throw new Error(`brew upgraded, but ${server} is missing`);
  return { from: current, to, installed: ["brew"], failed: {}, server, brew: true };
}
/**
 * After the live restart onto the new keg: remove old tsm kegs that no process runs from
 * any more (an attached window keeps its client code from the keg it started from, and
 * may still load a module from it). The newest keg and kegs in use stay. Best effort.
 */
export function cleanupBrew(log = () => { }, cur = runningInstall()) {
  const m = /^(.*\/Cellar\/tsm)\/([^/]+)\//.exec(cur.replace(/\\/g, "/"));
  if (!m) return;
  const cellar = m[1], keep = m[2];
  execFile("ps", ["-axo", "command="], { maxBuffer: 16 << 20 }, (e, out) => {
    if (e) return log(`brew cleanup: ps failed (${e.message})`);
    let vers = [];
    try { vers = readdirSync(cellar); } catch { return; }
    for (const v of vers) {
      if (v === keep) continue;
      if (String(out).includes(`${cellar}/${v}/`)) { log(`brew cleanup: tsm ${v} still in use (an attached window), kept`); continue; }
      try { rmSync(join(cellar, v), { recursive: true, force: true }); log(`brew cleanup: removed tsm ${v}`); } catch (err) { log(`brew cleanup: ${v}: ${err.message}`); }
    }
  });
}

/**
 * Windows installer install (winget / setup.exe): download the new tsm-X.Y.Z-setup.exe from
 * the release (public repo) and check it against its .sha256. The update helper runs it after the
 * server exited (node-pty's conpty.node is locked while the server runs).
 * Returns { to, setup } or undefined when up to date.
 */
export async function downloadSetup(current = VERSION, o = {}) {
  const log = o.log || (() => { });
  const tag = await latestRelease({ env: o.env || process.env, force: true });
  if (!tag) throw new Error(`could not find the latest tsm release (${TAP})`);
  const to = tag.replace(/^v/, "");
  if (compareVersions(to, current) <= 0 && !o.force) return undefined;
  const name = `tsm-${to}-setup.exe`, base = `${GH_WEB}/${REPO}/releases/download/v${to}/`;
  log(`downloading ${name}…`);
  const get = download;
  const exe = await get(base + name);
  const want = String(await get(base + name + ".sha256")).trim().split(/\s+/)[0].toLowerCase();
  const got = createHash("sha256").update(exe).digest("hex");
  if (want !== got) throw new Error(`checksum mismatch for ${name}`);
  const dir = o.keepDir || tmpdir();
  mkdirSync(dir, { recursive: true });
  const setup = join(dir, name);
  writeFileSync(setup, exe);
  return { to, setup };
}
