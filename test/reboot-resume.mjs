// A reboot ends the agents before tsm (a Windows reboot, 2026-12-28): each agent pane became a shell and the
// state saved at shutdown had nothing to resume. Now an agent killed from outside (SIGTERM /
// SIGHUP / SIGKILL here; the shutdown NTSTATUS codes on Windows) keeps its pane and resume
// command, so the next server start brings it back. An agent that quits by itself (exit code)
// still becomes a shell, as before.
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import net from "node:net";

if (process.platform === "win32") { console.log("SKIP on Windows (exit codes tested by hand)"); process.exit(0); }
const T = mkdtempSync(join(tmpdir(), "tsm-reboot-"));
// A fake agent: reports a resume command over OSC 7577 is token-checked, so use the socket instead
// (pane.report_agent with resume_argv), then waits.
writeFileSync(join(T, "agent.mjs"), `
const net = require("net");
const s = net.createConnection(process.env.TSM);
s.on("connect", () => s.write(JSON.stringify({ id: 1, method: "pane.report_agent", params: { pane_id: process.env.TSM_PANE, agent: "ta", state: "idle", resume_argv: [process.execPath, ${JSON.stringify(join(T, "agent.mjs"))}, "--resumed"] } }) + "\\n"));
s.on("data", () => s.end());
process.stdout.write("AGENT " + (process.argv.includes("--resumed") ? "RESUMED" : "FIRST") + "\\n");
process.stdin.resume();
`.replace('const net = require("net");', 'import net from "node:net";'));
writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false, restoreDelayMs: 0 }));
const env = { ...process.env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_HERDR_SOCKET: "/tmp/no-herdr.sock", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "", TSM_TAP: "" };
const tsm = new URL("../bin/tsm.mjs", import.meta.url).pathname;
const t = (...a) => spawnSync(process.execPath, [tsm, ...a], { env, encoding: "utf8", timeout: 30000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (p) => JSON.parse(t("get", p, "--json").stdout || "{}");
const childOf = (pid) => { try { return spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout.trim().split("\n")[0]; } catch { return ""; } };
let ok = true;
const check = (name, good, detail = "") => { if (!good) ok = false; console.log(`${good ? "ok  " : "FAIL"} ${name}${good ? "" : ": " + detail}`); };
try {
  const a = t("new", "-d", "-C", T, "--", process.execPath, join(T, "agent.mjs")).stdout.trim();
  const b = t("new", "-d", "-C", T, "--", process.execPath, join(T, "agent.mjs")).stdout.trim();
  for (let i = 0; i < 40 && !(get(a).resume && get(b).resume); i++) await sleep(100);
  check("both agents reported a resume command", !!get(a).resume && !!get(b).resume, JSON.stringify(get(a)));
  // a: killed from outside (what a shutdown does). b: quits by itself.
  process.kill(get(a).pid, "SIGTERM");
  t("send", b, "x"); process.kill(get(b).pid, "SIGINT"); // SIGINT -> node exits with 130 by itself (not "from outside")
  await sleep(800);
  const A = get(a), B = get(b);
  check("killed agent: pane kept as the agent, resume command kept", A.argv?.[0] === process.execPath && !!A.resume, JSON.stringify({ argv: A.argv, resume: A.resume, state: A.state }));
  check("agent that quit by itself: shell, as before", B.argv?.[0] !== process.execPath, JSON.stringify(B.argv));
  // The "reboot": server stops, starts again: the killed agent comes back on its resume command.
  t("stop");
  await sleep(300);
  const st = JSON.parse(readFileSync(join(T, "state.json"), "utf8"));
  const sa = st.panes.find((p) => p.id === a);
  check("saved state keeps the resume command", !!sa?.resumeArgv?.length, JSON.stringify(sa));
  t("start-server");
  let out = "";
  for (let i = 0; i < 50 && !/AGENT RESUMED/.test(out); i++) { await sleep(100); out = t("capture", a).stdout; }
  check("after the restart the agent is back (resumed)", /AGENT RESUMED/.test(out), out.slice(-200));
} finally { t("stop"); rmSync(T, { recursive: true, force: true }); }
console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);
