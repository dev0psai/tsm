// Windows update helper. npm cannot replace node-pty's conpty.node while the
// server has it loaded (EBUSY), so on Windows the server saves its state and
// exits first, and this detached helper (started through WMI, outside the
// server's job object, from a COPY of itself in the tsm dir so it doesn't
// lock the install) waits for it to exit, installs the release tarball, and
// starts the server again from the installed code. Agents resume on their
// sessions, as with every Windows restart. If the install fails it still
// starts the old server, so tsm is never left down.
//
//   node win-update.mjs <params.json>
//   params: { waitPid, tgz, prefix, npm, node, logFile, launcher, env }
import { readFileSync, appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const P = JSON.parse(readFileSync(process.argv[2], "utf8"));
const log = (...a) => { try { appendFileSync(P.logFile, `${new Date().toISOString()} update-helper: ${a.join(" ")}\n`); } catch { } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// 1. Wait for the server to let go (up to 30 s).
for (let i = 0; i < 300 && alive(P.waitPid); i++) spawnSync(process.execPath, ["-e", "setTimeout(()=>{},100)"]);
if (alive(P.waitPid)) log("server", P.waitPid, "still running after 30 s; installing anyway");

// 2. Install (retry a few times: Windows may hold the .node file a moment longer).
//    P.setup: the tsm installer (winget install), run silently into its own folder;
//    else npm i -g of the tarball into P.prefix (the old npm install).
let ok = false, err = "";
for (let i = 0; i < 5 && !ok && P.setup; i++) {
  const r = spawnSync(P.setup, ["/S", `/D=${P.prefix}`], { encoding: "utf8", windowsHide: true, timeout: 600000 });
  ok = r.status === 0;
  err = r.error ? r.error.message : `installer exit ${r.status}`;
  if (!ok) { log(`install attempt ${i + 1} failed: ${err}`); spawnSync(process.execPath, ["-e", "setTimeout(()=>{},2000)"]); }
}
for (let i = 0; i < 5 && !ok && !P.setup; i++) {
  // No dependency install scripts; then npm ci in the package (its npm-shrinkwrap.json: the
  // dependency tree the release checked) and tsm's own postinstall.
  const r = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", P.npm, "i", "-g", "--prefix", P.prefix, "--no-fund", "--no-audit", "--ignore-scripts", P.tgz], { encoding: "utf8", windowsHide: true, timeout: 300000 });
  ok = r.status === 0;
  err = (r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" ");
  if (ok) {
    const pkg = join(P.prefix, "node_modules", "tsm");
    if (existsSync(join(pkg, "npm-shrinkwrap.json"))) {
      const c = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", P.npm, "ci", "--omit=dev", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: pkg, encoding: "utf8", windowsHide: true, timeout: 600000 });
      ok = c.status === 0;
      if (!ok) err = `npm ci: ${(c.stderr || c.stdout || "").trim().split("\n").slice(-3).join(" ")}`;
    }
    if (ok) {
      // node-pty's own install script (prebuilt check, conpty files): the one dependency script tsm needs.
      const rb = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", P.npm, "rebuild", "node-pty", "--no-fund", "--no-audit"], { cwd: pkg, encoding: "utf8", windowsHide: true, timeout: 600000 });
      ok = rb.status === 0;
      if (!ok) err = `npm rebuild node-pty: ${(rb.stderr || rb.stdout || "").trim().split("\n").slice(-3).join(" ")}`;
    }
    if (ok) spawnSync(process.execPath, [join(pkg, "scripts", "postinstall.mjs")], { cwd: pkg, windowsHide: true, timeout: 300000 });
  }
  if (!ok) { log(`install attempt ${i + 1} failed: ${err}`); spawnSync(process.execPath, ["-e", "setTimeout(()=>{},2000)"]); }
}
log(ok ? `installed ${P.setup || P.tgz}` : `install failed, starting the previous version again: ${err}`);

// 3. Start the server again: hidden, de-elevated when we run elevated (src/platform.mjs startHiddenWin;
// imported from the freshly installed package, or the old one if the install failed).
writeFileSync(P.envFile, JSON.stringify(P.env));
let pid = "?";
try {
  const plat = await import(pathToFileURL(join(P.launcher, "..", "platform.mjs")).href);
  pid = plat.startHiddenWin([P.node, ...(P.nodeFlags || []), P.launcher, P.envFile], { cwd: P.cwd, spawnSync }) || "(task)";
} catch (e) { log("start failed:", e.message); }
log(`server started again, pid ${pid}`);
try { if (P.tgz) rmSync(P.tgz, { force: true }); if (P.setup) rmSync(P.setup, { force: true }); rmSync(process.argv[2], { force: true }); } catch { }
if (existsSync(P.selfCopy)) try { rmSync(P.selfCopy, { force: true }); } catch { }
