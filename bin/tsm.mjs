#!/usr/bin/env node
// tsm — session manager for tim-agent (and pi). See README.md.
// Global options are read here, before anything else loads, because they pick
// the paths every module uses:
//   --session <name>   a separate tsm: its own server, panes and state in ~/.tsm/sessions/<name>
//                      (herdr --session). "default" is the normal ~/.tsm.
//   --machine <name> / --remote <host>   talk to tsm on another machine over SSH.
import { join } from "node:path";
import { homedir } from "node:os";

const av = process.argv;
for (let i = 2; i < av.length; i++) {
  if (av[i] === "--") break;
  const m = /^--(remote|machine|session)(?:=(.+))?$/.exec(av[i]);
  if (!m) continue;
  const v = m[2] ?? av[i + 1];
  if (!v) { process.stderr.write(`tsm: --${m[1]} needs a ${m[1] === "session" ? "name" : "host or saved machine"}\n`); process.exit(2); }
  if (m[1] === "session") {
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(v)) { process.stderr.write("tsm: session names are letters, digits, . _ -\n"); process.exit(2); }
    if (v !== "default") {
      process.env.TSM_DIR = join(homedir(), ".tsm", "sessions", v);
      delete process.env.TSM_SOCKET; // the socket lives in that dir
    }
    process.env.TSM_SESSION = v;
  } else process.env.TSM_REMOTE = v;
  av.splice(i, m[2] !== undefined ? 1 : 2); i--;
}
// The window (attach, the default command) runs for days: V8's young generation
// grows to 64 MB in it and stays (95 MB windows after 6 h, 2026-12-25). The server
// starts with --max-semi-space-size=1; the window can only get it at process start,
// so attach re-runs itself once with it. Only an interactive attach: the extra
// node start (~40 ms) is not worth it for a quick command.
const cmd0 = av.slice(2).find((a) => !a.startsWith("-")) ?? "attach";
const attaching = ["attach", "a"].includes(cmd0) || (av.length === 2);
if (attaching && process.stdin.isTTY && !process.execArgv.some((a) => a.startsWith("--max-semi-space-size")) && process.env.TSM_NO_REEXEC !== "1") {
  const { SERVER_NODE_FLAGS } = await import("../src/platform.mjs");
  const argv = [process.execPath, ...process.execArgv, ...SERVER_NODE_FLAGS, ...av.slice(1)];
  // execve replaces this process (same pid, terminal, process group): nothing waits behind it.
  if (typeof process.execve === "function" && process.platform !== "win32") process.execve(process.execPath, argv, process.env);
}
await import("../src/cli.mjs");
