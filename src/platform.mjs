// Platform differences in one place (Windows beta: ConPTY panes, named pipes).
// macOS / Linux behaviour is unchanged: every helper returns what tsm did
// before on those systems.
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createHash } from "node:crypto";

export const IS_WIN = process.platform === "win32";
/**
 * V8 flags for the long-running server. A 1 MB young generation (default 16
 * MB × 2) keeps the server's footprint ~30 MB smaller with no measurable CPU
 * cost (1M lines of output: 3.2 s vs 3.4 s server CPU). TSM_NODE_FLAGS overrides.
 */
export const SERVER_NODE_FLAGS = (process.env.TSM_NODE_FLAGS ?? "--max-semi-space-size=1").split(/\s+/).filter(Boolean);
export const HOME = process.env.HOME || process.env.USERPROFILE || homedir();

/** File path of a URL relative to a module (URL.pathname is "/C:/…" on Windows). */
export const modPath = (rel, base) => fileURLToPath(new URL(rel, base));

/**
 * The socket the server listens on. Unix: a socket file in the tsm dir.
 * Windows: a named pipe, one per tsm dir (named sessions get their own).
 */
export function socketPath(dir) {
  if (!IS_WIN) return join(dir, "tsm.sock");
  return `\\\\.\\pipe\\tsm-${createHash("sha1").update(dir.toLowerCase()).digest("hex").slice(0, 12)}`;
}
/** A named pipe is not a file: nothing to unlink, and existsSync is meaningless. */
export const isPipe = (p) => typeof p === "string" && p.startsWith("\\\\.\\pipe\\");

/** The user's interactive shell (profile "shell", and what an agent leaves behind). */
export function userShell() {
  if (IS_WIN) return process.env.TSM_SHELL ? [process.env.TSM_SHELL] : ["powershell.exe", "-NoLogo"];
  return [process.env.SHELL || "/bin/zsh", "-l"];
}
/** argv to run a shell command line (hooks, the scrollback editor). */
export function shellCommand(cmd) {
  return IS_WIN ? [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", cmd] : ["/bin/sh", "-c", cmd];
}

/** Split PATH the platform's way. */
export const pathDirs = (p = process.env.PATH || process.env.Path || "") => p.split(delimiter).filter(Boolean);
/** Names a command can have on disk (Windows: .cmd / .exe / .ps1 shims). */
export const exeNames = (cmd) => (IS_WIN ? [cmd, `${cmd}.cmd`, `${cmd}.exe`, `${cmd}.ps1`, `${cmd}.bat`] : [cmd]);

/** Play a sound file, fire and forget. Returns [cmd, args] or null. */
export function soundCommand(file, volume) {
  if (process.env.TSM_SOUND_PLAYER) return [process.env.TSM_SOUND_PLAYER, ["-v", String(volume), file]];
  if (IS_WIN) {
    // SoundPlayer handles .wav; other formats are skipped quietly.
    if (!/\.wav$/i.test(file)) return null;
    return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(New-Object Media.SoundPlayer '${file.replace(/'/g, "''")}').PlaySync()`]];
  }
  if (process.platform === "darwin") return ["afplay", ["-v", String(volume), file]];
  return ["paplay", [file]];
}
/** Desktop notification. Returns [cmd, args] or null. */
export function notifyCommand(title, body) {
  if (IS_WIN) {
    // A balloon tip from the tray: works without extra modules on Windows 10/11.
    const esc = (s) => String(s).replace(/'/g, "''").slice(0, 250);
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(5000, '${esc(title)}', '${esc(body)}', 'Info'); Start-Sleep -Seconds 6; $n.Dispose()`;
    return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps]];
  }
  if (process.platform === "darwin") {
    const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return ["osascript", ["-e", `display notification "${esc(body)}" with title "${esc(title)}"`]];
  }
  return ["notify-send", [title, body]];
}
/** Copy to the clipboard: [cmd, args] fed on stdin. */
export function clipboardCommand() {
  if (IS_WIN) return ["clip.exe", []];
  if (process.platform === "darwin") return ["pbcopy", []];
  return ["xclip", ["-selection", "clipboard"]];
}
/** Open a URL in the default browser: [cmd, args]. */
export function openCommand(url) {
  if (IS_WIN) return ["cmd.exe", ["/d", "/c", "start", "", url]];
  if (process.platform === "darwin") return ["open", [url]];
  return ["xdg-open", [url]];
}
/** Default "done" / "request" sounds. */
export function defaultSoundDirs() {
  if (IS_WIN) return [join(process.env.SystemRoot || "C:\\Windows", "Media")];
  return ["/System/Library/Sounds", join(HOME, "Library", "Sounds")];
}

/**
 * argv that ConPTY can start. Windows: "ta" is an npm shim
 * (tim-agent.cmd / .ps1), which CreateProcess cannot run by name. A node
 * package shim becomes `node <its script>` (the agent sees a plain node
 * process, and tsm still knows which agent it is); other .cmd / .bat files go
 * through cmd.exe. Unix: unchanged.
 */
export function spawnArgv(argv, env = process.env, existsSync, readFileSync) {
  if (!IS_WIN || !argv?.length) return argv;
  const [cmd, ...rest] = argv;
  if (/[\\/]/.test(cmd) && /\.(exe|com)$/i.test(cmd)) return argv;
  const dirs = pathDirs(env.PATH || env.Path || "");
  const hasExt = /\.[a-z0-9]+$/i.test(cmd);
  for (const d of /[\\/]/.test(cmd) ? [""] : dirs) {
    for (const n of hasExt ? [cmd] : [`${cmd}.exe`, `${cmd}.com`, `${cmd}.cmd`, `${cmd}.bat`]) {
      const f = d ? join(d, n) : n;
      if (!existsSync(f)) continue;
      if (/\.(exe|com)$/i.test(f)) return [f, ...rest];
      // npm shim: …\node_modules\<pkg>\<bin script> referenced from the .cmd file.
      try {
        const m = readFileSync(f, "utf8").match(/"%dp0%\\([^"]+\.(?:js|mjs|cjs))"/i);
        if (m) { const js = join(d, m[1]); if (existsSync(js)) return [process.execPath, js, ...rest]; }
      } catch { }
      return [env.ComSpec || "cmd.exe", "/d", "/s", "/c", f, ...rest];
    }
  }
  return argv;
}

/**
 * Windows: start a node script outside the caller's job object (WMI
 * Win32_Process.Create), so it outlives an ssh session; env goes through a
 * file the launcher reads. Returns the new pid or throws.
 */
export function startDetachedWin({ node, launcher, env, cwd, envFile, spawnSync, writeFileSync }) {
  writeFileSync(envFile, JSON.stringify(env));
  return startHiddenWin([node, ...SERVER_NODE_FLAGS, launcher, envFile], { cwd, spawnSync });
}

/**
 * Start a program on Windows outside the caller's job object (it outlives an
 * ssh session), with its console hidden, at the user's NORMAL integrity level.
 *
 * - Not elevated: WMI Win32_Process.Create (runs at the caller's level).
 * - Elevated (an admin's OpenSSH session runs at High integrity): WMI would
 *   start it elevated too, and the named pipe it creates gets a default DACL
 *   a normal desktop process can't open (EPERM: "server did not start" on
 *   Windows, 2026-12-22). A one-off Scheduled Task for this user with RunLevel
 *   Limited starts it at Medium instead, so the desktop and ssh both reach it.
 *   Needs the user logged on (Interactive); falls back to WMI if that fails.
 *
 * argv: program + arguments. Returns the pid when known (0 for the task path).
 */
/** What a powershell spawnSync did, for an error message: never just "(null):". */
export function psOutcome(r) {
  const out = (s) => String(s || "").trim().replace(/\s+/g, " ").slice(0, 200);
  if (r.error) return r.error.code === "ETIMEDOUT" ? "timed out after 30 s (powershell did not finish)" : `could not run powershell: ${r.error.message}`;
  if (r.status == null) return `powershell killed by ${r.signal || "a signal"}`;
  // exit 10+n: Win32_Process.Create returned n (2 access denied, 3 insufficient privilege, 8 unknown, 9 path not found, 21 invalid parameter).
  const wmi = r.status >= 10 ? { 2: "access denied", 3: "insufficient privilege", 8: "unknown failure", 9: "path not found", 21: "invalid parameter" }[r.status - 10] : "";
  return `exit ${r.status}${wmi ? ` (Win32_Process.Create: ${wmi})` : ""}${out(r.stderr) ? `, stderr: ${out(r.stderr)}` : ""}${out(r.stdout) ? `, stdout: ${out(r.stdout)}` : ""}`;
}
export function startHiddenWin(argv, { cwd, spawnSync }) {
  let taskInfo = "";
  const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
  const ps1 = (s) => String(s).replace(/'/g, "''");
  const cmdline = argv.map(q).join(" ");
  const wmi = `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${ps1(cmdline)}'; CurrentDirectory = '${ps1(cwd)}'; ProcessStartupInformation = $si }; if ($r.ReturnValue -ne 0) { exit 10 + $r.ReturnValue }; $r.ProcessId`;
  // Elevated? Start de-elevated through a Limited task (hidden: run node's
  // console hidden via the task's own settings), then remove the task.
  const name = `tsm-start-${process.pid}-${Date.now()}`;
  const [exe, ...rest] = argv;
  const task = `$el = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -and ((whoami /groups) -match 'S-1-16-12288'); if (-not $el) { exit 3 }; `
    + `$a = New-ScheduledTaskAction -Execute '${ps1(exe)}' -Argument '${ps1(rest.map(q).join(" "))}' -WorkingDirectory '${ps1(cwd)}'; `
    + `$p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited; `
    + `$s = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero); `
    + `Register-ScheduledTask -TaskName '${name}' -Action $a -Principal $p -Settings $s -Force | Out-Null; Start-ScheduledTask -TaskName '${name}'; Start-Sleep -Milliseconds 800; Unregister-ScheduledTask -TaskName '${name}' -Confirm:$false; 'task'`;
  if (process.env.TSM_WIN_START !== "wmi") {
    const t = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", task], { encoding: "utf8", windowsHide: true, timeout: 30000 });
    if (t.status === 0 && /task/.test(String(t.stdout))) return 0;
    taskInfo = t.status === 3 ? "" : ` (task path before it: ${psOutcome(t)})`;
    // 3 = not elevated: the WMI path below is right. Anything else: the task
    // failed (no interactive logon, policy); WMI still starts tsm, elevated.
  }
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", wmi], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  if (r.status !== 0) throw new Error(`could not start the tsm server hidden: WMI process create ${psOutcome(r)}${taskInfo}. Try: tsm server (runs it in this window)`);
  return Number(String(r.stdout).trim().split(/\s+/).pop());
}

/**
 * Is a tsm server listening on `sock`? One connect attempt, classified:
 *   "up"      it accepted the connection
 *   "down"    nothing there (ENOENT, ECONNREFUSED, a stale socket file)
 *   "denied"  something is there but this process may not open it (EPERM /
 *             EACCES). On Windows: a pipe created by an elevated process (an
 *             admin's OpenSSH session runs at High integrity) gets a default
 *             DACL that a normal (Medium) desktop process cannot open.
 * A denied server is running: never start a second one (it would die with
 * EADDRINUSE and the user would see "server did not start").
 */
export function probeServer(sock, { net, timeout = 1000 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const end = (v) => { if (done) return; done = true; try { s.destroy(); } catch { } resolve(v); };
    const s = net.createConnection(sock);
    s.once("connect", () => end({ state: "up" }));
    s.once("error", (e) => end({ state: e.code === "EPERM" || e.code === "EACCES" ? "denied" : "down", code: e.code }));
    setTimeout(() => end({ state: "down", code: "ETIMEDOUT" }), timeout).unref?.();
  });
}

/** What to tell the user when the server's pipe/socket is there but closed to us. */
export function deniedMessage(sock, code = "EPERM") {
  if (IS_WIN) {
    return `the tsm server is running, but this shell can't open its pipe (${code}: ${sock}). It was probably started from an elevated shell or over SSH (an admin's SSH session runs elevated). Stop it from an elevated shell or SSH with \`tsm stop --force\`, then start tsm again from here. Since 0.5.3 a server started over SSH opens its pipe to your user at any level, so this only happens with an older one.`;
  }
  return `the tsm server is running, but this user can't open its socket (${code}: ${sock}). Was it started by another user or with sudo? Stop it as that user (\`tsm stop --force\`) and start tsm again.`;
}

/**
 * The CLI's "make sure a server runs" decision: up = use it, down = start one,
 * denied = refuse with deniedMessage (never a second server). `start` is
 * called only for "down".
 */
export async function ensureServerWith(sock, { net, start, timeout }) {
  const pr = await probeServer(sock, { net, timeout });
  if (pr.state === "denied") throw new Error(deniedMessage(sock, pr.code));
  if (pr.state === "up") return "up";
  await start();
  return "started";
}


/**
 * A live handoff is in progress: the old server has closed its socket and the
 * new one (started with --adopt <dir>/handoff/meta.json) is taking the panes
 * over. Until it listens, the socket is free - and a plain server started in
 * that gap (any `tsm` command, a hook, the bot's daemon) took the socket,
 * spawned a fresh agent for every pane, and the handoff server exited "already
 * running" (2026-12-24 10:24: all 32 agents silently restarted).
 * meta.json lives until the new server has adopted the panes; a stale one
 * (crashed handoff) is ignored after `maxAgeMs`, or at once when both servers named in
 * handoff/owner (old pid, then new pid) are gone. No fresh owner file (a handoff by a
 * server before 0.6.0): only the age counts.
 */
export function handoffPending(dir, { existsSync, statSync, maxAgeMs = 30_000 }) {
  const f = join(dir, "handoff", "meta.json");
  const fresh = (x) => { try { return existsSync(x) && Date.now() - statSync(x).mtimeMs < maxAgeMs; } catch { return false; } };
  if (!fresh(f)) return false;
  const o = join(dir, "handoff", "owner");
  if (!fresh(o)) return true;
  let pids = [];
  try { pids = readFileSync(o, "utf8").split(/\s+/).map(Number).filter((n) => n > 0); } catch { }
  if (!pids.length) return true;
  return pids.some((p) => { try { process.kill(p, 0); return true; } catch (e) { return e.code === "EPERM"; } });
}

/**
 * macOS: how to start the server in the user's login session from outside it (see
 * startInLoginSession in cli.mjs). Pure, for tests: null when it is not needed (already
 * in the login session "Aqua", or the session is unknown) or not possible (no GUI
 * session: nobody is logged in at the screen, a server box).
 */
export function loginSessionPlan({ session, gui, uid, node, flags = [], server, log, home, env = {} }) {
  if (!session || session === "Aqua" || !gui) return null;
  const x = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // The environment the server would have had: what tsm and its panes read (PATH, TSM_*,
  // HOME, LANG, TERM-ish), never SSH_* (that session ends when ssh does).
  const keep = Object.entries(env).filter(([k]) => !/^SSH_|^LAUNCH_|^__CF|^XPC_|^TMPDIR$|^_$|^OLDPWD$|^PWD$|^SHLVL$/.test(k));
  const label = "dev.tsm.server-start";
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- tsm: one-shot job that starts the tsm server in the login session. The shell backgrounds
     the server and exits at once, so the job is over and a later bootout can't touch the server. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${["/bin/sh", "-c", '"$@" </dev/null &', "tsm-server", node, ...flags, server].map((a) => `<string>${x(a)}</string>`).join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>WorkingDirectory</key><string>${x(home)}</string>
  <key>StandardOutPath</key><string>${x(log)}</string>
  <key>StandardErrorPath</key><string>${x(log)}</string>
  <key>EnvironmentVariables</key><dict>${keep.map(([k, v]) => `<key>${x(k)}</key><string>${x(v)}</string>`).join("")}</dict>
</dict>
</plist>
`;
  return { domain: `gui/${uid}`, label, plist };
}
