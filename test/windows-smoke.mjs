// Windows smoke test (CI windows-latest, and by hand on a Windows host):
// server start on a named pipe, a PowerShell pane, keys in, screen out,
// restart (resume), stop. A throwaway TSM_DIR; never the user's tsm.
// Usage: node test/windows-smoke.mjs [path to bin/tsm.mjs]
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") { console.log("windows-smoke: not Windows, skipped"); process.exit(0); }
const bin = resolve(process.argv[2] || join(fileURLToPath(new URL("..", import.meta.url)), "bin", "tsm.mjs"));
const dir = mkdtempSync(join(tmpdir(), "tsm-winsmoke-"));
const cfg = join(dir, "config.json");
writeFileSync(cfg, JSON.stringify({ autoStart: false, updateCheck: false }));
const env = { ...process.env, TSM_DIR: join(dir, "state"), TSM_CONFIG: cfg, TSM_HERDR_SOCKET: "\\\\.\\pipe\\tsm-smoke-no-herdr", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "" };
delete env.TSM_SOCKET;
const tsm = (...a) => {
  const r = spawnSync(process.execPath, [bin, ...a], { env, encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `  ${detail.trim().slice(0, 400)}`}`); if (!ok) failed++; };

try {
  check("version", /^tsm \d/.test(tsm("--version").out));
  const n = tsm("new", "-d", "-n", "smoke", "--", "powershell.exe", "-NoLogo", "-NoProfile");
  check("server starts + pane", n.code === 0 && /^p\d+/.test(n.out.trim()), n.out);
  const pane = n.out.trim().split(/\s+/)[0];
  const st = tsm("status");
  check("named pipe", /\\\\\.\\pipe\\tsm-/.test(st.out), st.out);
  await sleep(3000);
  tsm("send", pane, "Write-Output ('tsm-' + (6*7))");
  tsm("keys", pane, "enter");
  let screen = "";
  for (let i = 0; i < 40 && !/^tsm-42\s*$/m.test(screen); i++) { await sleep(250); screen = tsm("capture", pane, "--all").out; }
  check("keys in, screen out", /^tsm-42\s*$/m.test(screen), screen);
  const ls = tsm("ls", "--json");
  check("ls --json", (() => { try { return JSON.parse(ls.out).some((p) => p.id === pane); } catch { return false; } })(), ls.out);
  const rs = tsm("restart");
  check("restart (resume)", rs.code === 0 && /restarted/.test(rs.out), rs.out);
  const st2 = tsm("status");
  check("running after restart", /^running pid/.test(st2.out), st2.out);
  const sp = tsm("stop", "--force");
  check("stop", sp.code === 0 && /stopped/.test(sp.out), sp.out);
} finally {
  tsm("stop", "--force");
  await sleep(500);
  try { rmSync(dir, { recursive: true, force: true }); } catch { }
}
if (failed) { console.log(`windows-smoke: ${failed} failed`); process.exit(1); }
console.log("windows-smoke: all ok");
