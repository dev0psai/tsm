// Run by the Windows installer (tsm.nsi) from its temp folder, with the new release's src/update.mjs
// next to it:  node setup-install.mjs <install dir> <tarball> <version> <npm-cli.js>
// The same steps as tsm update: install next to the current tsm, check it, then swap it in. An
// installer that is stopped midway leaves the previous version working.
import { dirname, delimiter } from "node:path";
import { spawnSync } from "node:child_process";
import { installInto, pkgDirOf } from "../src/update.mjs";

const [dir, tgz, version, npmCli] = process.argv.slice(2);
// node-pty's install script calls plain `node`.
const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
process.env[key] = dirname(process.execPath) + delimiter + (process.env[key] || "");

// A tsm server running from this folder: refuse. Windows lets the folder be renamed under it, and the
// old server would go on with the new version's files. tsm update stops the server before it runs this.
if (process.platform === "win32") {
  const q = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($env:TSM_SETUP_SRC) } | ForEach-Object { $_.ProcessId }";
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", q], { encoding: "utf8", windowsHide: true, timeout: 60000, env: { ...process.env, TSM_SETUP_SRC: (pkgDirOf(dir) + "\\src\\").toLowerCase() } });
  const pids = (r.stdout || "").trim().split(/\s+/).filter(Boolean);
  if (pids.length) { console.error(`tsm is running (pid ${pids.join(", ")}): stop it with  tsm stop  and run this setup again, or use  tsm update`); process.exit(3); }
}
try { await installInto(dir, tgz, version, dirname(tgz), { cmd: process.execPath, args: [npmCli] }); }
catch (e) { console.error(e.message); process.exit(1); }
