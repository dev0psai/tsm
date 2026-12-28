// Drive the attach client inside a PTY and render what it draws.
import pty from "node-pty";
import xterm from "@xterm/headless";
import { writeFileSync } from "node:fs";
const COLS = Number(process.env.COLS || 140), ROWS = Number(process.env.ROWS || 30);
const term = new xterm.Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
// Like a shell running tsm: sh owns the terminal, so tsm is not the session
// leader (a real shell is; the pty here would otherwise make tsm the leader).
// A real shell stays after tsm exits; this one does too (a session leader that
// exits would SIGHUP a client that re-executed itself).
const c = pty.spawn("/bin/sh", ["-c", '"$0" "$@"; sleep 30', process.execPath, new URL("../bin/tsm.mjs", import.meta.url).pathname, ...process.argv.slice(2)], { cols: COLS, rows: ROWS, env: process.env });
let bytes = 0, lastTitle = "", rawOut = ""; c.onData((d) => { bytes += d.length; if (process.env.RAW) rawOut += d; term.write(d); for (const m of d.matchAll(/\x1b\]2;([^\x07\x1b]*)(?:\x07|\x1b\\)/g)) lastTitle = m[1];
  // CELL=<h>x<w>: answer CSI 16 t like a real terminal with that cell size in pixels.
  if (process.env.CELL && d.includes("\x1b[16t")) { const [h, w] = process.env.CELL.split("x"); c.write(`\x1b[6;${h};${w}t`); } });
// TITLE=1: print the last window title (OSC 2) the client set, at exit.
if (process.env.TITLE) process.on("exit", () => process.stdout.write(`TITLE: ${lastTitle}\n`));
// RAW=1: print every byte the client wrote to its terminal (escape codes included), at exit.
// RAW=1: the raw output at exit; RAW=<path>: written to that file (stdout writes at exit can be cut off when piped).
if (process.env.RAW) process.on("exit", () => { if (process.env.RAW !== "1") writeFileSync(process.env.RAW, rawOut); else process.stdout.write(rawOut); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const screen = () => { const b = term.buffer.active, o = []; for (let y = 0; y < term.rows; y++) o.push(b.getLine(y).translateToString(true)); return o.join("\n"); };
const steps = JSON.parse(process.env.STEPS || "[]");
await sleep(1500);
// Step fields: keys (typed), sleep, show (print the screen), run (a shell
// command, its output printed: e.g. restart the server mid-session), procs
// (print the tsm client processes on this pty: "PROCS <n> <pids>").
const { execSync } = await import("node:child_process");
const clientProcs = () => {
  // Every process whose controlling terminal is this pty and that runs bin/tsm.mjs.
  const tty = c._pty?.replace("/dev/", "") || "";
  const out = execSync(`ps -o pid=,tty=,command= -t ${tty} || true`, { encoding: "utf8" });
  // Only the node client itself, not a shell whose command line mentions it.
  return out.split("\n").filter((l) => /^\s*\d+\s+\S+\s+(?:\S*\/)?node\s+.*bin\/tsm\.mjs/.test(l)).map((l) => l.trim().split(/\s+/)[0]);
};
for (const s of steps) {
  // until: wait until the screen contains this text before typing (a pane that
  // opens asynchronously, e.g. the scratch terminal).
  if (s.until) { const deadline = Date.now() + (s.untilMs || 4000); while (!screen().includes(s.until) && Date.now() < deadline) await sleep(100); }
  if (s.keys) c.write(s.keys);
  // resize: "<cols>x<rows>": resize the window (the client gets SIGWINCH like a real terminal).
  if (s.resize) { const [rc, rr] = s.resize.split("x").map(Number); c.resize(rc, rr); term.resize(rc, rr); }
  if (s.run) { const { exec } = await import("node:child_process"); const out = await new Promise((r) => exec(s.run, { encoding: "utf8", env: process.env }, (e, so) => r(so || ""))); process.stdout.write(`RUN ${s.run}\n${out.trim()}\n`); }
  await sleep(s.sleep ?? 300);
  if (s.procs) { const p = clientProcs(); console.log(`PROCS ${p.length} ${p.join(" ")}`); }
  if (s.show) { console.log(`---- ${s.show} (${bytes} bytes so far)`); console.log(screen()); if (process.env.RAW) rawOut += `\u0000MARK ${s.show}\u0000`; }
}
c.kill(); process.exit(0);
