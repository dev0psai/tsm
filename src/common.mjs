// Shared bits: paths, config, key specs, JSON-lines framing.
import { mkdirSync, readFileSync, existsSync, writeFileSync, appendFileSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";
import { release as osRelease } from "node:os";
import { writeFileAtomic } from "./atomic.mjs";
export { writeFileAtomic };
import { HOME as PHOME, socketPath, userShell, IS_WIN } from "./platform.mjs";

export const HOME = PHOME;
export const DIR = process.env.TSM_DIR || join(HOME, ".tsm");
// Unix: ~/.tsm/tsm.sock. Windows: a named pipe derived from the tsm dir.
export const SOCK = process.env.TSM_SOCKET || socketPath(DIR);
export const STATE_FILE = join(DIR, "state.json");
export const INDEX_FILE = join(DIR, "index.json");
export const LOG_FILE = join(DIR, "server.log");
export const CONFIG_FILE = process.env.TSM_CONFIG || join(HOME, ".config", "tsm", "config.json");
export const SESSIONS_DIR = process.env.TSM_SESSIONS || join(HOME, ".pi", "agent", "sessions");

mkdirSync(DIR, { recursive: true, mode: 0o700 });

export const DEFAULT_CONFIG = {
  // Prefix key, then a single key from `bindings`.
  // One key or a list. Ctrl+\ is unused by ta, pi, pi-tui and herdr (Ctrl+B).
  // Windows: also Ctrl+Q. 1Password's global autofill shortcut is Ctrl+\ there
  // (it never reaches tsm on a Windows host), and Ctrl+Q is unused by ta / pi and
  // has no flow-control meaning in a Windows console. Elsewhere Ctrl+Q can be
  // XON (flow control), so it is Windows only. The active prefix shows in the
  // status bar.
  prefix: IS_WIN ? ["ctrl+\\", "ctrl+q"] : "ctrl+\\",
  // Keys after the prefix.
  bindings: {
    c: "new", n: "next", p: "prev", j: "next", k: "prev", a: "attention",
    r: "sessions", s: "sessions", R: "rename", x: "kill", d: "detach", "?": "help",
    "[": "copy", t: "theme", y: "approve", N: "deny", C: "newProfile", K: "moveUp", J: "moveDown",
    w: "newWs", W: "renameWs", ")": "nextWs", "(": "prevWs", S: "sound",
    // Splits: | side by side, - stacked (also % and " like tmux), arrows move focus,
    // H/L narrower/wider, U/D (Shift+u/d) shorter/taller, o = take the pane out of the split.
    "|": "splitH", "%": "splitH", "-": "splitV", '"': "splitV", "\\": "splitH",
    left: "focusLeft", right: "focusRight", up: "focusUp", down: "focusDown",
    h: "focusLeft", l: "focusRight",
    H: "shrinkH", L: "growH", U: "shrinkV", D: "growV", o: "unsplit",
    ";": "lastPane", "{": "swapLeft", "}": "swapRight", e: "editScrollback",
    T: "newTab", ">": "nextTab", "<": "prevTab", "#": "renameTab", g: "find", ",": "settings",
    // Scratch terminal: a floating shell over the current view, closed with the same key.
    f: "scratch",
  },
  // Direct keys, no prefix. Values: action, or "select:N".
  keys: {
    "alt+1": "select:1", "alt+2": "select:2", "alt+3": "select:3", "alt+4": "select:4",
    "alt+5": "select:5", "alt+6": "select:6", "alt+7": "select:7", "alt+8": "select:8",
    "alt+9": "select:9", "alt+`": "attention", "alt+down": "nextWs", "alt+up": "prevWs",
  },
  // sort: "state" = spaces in sections working / done / older, newest state change first
  // (the phone app's order); "manual" = your order (drag, tsm ws move).
  sidebar: { width: 30, position: "left", agents: "all", sort: "state" },
  // Borders and gaps between panes (cells). border: "line" (│ ─), "double"
  // (║ ═), "heavy" (┃ ━), "space" (a blank gap, no line), "none" (panes touch).
  // gap: extra blank cells around each line. 0 = just the line.
  border: "line", gap: 0,
  // The scratch terminal (prefix f) starts this profile; default: the user's shell.
  scratchProfile: "",
  // Pictures panes send (Kitty graphics). "inline" (default): drawn in the pane, moving with
  // their text, on terminals that can (Ghostty / Kitty: Kitty graphics; Windows Terminal: Sixel);
  // elsewhere nothing is drawn. "marker": not drawn. Either way prefix i opens the last one in
  // the system viewer. "off": ignored. ("open" is the old name of "marker".)
  images: "inline",
  // Below this many columns the window collapses to one pane with a one-row
  // switcher on top (phone / `tsm --machine` from a narrow terminal). 0 = off.
  mobileBelow: 60,
  // Clickable sidebar/buttons, wheel scrollback. false = pass the mouse
  // straight to the pane (terminal-native text selection everywhere).
  // With it on, hold Shift (iTerm/Ghostty/kitty: Option in some) to select text.
  mouse: true,
  // Agent profiles: what `new` / `tsm new -P name` launches.
  defaultProfile: "tim",
  // Attaching to an empty server starts a defaultProfile pane in the current dir.
  autoStart: true,
  profiles: {
    tim: { argv: ["ta"], env: {} },
    pi: { argv: ["pi"], env: {} },
    shell: { argv: userShell(), env: {} },
  },
  // Shell commands on state changes; env: TSM_PANE TSM_NAME TSM_STATE TSM_MSG TSM_CWD.
  hooks: { blocked: "", done: "", exit: "" },
  // Sounds, like herdr's [ui.sound]: "done" plays when an agent finishes a turn
  // in a pane you are not looking at; "request" when an agent needs you
  // (approval, question), even in the focused pane.
  // A value is a macOS system sound name (Glass, Ping, Hero, Funk, Submarine, …),
  // a path to an .aiff/.mp3/.wav file, or "" to stay silent for that event.
  // agents: per-agent "on" | "off" (by agent name, e.g. "claude": "off").
  // Desktop notifications (macOS notification centre) for panes out of view; off by default.
  // notify: { done: true, blocked: true }
  notify: false,
  // Lines per mouse-wheel notch (herdr ui.mouse_scroll_lines).
  mouseScrollLines: 3,
  sound: { enabled: true, done: "Glass", request: "Funk", volume: 0.6, agents: {} },
  // Restart panes that reported a resume command when the server restarts.
  // Keys that answer a blocked agent's permission dialog (tsm approve / deny,
  // prefix y / prefix N). Per agent name as reported by the harness.
  answers: {
    // pi-tui dialog: "No, block it" is selected first. Enter on it denies;
    // Down + Enter approves. (A bare ESC is ambiguous under kitty keys.)
    default: { approve: ["\x1b[B", "\r"], deny: ["\r"] },
  },
  restore: true,
  scrollback: 5000,
  fps: 60,
  // Frame rate while panes stream output and you are not typing (0 = always `fps`).
  streamFps: 30,
  // "ta" (default): colours follow ta's theme live (its /settings →
  // theme, TA_THEME, pi's theme when that is "pi"); picking a theme
  // in tsm (menu → theme) writes ta's setting, so both stay in step.
  // "own": use only the colours in `theme` below.
  colors: "ta",
  // Overrides on top (with colors "ta") or the whole palette (with "own").
  theme: {
    accent: "#7aa2f7", dim: "#565f89", border: "#3b4261", text: "#c0caf5",
    working: "#e0af68", blocked: "#f7768e", done: "#9ece6a", idle: "#565f89", exited: "#db4b4b",
    selBg: "#292e42", barBg: "#1f2335",
  },
};

function merge(a, b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return b === undefined ? a : b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = a && typeof a[k] === "object" && !Array.isArray(a[k]) ? merge(a[k], v) : v;
  return out;
}

export function loadConfig() {
  if (!existsSync(CONFIG_FILE)) return DEFAULT_CONFIG;
  try {
    // A leading byte-order mark is skipped: Windows editors and PowerShell's Set-Content -Encoding UTF8
    // write one, and JSON.parse failed on it ("Unexpected token '?'"): tsm ran on defaults (a Windows machine, 2026-12-31).
    return merge(DEFAULT_CONFIG, JSON.parse(readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "")));
  } catch (e) {
    process.stderr.write(`tsm: bad config ${CONFIG_FILE}: ${e.message}\n`);
    return DEFAULT_CONFIG;
  }
}

/** "ctrl+]" / "alt+1" / "ctrl+a" / "f1"-less legacy encoding -> byte string. */
export function keySeq(spec) {
  const parts = spec.toLowerCase().split("+");
  let key = parts.pop();
  if (key === "" ) key = "+";
  const mods = new Set(parts);
  const named = { enter: "\r", tab: "\t", space: " ", esc: "\x1b", backspace: "\x7f" };
  let s = named[key] ?? (spec.endsWith("+") ? "+" : spec.split("+").pop());
  if (mods.has("ctrl")) {
    if (s.length === 1) {
      const c = s.toUpperCase().charCodeAt(0);
      if (c >= 0x40 && c <= 0x5f) s = String.fromCharCode(c & 0x1f);
      else if (s === " ") s = "\x00";
    }
  }
  if (mods.has("alt")) s = "\x1b" + s;
  return s;
}

/**
 * Key names for `tsm keys` / herdr-style send-keys -> bytes for the pty.
 * "enter", "esc", "up", "ctrl+c", "alt+x", "f5"... Unknown names are typed literally.
 */
const KEY_NAMES = {
  enter: "\r", return: "\r", tab: "\t", "shift+tab": "\x1b[Z", "s-tab": "\x1b[Z", space: " ",
  esc: "\x1b", escape: "\x1b", backspace: "\x7f", bs: "\x7f", delete: "\x1b[3~", del: "\x1b[3~",
  up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D",
  home: "\x1b[H", end: "\x1b[F", pgup: "\x1b[5~", pageup: "\x1b[5~", pgdn: "\x1b[6~", pagedown: "\x1b[6~",
  insert: "\x1b[2~",
  f1: "\x1bOP", f2: "\x1bOQ", f3: "\x1bOR", f4: "\x1bOS", f5: "\x1b[15~", f6: "\x1b[17~",
  f7: "\x1b[18~", f8: "\x1b[19~", f9: "\x1b[20~", f10: "\x1b[21~", f11: "\x1b[23~", f12: "\x1b[24~",
};
export function keyBytes(name) {
  const k = String(name).toLowerCase();
  if (KEY_NAMES[k] !== undefined) return KEY_NAMES[k];
  const m = /^(ctrl|c|alt|m|meta)[+-](.+)$/.exec(k);
  if (m) {
    const inner = keyBytes(m[2]);
    if (m[1] === "ctrl" || m[1] === "c") return m[2].length === 1 ? keySeq(`ctrl+${m[2]}`) : inner;
    return "\x1b" + inner;
  }
  return String(name);
}

export function hex(color) {
  const m = /^#?([0-9a-f]{6})$/i.exec(color || "");
  if (!m) return [200, 200, 200];
  const n = parseInt(m[1], 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}
// Colour depth of the terminal tsm is drawn in (terminal-agnostic: 24-bit
// where supported, else the nearest of the 256 / 16 colours). Set by the
// client at attach: config.colorDepth ("auto" | "truecolor" | "256" | "16"), auto = detected
// from COLORTERM / TERM / TERM_PROGRAM.
let DEPTH = "truecolor";
export function setColorDepth(d) { DEPTH = d === "256" || d === "16" ? d : "truecolor"; }
export const colorDepth = () => DEPTH;
export function detectColorDepth(env = process.env, macosMajor = macMajor()) {
  const tp = env.TERM_PROGRAM || "";
  // Apple's Terminal before macOS 26 has no 24-bit colour and reads 38;2;r;g;b
  // as separate codes (red/green garbage). COLORTERM is no proof: a shell
  // profile that exports it reaches every terminal app. So check this first.
  if (tp === "Apple_Terminal") return macosMajor >= 26 ? "truecolor" : "256";
  const ct = (env.COLORTERM || "").toLowerCase();
  if (ct === "truecolor" || ct === "24bit") return "truecolor";
  // Known 24-bit terminals that don't always set COLORTERM (over ssh, sudo, tmux).
  if (/^(iTerm\.app|WezTerm|ghostty|vscode|Hyper|Tabby|rio|kitty|WarpTerminal|tsm)$/i.test(tp) || env.WT_SESSION || env.KITTY_WINDOW_ID || env.GHOSTTY_RESOURCES_DIR) return "truecolor";
  const term = env.TERM || "";
  if (/direct|truecolor|24bit/.test(term)) return "truecolor";
  if (/256/.test(term)) return "256";
  if (/^(linux|vt100|vt220|xterm|screen|ansi|cons25)$/.test(term)) return "16";
  return "256";
}
/** macOS major version (0 elsewhere). Darwin 25 = macOS 26 (Tahoe). */
function macMajor() {
  if (process.platform !== "darwin") return 0;
  const d = Number(String(osRelease()).split(".")[0]) || 0;
  return d >= 25 ? d + 1 : d >= 20 ? d - 9 : 10;
}
const CUBE = [0, 95, 135, 175, 215, 255];
function to256(r, g, b) {
  const q = (v) => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40));
  const ci = 16 + 36 * q(r) + 6 * q(g) + q(b);
  const cr = CUBE[q(r)], cg = CUBE[q(g)], cb = CUBE[q(b)];
  const grey = Math.round((r + g + b) / 3), gi = grey > 238 ? 23 : Math.max(0, Math.round((grey - 8) / 10));
  const gv = 8 + gi * 10;
  const d = (a1, a2, a3) => (r - a1) ** 2 + (g - a2) ** 2 + (b - a3) ** 2;
  return d(gv, gv, gv) < d(cr, cg, cb) ? 232 + gi : ci;
}
const ANSI16 = [[0, 0, 0], [205, 49, 49], [13, 188, 121], [229, 229, 16], [36, 114, 200], [188, 63, 188], [17, 168, 205], [229, 229, 229],
  [102, 102, 102], [241, 76, 76], [35, 209, 139], [245, 245, 67], [59, 142, 234], [214, 112, 214], [41, 184, 219], [255, 255, 255]];
function to16(r, g, b) {
  let best = 0, bd = Infinity;
  ANSI16.forEach(([a1, a2, a3], i) => { const d = (r - a1) ** 2 + (g - a2) ** 2 + (b - a3) ** 2; if (d < bd) { bd = d; best = i; } });
  return best;
}
/** SGR parameters for a #rrggbb colour at the current depth (fgbg 38 or 48). */
export function colourParams(r, g, b, fgbg) {
  if (DEPTH === "truecolor") return `${fgbg};2;${r};${g};${b}`;
  if (DEPTH === "256") return `${fgbg};5;${to256(r, g, b)}`;
  const i = to16(r, g, b), base = fgbg === 38 ? 30 : 40;
  return String(i < 8 ? base + i : base + 60 + i - 8);
}
// "" = the terminal's own default colour (transparent sidebar on any background).
export const fg = (c) => { if (!c) return "\x1b[39m"; const [r, g, b] = hex(c); return `\x1b[${colourParams(r, g, b, 38)}m`; };
export const bg = (c) => { if (!c) return "\x1b[49m"; const [r, g, b] = hex(c); return `\x1b[${colourParams(r, g, b, 48)}m`; };

/** Split a socket stream into JSON messages. */
export function lineReader(onMsg) {
  let buf = "", stopped = false;
  const read = (chunk) => {
    if (stopped) return;
    buf += chunk;
    let nl;
    while (!stopped && (nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      onMsg(m);
    }
  };
  /** Stop reading; returns what was buffered and not yet handled (another reader takes the socket). */
  read.stop = () => { stopped = true; const rest = buf; buf = ""; return rest; };
  return read;
}

export function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Display width of a string (no ANSI): wide CJK/emoji count 2. */
export function strWidth(s) {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c < 32 || (c >= 0x300 && c < 0x370) || c === 0x200d || (c >= 0xfe00 && c <= 0xfe0f)) continue;
    w += (c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd))) ? 2 : 1;
  }
  return w;
}

/** Truncate/pad plain text to exactly `w` columns. */
export function fit(s, w) {
  s = String(s ?? "").replace(/[\x00-\x1f\x7f]/g, " ");
  let out = "", cw = 0;
  for (const ch of s) {
    const x = strWidth(ch);
    if (cw + x > w) { if (w > 0 && cw < w) { out += "…"; cw += 1; } break; }
    out += ch; cw += x;
  }
  if (cw > w) { out = [...out].slice(0, -2).join("") + "…"; cw = strWidth(out); }
  return out + " ".repeat(Math.max(0, w - cw));
}

/** Fuzzy match for the finder: substring first, else subsequence; word starts and runs score higher. { score, idx } or null. */
export function fuzzy(q, s) {
  // Subsequence match; score favours word starts and runs. Returns { score, idx } or null.
  if (!q) return { score: 0, idx: [] };
  const t = s.toLowerCase(), qq = q.toLowerCase();
  // Plain substring first: best and simplest to read.
  const sub = t.indexOf(qq);
  if (sub >= 0) return { score: 1000 - sub + (sub === 0 || /[\s/._-]/.test(t[sub - 1]) ? 200 : 0), idx: [...Array(qq.length).keys()].map((i) => i + sub) };
  const idx = []; let j = 0, score = 0, run = 0;
  for (let i = 0; i < t.length && j < qq.length; i++) {
    if (t[i] !== qq[j]) { run = 0; continue; }
    idx.push(i); j++; run++;
    score += 10 + run * 5 + (i === 0 || /[\s/._-]/.test(t[i - 1]) ? 20 : 0);
  }
  return j === qq.length ? { score: score - (idx[idx.length - 1] - idx[0]), idx } : null;
}

// ---------- remote machines (herdr --remote / --machine) ----------
// A remote tsm is reached through one SSH connection per client/command:
// `ssh <target> tsm bridge`, whose stdin/stdout are the remote server's socket.
// The same byte stream as the local socket, so client and CLI code is unchanged.
export const MACHINES_FILE = join(DIR, "machines.json");
export function loadMachines() { try { return JSON.parse(readFileSync(MACHINES_FILE, "utf8")); } catch { return {}; } }
export function saveMachines(m) { mkdirSync(DIR, { recursive: true }); writeFileAtomic(MACHINES_FILE, JSON.stringify(m, null, 2) + "\n"); }
/**
 * The command line ssh runs on the machine. POSIX: a login shell, so tsm and node are
 * found in ~/.local/bin, Homebrew, nvm… Windows (machine saved with "os": "windows", or
 * one that answered as Windows before): OpenSSH runs it in cmd.exe, which has no
 * `exec $SHELL -lc` (Windows: "'exec' is not recognized"), and tsm is on its PATH already.
 */
export function remoteCommand(t, cmd) {
  if (t.os === "windows") return cmd;
  return `exec $SHELL -lc '${cmd}'`;
}
/** Saved machine by name, else the name itself as an SSH target. */
export function machineTarget(name) { const m = loadMachines()[name]; return m ? { name, ssh: m.ssh || name, tsm: m.tsm || "tsm", opts: m.opts || [], os: m.os || "" } : { name, ssh: name, tsm: "tsm", opts: [] }; }
/** Where clients connect: TSM_REMOTE (set by --remote/--machine) or the local socket. */
export function remoteName() { return process.env.TSM_REMOTE || ""; }
/**
 * A duplex stream to the server: net socket locally, or an ssh child's stdio
 * for a remote machine. Emits "connect" once ready, like net.Socket.
 */
export async function connectServer(sockPath = SOCK) {
  const net = await import("node:net");
  const r = remoteName();
  if (!r) return net.createConnection(sockPath);
  const { spawn } = await import("node:child_process");
  const { Duplex } = await import("node:stream");
  const t = machineTarget(r);
  // -T: no pty (raw bytes); BatchMode for scripts unless a tty can answer prompts;
  // the login shell finds tsm/node in ~/.local/bin, Homebrew, nvm, …
  const args = ["-T", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", ...(process.stdin.isTTY ? [] : ["-o", "BatchMode=yes"]), ...t.opts, t.ssh, remoteCommand(t, `${t.tsm}${process.env.TSM_SESSION && process.env.TSM_SESSION !== "default" ? " --session " + process.env.TSM_SESSION : ""} bridge`)];
  // Windows: overlapped pipes. OpenSSH for Windows (ssh.exe) stalls on Node's default
  // synchronous pipes: nothing came back, not even "tsm-bridge ok", until stdin was
  // closed (Windows -> Mac 2026-12-28; same as sheprd-labs/sheprd#1568).
  const c = spawn("ssh", args, { stdio: process.platform === "win32" ? ["overlapped", "overlapped", "overlapped"] : ["pipe", "pipe", "pipe"] });
  let err = "";
  c.stderr.on("data", (d) => { err += d; if (err.length > 4000) err = err.slice(-4000); });
  const d = new Duplex({
    read() { c.stdout.resume(); },
    write(chunk, enc, cb) { if (c.stdin.writable) c.stdin.write(chunk, cb); else cb(); },
    final(cb) { c.stdin.end(); cb(); },
    destroy(e, cb) { try { c.kill(); } catch { } cb(e); },
  });
  // The bridge prints one line "tsm-bridge ok" before the raw stream starts.
  let ready = false, head = Buffer.alloc(0);
  c.stdout.on("data", (b) => {
    if (ready) { if (!d.push(b)) c.stdout.pause(); return; }
    head = Buffer.concat([head, b]);
    const nl = head.indexOf(10);
    if (nl < 0) return;
    const line = head.subarray(0, nl).toString();
    if (!line.startsWith("tsm-bridge ok")) { d.destroy(new Error(`${r}: ${line}`)); return; }
    ready = true; clearTimeout(hsTimer);
    const rest = head.subarray(nl + 1);
    d.emit("connect");
    if (rest.length) d.push(rest);
  });
  // No "tsm-bridge ok" in time (a far side that hangs, or an ssh that never passes its
  // output back): close stdin (that releases a pending error), then give up with what
  // stderr said, instead of the caller's bare "timeout".
  const handshake = Number(process.env.TSM_BRIDGE_TIMEOUT_MS) || 20000;
  const hsTimer = setTimeout(() => {
    if (ready) return;
    try { c.stdin.end(); } catch { }
    setTimeout(() => { if (!ready) { if (!err.trim()) err = `no answer from tsm there within ${Math.round(handshake / 1000)} s`; try { c.kill(); } catch { } c.emit("close", null); } }, 1500);
  }, handshake);
  hsTimer.unref?.();
  c.on("exit", (code) => { if (!ready) setTimeout(() => c.emit("close", code), 300); });
  let closed = false;
  c.on("close", (code) => {
    if (closed) return; closed = true;
    if (!ready) d.destroy(new Error(`${r}: ssh ${t.ssh} failed${code ? ` (exit ${code})` : ""}: ${err.trim().split("\n").filter((l) => !/post-quantum|store now|upgraded|openssh.com\/pq/.test(l)).pop() || "no tsm bridge (tsm machine install " + r + ")"}`));
    else { d.push(null); d.destroy(); } // emits close, like a socket whose server went away
  });
  c.on("error", (e) => d.destroy(e));
  d.remote = r;
  return d;
}

// ---------- support logs (herdr: separate capped logs per mode) ----------
// server.log (the server), client.log (attached UIs), cli.log (commands that
// failed). Each is capped: past LOG_MAX it rolls to <name>.1 (one old copy).
export const logMax = () => Number(process.env.TSM_LOG_MAX) || 2 * 1024 * 1024;
const logSizes = new Map();
export function logTo(file, line) {
  try {
    let size = logSizes.get(file);
    if (size == null) { try { size = statSync(file).size; } catch { size = 0; } }
    if (size > logMax()) { try { renameSync(file, file + ".1"); } catch { } size = 0; }
    const s = `${new Date().toISOString()} ${line}\n`;
    appendFileSync(file, s);
    logSizes.set(file, size + Buffer.byteLength(s));
  } catch { }
}
export const CLIENT_LOG = join(DIR, "client.log");
export const CLI_LOG = join(DIR, "cli.log");
