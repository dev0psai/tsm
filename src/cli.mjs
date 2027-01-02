#!/usr/bin/env node
// tsm — session manager for ta (and pi). See README.md.
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, basename } from "node:path";
import { openSync, existsSync } from "node:fs";
import { HOME as PHOME, IS_WIN, startDetachedWin, SERVER_NODE_FLAGS, probeServer, deniedMessage, ensureServerWith } from "./platform.mjs";
import { SOCK, LOG_FILE, ago, fuzzy, connectServer, remoteName, loadMachines, saveMachines, machineTarget, logTo, CLI_LOG, CLIENT_LOG } from "./common.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "server.mjs");

function call(method, params = {}, timeout = 0) {
  return new Promise(async (resolve, reject) => {
    let s;
    try { s = await connectServer(); } catch (e) { return reject(e); }
    let buf = "";
    s.on("error", reject);
    s.on("connect", () => s.write(JSON.stringify({ id: 1, method, params }) + "\n"));
    s.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      s.destroy();
      const m = JSON.parse(buf.slice(0, nl));
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    });
    if (timeout) setTimeout(() => { s.destroy(); reject(new Error("timeout")); }, timeout).unref();
  });
}

function nestedGuard(o) {
  if (process.env.TSM_PANE && process.env.TSM_SOCKET === undefined && !o.nested && process.env.TSM_ALLOW_NESTED !== "1") throw new Error(`you are inside tsm pane ${process.env.TSM_PANE}: attaching here would nest tsm in itself. Use another terminal tab, or add --nested`);
}

async function alive() {
  if (!remoteName()) {
    // A server we may not open (elevated / other user) is running: say so,
    // don't report it as stopped (callers would start a second one).
    const pr = await probeServer(SOCK, { net });
    if (pr.state === "denied") throw new Error(deniedMessage(SOCK, pr.code));
    if (pr.state === "down") return false;
  }
  try { await call("tsm.ping", {}, 1000); return true; } catch { return false; }
}

/**
 * A server that accepts connections but does not answer (event loop blocked, as
 * on 2026-12-25): its pid from server.pid, when that process is still a tsm server.
 */
async function hungServer() {
  if (remoteName() || IS_WIN) return null;
  const pr = await probeServer(SOCK, { net });
  if (pr.state !== "up") return null; // nothing listening: not hung, just down
  try { await call("tsm.ping", {}, 3000); return null; } catch { }
  const { readFileSync } = await import("node:fs");
  const { DIR } = await import("./common.mjs");
  let pid = 0;
  try { pid = Number(readFileSync(join(DIR, "server.pid"), "utf8").trim()); } catch { }
  if (!pid) return { pid: null };
  const { execFileSync } = await import("node:child_process");
  let cmdline = "";
  try { cmdline = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }); } catch { }
  return /server\.mjs/.test(cmdline) ? { pid } : { pid: null };
}

async function ensureServer() {
  if (remoteName()) return; // the remote bridge starts its server itself
  // up: use it; down: start one; denied (running, but its pipe/socket is closed
  // to us, e.g. started elevated over SSH): a clear error, never a second server.
  await ensureServerWith(SOCK, { net, start: startServerProcess });
}
async function startServerProcess() {
  // A live handoff is under way (its new server is about to listen): wait for
  // it instead of starting a second, plain server that would steal the socket
  // and restart every agent.
  {
    const { existsSync, statSync } = await import("node:fs");
    const { DIR } = await import("./common.mjs");
    const { handoffPending } = await import("./platform.mjs");
    for (let i = 0; i < 150 && handoffPending(DIR, { existsSync, statSync }); i++) {
      if (await alive()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (await alive()) return;
  }
  if (IS_WIN) {
    // Outside this process's job object, so the server outlives an ssh session (see win-launch.mjs).
    const { spawnSync } = await import("node:child_process");
    const { writeFileSync } = await import("node:fs");
    const { DIR } = await import("./common.mjs");
    startDetachedWin({ node: process.execPath, launcher: join(here, "win-launch.mjs"), env: process.env, cwd: PHOME, envFile: join(DIR, `launch-${process.pid}.json`), spawnSync, writeFileSync });
  } else if (!(await startInLoginSession())) {
    const fd = openSync(LOG_FILE, "a");
    const c = spawn(process.execPath, [...SERVER_NODE_FLAGS, SERVER], { detached: true, stdio: ["ignore", fd, fd], env: process.env, cwd: PHOME });
    c.unref();
  }
  for (let i = 0; i < 50; i++) { await new Promise((r) => setTimeout(r, 100)); if (await alive()) { await forgetLoginJob(); return; } }
  throw new Error(`server did not start, see ${LOG_FILE}`);
}

/**
 * macOS: a server started from outside the user's login session (over ssh: launchctl
 * managername says "Background") can't read the login keychain, and every pane inherits
 * that: gh, git credentials and the like fail in all its tabs. Live restarts keep the
 * session, so the server never left it (a second Mac, 2026-12-30 .. 2027-01-01). When a
 * GUI login session exists, start the server there through launchd (a one-shot job in
 * gui/<uid>) instead. false = not needed or not possible: the caller starts it directly.
 */
async function startInLoginSession() {
  // CI runners (a service session with a GUI user logged in) would start every test server through launchd.
  if (process.platform !== "darwin" || process.env.TSM_NO_LOGIN_SESSION === "1" || process.env.CI) return false;
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, unlinkSync } = await import("node:fs");
  const { DIR } = await import("./common.mjs");
  const { loginSessionPlan } = await import("./platform.mjs");
  let session = "", gui = false;
  try { session = execFileSync("launchctl", ["managername"], { encoding: "utf8", timeout: 3000 }).trim(); } catch { }
  try { execFileSync("launchctl", ["print", `gui/${process.getuid()}`], { stdio: "ignore", timeout: 3000 }); gui = true; } catch { }
  const plan = loginSessionPlan({ session, gui, uid: process.getuid(), node: process.execPath, flags: SERVER_NODE_FLAGS, server: SERVER, log: LOG_FILE, home: PHOME, env: process.env });
  if (!plan) return false;
  const file = join(DIR, `${plan.label}.plist`);
  try {
    writeFileSync(file, plan.plist);
    try { execFileSync("launchctl", ["bootout", plan.domain + "/" + plan.label], { stdio: "ignore", timeout: 5000 }); } catch { } // a leftover one-shot job
    execFileSync("launchctl", ["bootstrap", plan.domain, file], { stdio: "ignore", timeout: 10000 });
    return true;
  } catch { return false; }
  finally { try { unlinkSync(file); } catch { } }
}

/** The one-shot launchd job has done its work once the server answers: unregister it. */
async function forgetLoginJob() {
  if (process.platform !== "darwin") return;
  const { execFileSync } = await import("node:child_process");
  try { execFileSync("launchctl", ["bootout", `gui/${process.getuid()}/dev.tsm.server-start`], { stdio: "ignore", timeout: 5000 }); } catch { }
}

function parse(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { o.cmd = argv.slice(i + 1); break; }
    const m = /^-?\d/.test(a) ? null : /^--?([\w-]+)(?:=(.*))?$/.exec(a); // "-4" is a value, not a flag
    if (!m) { o._.push(a); continue; }
    const k = m[1];
    const flags = new Set(["no-sound", "nested", "ansi", "no-snapshot", "i", "v", "takeover", "force", "json", "all", "no-enter", "no-focus", "help", "h", "detach", "d", "dry-run", "no-pane", "end", "hard", "when-idle", "self"]);
    if (m[2] !== undefined) o[k] = m[2];
    else if (flags.has(k)) o[k] = true;
    else o[k] = argv[++i];
  }
  return o;
}

const HELP = `tsm — session manager for ta / pi

  tsm                          attach (starts the server if needed)
  tsm a [pane]                 attach, focus a pane
  tsm ls [--json]              live panes with state
  tsm new [-P profile] [-C dir] [-n name] [-p prompt] [-d] [-- cmd args]
                               new pane (default profile: ta)
  tsm open <session-id|query>  resume a saved session in a pane
  tsm sessions [query] [--json] [--limit N]
                               search saved sessions (pi + ta)
  tsm send <pane> <text>       type text + Enter into a pane (--no-enter)
  tsm msg <[machine:]pane> <text>  message another pane, here or on another machine: labelled with
                               the sender, toast in the window, queued after a running turn (text or stdin)
  tsm inbox [[machine:]pane]   messages a pane received (default: this pane)
  tsm wait <pane> [--timeout s] [--for idle,done,blocked]
                               block until the agent stops working
  tsm run [-C dir] [-n name] [--timeout s] <prompt>
                               new agent pane, send prompt, wait, print screen
  tsm capture <pane> [--all | --lines N] [--ansi]
                               print the pane's screen (whole scrollback / last N lines)
  tsm get <pane> [--json]      one pane's state, agent, session
  tsm find [words] [--json]    spaces, tabs and panes matching (like C-\\ g)
  tsm split [pane] [-v] [-P profile] [-n name] [-p prompt] [--with <pane>] [-- cmd]
                               split a pane: new agent right (-v: below); --with puts an
                               existing pane there
  tsm unsplit <pane> | swap <a> <b> | resize-pane <pane> -x N | -y N
  tsm layout [pane] [-w ws] [--json]   the split tree of a space
  tsm tab [ls] [-w ws] | new [-w ws] [-n name] [-- cmd] | rename <tab> <name>
          close <tab> | move <pane> <tab|new> | renumber [-w ws]
                               tabs inside a space, each with its own split layout
  tsm notify <title> [body] [--no-sound]
                               desktop notification (herdr notification.show)
  tsm edit <pane> [--editor e]  the pane's scrollback in $EDITOR (split below)
  tsm events [--type t1,t2] [--pane p] [--match regex] [--no-snapshot]
                               stream events as JSON lines (herdr events.subscribe):
                               pane.agent_status_changed (default), pane.created/closed/
                               exited, workspace.created/closed/renamed, layout.updated,
                               pane.output_matched (--match)
  tsm sound [on|off] | done <sound|file|off> | request <sound|file|off>
            volume 0.5 | test [done|request] | agent <name> on|off
                               chime when an agent finishes / needs you
  tsm pair [name] | ls | rm <id>  pair the phone app (QR code), list or revoke phones
  tsm engine ls | install <name> | rm <name>
                               optional terminal engines (add-ons, not part of tsm);
                               use one with  "engine": "<name>"  in config, then  tsm restart
  tsm redraw [pane] | --all    make the program repaint its screen (stale after a bad restart)
  tsm edges [pane] [--json]    which sides touch another pane (herdr pane edges)
  tsm process-info [pane] [--json]
                               shell pid, tty, foreground processes (herdr pane process-info)
  tsm explain <pane> [--agent a] [--json]
                               how the pane's state is decided (hook, or screen rules)
  tsm keys <pane> <key>...     press keys: enter esc tab up down ctrl+c alt+x f5 ...
  tsm wait-output <pane> <regex> [--timeout s] [--all] [-i]
                               block until the screen matches (exit 124 on timeout)
  tsm ws [ls]                  workspaces (projects) with rolled-up state
  tsm ws new <name> [-C dir]   new workspace with an agent in it
  tsm ws rename <ws> <name> | close <ws>
  tsm import-herdr [--dry-run] [--all]
                               copy herdr's workspaces + agent sessions (herdr untouched;
                               --all also brings plain shells)
  tsm takeover <pane> | --all [-w space] [--dry-run]
                               move sessions from herdr: close the herdr pane (only if
                               idle) and resume the session here
  tsm approve [pane] | deny [pane]
                               answer a blocked agent's permission dialog
  tsm kill <pane> | rename <pane> <name>
  tsm label <pane> k=v ...        tag a pane (k= removes it); kept across restart; shown by tsm ls --json
  tsm reload | stop | status
  tsm --version | version      this version; version also says if a newer release exists
  tsm update [--force]         install the latest release (gh) + live restart (agents keep running)
  tsm update --file <tgz>      install a release tarball you copied over (hosts without gh)
  tsm restart                  new server code, panes keep running (live handoff); --hard = stop + start;
                               --when-idle waits until no agent is working
  tsm observe <pane> [--json]  live read-only stream of a pane's terminal (herdr terminal session observe)
  tsm attach-raw <pane>        just that pane in this terminal, no tsm UI (C-\\ d detaches)
  tsm worktree ls [-C dir]     git worktrees of the repo, with the space each is open in
  tsm worktree create -b br    new checkout <worktrees dir>/<repo>/<br> as a space under the repo's (--base ref, --path p, -n label)
  tsm worktree open -b br      open an existing checkout (or --path p) as a space
  tsm worktree remove -w ws    close it and git worktree remove (branch kept; --force for a dirty one)
  tsm layout save [file]       a space's tabs + splits + panes as JSON (-w ws)
  tsm layout apply <file>      build it again as a new space (-n name, -C dir; -w ws adds its tabs there)
  tsm --session <name> …       a separate tsm with its own server and panes (~/.tsm/sessions/<name>)
  tsm session ls | attach | stop | delete <name>
  tsm --machine <name> …       any command against tsm on another machine over SSH (also --remote <ssh-host>)
  tsm machine add <name> [host] save a machine (ssh target; --tsm path if tsm is not on its PATH)
  tsm machine install <name>   copy this tsm there (~/.local/share/tsm), npm install, link ~/.local/bin/tsm
  tsm machine ls | status | remove <name>
  tsm bridge                   (used over SSH) connect stdin/stdout to this machine's tsm
  tsm logs [server|client|cli] support logs, capped (-n N lines, -f follow)
  tsm completion zsh|bash|fish shell completion (oh-my-zsh: tsm completion zsh > ~/.oh-my-zsh/completions/_tsm)
  tsm integration status       agent hooks tsm uses (pi, Claude Code); install [pi|claude] writes tsm's own copies
  tsm doctor                   check the config (typos, types, profiles, keys) and the tools tsm uses

  pane = p3 | 3 (position) | name | session-id prefix
  config: ~/.config/tsm/config.json`;

async function main() {
  process.stdout.on("error", (e) => { if (e.code === "EPIPE") process.exit(0); throw e; }); // tsm … | head
  const [cmd = "attach", ...rest] = process.argv.slice(2);
  const o = parse(rest);
  if (cmd === "-h" || cmd === "--help" || cmd === "help" || o.help || o.h) return console.log(HELP);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") {
    const { VERSION } = await import("./update.mjs");
    return console.log(`tsm ${VERSION}`);
  }
  if (cmd === "version") {
    // ta /version: this version, the running server's, and whether a newer release exists.
    const U = await import("./update.mjs");
    const latest = await U.latestRelease({ force: true });
    const srv = (await alive()) ? await call("tsm.version", {}, 30000).catch(() => null) : null;
    const kind = U.installKind();
    console.log(`tsm ${U.VERSION} (${{ brew: "Homebrew", winget: "Windows installer", npm: "npm install", checkout: "checkout" }[kind]}: ${U.runningInstall()})`);
    if (srv && srv.version !== U.VERSION) console.log(`server is running ${srv.version} — tsm restart loads ${U.VERSION}`);
    if (!latest) console.log(`could not check for a newer release (${U.TAP || U.REPO}); check the network`);
    else if (U.compareVersions(latest, U.VERSION) > 0) console.log(`${latest} is available: tsm update (or menu → update tsm)`);
    else console.log(`up to date (latest release ${latest})`);
    return;
  }
  if (cmd === "update") {
    // ta update: the latest release into every tsm install on PATH, then the live restart.
    const U = await import("./update.mjs");
    const uo = parse(rest), force = !!uo.force;
    // --file <tgz>: install a release tarball you copied over (hosts without gh).
    const file = uo.file ? (await import("node:path")).resolve(uo.file) : undefined;
    if (await alive()) {
      const before = await call("tsm.version", {}, 30000);
      const r = await call("tsm.update", { force, serverPath: SERVER, tgz: file }, 600000);
      if (r.upToDate) return console.log(`tsm ${r.version} is up to date`);
      // Windows installs after the server exits (npm + restart): allow up to 3 min.
      for (let i = 0; i < (r.deferred ? 1200 : 100); i++) {
        await new Promise((x) => setTimeout(x, 150));
        try { const p = await call("tsm.version", {}, 2000); if (p.startedAt !== before.startedAt) return console.log(`updated ${r.from} → ${r.to}; ${IS_WIN ? "agents resumed on their sessions" : "panes kept running"}${Object.keys(r.failed || {}).length ? ` (failed: ${Object.keys(r.failed).join(", ")})` : ""}`); } catch { }
      }
      throw new Error(`new server did not come up; see ${LOG_FILE}`);
    }
    if (file) {
      // Server not running: plain npm install of the file.
      const { spawnSync } = await import("node:child_process");
      const st = spawnSync(IS_WIN ? "npm.cmd" : "npm", ["i", "-g", "--no-fund", "--no-audit", file], { stdio: "inherit", shell: IS_WIN });
      process.exitCode = st.status ?? 1; return;
    }
    const r = await U.selfUpdate(U.VERSION, { force, log: (m) => console.log(m) });
    return console.log(r ? `updated ${r.from} → ${r.to} (${r.installed.join(", ")})` : `tsm ${U.VERSION} is up to date`);
  }
  if (cmd === "restart") {
    // Live handoff (herdr update --handoff): a new server with the current code
    // takes over every pane's terminal; agents keep running, attached clients
    // reconnect by themselves. --hard: stop + start (agents restart via resume).
    const o2 = parse(rest);
    if (!(await alive())) { await ensureServer(); return console.log("started"); }
    if (o2["when-idle"]) {
      // Wait until no agent is mid-turn (working / blocked), then restart.
      for (let n = 0; ; n++) {
        const busy = (await call("tsm.list")).panes.filter((p) => p.state === "working" || p.state === "blocked");
        if (!busy.length) break;
        if (n % 10 === 0) console.error(`waiting: ${busy.map((p) => `${p.name || p.id} (${p.state})`).join(", ")}`);
        await new Promise((x) => setTimeout(x, 3000));
      }
    }
    if (!o2.hard) {
      const before = await call("tsm.ping");
      const r = await call("tsm.handoff", { serverPath: SERVER }, 15000).catch((e) => {
        if (/unknown method/.test(e.message)) throw new Error("the running server is older than live restart: this one time it needs tsm restart --hard (agents resume on their sessions) or tsm stop && tsm when they are idle");
        throw e;
      });
      for (let i = 0; i < 100; i++) { await new Promise((x) => setTimeout(x, 150)); try { const p = await call("tsm.ping", {}, 1000); if (p.pid !== before.pid) { console.log(r.resumed ? `restarted: pid ${before.pid} → ${p.pid}; Windows has no live handoff: agents resumed on their sessions (${p.panes} of ${before.panes} panes back; plain shells and ad-hoc commands are not restarted)` : `restarted: pid ${before.pid} → ${p.pid}, ${p.panes} of ${before.panes} panes kept running`); return; } } catch { } }
      throw new Error(`new server did not come up (pid ${r.pid}); see ${LOG_FILE}`);
    }
  }
  if (cmd === "stop" || (cmd === "restart" && parse(rest).hard)) {
    if (!(await alive())) {
      // Hung server: no socket API, so the pid file. Only with --force, and never from one of its own panes.
      const h = await hungServer();
      if (!h) return console.log("not running");
      if (!h.pid) throw new Error(`the server at ${SOCK} does not answer and its pid is unknown (no server.pid); find it with: pgrep -fl 'tsm/src/server.mjs'`);
      if (!parse(rest).force) throw new Error(`the server (pid ${h.pid}) does not answer: it is hung. \`tsm stop --force\` ends it`);
      if (process.env.TSM_PANE && process.env.TSM_SOCKET !== SOCK && process.env.TSM_ALLOW_SELF_STOP !== "1") throw new Error(`refusing: this shell runs inside a tsm pane (${process.env.TSM_PANE}) and may belong to the hung server; run it from another terminal, or set TSM_SOCKET=${SOCK}`);
      try { process.kill(h.pid, "SIGTERM"); } catch { }
      await new Promise((r) => setTimeout(r, 1500));
      try { process.kill(h.pid, 0); process.kill(h.pid, "SIGKILL"); } catch { }
      if (cmd === "restart") { await ensureServer(); const p = await call("tsm.ping"); return console.log(`hung server ${h.pid} killed; restarted: pid ${p.pid}, agents resume on their sessions`); }
      return console.log(`hung server ${h.pid} killed; \`tsm\` starts a new one (agents resume on their sessions)`);
    }
    const { pid } = await call("tsm.ping");
    // Run from inside one of this server's own panes, `stop` kills the shell
    // that typed it along with every agent. Ask for --force (a scripted
    // `tsm stop` that forgot its TSM_SOCKET must not take the live server down).
    // --force alone is not enough: on 2026-12-25 a test's cleanup `tsm stop --force`
    // (TSM_DIR set, TSM_SOCKET not) took the live server down from one of its own
    // panes. Stopping your own server from inside it also needs TSM_SOCKET set
    // explicitly to that socket, or TSM_ALLOW_SELF_STOP=1.
    const self = process.env.TSM_PANE;
    if (self) {
      const mine = (await call("tsm.list").catch(() => ({ panes: [] }))).panes?.some?.((q) => q.id === self);
      const explicit = process.env.TSM_SOCKET === SOCK || process.env.TSM_ALLOW_SELF_STOP === "1";
      if (mine && !(parse(rest).force && explicit)) throw new Error(`refusing: this shell is pane ${self} of the tsm you are stopping (${SOCK}); it would stop every agent, this one included. Run it from another terminal, use \`tsm restart\` (keeps panes), or add --force with TSM_SOCKET=${SOCK} (or TSM_ALLOW_SELF_STOP=1)`);
    }
    await call("tsm.shutdown").catch(() => { });
    // Confirm it is gone; escalate if it is not.
    const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
    for (let i = 0; i < 30 && !gone(); i++) await new Promise((r) => setTimeout(r, 100));
    if (!gone()) { process.kill(pid, "SIGTERM"); await new Promise((r) => setTimeout(r, 500)); }
    if (!gone()) process.kill(pid, "SIGKILL");
    if (cmd === "restart") { await ensureServer(); const p = await call("tsm.ping"); return console.log(`restarted (hard): pid ${pid} → ${p.pid}, agents resume on their sessions`); }
    return console.log(`stopped (pid ${pid})`);
  }
  if (cmd === "bridge") {
    // Remote end of --remote: start the server if needed, then pipe stdin/stdout
    // to its socket. One "tsm-bridge ok" line first, so the far side knows it
    // reached tsm (not a shell banner or an error).
    delete process.env.TSM_REMOTE;
    await ensureServer();
    const s = net.createConnection(SOCK);
    await new Promise((res, rej) => { s.once("connect", res); s.once("error", rej); });
    process.stdout.write(`tsm-bridge ok ${process.pid}\n`);
    process.stdin.pipe(s); s.pipe(process.stdout);
    s.on("close", () => process.exit(0));
    process.stdin.on("end", () => s.end());
    return;
  }
  if (cmd === "session") { // ("sessions" is the saved-session search)
    // Named sessions (herdr session list/attach/stop/delete): "default" is ~/.tsm,
    // others live in ~/.tsm/sessions/<name>, each with its own server and panes.
    const o2 = parse(rest);
    const [sub = "ls", name] = o2._;
    const { readdirSync, rmSync } = await import("node:fs");
    const base = join(PHOME, ".tsm");
    const dirOf = (n) => (n === "default" ? base : join(base, "sessions", n));
    const names = ["default", ...(() => { try { return readdirSync(join(base, "sessions")).filter((n) => existsSync(join(base, "sessions", n))); } catch { return []; } })()];
    const ping = (n) => new Promise((res) => {
      const s = net.createConnection(join(dirOf(n), "tsm.sock"));
      const t = setTimeout(() => { s.destroy(); res(null); }, 800);
      s.on("error", () => { clearTimeout(t); res(null); });
      s.on("connect", () => s.write(JSON.stringify({ id: 1, method: "tsm.ping" }) + "\n"));
      let b = ""; s.on("data", (d) => { b += d; if (b.includes("\n")) { clearTimeout(t); s.destroy(); try { res(JSON.parse(b).result); } catch { res(null); } } });
    });
    const stopOne = async (n) => {
      const r = await ping(n); if (!r) return false;
      try { process.kill(r.pid, "SIGTERM"); } catch { }
      for (let i = 0; i < 30 && (await ping(n)); i++) await new Promise((x) => setTimeout(x, 100));
      return true;
    };
    if (sub === "ls" || sub === "list") {
      const rows = [];
      for (const n of names) { const r = await ping(n); rows.push({ name: n, running: !!r, pid: r?.pid ?? null, panes: r?.panes ?? null, dir: dirOf(n), current: (process.env.TSM_SESSION || "default") === n }); }
      if (o2.json) return console.log(JSON.stringify(rows, null, 1));
      for (const r of rows) console.log(`${r.current ? "*" : " "} ${r.name.padEnd(14)} ${r.running ? `running  pid ${r.pid}, ${r.panes} panes` : "stopped"}`);
      return;
    }
    if (!name) throw new Error(`usage: tsm session ${sub} <name>`);
    if (sub === "attach" || sub === "a") {
      const { spawnSync } = await import("node:child_process");
      const r = spawnSync(process.execPath, [join(here, "..", "bin", "tsm.mjs"), "--session", name, ...o2._.slice(2)], { stdio: "inherit" });
      process.exit(r.status ?? 0);
    }
    if (sub === "stop") { console.log(await stopOne(name) ? `stopped ${name}` : `${name} was not running`); return; }
    if (sub === "delete" || sub === "rm") {
      if (name === "default") throw new Error("the default session can't be deleted (tsm stop stops it)");
      if (!existsSync(dirOf(name))) throw new Error(`no session ${name}`);
      await stopOne(name);
      rmSync(dirOf(name), { recursive: true, force: true });
      console.log(`deleted ${name}`);
      return;
    }
    throw new Error("usage: tsm session [ls|attach|stop|delete] <name>");
  }
  if (cmd === "machine" || cmd === "machines") {
    // tsm machine ls | add <name> [ssh-target] [--tsm path] | remove <name> | status [name] | install <name>
    const o2 = parse(rest);
    const [sub = "ls", name, target] = o2._;
    const ms = loadMachines();
    if (sub === "ls" || sub === "list") {
      if (o2.json) return console.log(JSON.stringify(ms, null, 1));
      if (!Object.keys(ms).length) return console.log("no machines (tsm machine add <name> [ssh-target])");
      for (const [n, m] of Object.entries(ms)) console.log(`${n.padEnd(12)} ssh ${m.ssh}${m.tsm && m.tsm !== "tsm" ? `  tsm ${m.tsm}` : ""}`);
      return;
    }
    if (sub === "add") {
      if (!name) throw new Error("usage: tsm machine add <name> [ssh-target] [--tsm path]");
      ms[name] = { ssh: target || name, ...(o2.tsm ? { tsm: o2.tsm } : {}) };
      // Windows machine? Its ssh runs commands in cmd.exe (no login shell): remember it.
      const { spawnSync } = await import("node:child_process");
      const probe = spawnSync("ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", ms[name].ssh, "echo %OS%"], { encoding: "utf8", timeout: 20000 });
      if (/Windows_NT/.test(probe.stdout || "")) ms[name].os = "windows";
      saveMachines(ms);
      console.log(`added ${name} (ssh ${ms[name].ssh}${ms[name].os ? ", windows" : ""}); check: tsm machine status ${name}`);
      return;
    }
    if (sub === "remove" || sub === "rm") { if (!ms[name]) throw new Error(`no machine ${name}`); delete ms[name]; saveMachines(ms); return console.log(`removed ${name}`); }
    if (sub === "status") {
      const names = name ? [name] : Object.keys(ms);
      let bad = 0;
      for (const n of names) {
        process.env.TSM_REMOTE = n;
        const t0 = Date.now();
        try { const r = await call("tsm.ping", {}, 20000); console.log(`✓ ${n.padEnd(12)} ${r.panes} panes, pid ${r.pid}, ${Date.now() - t0} ms`); }
        catch (e) { bad++; console.log(`✗ ${n.padEnd(12)} ${e.message}`); }
      }
      delete process.env.TSM_REMOTE;
      process.exitCode = bad ? 1 : 0;
      return;
    }
    if (sub === "install") {
      // Copy this tsm to ~/.local/share/tsm on the machine, npm install there, link ~/.local/bin/tsm.
      if (!name) throw new Error("usage: tsm machine install <name>");
      const t = machineTarget(name);
      const root = join(here, "..");
      const { spawnSync } = await import("node:child_process");
      const run = (args, opts = {}) => { const r = spawnSync(args[0], args.slice(1), { stdio: "inherit", ...opts }); if (r.status !== 0) throw new Error(`${args.join(" ")} failed`); };
      console.log(`→ copying tsm to ${t.ssh}:~/.local/share/tsm`);
      run(["ssh", ...t.opts, t.ssh, "mkdir -p ~/.local/share/tsm ~/.local/bin"]);
      run(["rsync", "-a", "--delete", "--exclude", "node_modules", "--exclude", ".git", "--exclude", "test", `${root}/`, `${t.ssh}:.local/share/tsm/`]);
      console.log("→ npm install (node-pty builds for that machine)");
      run(["ssh", ...t.opts, t.ssh, "exec $SHELL -lc 'cd ~/.local/share/tsm && npm install --omit=dev --no-audit --no-fund --loglevel=error && chmod +x bin/tsm.mjs && ln -sf ~/.local/share/tsm/bin/tsm.mjs ~/.local/bin/tsm'"]);
      if (!ms[name]) { ms[name] = { ssh: t.ssh }; saveMachines(ms); }
      if (!ms[name].tsm) { ms[name].tsm = "~/.local/bin/tsm"; saveMachines(ms); }
      process.env.TSM_REMOTE = name;
      const r = await call("tsm.ping", {}, 30000);
      console.log(`✓ ${name}: tsm running there (pid ${r.pid}). Attach: tsm --machine ${name}`);
      return;
    }
    throw new Error("usage: tsm machine [ls|add|remove|status|install]");
  }
  if (cmd === "completion" || cmd === "completions") {
    // tsm completion zsh|bash|fish  (zsh with oh-my-zsh: tsm completion zsh > ~/.oh-my-zsh/completions/_tsm)
    const { script } = await import("./completion.mjs");
    process.stdout.write(script(rest[0] || "zsh"));
    return;
  }
  if (cmd === "__complete") {
    // Live names for completion, "name:description" per line. Never starts a server; quiet on errors.
    const kind = rest[0];
    try {
      if (kind === "machines") { for (const [n, m] of Object.entries(loadMachines())) console.log(`${n}:ssh ${m.ssh}`); return; }
      if (kind === "sessions") { const { readdirSync } = await import("node:fs"); console.log("default:~/.tsm"); try { for (const n of readdirSync(join(PHOME, ".tsm", "sessions"))) console.log(`${n}:named session`); } catch { } return; }
      if (kind === "profiles") { const { loadConfig } = await import("./common.mjs"); for (const [n, p] of Object.entries(loadConfig().profiles)) console.log(`${n}:${p.argv.join(" ").replace(/:/g, " ")}`); return; }
      if (!(await alive())) return;
      const { panes, workspaces } = await call("tsm.list", {}, 1500);
      const clean = (s) => String(s || "").replace(/[:\n]/g, " ").slice(0, 60);
      if (kind === "panes") for (const p of panes) console.log(`${p.id}:${p.state} ${clean(p.name || p.first || p.argv.join(" "))}`);
      if (kind === "spaces") for (const w of workspaces) console.log(`${w.id}:${clean(w.name)}`);
    } catch { }
    return;
  }
  if (cmd === "--skill" || cmd === "skill") {
    // herdr --skill: the agent skill text (tsm integration install skill puts it where agents read skills).
    const { readFileSync: rf } = await import("node:fs");
    process.stdout.write(rf(new URL("../skills/tsm/SKILL.md", import.meta.url), "utf8"));
    return;
  }
  if (cmd === "integration" || cmd === "integrations") {
    // tsm integration status | install [pi|claude|all] | uninstall <pi|claude>
    const { INTEGRATIONS } = await import("./integrations.mjs");
    const o2 = parse(rest);
    const [sub = "status", which = "all"] = o2._;
    // "all" for install: the agent hooks and the skill; the login item only when named (it starts tsm at boot).
    const names = which === "all" ? Object.keys(INTEGRATIONS).filter((n) => sub === "status" || sub === "ls" || n !== "login") : [which];
    for (const n of names) if (!INTEGRATIONS[n]) throw new Error(`no integration ${n} (have: ${Object.keys(INTEGRATIONS).join(", ")})`);
    if (sub === "status" || sub === "ls") {
      for (const n of names) {
        const i = INTEGRATIONS[n], s = i.status();
        const st = s.installed ? (s.version < s.latest ? `installed v${s.version}, v${s.latest} available (tsm integration install ${n})` : `installed v${s.version}`) : "not installed";
        console.log(`${s.installed && s.version >= s.latest ? "✓" : "·"} ${n.padEnd(7)} ${st}${s.herdr ? "  (herdr's hook still active)" : ""}`);
        console.log(`          ${i.what}`);
      }
      return;
    }
    if (sub === "install") { for (const n of names) { console.log(`${n}:`); for (const l of INTEGRATIONS[n].install()) console.log(`  ${l}`); } return; }
    if (sub === "uninstall" || sub === "remove") { if (which === "all") throw new Error("uninstall one at a time: tsm integration uninstall pi|claude|skill"); for (const l of INTEGRATIONS[which].uninstall()) console.log(l); return; }
    throw new Error("usage: tsm integration [status|install|uninstall] [pi|claude|skill|login|all]");
  }
  if (cmd === "logs" || cmd === "log") {
    // tsm logs [server|client|cli] [-n lines] [-f]: the support logs (all three by default).
    const o2 = parse(rest);
    const which = o2._[0] ? [o2._[0]] : ["server", "client", "cli"];
    const files = { server: LOG_FILE, client: CLIENT_LOG, cli: CLI_LOG };
    const n = Number(o2.n || 30);
    const { readFileSync, statSync } = await import("node:fs");
    for (const w of which) {
      const f = files[w]; if (!f) throw new Error("usage: tsm logs [server|client|cli] [-n N] [-f]");
      if (which.length > 1) console.log(`== ${w} (${f}${existsSync(f) ? `, ${Math.round(statSync(f).size / 1024)} KB` : ", empty"})`);
      if (existsSync(f)) console.log(readFileSync(f, "utf8").trimEnd().split("\n").slice(-n).join("\n"));
    }
    if (o2.f) {
      const { spawn: sp } = await import("node:child_process");
      sp("tail", ["-n", "0", "-F", ...which.map((w) => files[w])], { stdio: "inherit" });
      return;
    }
    return;
  }
  if (cmd === "doctor") {
    if (remoteName()) {
      // Checks files and tools on that machine: run it there.
      const t = machineTarget(remoteName());
      const { spawnSync } = await import("node:child_process");
      const r = spawnSync("ssh", [...t.opts, t.ssh, `exec $SHELL -lc '${t.tsm} doctor'`], { stdio: "inherit" });
      process.exitCode = r.status ?? 1;
      return;
    }
    // Config + tools + server, no server needed to run it.
    const { checkConfig, checkTools } = await import("./doctor.mjs");
    const { CONFIG_FILE } = await import("./common.mjs");
    const probs = checkConfig();
    let bad = 0;
    console.log(`config  ${CONFIG_FILE}${existsSync(CONFIG_FILE) ? "" : "  (none, defaults)"}`);
    if (!probs.length) console.log("  ✓ no problems");
    for (const p of probs) { if (p.level === "error") bad++; console.log(`  ${p.level === "error" ? "✗" : "!"} ${p.path}: ${p.msg}`); }
    console.log("tools");
    for (const t of checkTools()) console.log(`  ${t.ok ? "✓" : "!"} ${t.name.padEnd(10)} ${t.ok ? "" : "missing: no "}${t.what}`);
    console.log("server");
    if (await alive()) {
      const r = await call("tsm.ping"); console.log(`  ✓ running pid ${r.pid}, ${r.panes} panes`);
      // macOS: a server outside the login session (started over ssh) gives its panes no keychain.
      // The terminal engine: an add-on asked for in config that could not be used.
      if (r.engine) console.log(r.engine.error ? `  ! engine "${r.engine.wanted}" not used (${r.engine.error}); running on ${r.engine.running}` : `  ✓ engine ${r.engine.running}`);
      if (r.session && r.session !== "Aqua") console.log(`  ! runs in the "${r.session}" session, not your login session: its panes can't read the keychain (gh, git credentials). Fix: run  tsm stop && tsm  in a Terminal on this Mac (agents resume on their sessions)`);
    }
    else console.log("  · not running (tsm starts it)");
    const herdr = process.env.TSM_HERDR_SOCKET || (IS_WIN ? "\\\\.\\pipe\\" + join(process.env.APPDATA || join(PHOME, "AppData", "Roaming"), "herdr", "herdr.sock") : join(PHOME, ".config", "herdr", "herdr.sock"));
    const up = IS_WIN ? await new Promise((r) => { const c = net.createConnection(herdr); c.on("connect", () => { c.destroy(); r(true); }); c.on("error", () => r(false)); setTimeout(() => r(false), 1500); }) : existsSync(herdr);
    console.log(`  · herdr ${up ? "running (import-herdr / takeover work)" : "not running"}`);
    process.exitCode = bad ? 1 : 0;
    return;
  }
  if (cmd === "status") {
    if (!(await alive())) {
      const h = await hungServer();
      if (h) { process.exitCode = 1; return console.log(`HUNG: the server ${h.pid ? `(pid ${h.pid}) ` : ""}accepts connections but does not answer. \`tsm stop --force\` ends it (agents resume on their sessions at the next start)`); }
      return console.log("not running");
    }
    const r = await call("tsm.ping"); return console.log(`running pid ${r.pid}, ${r.panes} panes, ${remoteName() ? `on ${remoteName()} (over ssh)` : `socket ${SOCK}`}`);
  }
  if (cmd === "server") { const { start } = await import("./server.mjs"); return start(); }
  if (cmd === "start-server") {
    // Start the server if it is not running, then return (login item, scripts). The server
    // restores the saved spaces and resumes every agent on its session.
    const was = await alive();
    await ensureServer();
    const p = await call("tsm.ping", {}, 10000);
    return console.log(was ? `tsm already running (pid ${p.pid}, ${p.panes} panes)` : `tsm started (pid ${p.pid}, ${p.panes} panes)`);
  }
  // Add-on engines are files on disk: installing one must not first start a server without it.
  if (cmd !== "engine") await ensureServer();
  switch (cmd) {
    case "attach": case "a": {
      if (!process.stdin.isTTY) throw new Error("attach needs a terminal");
      nestedGuard(o);
      const { attach } = await import("./client.mjs");
      return attach({ pane: o._[0] });
    }
    case "find": {
      // Same matching as C-\ g: every word must match a name, folder, agent, session or id.
      const q = o._.join(" ").trim();
      const { panes, workspaces, tabs } = await call("tsm.list");
      const rows = [];
      for (const w of workspaces) {
        rows.push({ kind: "space", id: w.id, label: w.name, hay: [w.name, w.cwd].join(" "), detail: w.cwd });
        const ts = (tabs || []).filter((t) => t.ws === w.id);
        for (const t of ts) {
          if (ts.length > 1) rows.push({ kind: "tab", id: t.id, label: t.name, hay: [t.name, w.name].join(" "), detail: `in ${w.name}` });
          for (const p of panes.filter((x) => x.tab === t.id)) {
            const label = p.name || p.first || p.argv.join(" ");
            rows.push({ kind: "pane", id: p.id, label, hay: [label, p.first, p.agent, p.cwd, p.sessionId, p.id, w.name, p.title].filter(Boolean).join(" "), detail: `${w.name} · ${p.state} · ${p.cwd}` });
          }
        }
      }
      const words = q ? q.split(/\s+/) : [];
      const hits = rows.map((r) => {
        let score = 0;
        for (const wd of words) { const ml = fuzzy(wd, r.label), mh = ml || fuzzy(wd, r.hay); if (!mh) return null; score += ml ? ml.score * 2 : mh.score; }
        return { ...r, score: score + (r.kind === "pane" ? 5 : 0) };
      }).filter(Boolean);
      if (q) hits.sort((a, b) => b.score - a.score);
      if (o.json) return console.log(JSON.stringify(hits.map(({ hay, score, ...r }) => r), null, 1));
      if (!hits.length) { console.error("nothing matches"); process.exitCode = 1; return; }
      for (const r of hits) console.log(`${r.kind.padEnd(6)}${r.id.padEnd(8)}${r.label}  ${r.detail || ""}`);
      return;
    }
    case "ls": case "list": {
      const { panes, workspaces } = await call("tsm.list");
      if (o.json) return console.log(JSON.stringify(panes, null, 1));
      if (!panes.length) return console.log("no panes");
      let i = 0;
      for (const w of workspaces) {
        if (!w.panes.length) continue;
        console.log(`${w.id.padEnd(4)} ${w.name}  (${w.state})`);
        for (const p of panes.filter((x) => x.ws === w.id)) {
          i++;
          const name = p.name || p.first || p.argv.join(" ");
          console.log(`  ${String(i).padStart(2)} ${p.id.padEnd(4)} ${p.state.padEnd(8)} ${(p.sessionId || "").slice(0, 8).padEnd(8)} ${ago(p.activity).padStart(4)}  ${basename(p.cwd)}  ${name.slice(0, 60)}${p.state === "blocked" && p.msg ? `  ! ${p.msg}` : ""}`);
        }
      }
      return;
    }
    case "ws": case "workspace": {
      const [sub = "ls", ...args] = o._;
      if (sub === "ls" || sub === "list") {
        const { workspaces } = await call("tsm.ws.list");
        if (o.json) return console.log(JSON.stringify(workspaces, null, 1));
        for (const [i, w] of workspaces.entries()) console.log(`${String(i + 1).padStart(2)} ${w.id.padEnd(4)} ${w.state.padEnd(8)} ${String(w.panes.length).padStart(2)} panes  ${w.name}  ${w.cwd}`);
        return;
      }
      if (sub === "new") { const r = await call("tsm.ws.new", { name: args.join(" ") || o.n, cwd: o.C || process.cwd(), profile: o.P, pane: !o["no-pane"] }); return console.log(r.workspace.id); }
      if (sub === "rename") { await call("tsm.ws.rename", { ws: args[0], name: args.slice(1).join(" ") }); return; }
      // tsm ws move <ws> up|down|<n>|--before <ws>|--end ; tsm ws move w3,w4 --before w1 (a block, herdr move_block)
      if (sub === "move") {
        const ids = String(args[0] || "").split(",").filter(Boolean);
        const how = args[1];
        let r;
        if (how === "up" || how === "down") r = await call("tsm.ws.move", { ws: ids[0], delta: how === "up" ? -1 : 1 });
        else if (o.before || o.end) r = await call("tsm.ws.moveBlock", { workspace_ids: ids, before: o.end ? null : o.before });
        else if (/^\d+$/.test(how || "")) r = await call("tsm.ws.move", { ws: ids[0], to: Number(how) - 1 });
        else throw new Error("usage: tsm ws move <ws>[,ws…] up|down|<position>|--before <ws>|--end");
        console.log(r.order.join(" "));
        return;
      }
      if (sub === "close") { await call("tsm.ws.close", { ws: args[0], from: process.env.TSM_PANE || undefined, self: !!o.self }); return; }
      throw new Error("usage: tsm ws [ls|new <name>|rename <ws> <name>|close <ws>]");
    }
    case "import-herdr": {
      const dry = !!(o["dry-run"] || o.n);
      const r = await call("tsm.import.herdr", { dryRun: dry, agentsOnly: !o.all, socket: o.socket }, 0);
      for (const w of r.plan) {
        const use = w.items.filter((i) => !i.skip);
        console.log(`${use.length ? "+" : " "} ${w.name.padEnd(30)} ${use.map((i) => i.kind).join(", ") || "-"}${w.items.some((i) => i.skip) ? `   (skip: ${w.items.filter((i) => i.skip).map((i) => `${i.kind} ${i.skip}`).join(", ")})` : ""}`);
      }
      console.log(dry ? `dry run: would create ${r.workspaces} workspaces, ${r.panes} panes (no changes made)` : `imported ${r.workspaces} workspaces, ${r.panes} panes`);
      return;
    }
    case "new": {
      const r = await call("tsm.new", { argv: o.cmd, cwd: o.C || o.cwd || process.cwd(), name: o.n || o.name, profile: o.P || o.profile, prompt: o.p || o.prompt, ws: o.w || o.ws, from: process.env.TSM_PANE || undefined });
      console.log(r.pane.id);
      if (!o.d && !o.detach && process.stdin.isTTY) { nestedGuard(o); const { attach } = await import("./client.mjs"); return attach({ pane: r.pane.id }); }
      return;
    }
    case "open": case "resume": {
      let ref = o._.join(" ");
      if (!ref) throw new Error("usage: tsm open <session-id|query>");
      if (!/^[0-9a-f-]{6,}$/i.test(ref)) {
        const r = await call("tsm.sessions", { query: ref, limit: 2 });
        if (!r.sessions.length) throw new Error(`no session matches "${ref}"`);
        ref = r.sessions[0].id;
      }
      const r = await call("tsm.open", { session: ref, profile: o.P || o.profile });
      console.log(r.pane.id);
      if (!o.d && process.stdin.isTTY) { nestedGuard(o); const { attach } = await import("./client.mjs"); return attach({ pane: r.pane.id }); }
      return;
    }
    case "sessions": case "s": {
      // The query: words, or --query / -q. Any other flag must not swallow it
      // (tsm sessions -n 01a2…: -n took the id, the query was empty, and the
      // newest session, often the caller's own, came first: Windows report).
      const known = new Set(["_", "limit", "json", "query", "q"]);
      const ate = Object.entries(o).filter(([k, v]) => !known.has(k) && typeof v === "string");
      if (ate.length) throw new Error(`unknown option${ate.length > 1 ? "s" : ""} ${ate.map(([k, v]) => `--${k} (took "${v}")`).join(", ")}; usage: tsm sessions [query words | --query <q>] [--limit N] [--json]`);
      const query = [o.query, o.q, ...o._].filter((x) => typeof x === "string" && x).join(" ");
      const r = await call("tsm.sessions", { query, limit: Number(o.limit) || 30 });
      if (o.json) return console.log(JSON.stringify(r.sessions, null, 1));
      for (const e of r.sessions) console.log(`${e.pane ? "▶" : " "} ${e.id.slice(0, 8)} ${ago(e.mtime).padStart(4)} ${(basename(e.cwd) || "~").slice(0, 18).padEnd(18)} ${(e.name || e.first || "").replace(/\s+/g, " ").slice(0, 70)}`);
      console.error(`${r.sessions.length} shown, ${r.total} total`);
      return;
    }
    case "send": {
      const [pane, ...text] = o._;
      await call("tsm.send", { pane, text: text.join(" "), enter: !o["no-enter"] });
      return;
    }
    case "msg": case "message": {
      // tsm msg <pane|machine:pane> <text…>   (text from stdin when "-" or none given)
      // The receiver sees "[message from <machine> <space> (<pane>)] text", a toast
      // ("✉ <sender space> → <receiver space>"), and it
      // is kept in the pane's inbox (tsm inbox <pane>). An agent busy with a turn gets it
      // after the turn (queued), so a running answer is never cut off.
      const [target, ...words] = o._;
      if (!target) throw new Error("usage: tsm msg <pane|machine:pane> <text>  (or text on stdin)");
      let text = words.join(" ");
      if (!text || text === "-") text = await new Promise((res) => { let b = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (d) => (b += d)).on("end", () => res(b)); });
      text = text.trim(); if (!text) throw new Error("empty message");
      // Who is sending: this machine, and this pane when run inside tsm.
      const { hostname } = await import("node:os");
      const { loadConfig } = await import("./common.mjs");
      const host = loadConfig().hostName || hostname().replace(/\.local$/, "").split(".")[0];
      let from = host, fromPane = null, fromSpace = null;
      if (process.env.TSM_PANE && !remoteName()) {
        fromPane = process.env.TSM_PANE;
        try { const g = await call("tsm.list", {}, 3000); const me = g.panes.find((x) => x.id === fromPane); fromSpace = g.workspaces.find((x) => x.id === me?.ws)?.name || null; } catch { }
        // The label the receiver's agent reads: "<machine> <space> (<pane>)"; space names are what
        // people use, the pane id stays for replies (tsm msg <pane>).
        from += fromSpace ? ` ${fromSpace} (${fromPane})` : ` ${fromPane}`;
      }
      // machine:pane -> that machine's tsm over SSH (saved machines, else an ssh host).
      const m = /^([^:\\/]+):(.+)$/.exec(target);
      if (m && !/^[A-Za-z]$/.test(m[1])) process.env.TSM_REMOTE = m[1];
      const r = await call("tsm.msg", { pane: m ? m[2] : target, text, from, fromHost: host, fromPane, fromSpace, sound: !o["no-sound"] }, 60000);
      console.log(`→ ${m ? m[1] + ":" : ""}${r.pane}: ${r.delivered}`);
      return;
    }
    case "inbox": {
      const [target] = o._;
      const m = target && /^([^:\\/]+):(.+)$/.exec(target);
      if (m) process.env.TSM_REMOTE = m[1];
      const pane = m ? m[2] : target || process.env.TSM_PANE;
      if (!pane) throw new Error("usage: tsm inbox [pane|machine:pane]");
      const r = await call("tsm.inbox", { pane, n: o.n }, 30000);
      if (o.json) return console.log(JSON.stringify(r.messages));
      if (!r.messages.length) return console.log(`no messages for ${r.pane}`);
      for (const x of r.messages) console.log(`${new Date(x.at).toLocaleString()}  from ${x.from}\n  ${x.text.replace(/\n/g, "\n  ")}`);
      return;
    }
    case "wait": {
      const r = await call("tsm.wait", { pane: o._[0], timeout: o.timeout ? Number(o.timeout) * 1000 : 0, states: o.for ? o.for.split(",") : undefined });
      console.log((r.timeout ? `timeout (still ${r.state})` : r.state) + (r.msg ? `: ${r.msg}` : ""));
      process.exitCode = r.timeout ? 124 : r.state === "blocked" ? 2 : r.state === "exited" || r.state === "gone" ? 1 : 0;
      return;
    }
    case "run": {
      const prompt = o._.join(" ");
      if (!prompt) throw new Error("usage: tsm run <prompt>");
      const r = await call("tsm.new", { cwd: o.C || process.cwd(), name: o.n, profile: o.P, prompt, focus: false });
      const id = r.pane.id;
      console.error(`pane ${id}`);
      // Wait for the turn to start, then to finish.
      const s0 = await call("tsm.wait", { pane: id, states: ["working", "blocked", "exited"], timeout: 30000 });
      if (s0.timeout) { console.error(`turn never started in ${id} (agent did not report working)`); process.exitCode = 3; return; }
      const w = await call("tsm.wait", { pane: id, timeout: o.timeout ? Number(o.timeout) * 1000 : 0, states: ["done", "idle", "blocked", "exited"] });
      const c = await call("tsm.capture", { pane: id });
      console.log(c.text);
      console.error(`state ${w.state}${w.msg ? ": " + w.msg : ""}`);
      process.exitCode = w.timeout ? 124 : w.state === "blocked" ? 2 : 0;
      return;
    }
    case "capture": case "read": { const r = await call("tsm.capture", { pane: o._[0], all: !!o.all, lines: Number(o.lines) || 0, ansi: !!o.ansi }); return process.stdout.write(r.text + (o.ansi ? "\x1b[0m\n" : "\n")); }
    case "get": {
      const r = await call("tsm.get", { pane: o._[0] });
      if (o.json) return console.log(JSON.stringify(r.pane, null, 1));
      const p = r.pane;
      return console.log(`${p.id} ${p.ws} ${p.state}${p.msg ? `: ${p.msg}` : ""}  ${p.agent || "-"}  ${p.sessionId || "-"}  ${p.cwd}`);
    }
    case "split": {
      // tsm split [pane] [-v] [-P profile] [-C dir] [-n name] [-p prompt] [--with <pane>] [-- cmd]
      const r = await call("tsm.split", { pane: o._[0], dir: o.v ? "v" : "h", profile: o.P, cwd: o.C, name: o.n, prompt: o.p, argv: o.cmd, target: o.with, ratio: o.ratio ? Number(o.ratio) : undefined, focus: false });
      return console.log(r.pane.id);
    }
    case "unsplit": { await call("tsm.unsplit", { pane: o._[0] }); return; }
    case "swap": { await call("tsm.swapPanes", { pane: o._[0], with: o._[1] }); return; }
    case "resize-pane": {
      // tsm resize-pane <pane> (-x N | -y N)   N may be negative
      const [pane] = o._;
      if (o.x == null && o.y == null) throw new Error("usage: tsm resize-pane <pane> -x <cells> | -y <cells>");
      await call("tsm.resizePane", { pane, dir: o.x != null ? "h" : "v", delta: Number(o.x ?? o.y) });
      return;
    }
    case "layout": {
      // tsm layout save [file] [-w ws]  |  tsm layout apply <file> [-w ws] [-n name] [-C dir]
      if (o._[0] === "save" || o._[0] === "export") {
        const r = await call("tsm.layout.export", { ws: o.w || o.ws, pane: process.env.TSM_PANE || undefined });
        const json = JSON.stringify(r, null, 2) + "\n";
        if (o._[1] && o._[1] !== "-") { const { writeFileSync } = await import("node:fs"); writeFileSync(o._[1], json); console.error(`saved ${r.name}: ${r.tabs.length} tab${r.tabs.length === 1 ? "" : "s"} to ${o._[1]}`); }
        else process.stdout.write(json);
        return;
      }
      if (o._[0] === "apply" || o._[0] === "load") {
        const { readFileSync } = await import("node:fs");
        const src = o._[1] && o._[1] !== "-" ? readFileSync(o._[1], "utf8") : readFileSync(0, "utf8");
        const r = await call("tsm.layout.apply", { layout: JSON.parse(src), ws: o.w || o.ws, name: o.n, cwd: o.C });
        console.log(`${r.ws} ${r.panes.join(" ")}`);
        return;
      }
      const r = await call("tsm.layout", { ws: o.w || o.ws, pane: o._[0] });
      if (o.json) return console.log(JSON.stringify(r, null, 1));
      if (!r.tree) return console.log(`${r.ws}: no split`);
      const show = (n, d = 0) => typeof n === "string" ? `${"  ".repeat(d)}${n}` : `${"  ".repeat(d)}${n.dir === "h" ? "│ side by side" : "─ stacked"} ${Math.round(n.ratio * 100)}%\n${show(n.a, d + 1)}\n${show(n.b, d + 1)}`;
      console.log(`${r.ws}\n${show(r.tree, 1)}`);
      for (const p of r.panes) console.log(`  ${p.id.padEnd(4)} ${p.w}x${p.h} at ${p.x},${p.y}`);
      return;
    }
    case "observe": case "attach-raw": case "terminal": {
      // tsm observe <pane> [--json]   read-only live stream of one pane (herdr terminal session observe)
      // tsm attach-raw <pane>         that pane alone in this terminal, no tsm UI (herdr terminal attach);
      //                               Ctrl-\ d detaches, Ctrl-\ Ctrl-\ sends Ctrl-\.
      const raw = cmd === "attach-raw" || (cmd === "terminal" && o._[0] === "attach");
      const pane = cmd === "terminal" ? o._[1] : o._[0];
      if (!pane) throw new Error(`usage: tsm ${cmd === "observe" ? "observe <pane> [--json]" : "attach-raw <pane>"}`);
      if (raw && !process.stdin.isTTY) throw new Error("attach-raw needs a terminal");
      const s = await connectServer();
      await new Promise((res, rej) => { s.once("connect", res); s.once("error", rej); });
      s.write(JSON.stringify({ id: 1, method: "tsm.observe", params: { pane, input: raw } }) + "\n");
      let buf = "", started = false;
      const out = process.stdout;
      const restore = () => { if (raw) { try { process.stdin.setRawMode(false); } catch { } out.write("\x1b[?1049l\x1b[?25h\x1b[0m"); } };
      s.on("data", (d) => {
        buf += d; let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line) continue;
          if (o.json && !raw) { console.log(line); continue; }
          const m = JSON.parse(line);
          if (m.error) { restore(); console.error(`tsm: ${m.error.message || m.error}`); process.exit(1); }
          if (m.result) { started = true; continue; }
          if (m.type === "snapshot") { if (raw) out.write("\x1b[?1049h\x1b[H\x1b[2J"); out.write(m.data); }
          else if (m.type === "output") out.write(m.data);
          else if (m.type === "closed") { restore(); console.error("tsm: pane closed"); process.exit(0); }
        }
      });
      s.on("close", () => { restore(); if (started && raw) console.error("tsm: detached"); process.exit(0); });
      if (raw) {
        process.stdin.setRawMode(true); process.stdin.resume();
        let armed = false;
        process.stdin.on("data", (b) => {
          let t = b.toString("utf8"), send = "";
          for (const ch of t) {
            if (armed) { armed = false; if (ch === "d") { restore(); console.error("tsm: detached (the pane keeps running)"); process.exit(0); } send += ch === "\x1c" ? "\x1c" : "\x1c" + ch; continue; }
            if (ch === "\x1c") { armed = true; continue; }
            send += ch;
          }
          if (send) s.write(JSON.stringify({ type: "input", data: send }) + "\n");
        });
      }
      return new Promise(() => { });
    }
    case "worktree": case "wt": {
      // tsm worktree ls [-w ws | -C dir] | create -b branch [--base ref] [--path p] [-n label] | open (--path p | -b branch) | remove -w ws [--force]
      const [sub = "ls", ...args] = o._;
      // The repo: -w space, -C dir, the checkout given with --path, else here.
      const common = { ws: o.w || o.ws, cwd: o.C || (o.w || o.ws || (sub === "open" && o.path) ? undefined : process.cwd()) };
      if (sub === "ls" || sub === "list") {
        const r = await call("tsm.worktree.list", common);
        if (o.json) return console.log(JSON.stringify(r, null, 1));
        for (const w of r.worktrees) console.log(`${(w.workspace || "").padEnd(5)} ${(w.branch || `(${w.head})`).padEnd(28)} ${w.path}${w.bare ? "  (bare)" : ""}`);
        return;
      }
      if (sub === "create" || sub === "new" || sub === "open") {
        const r = await call(sub === "open" ? "tsm.worktree.open" : "tsm.worktree.create", { ...common, branch: o.b || o.branch || args[0], base: o.base, path: o.path, label: o.n || o.label, profile: o.P, argv: o.cmd, pane: !o["no-pane"] });
        if (o.json) return console.log(JSON.stringify(r, null, 1));
        console.log(`${r.workspace.id} ${r.pane?.id || ""} ${r.path}${r.existed ? "  (already open)" : ""}`.replace(/  +/g, " "));
        return;
      }
      if (sub === "remove" || sub === "rm") {
        const r = await call("tsm.worktree.remove", { ws: o.w || o.ws || args[0], force: !!o.force });
        console.log(`removed ${r.path} (branch ${r.branch} kept)`);
        return;
      }
      throw new Error("usage: tsm worktree [ls|create|open|remove]");
    }
    case "tab": case "tabs": {
      // tsm tab [ls] [-w ws] | new [-w ws] [-n name] [-- cmd] | rename <tab> <name> | close <tab> | move <pane> <tab|new>
      const [sub = "ls", ...args] = o._;
      if (sub === "ls" || sub === "list") {
        const r = await call("tsm.tab.list", { ws: o.w || o.ws });
        if (o.json) return console.log(JSON.stringify(r.tabs, null, 1));
        for (const t of r.tabs) console.log(`${t.id.padEnd(8)} ${t.state.padEnd(8)} ${String(t.panes.length).padStart(2)} panes  ${t.name}`);
        return;
      }
      if (sub === "renumber") { const r = await call("tsm.tab.renumber", { ws: o.w || o.ws }); return console.log(r.moved.length ? r.moved.join("\n") : "tabs already numbered 1, 2, 3…"); }
      if (sub === "new") { const r = await call("tsm.tab.new", { ws: o.w || o.ws, name: o.n || args.join(" "), profile: o.P, argv: o.cmd, cwd: o.C, pane: !o["no-pane"] }); return console.log(r.tab.id + (r.pane ? ` ${r.pane.id}` : "")); }
      if (sub === "rename") { await call("tsm.tab.rename", { tab: args[0], name: args.slice(1).join(" ") }); return; }
      if (sub === "close") { await call("tsm.tab.close", { tab: args[0], force: !!o.force, from: process.env.TSM_PANE || undefined, self: !!o.self }); return; }
      if (sub === "move") { const r = await call("tsm.tab.movePane", { pane: args[0], tab: args[1] }); return console.log(r.tab); }
      throw new Error("usage: tsm tab [ls|new|rename <tab> <name>|close <tab>|move <pane> <tab|new>]");
    }
    case "notify": {
      // tsm notify <title> [body]   desktop notification + sound (herdr notification.show)
      const [title, ...body] = o._;
      if (!title) throw new Error("usage: tsm notify <title> [body] [--no-sound]");
      await call("tsm.notify", { title, body: body.join(" "), sound: !o["no-sound"] });
      return;
    }
    case "edit": { const r = await call("tsm.editScrollback", { pane: o._[0], editor: o.editor }); return console.log(r.pane.id); }
    case "events": {
      // Stream events as JSON lines (herdr events.subscribe):
      //   tsm events                      agent status of every pane
      //   tsm events --type pane.closed,workspace.created
      //   tsm events --pane p3 --match 'PASS|FAIL'   output lines that match
      const types = (o.type || (o.match ? "pane.output_matched" : "pane.agent_status_changed")).split(",");
      const subs = types.map((t) => ({ type: t, pane_id: o.pane, ...(t === "pane.output_matched" ? { match: { type: "regex", value: o.match } } : {}) }));
      const s = await connectServer();
      s.on("connect", () => s.write(JSON.stringify({ id: 1, method: "events.subscribe", params: { subscriptions: subs, snapshot: !o["no-snapshot"] } }) + "\n"));
      let buf = "", first = true;
      s.on("data", (d) => {
        buf += d; let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (first) { first = false; const m = JSON.parse(line); if (m.error) { console.error(`tsm: ${m.error.message}`); process.exit(1); } continue; }
          console.log(line);
        }
      });
      s.on("close", () => process.exit(0));
      return new Promise(() => { });
    }
    case "sound": {
      // tsm sound                      show settings
      // tsm sound on|off               all sounds
      // tsm sound done <name|file|off> sound for a finished agent (request: needs you)
      // tsm sound volume 0.4 | test [done|request] | agent <name> on|off|default
      // tsm sound focused on|off       also chime for the pane you are looking at
      const [sub, v, w] = o._;
      const off = (x) => ["off", "none", "no", ""].includes(String(x ?? "").toLowerCase());
      const params = {};
      if (sub === "on" || sub === "off") params.enabled = sub === "on";
      else if (sub === "done" || sub === "request") { if (v == null) throw new Error(`usage: tsm sound ${sub} <name|file|off>`); params[sub] = off(v) ? "" : v; params.test = off(v) ? undefined : sub; }
      else if (sub === "volume") params.volume = Math.max(0, Math.min(1, Number(v)));
      else if (sub === "focused") params.focused = v === "on";
      else if (sub === "test") params.test = v || "done";
      else if (sub === "agent") { if (!v || !["on", "off", "default"].includes(w)) throw new Error("usage: tsm sound agent <name> on|off|default"); params.agent = v; params.agentMode = w === "default" ? undefined : w; }
      else if (sub) throw new Error("usage: tsm sound [on|off|done <s>|request <s>|volume <0-1>|focused on|off|test [done|request]|agent <name> on|off|default]");
      const r = await call("tsm.sound", params);
      if (o.json) return console.log(JSON.stringify(r, null, 1));
      console.log(`sounds   ${r.enabled ? "on" : "off"}   volume ${r.volume}`);
      console.log(`done     ${r.done || "(silent)"}      agent finished out of sight${r.focused ? " (and in view)" : ""}`);
      console.log(`request  ${r.request || "(silent)"}      agent needs you (approval / question)`);
      const ag = Object.entries(r.agents || {}).filter(([, m]) => m); if (ag.length) console.log(`agents   ${ag.map(([a, m]) => `${a}=${m}`).join(" ")}`);
      if (!sub) console.log(`available: ${r.available.join(" ")}`);
      if (r.warning) console.error(r.warning);
      return;
    }
    case "explain": {
      const r = await call("tsm.explain", { pane: o._[0], agent: o.agent });
      if (o.json) return console.log(JSON.stringify(r, null, 1));
      console.log(`${r.pane}: ${r.state}  — ${r.source}`);
      if (r.manifest) {
        console.log(`manifest ${r.agent} ${r.version || ""}  ${r.manifest}${r.error ? "  ERROR " + r.error : ""}`);
        console.log(`screen says: ${r.result?.state}${r.result?.rule ? ` (rule ${r.result.rule})` : " (no rule matched)"}`);
        for (const x of r.rules) console.log(`  ${x.matched ? "✓" : " "} ${String(x.priority).padStart(5)} ${x.state.padEnd(8)} ${x.id}  [${x.region}]`);
      }
      return;
    }
    case "keys": case "send-keys": {
      const [pane, ...keys] = o._;
      if (!pane || !keys.length) throw new Error("usage: tsm keys <pane> <key>... (enter, esc, up, ctrl+c, ...)");
      await call("tsm.keys", { pane, keys });
      return;
    }
    case "wait-output": {
      const [pane, pattern] = o._;
      if (!pane || pattern == null) throw new Error("usage: tsm wait-output <pane> <regex> [--timeout s] [--all] [-i]");
      const r = await call("tsm.waitOutput", { pane, pattern, flags: o.i ? "i" : "", all: !!o.all, timeout: o.timeout ? Number(o.timeout) * 1000 : 0 });
      if (r.matched) console.log(r.match);
      else console.error(r.timeout ? `timeout (state ${r.state})` : `pane ${r.state}`);
      process.exitCode = r.matched ? 0 : r.timeout ? 124 : 1;
      return;
    }
    case "approve": case "deny": {
      let pane = o._[0];
      if (!pane) { const { panes } = await call("tsm.list"); pane = panes.find((p) => p.state === "blocked")?.id; }
      if (!pane) throw new Error("no agent is waiting for approval");
      await call("tsm.answer", { pane, approve: cmd === "approve" });
      return console.log(`${cmd === "approve" ? "approved" : "denied"} ${pane}`);
    }
    case "start": { const r = await call("tsm.start", { pane: o._[0], force: !!o.force, takeover: !!o.takeover }, 0); return console.log(`started ${r.pane.id}`); }
    case "takeover": {
      // Move sessions from herdr: one pane, or every parked pane (--all / -w space).
      if (o._[0] && !o.all) { const r = await call("tsm.start", { pane: o._[0], takeover: true }, 0); return console.log(`moved ${r.pane.id} from herdr`); }
      const r = await call("tsm.takeoverAll", { ws: o.w || o.ws, dryRun: !!o["dry-run"] }, 0);
      for (const m of r.moved) console.log(`${o["dry-run"] ? "would move" : "moved"} ${m.pane}${m.herdr ? ` (closed herdr ${m.herdr})` : ""}`);
      for (const s of r.skipped) console.log(`skip  ${s.pane}: ${s.status} in herdr ${s.herdr}`);
      for (const f of r.failed) console.log(`FAIL  ${f.pane}: ${f.error}`);
      console.error(`${r.moved.length} ${o["dry-run"] ? "to move" : "moved"}, ${r.skipped.length} busy (skipped), ${r.failed.length} failed`);
      return;
    }
    case "engine": {
      const { engines, engineDir } = await import("./vt.mjs");
      const { installEngine, removeEngine, KNOWN_ENGINES } = await import("./engines.mjs");
      const sub = o._[0] || "ls";
      if (sub === "ls") {
        const { loadConfig } = await import("./common.mjs");
        const want = loadConfig().engine || "xterm";
        const running = (await alive()) ? (await call("tsm.ping")).engine : null;
        for (const n of engines()) console.log(`${n === want ? "*" : " "} ${n}${n === "xterm" ? "  (built in)" : ""}${running?.running === n ? "  running" : ""}`);
        for (const [n, k] of Object.entries(KNOWN_ENGINES)) if (!engines().includes(n)) console.log(`  ${n}  (not installed: tsm engine install ${n}; ${k.what})`);
        if (running?.error) console.log(/^not installed/.test(running.error) && engines().includes(running.wanted)
          ? `! "${running.wanted}" was installed after the server started: tsm restart to use it`
          : `! "${running.wanted}" not used: ${running.error}`);
        console.log(`add-ons live in ${engineDir()}`);
        return;
      }
      if (sub === "install") { const r = await installEngine(o._[1], { log: (m) => console.log(m) }); return console.log(`installed ${r.name} ${r.version} in ${r.dir}\nuse it:  "engine": "${r.name}"  in config, then  tsm restart`); }
      if (sub === "rm" || sub === "remove") return console.log(removeEngine(o._[1]));
      throw new Error("usage: tsm engine ls | install <name> | rm <name>");
    }
    case "pair": {
      // Phone app pairing through the relay: a QR code with the relay, this host and a fresh key.
      const sub = o._[0];
      if (sub === "ls" || sub === "list" || sub === "status") {
        const r = await call("tsm.remote.status");
        if (o.json) return console.log(JSON.stringify(r, null, 2));
        console.log(`relay  ${r.relay || "(none: set \"relay\" in config.json)"}  ${r.connected ? "connected" : "not connected"}`);
        if (!r.phones.length) return console.log("no phones paired (tsm pair)");
        for (const p of r.phones) console.log(`  ${p.id}  ${p.name.padEnd(16)} ${p.online ? "online " : "offline"}  paired ${p.added.slice(0, 10)}${p.seen ? `  last seen ${new Date(p.seen).toISOString().slice(0, 16).replace("T", " ")}` : ""}`);
        return;
      }
      if (sub === "rm" || sub === "remove" || sub === "unpair") {
        if (!o._[1]) throw new Error("usage: tsm pair rm <phone-id>  (ids: tsm pair ls)");
        await call("tsm.remote.unpair", { phone: o._[1] });
        return console.log(`unpaired ${o._[1]}`);
      }
      const r = await call("tsm.remote.pair", { name: o.name || sub || "phone" }, 20000);
      if (o.json) return console.log(JSON.stringify(r));
      const { createRequire } = await import("node:module");
      const qr = createRequire(import.meta.url)("qrcode-terminal");
      console.log("Scan with the ta app (Add machine → Scan):\n");
      qr.generate(r.uri, { small: true }, (s) => console.log(s));
      console.log(`phone id ${r.phoneId}  (tsm pair rm ${r.phoneId} to revoke)`);
      console.log("The code contains this phone's key: do not share a screenshot of it.");
      return;
    }
    case "redraw": {
      // Programs repaint their whole screen (stale or half-drawn after a bad restart).
      const r = await call("tsm.redraw", o.all ? { all: true } : { pane: o._[0] || process.env.TSM_PANE });
      return console.log(`redrawn: ${r.redrawn.join(" ") || "none"}`);
    }
    case "edges": {
      // herdr pane edges: which sides of the pane touch another pane.
      const r = await call("tsm.edges", { pane: o._[0] || process.env.TSM_PANE });
      if (o.json) return console.log(JSON.stringify(r, null, 1));
      return console.log(`${r.pane}: ${["left", "right", "up", "down"].filter((d) => r[d]).join(" ") || "no neighbours"}`);
    }
    case "process-info": case "ps": {
      // herdr pane process-info: shell pid, tty, foreground processes.
      const r = await call("tsm.processInfo", { pane: o._[0] || process.env.TSM_PANE });
      if (o.json) return console.log(JSON.stringify(r, null, 1));
      console.log(`${r.pane_id}: shell ${r.shell_pid ?? "-"}  tty ${r.tty ?? "-"}  foreground group ${r.foreground_process_group_id ?? "-"}`);
      for (const q of r.foreground_processes) console.log(`  ${String(q.pid).padStart(6)} ${q.name.padEnd(14)} ${q.cwd || ""}  ${q.cmdline.slice(0, 80)}`);
      return;
    }
    case "kill": await call("tsm.kill", { pane: o._[0], from: process.env.TSM_PANE || undefined, self: !!o.self }); return;
    case "rename": await call("tsm.rename", { pane: o._[0], name: o._.slice(1).join(" ") }); return;
    case "file": {
      // tsm file read <pane> <path>      -> stdout
      // tsm file write <pane> <path>     <- stdin
      const [op, pane, path] = o._;
      if (!pane || !path || (op !== "read" && op !== "write")) throw new Error("usage: tsm file read <pane> <path> | tsm file write <pane> <path>");
      if (op === "read") {
        const r = await call("tsm.file", { op, pane, path });
        process.stdout.write(Buffer.from(r.data, "base64"));
        return;
      }
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      const data = Buffer.concat(chunks).toString("base64");
      const r = await call("tsm.file", { op, pane, path, data });
      console.error(`wrote ${r.bytes} bytes to ${path} on ${pane}`);
      return;
    }
    case "fwd": {
      // tsm fwd <pane> <local-port> <host:port> | tsm fwd ls | tsm fwd stop <pane>:<port>
      const sub = o._[0];
      if (sub === "ls" || sub === "list") { const r = await call("tsm.fwd", { op: "list" }); for (const f of r.forwards) console.log(`${f.pane}  ${f.listen} -> ${f.host}:${f.port}`); if (!r.forwards.length) console.log("no forwards"); return; }
      if (sub === "stop") { const r = await call("tsm.fwd", { op: "stop", id: o._[1] }); console.log(r.stopped ? `stopped ${o._[1]}` : `no forward ${o._[1]}`); return; }
      const [pane, listen, target] = o._;
      const [host, port] = String(target || "").split(":");
      if (!pane || !listen || !port) throw new Error("usage: tsm fwd <pane> <local-port> <host>:<port> | ls | stop <pane>:<port>");
      const r = await call("tsm.fwd", { pane, listen: Number(listen), host, port: Number(port) });
      console.log(`${r.listen} -> ${pane} ${r.host}:${r.port}${r.pid ? ` (pid ${r.pid})` : ""}`);
      return;
    }
    case "open-url": {
      // Open a URL on the machine this window runs on (Rex's `open`). From a pane on
      // another machine this still opens locally, which is the point.
      const url = o._.join(" ");
      if (!/^https?:\/\//.test(url)) throw new Error("usage: tsm open-url <http(s) url>");
      const { spawn } = await import("node:child_process");
      const cmd = IS_WIN ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
      const c = spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore" }); c.on("error", () => {}); c.unref();
      console.log(url);
      return;
    }
    case "label": {
      // tsm label <pane> k=v k2=v2     (k= removes a label)
      const [pane, ...rest] = o._;
      if (!pane || !rest.length) throw new Error("usage: tsm label <pane> name=value ... (name= removes it)");
      const set = {};
      for (const kv of rest) { const i = kv.indexOf("="); if (i <= 0) throw new Error(`not name=value: ${kv}`); set[kv.slice(0, i)] = kv.slice(i + 1); }
      const r = await call("tsm.label", { pane, set });
      console.log(Object.entries(r.labels).map(([k, v]) => `${k}=${v}`).join(" ") || "(none)");
      return;
    }
    case "reload": {
      const { checkConfig } = await import("./doctor.mjs");
      const probs = checkConfig();
      for (const p of probs) console.error(`tsm: config ${p.level}: ${p.path}: ${p.msg}`);
      await call("tsm.reload");
      if (probs.length) console.error("tsm: reloaded; `tsm doctor` for details");
      return;
    }
    default: throw new Error(`unknown command ${cmd} (tsm help)`);
  }
}

main().catch((e) => {
  // Expected errors (bad pane, usage): one line. Bugs (TypeError …): the stack.
  logTo(CLI_LOG, `${process.argv.slice(2).join(" ")}: ${e instanceof TypeError || e instanceof ReferenceError || e instanceof SyntaxError ? e.stack : e.message}`);
  console.error(`tsm: ${e.message}`); process.exit(1);
});
