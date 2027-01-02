// tsm client: full-screen compositor. Keeps a headless xterm mirror of the
// focused pane, renders it next to a sidebar with row diffing inside
// synchronized-output brackets, and forwards input (with the terminal modes
// the pane asked for: bracketed paste, app cursor, mouse, kitty keyboard).
import net from "node:net";
import { createVT, loadEngine, sgrOf as vtSgr, setRgbWriter } from "./vt.mjs";
import { basename } from "node:path";
import { taTheme, watchTheme, themeNames, currentSetting, setTaTheme } from "./theme.mjs";
import { setColorDepth, detectColorDepth, colorDepth, colourParams, fuzzy, connectServer, remoteName, logTo, CLIENT_LOG, SOCK, DIR, DEFAULT_CONFIG, loadConfig, keySeq, fg, bg, fit, ago, strWidth, hex, writeFileAtomic } from "./common.mjs";
import { spawnSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync as fileExists } from "node:fs";
import { compute as layoutCompute } from "./layout.mjs";
import { join } from "node:path";
import { hostname } from "node:os";
import * as PLAT from "./platform.mjs";

// Layout the user dragged into place (sidebar width, spaces/agents split).
// Kept apart from config.json so dragging never rewrites the user's config.
const UI_FILE = join(DIR, "ui.json");
export function loadUi() {
  try { const u = JSON.parse(readFileSync(UI_FILE, "utf8")); return u && typeof u === "object" ? u : {}; } catch { return {}; }
}
export function saveUi(u) {
  try { mkdirSync(DIR, { recursive: true }); writeFileAtomic(UI_FILE, JSON.stringify(u)); } catch { }
}

const FRAME = { J: 0x4a, O: 0x4f, I: 0x49 };
const out = process.stdout;
const ESC = "\x1b";
// Version of the code this process loaded (the installed package.json can change on disk after a handoff).
// Set when a handoff installed newer client code than this process runs.
let staleClient = null;
const START_VERSION = (() => { try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version; } catch { return null; } })();

// This terminal, so the server keeps one client per tty (see "replaced").
const TTY = (() => { if (PLAT.IS_WIN) return process.env.WT_SESSION ? `wt:${process.env.WT_SESSION}` : null; try { const r = spawnSync("tty", [], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" }); const s = r.stdout.trim(); return r.status === 0 && s.startsWith("/dev/") ? s : null; } catch { return null; } })();
export async function attach(opts = {}) {
  let config = loadConfig();
  // The window's own copy of the panes uses the same engine interface as the server.
  await loadEngine(process.env.TSM_ENGINE || config.engine || "xterm");
  // Terminal-agnostic colour: 24-bit where the terminal has it, else the
  // nearest 256 / 16 colour (tsm's own UI and pane contents alike).
  setColorDepth(config.colorDepth && config.colorDepth !== "auto" ? String(config.colorDepth) : detectColorDepth());
  if (colorDepth() !== "truecolor") setRgbWriter(colourParams);
  let T = config.theme;
  let themeName = "own";
  // User's explicit overrides = keys in their config.theme that differ from the defaults.
  const userTheme = () => Object.fromEntries(Object.entries(config.theme || {}).filter(([k, v]) => DEFAULT_CONFIG.theme[k] !== v));
  async function applyTheme() {
    if (config.colors === "own") { T = config.theme; themeName = "own"; }
    else {
      const t = await taTheme();
      if (t) { T = { ...DEFAULT_CONFIG.theme, ...t.colors, ...userTheme() }; themeName = t.name; }
      else { T = config.theme; themeName = "own"; }
    }
    welcomeCache = null;
    prevRows = [];
    markDirty();
  }
  let panes = [];
  let wss = [];
  let tabList = [];       // tabs from the server: { id, ws, name, panes, state }          // workspaces from the server, in display order
  let wsOpen = new Set(); // ids of workspaces expanded in "agents" (focused one is always open)
  let focus = null;
  let prevFocus = null;  // for lastPane (tmux C-b ;)
  let mirror = null;     // focused pane's screen
  let mirrorHist = null; // { pane, loaded, total, busy }: older rows pulled into the mirror on demand
  // Split view: rects of the panes shown (relative to the pane area), and a
  // mirror for every visible pane other than the focused one.
  let view = { tree: null, rects: [] };
  const others = new Map(); // pane id -> VT mirror (src/vt.mjs)
  // Debugging the window's memory: TSM_CLIENT_STATS=<file>, then `kill -USR2 <pid>` appends a line.
  if (process.env.TSM_CLIENT_STATS) process.on("SIGUSR2", () => {
    const m = process.memoryUsage(), mb = (x) => Math.round(x / 1048576);
    const sizes = (map) => [...map.values()].reduce((n, v) => n + (Array.isArray(v) ? v.length : 1), 0);
    const line = { at: new Date().toISOString(), rss: mb(m.rss), heap: mb(m.heapUsed), ext: mb(m.external), ab: mb(m.arrayBuffers),
      others: others.size, othersRows: [...others.values()].reduce((n, t) => n + (t.length || 0), 0), mirrorRows: mirror?.length || 0,
      images: sizes(images), placements: sizes(placements), lastInWs: lastInWs.size, prevRows: prevRows.length };
    try { appendFileSync(process.env.TSM_CLIENT_STATS, JSON.stringify(line) + "\n"); } catch { }
  });
  let splitDrag = null;     // { path, dir, start, span } while a divider is held
  let kitty = 0;
  let overlay = null;    // { kind, ... }
  let update = { running: "", available: null }; // server's update check (newer commit of the tsm checkout)
  let prefixArmed = false;
  // macOS input source during prefix mode (herdr experimental.switch_ascii_input_source_in_prefix):
  // with config.prefixAsciiInput on, C-\ switches a non-Latin layout (Russian, Japanese IME, …)
  // to ABC so the next key is the Latin letter, and puts your layout back after it.
  // Off by default: the Russian→US key mapping already covers prefix keys without switching.
  const INPUT_TOOL = PLAT.modPath("../native/tsm-input", import.meta.url);
  let inputPrev = null;
  function inputAscii() {
    if (!config.prefixAsciiInput || process.platform !== "darwin" || !fileExists(INPUT_TOOL)) return;
    try { const r = spawnSync(INPUT_TOOL, ["ascii"], { encoding: "utf8", timeout: 500 }); if (r.status === 0) { const prev = r.stdout.trim(); inputPrev = prev && !/ABC|US$|keylayout\.US/.test(prev) ? prev : null; } } catch { }
  }
  function inputRestore() {
    if (!inputPrev) return;
    const id = inputPrev; inputPrev = null;
    try { const k = spawn(INPUT_TOOL, ["set", id], { stdio: "ignore", detached: true }); k.on("error", () => { }); k.unref(); } catch { }
  }
  let scroll = false;    // scrollback view
  let flash = "";        // status message
  let flashTimer = null;
  let stopTheme = null; // watchTheme's stop function (teardown on reattach)
  let prevRows = [];     // last emitted screen rows
  let dirty = true, frameTimer = null, lastFrame = 0;
  // herdr's render rules (src/pane/cursor.rs, terminal.rs): a pane inside its own
  // synchronized-output brackets (?2026h ... ?2026l) is not painted mid-frame (half-drawn
  // TUI frames are what made agent windows jiggle), and the cursor waits to settle
  // (20 ms; 100 ms for a jump, which is usually a redraw parking it) before it moves.
  const CUR_SETTLE = 20, CUR_MAX_HOLD = 100;
  let paintSynced = false, paintForce = false, syncFallback = null, cursorOn = false;
  let curTimer = null;
  const curSt = { settled: null, candidate: null, pendingSince: 0, candSince: 0, jump: false };
  const sameCur = (a, b) => !!(a && b && a.x === b.x && a.y === b.y);
  const curJump = (settled, c) => c.y !== settled.y || Math.abs(c.x - settled.x) > 2;
  const curReset = () => { curSt.settled = curSt.candidate = null; curSt.pendingSince = curSt.candSince = 0; curSt.jump = false; };
  /** New cursor state from the mirror (herdr: settle a step 20 ms; a jump or a hide up to 100 ms). */
  function curStep(cur, hidden, now) {
    const c = { x: cur.x, y: cur.y, visible: !hidden };
    const hold = (s) => (s.jump || !s.candidate.visible ? CUR_MAX_HOLD : CUR_SETTLE);
    if (curSt.candidate) {
      const expired = now - curSt.candSince >= hold(curSt);
      const settled = curSt.settled;
      if (settled && settled.visible && c.visible && (curSt.candidate.visible || !expired) &&
          (sameCur(settled, c) || (curSt.candidate.y !== settled.y && c.y === settled.y && !expired))) {
        curSt.settled = c; curSt.candidate = null; curSt.pendingSince = curSt.candSince = 0; curSt.jump = false;
        return { show: true, x: c.x, y: c.y, nextAt: 0 };
      }
      if (expired) { curSt.settled = curSt.candidate; curSt.candidate = null; curSt.pendingSince = curSt.candSince = 0; curSt.jump = false; }
    }
    if (!c.visible) {
      if (curSt.candidate && !curSt.candidate.visible && sameCur(curSt.candidate, c)) return settledOut(now);
      if (!curSt.candidate && curSt.settled && curSt.settled.visible && sameCur(curSt.settled, c)) {
        curSt.candidate = c; curSt.pendingSince = curSt.candSince = now; curSt.jump = false;
        return settledOut(now);
      }
      curSt.settled = c; curSt.candidate = null; curSt.pendingSince = curSt.candSince = 0; curSt.jump = false;
      return { show: false, nextAt: 0 };
    }
    if (curSt.candidate && !curSt.candidate.visible) curSt.candidate = null;
    if (!curSt.settled) { curSt.settled = c; return { show: true, x: c.x, y: c.y, nextAt: 0 }; }
    if (curSt.settled.visible && sameCur(curSt.settled, c)) { curSt.settled = c; curSt.candidate = null; curSt.pendingSince = curSt.candSince = 0; return { show: true, x: c.x, y: c.y, nextAt: 0 }; }
    if (!curSt.candidate) {
      curSt.candidate = c; curSt.pendingSince = curSt.candSince = now; curSt.jump = curJump(curSt.settled, c);
      return settledOut(now);
    }
    if (now - curSt.pendingSince >= CUR_MAX_HOLD) {
      curSt.settled = c; curSt.candidate = null; curSt.pendingSince = curSt.candSince = 0; curSt.jump = false;
      return { show: true, x: c.x, y: c.y, nextAt: 0 };
    }
    if (!sameCur(curSt.candidate, c)) { curSt.candSince = now; curSt.jump = curJump(curSt.settled, c); }
    curSt.candidate = c;
    return settledOut(now);
  }
  /** What to show while a candidate waits: the settled cursor (or hidden). */
  function settledOut(now) {
    const s = curSt.settled, hold = curSt.jump || (curSt.candidate && !curSt.candidate.visible) ? CUR_MAX_HOLD : CUR_SETTLE;
    const nextAt = Math.min(curSt.candSince + hold, curSt.pendingSince + CUR_MAX_HOLD);
    if (s && s.visible) return { show: true, x: s.x, y: s.y, nextAt };
    const c = curSt.candidate || { x: 0, y: 0 };
    return { show: false, nextAt };
  }
  /** Any visible pane in its synchronized-output bracket: don't paint until it closes. */
  const inSync = (t) => !!(t && t.modes.synchronizedOutput);
  function anyPaneSynced() {
    if (inSync(mirror)) return true;
    if (scratch && inSync(scratch.term)) return true;
    if (split()) for (const r of view.rects) if (r.id !== focus && inSync(others.get(r.id))) return true;
    return false;
  }
  let gone = false; // this instance was torn down for a reattach (another attach() owns the terminal)
  let outerModes = {};
  let reqId = 1;
  let renaming = null;   // inline rename in the sidebar: { id, value, cur }
  let popup = null;      // floating menu: { x, y, title, items:[{label,run,hint?}], sel }
  let scratch = null;    // floating terminal: { id, term } (prefix f; not part of the layout)
  const images = new Map(); // pane id -> [{ id, w, h }] (Kitty graphics markers)
  const placements = new Map(); // pane id -> [{ id, row, col, w, h }] where images are shown inline
  // In-app notices (herdr toasts), top-right of the pane area: an agent that
  // finished or needs you while you were looking elsewhere. Click jumps there.
  let toasts = [];       // { key, pane?, title, body, kind: done|blocked|info, at }
  let toastTimer = null;
  let lastToastBoxes = [];
  let termFocused = true; // is the terminal window in front (focus reports ?1004)
  let lastClick = { x: 0, y: 0 };
  let lastFocusClick = { act: "", t: 0 };
  let autoStarted = !!opts.noAutoStart;
  const waiting = new Map();
  let cols = out.columns || 120, rows = out.rows || 40;

  // Sidebar width and the spaces/agents split are dragged with the mouse
  // (the │ border, the ─ line under the spaces) and kept in ~/.tsm/ui.json.
  const ui = loadUi();
  let dragging = null; // "width" | "split" while a border is held
  let wsDrag = null;    // dragging a space in the list: { id, y0, moved, overY }
  let spaceTop = null, spaceView = null; // wheel-scrolled spaces list (null = follow current)
  let agentTop = null, agentView = null; // same for the agents list
  const MIN_SIDE = 16, MIN_PANE = 20;
  const clampSide = (w) => Math.max(MIN_SIDE, Math.min(w, cols - MIN_PANE - 1));
  // Narrow terminal (mobileBelow columns, default 60): no sidebar, no splits,
  // one pane plus a one-row switcher. Dragged sizes are untouched.
  const mobile = () => (config.mobileBelow ?? 60) > 0 && cols < (config.mobileBelow ?? 60);
  const sideW = () => mobile() ? 0 : clampSide(ui.sidebarWidth ?? config.sidebar.width);
  const paneCols = () => Math.max(20, cols - (sideW() ? sideW() + 1 : 0));
  // Tab bar (herdr): one row on top of the pane area: tabs of the current space + "+".
  // In the narrow layout the switcher row takes its place.
  const TOP = () => (mobile() ? 1 : config.tabBar === false ? 0 : 1);
  const paneRows = () => Math.max(5, rows - 1 - TOP());
  // Border style and the blank cells around each divider (config.border / config.gap).
  const BORDER = { line: ["│", "─", "┃"], double: ["║", "═", "║"], heavy: ["┃", "━", "┃"], space: [" ", " ", " "], none: ["", "", ""] };
  const borderCh = () => BORDER[config.border] || BORDER.line;
  const GAP = () => Math.max(0, Math.min(4, config.gap | 0));
  const paneX = () => (sideW() && config.sidebar.position !== "right" ? sideW() + 1 : 0);
  // Slot of the focused pane inside the pane area (the whole area without a split).
  const split = () => !mobile() && view.rects.length > 1;
  const focusRect = () => (split() && view.rects.find((r) => r.id === focus)) || { id: focus, x: 0, y: 0, w: paneCols(), h: paneRows() };

  const clog = (s) => logTo(CLIENT_LOG, s);
  // ---------- connection ----------
  const sock = await connectServer();
  await new Promise((res, rej) => { sock.once("connect", res); sock.once("error", rej); });
  const send = (type, payload) => {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload));
    const h = Buffer.allocUnsafe(5); h[0] = type; h.writeUInt32BE(body.length, 1);
    sock.write(Buffer.concat([h, body]));
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = reqId++;
    waiting.set(id, { resolve, reject });
    send(FRAME.J, { id, method, params });
  });
  sock.write(JSON.stringify({ id: 0, method: "tsm.attach", params: { cols: paneCols(), rows: paneRows(), pane: opts.pane, remote: !!remoteName(), tty: TTY, pid: process.pid } }) + "\n");

  let pending = Buffer.alloc(0), handshake = true, serverInfo = {};
  /**
   * After a handoff to newer code (tsm update): replace this process with the new client
   * (execve: same pid, same terminal, still the foreground job, unlike starting a child)
   * so the window never runs old code. The server says its version and code folder.
   * Not on Windows (no execve), not for --machine (the code is on the other machine),
   * not when TSM_NO_CLIENT_RELOAD=1. Returns true when this process is being replaced.
   */
  function reloadIntoServerCode() {
    const v = serverInfo.version, code = serverInfo.code;
    if (!v || !code || v === START_VERSION || PLAT.IS_WIN || remoteName() || process.env.TSM_NO_CLIENT_RELOAD === "1") return false;
    if (typeof process.execve !== "function") return false;
    const cli = join(code, "bin", "tsm.mjs");
    const node = [process.execPath, serverInfo.node].find((n) => n && fileExists(n));
    if (!fileExists(cli) || !node) return false;
    clog(`reload: client ${START_VERSION} -> ${v} (${cli})`);
    try {
      teardown();
      const argv = [node, ...PLAT.SERVER_NODE_FLAGS, cli, "a", ...(opts.pane ? [opts.pane] : [])];
      process.execve(node, argv, { ...process.env, TSM_NO_REEXEC: "1" });
    } catch (e) { clog(`reload failed: ${e.message}`); return false; }
    return true;
  }
  sock.on("data", (d) => {
    pending = pending.length ? Buffer.concat([pending, d]) : d;
    if (handshake) {
      const nl = pending.indexOf(10);
      if (nl < 0) return;
      handshake = false;
      try { serverInfo = JSON.parse(pending.subarray(0, nl).toString("utf8")).result || {}; } catch { serverInfo = {}; }
      pending = pending.subarray(nl + 1);
      if (opts.reattached && reloadIntoServerCode()) return;
    }
    while (pending.length >= 5) {
      const len = pending.readUInt32BE(1);
      if (pending.length < 5 + len) break;
      const t = pending[0], body = pending.subarray(5, 5 + len);
      pending = pending.subarray(5 + len);
      onFrame(t, body);
    }
  });
  // Watchdog: a server whose event loop is blocked keeps the socket open and
  // answers nothing; the screen just freezes (2026-12-25). Ping it; after 15 s
  // with no answer, say so on the status line.
  let lastAnswer = Date.now(), hungShown = false;
  const watchdog = setInterval(() => {
    if (gone || reconnecting) return;
    call("tsm.ping").then(() => {
      lastAnswer = Date.now();
      if (hungShown) { hungShown = false; clog("server answers again"); setFlash("tsm server answers again"); }
    }, () => { });
    if (!hungShown && Date.now() - lastAnswer > 15000) {
      hungShown = true;
      clog(`server not answering for ${Math.round((Date.now() - lastAnswer) / 1000)} s`);
      flash = "⚠ tsm server not answering (hung?). From another terminal: tsm status; tsm stop --force"; markDirty();
    }
  }, 5000);
  watchdog.unref?.();
  sock.on("close", () => clearInterval(watchdog));
  sock.on("close", () => reconnecting ? reattach() : quit(remoteName() ? `connection to ${remoteName()} closed (its panes keep running; tsm --machine ${remoteName()} reattaches)` : "server closed"));
  sock.on("error", () => { });

  function onFrame(t, body) {
    if (t === FRAME.O) {
      const z = body.indexOf(0);
      const id = body.subarray(0, z).toString();
      if (id === scratch?.id) scratch.term.write(body.subarray(z + 1));
      else if (id === focus && mirror) mirror.write(body.subarray(z + 1));
      else others.get(id)?.write(body.subarray(z + 1));
      return;
    }
    const m = JSON.parse(body.toString("utf8"));
    if (m.type === "panes") { toastsFrom(panes, m.panes); panes = m.panes; wss = m.workspaces || []; tabList = m.tabs || []; if (m.update) update = m.update; markDirty(); return; }
    if (m.type === "toast") { addToast({ title: m.title, body: m.body, kind: m.kind || "info", ...(m.pane ? { pane: m.pane } : {}) }); return; }
    // From a server on another machine: play / show it here.
    if (m.type === "sound") { playHere(m); return; }
    // The server is handing over to a new one (tsm restart): reattach to it,
    // same pane, without leaving the screen.
    if (m.type === "reconnect") { reconnecting = true; return; }
    if (m.type === "replaced") { clog(`replaced by client pid ${m.by} on the same terminal`); reconnecting = false; return quit(); }
    if (m.type === "notify") { notifyHere(m.title, m.body); return; }
    if (m.type === "images") { images.set(m.pane, m.images || []); placements.set(m.pane, m.placements || []); syncImage(); markDirty(); return; }
    if (m.type === "layout" && inlineImages()) setTimeout(syncImage, 0);
    if (m.type === "scratch") {
      if (!m.pane) { scratch?.term.dispose(); scratch = null; markDirty(); return; }
      const same = scratch && scratch.id === m.pane && scratch.term.cols === m.cols && scratch.term.rows === m.rows;
      if (!same) { scratch?.term.dispose(); scratch = { id: m.pane, term: createVT({ cols: m.cols, rows: m.rows, scrollback: 200 }) }; }
      scratch.term.write(m.data || "");
      markDirty(); return;
    }
    if (m.type === "layout") {
      // Recomputed here (not m.rects): the window knows the gap and whether the
      // narrow layout is on; the server's rectangles assume neither.
      const lay = m.tree && !mobile() ? layoutCompute(m.tree, { x: 0, y: 0, w: paneCols(), h: paneRows() }, "", { panes: [], borders: [] }, GAP()) : null;
      view = { tree: m.tree, rects: lay ? lay.panes : (m.rects || []) };
      const keep = new Set(view.rects.map((r) => r.id));
      for (const [id, t] of others) if (!keep.has(id) || id === focus) { t.dispose(); others.delete(id); }
      // The focused mirror follows its slot size.
      const fr = focusRect();
      if (mirror && (mirror.cols !== fr.w || mirror.rows !== fr.h)) mirror.resize(fr.w, fr.h);
      for (const r of view.rects) { const t = others.get(r.id); if (t && (t.cols !== r.w || t.rows !== r.h)) t.resize(r.w, r.h); }
      prevRows = []; gfxShown = "\u0000"; curReset(); markDirty();
      return;
    }
    if (m.type === "panesnap") {
      if (m.pane === focus) return;
      others.get(m.pane)?.dispose();
      const t = createVT({ cols: m.cols || 80, rows: m.rows || 24, scrollback: 200 });
      t.onParsed(() => { dropRows(t); markDirty(); });
      if (m.data) t.write(m.data);
      others.set(m.pane, t);
      markDirty();
      return;
    }
    if (m.type === "flash") { setFlash(m.text); return; }
    if (m.type === "parkedBlocked") { parkedInfo.set(m.pane, { text: m.text, herdr: m.herdr }); markDirty(); return; }
    if (m.type === "emptyWs") { stayEmpty = m.ws; return; }
    if (m.type === "snapshot") {
      const oldFocus = focus;
      if (oldFocus && m.pane && oldFocus !== m.pane) prevFocus = oldFocus;
      focus = m.pane; kitty = m.kitty || 0; syncImage();
      // The snapshot after the last pane of a space closed: keep showing that
      // (now empty) space, not the pane the server picked elsewhere.
      pendingWs = stayEmpty; stayEmpty = null;
      { const fp = panes.find((p) => p.id === focus); if (fp) lastInWs.set(fp.ws, fp.id); }
      // Moving focus inside a split: the old pane stays on screen, keep its mirror.
      if (mirror && oldFocus && oldFocus !== focus && view.rects.some((r) => r.id === oldFocus)) { others.get(oldFocus)?.dispose(); others.set(oldFocus, mirror); }
      else mirror?.dispose();
      mirror = null;
      if (focus) {
        flash = "";
        others.get(focus)?.dispose(); others.delete(focus);
        // B (0.4.0): the mirror holds the live part only (server's liveScrollback);
        // older rows are fetched from the server when you scroll past the top.
        mirror = createVT({ cols: m.cols || focusRect().w, rows: m.rows || focusRect().h, scrollback: config.scrollback });
        { const t = mirror; t.onParsed(() => { dropRows(t); markDirty(); }); } // may become a cached pane after a focus switch
        mirrorHist = { pane: focus, loaded: 0, total: null, busy: false };
        if (m.data) mirror.write(m.data);
      } else if (sessionCount === null) {
        call("tsm.sessions", { limit: 1 }).then((r) => { sessionCount = r.total; welcomeCache = null; prevRows = []; markDirty(); }, () => { });
      }
      if (!focus && !autoStarted && config.autoStart !== false && !panes.length) {
        // Empty server on attach: start an agent here, like opening a new tab.
        autoStarted = true;
        call("tsm.new", { cwd: process.cwd(), profile: config.defaultProfile }).catch((e) => setFlash(e.message));
      }
      scroll = false;
      prevRows = [];
      gfxShown = "\u0000"; // another pane's pictures are on the terminal: delete them, place ours
      curReset();
      markDirty();
      return;
    }
    if (m.type === "kitty") { if (m.pane === focus) { kitty = m.flags; syncModes(); } return; }
    if (m.type === "config") { config = loadConfig(); buildKeys(); applyTheme(); relayout(); return; }
    if (m.type === "reply") {
      const w = waiting.get(m.id); waiting.delete(m.id);
      if (w) m.error ? w.reject(new Error(m.error)) : w.resolve(m.result);
    }
  }

  // ---------- rendering ----------
  // No yes/no prompts: kill / close / remove act at once (config.confirm: true brings them back).
  function confirmNow(o) {
    if (config.confirm === true) return { kind: "confirm", ...o };
    Promise.resolve().then(() => o.done()).catch((e) => setFlash(e.message));
    return null;
  }
  // Frame rate: `fps` (default 60) right after you type or click, so echo and menus stay as
  // quick as before; `streamFps` (default 30) otherwise, i.e. while panes stream output on
  // their own. Fast scrolling moves in slightly bigger steps. streamFps: 0 turns the lower cap
  // off (always `fps`). With the row cache below: 10 streaming panes at 200x50 went from about
  // 9.4% to 7.7% of a core (6 runs each).
  let lastInputAt = 0;
  const INPUT_HOLD_MS = 500;
  function frameGap() {
    const fps = config.fps || 60;
    const streamFps = config.streamFps ?? 30;
    const typing = Date.now() - lastInputAt < INPUT_HOLD_MS;
    return 1000 / (typing || !streamFps ? fps : Math.min(fps, streamFps));
  }
  function markDirty() {
    if (gone) return; // torn down for a reattach: this instance no longer draws
    dirty = true;
    if (frameTimer) return;
    const gap = frameGap();
    const wait = Math.max(0, lastFrame + gap - Date.now());
    frameTimer = setTimeout(render, wait);
  }

  const stateColor = (s) => T[s] || T.idle;
  const stateGlyph = (s) => ({ working: "●", blocked: "◆", done: "✓", idle: "○", exited: "✗", parked: "◌", empty: "·" })[s] || "○";


  /**
   * Buffer-shaped view of a VT (src/vt.mjs) for copy mode, links and the
   * scrollbar: viewportY / baseY / length / cursorX/Y / getLine(y) with
   * translateToString + isWrapped. Engine-neutral.
   */
  const bufOf = (t) => t && {
    get viewportY() { return t.viewTop; }, get baseY() { return t.baseTop; }, get length() { return t.length; },
    get cursorX() { return t.cursor.x; }, get cursorY() { return t.cursor.y; },
    getLine(y) { const l = t.line(y); return l && { isWrapped: l.wrapped, translateToString: (trim) => l.text(!!trim) }; },
  };
  // Cell SGR without the leading ";" (vt.sgrOf returns ";1;31…").
  const sgrOf = (c) => vtSgr(c).slice(1);

  // Rows of the other visible panes (not the focused one), painted once and reused until that
  // pane gets output or anything else that changes them: its scroll position (wheel over it),
  // its size, or the colour depth. A pane row is its own cells only; tsm's theme colours are
  // not in it (copy mode uses them, and the focused pane is never cached). With 10 agents
  // streaming in one tab, 79% of those rows belonged to panes with no new output since the
  // last frame (measured: 27,591 of 34,706 rows over 259 frames).
  const paneRowCache = new WeakMap(); // VT -> { key, rows: [] }
  function cachedRow(term, y, w) {
    if (term === mirror) return paneRow(y, null, term, w); // focused: copy mode, cursor moves; not cached
    const key = `${term.viewTop}|${w}|${term.rows}|${colorDepth()}`;
    let c = paneRowCache.get(term);
    if (!c || c.key !== key) { c = { key, rows: [] }; paneRowCache.set(term, c); }
    return c.rows[y] ??= paneRow(y, null, term, w);
  }
  // A pane's output was parsed: its painted rows are stale.
  const dropRows = (t) => paneRowCache.delete(t);

  function paneRow(y, _cell, term = mirror, w = paneCols()) {
    const by = term.viewTop + y; // buffer row
    const line = term.line(by);
    if (!line) return " ".repeat(w);
    const cells = line.cells();
    let s = "", cur = "", x = 0;
    let used = 0;
    const cm = term === mirror && copy ? copy : null;
    for (; x < w; x++) {
      const c = cells[x];
      if (!c) break;
      const cw = c.w;
      if (cw === 0) continue;
      if (used + cw > w) break; // a wide char that would cross into the next pane
      let sg = sgrOf(c);
      // Copy mode: selection in reverse video, the cursor as an accent block.
      if (cm) {
        if (by === cm.cy && x === cm.cx) sg = `${colourParams(...hex(T.accent), 48)};${colourParams(0, 0, 0, 38)}`;
        else if (inSel(cm, x, by)) sg = (sg ? sg + ";" : "") + "7";
      }
      if (sg !== cur) { s += `${ESC}[0${sg ? ";" + sg : ""}m`; cur = sg; }
      s += c.ch || " ";
      used += cw;
    }
    // Pad to exactly w cells so the next pane in a split starts in its column.
    return s + (cur ? `${ESC}[0m` : "") + " ".repeat(Math.max(0, w - used));
  }

  // One screen row of the split view: each pane's slice, │ between side-by-side
  // panes, ─ rows between stacked ones. The focused pane's dividers use the accent.
  function splitRow(y) {
    const W = paneCols();
    const segs = [];
    for (const r of view.rects) {
      if (y < r.y || y >= r.y + r.h) continue;
      const t = r.id === focus ? mirror : others.get(r.id);
      let text;
      if (t) text = cachedRow(t, y - r.y, r.w);
      else {
        const p = panes.find((q) => q.id === r.id);
        const msg = y - r.y === Math.floor(r.h / 2) ? (p?.state === "parked" ? "parked · click to start" : "…") : "";
        text = `${fg(T.dim)}${fit(msg ? " ".repeat(Math.max(0, Math.floor((r.w - msg.length) / 2))) + msg : "", r.w)}${ESC}[0m`;
      }
      segs.push({ x: r.x, w: r.w, text });
    }
    // Divider cells: anything not covered by a pane on this row.
    segs.sort((a, b) => a.x - b.x);
    const fr = focusRect();
    const near = (x) => y >= fr.y - 1 && y <= fr.y + fr.h && x >= fr.x - 1 && x <= fr.x + fr.w;
    let s = "", x = 0;
    const gap = (to) => {
      for (; x < to; x++) {
        // A horizontal divider at x, else a vertical one. gap cells next to the
        // line are blank (config.gap); border "none" has no line at all.
        const [vch, hch] = borderCh();
        const covered = view.rects.some((r) => x >= r.x && x < r.x + r.w && (y === r.y - 1 || y === r.y + r.h));
        const line = covered ? hch : vch;
        const g = GAP();
        const onLine = !g || view.rects.some((r) => (covered ? y === r.y - 1 - g || y === r.y + r.h + g : x === r.x - 1 - g || x === r.x + r.w + g));
        const ch = onLine ? line : " ";
        const hot = splitDrag ? "" : near(x);
        s += `${fg(hot ? T.accent : T.border)}${ch}${ESC}[0m`;
      }
    };
    for (const g of segs) { gap(g.x); s += g.text; x = g.x + g.w; }
    gap(W);
    // Pane labels (herdr: labels on split borders): " ● name " on the divider
    // above each pane that has one (stacked splits).
    if (config.borderLabels !== false) {
      for (const r of view.rects) {
        const onDivider = r.y > 0 && y === r.y - 1;
        // Top-row panes have no divider above; a label there would cover their text
        // unless asked for (borderLabels: "all").
        const onTop = config.borderLabels === "all" && r.y === 0 && y === 0;
        if (!onDivider && !onTop) continue;
        const p = panes.find((q) => q.id === r.id); if (!p) continue;
        const cur = r.id === focus;
        const name = paneLabel(p);
        const maxw = Math.min(r.w - 4, Math.max(8, Math.floor(r.w * (onTop ? 0.45 : 0.8))));
        if (maxw < 6) continue;
        const txt = fit(name, Math.min(strWidth(name), maxw - 4)).trimEnd();
        const lab = `${fg(cur ? T.accent : T.border)}${onTop ? "" : "─"} ${fg(stateColor(p.state))}${stateGlyph(p.state)} ${fg(cur ? T.accent : T.dim)}${cur ? "\x1b[1m" : ""}${txt}\x1b[22m ${ESC}[0m`;
        const lw = visibleLen(lab);
        const lx = onTop ? r.x + r.w - lw : r.x + 1;
        s = splice(s, lx, lw, lab);
      }
    }
    return s;
  }

  // ---------- copy mode (C-\ [ , like tmux vi copy mode) ----------
  // Cursor and selection in buffer coordinates of the focused mirror.
  //   h j k l / arrows   move        w b e  word   0 ^ $  line start/end
  //   g G                top/bottom  C-u C-d PgUp PgDn  half/full page
  //   v                  select      V  select lines   C-v  block
  //   y / Enter          copy + exit / ?  search fwd/back, n N next/prev
  //   q / Esc            exit        mouse: drag selects, wheel scrolls
  let sbar = null, sbarDrag = false; // scrollbar geometry of the last frame / dragging it
  let mouseSel = null, lastSel = null; // mouse drag-select in progress / last click (double-click)
  const wheelLines = () => Math.max(1, Math.min(50, Number(config.mouseScrollLines) || 3)); // herdr ui.mouse_scroll_lines
  let copy = null; // { cx, cy, ax, ay, sel: null|"char"|"line"|"block", search, msg }
  function inSel(cm, x, y) {
    if (!cm.sel) return false;
    let [x1, y1, x2, y2] = [cm.ax, cm.ay, cm.cx, cm.cy];
    if (cm.sel === "block") return y >= Math.min(y1, y2) && y <= Math.max(y1, y2) && x >= Math.min(x1, x2) && x <= Math.max(x1, x2);
    if (y1 > y2 || (y1 === y2 && x1 > x2)) [x1, y1, x2, y2] = [x2, y2, x1, y1];
    if (y < y1 || y > y2) return false;
    if (cm.sel === "line") return true;
    if (y1 === y2) return x >= x1 && x <= x2;
    return y === y1 ? x >= x1 : y === y2 ? x <= x2 : true;
  }
  function lineText(y) { return mirror?.line(y)?.text(true) ?? ""; }
  function selectedText(cm) {
    let [x1, y1, x2, y2] = [cm.ax, cm.ay, cm.cx, cm.cy];
    if (cm.sel === "block") {
      const [a, b] = [Math.min(x1, x2), Math.max(x1, x2)];
      const out = [];
      for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) out.push(lineText(y).slice(a, b + 1).replace(/\s+$/, ""));
      return out.join("\n");
    }
    if (y1 > y2 || (y1 === y2 && x1 > x2)) [x1, y1, x2, y2] = [x2, y2, x1, y1];
    const buf = bufOf(mirror);
    let s = "";
    for (let y = y1; y <= y2; y++) {
      // Full row width (untrimmed) so a soft-wrapped row joins its next one exactly.
      const full = buf.getLine(y)?.translateToString(false) ?? "";
      const part = cm.sel === "line" ? full : y === y1 && y === y2 ? full.slice(x1, x2 + 1) : y === y1 ? full.slice(x1) : y === y2 ? full.slice(0, x2 + 1) : full;
      const wrapsOn = y < y2 && buf.getLine(y + 1)?.isWrapped;
      s += wrapsOn ? part : part.replace(/\s+$/, "") + (y < y2 ? "\n" : "");
    }
    return s;
  }
  function copyToClipboard(text) {
    if (!text) return false;
    // OSC 52 (Ghostty, iTerm2, kitty, WezTerm) + pbcopy for terminals that block it.
    out.write(`${ESC}]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`);
    try { const [cmd, args] = PLAT.clipboardCommand(); spawnSync(cmd, args, { input: text, timeout: 2000, windowsHide: true }); return true; } catch { return true; }
  }
  /** URL under a screen cell: an OSC 8 hyperlink, else a visible http(s)/file URL. */
  function urlAt(term, cx, cy) {
    const b = bufOf(term), by = b.viewportY + cy;
    const line = b.getLine(by);
    if (!line) return null;
    // OSC 8 hyperlink on the cell (engine resolves it).
    { const uri = term.linkAt?.(cx, by); if (uri) return uri; }
    // Visible URL: join soft-wrapped rows so a long URL over two lines works.
    let start = by; while (start > 0 && b.getLine(start)?.isWrapped) start--;
    let text = "", end = start, off = 0;
    for (let y = start; y < b.length; y++) {
      const l = b.getLine(y); if (y > start && !l?.isWrapped) break;
      if (y === by) off = text.length + cx;
      text += l.translateToString(y === by || !b.getLine(y + 1)?.isWrapped);
      end = y;
    }
    const re = /\b(?:https?|file):\/\/[^\s<>"'`)\]]+|\bwww\.[^\s<>"'`)\]]+/g;
    let m;
    while ((m = re.exec(text))) if (off >= m.index && off < m.index + m[0].length) return m[0].replace(/[.,;:!?]+$/, "").replace(/^www\./, "https://www.");
    return null;
  }
  function playHere(m) {
    if (process.env.TSM_SOUND_PLAYER === "true") return;
    const name = String(m.name || "");
    const file = name.includes("/") || name.includes("\\") ? name : PLAT.defaultSoundDirs().flatMap((d) => [".aiff", ".mp3", ".wav", ""].map((e) => join(d, name + e))).find((f) => { return fileExists(f); });
    if (!file) return;
    try { const cmd = PLAT.soundCommand(file, m.volume ?? 0.6); if (!cmd) return; const c = spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore", windowsHide: true }); c.on("error", () => { }); c.unref(); } catch { }
  }
  function notifyHere(title, body) {
    if ((process.platform !== "darwin" && !PLAT.IS_WIN) || process.env.TSM_SOUND_PLAYER === "true") return;
    const [ncmd, nargs] = PLAT.notifyCommand(remoteName() ? title + " @ " + remoteName() : title, String(body ?? "").slice(0, 240));
    try { const c = spawn(ncmd, nargs, { detached: true, stdio: "ignore", windowsHide: true }); c.on("error", () => { }); c.unref(); } catch { }
  }
  function openUrl(url) {
    if (!/^(https?|file):\/\//.test(url)) return;
    try { const [ocmd, oargs] = PLAT.openCommand(url); const c = spawn(ocmd, oargs, { detached: true, stdio: "ignore", windowsHide: true }); c.on("error", () => { }); c.unref(); } catch { }
  }

  /**
   * Scrolled to the top of the mirror: pull older rows from the server and
   * rebuild the mirror as [history chunk + what it had], keeping the view on
   * the same row. `then` runs after the rebuild (scroll by the rest).
   */
  function loadOlder(then) {
    const h = mirrorHist;
    if (!mirror || !h || h.busy || h.pane !== focus || (h.total !== null && h.loaded >= h.total)) return false;
    h.busy = true;
    const want = Math.max(500, paneRows() * 10);
    const to = h.total === null ? undefined : h.total - h.loaded;
    call("tsm.history", { pane: h.pane, to, from: to === undefined ? undefined : Math.max(0, to - want) }).then((r) => {
      h.busy = false;
      if (!mirror || h !== mirrorHist || !r?.data) { if (r) h.total = r.total, h.loaded = r.total; return; }
      if (h.total === null) h.total = r.total;
      const got = r.to - r.from;
      // Current content as serialized output (colours kept), plus the view offset from the bottom.
      const cur = mirror.serialize({ scrollback: mirror.length });
      const fromBottom = mirror.baseTop - mirror.viewTop;
      const cols = mirror.cols, rws = mirror.rows;
      const next = createVT({ cols, rows: rws, scrollback: config.scrollback });
      next.onParsed(() => { dropRows(next); markDirty(); });
      next.write(r.data + "\r\n" + cur, () => {
        if (h !== mirrorHist) { next.dispose(); return; }
        mirror.dispose(); mirror = next; h.loaded += got;
        mirror.scroll(mirror.baseTop - fromBottom - mirror.viewTop);
        if (copy) copy.cy += Math.min(got, mirror.baseTop);
        scroll = mirror.viewTop < mirror.baseTop;
        then?.(); markDirty();
      });
    }, () => { h.busy = false; });
    return true;
  }
  /** Pull every older row in (copy mode g / search), then `then`. */
  function loadAll(then) { if (!loadOlder(() => loadAll(then))) then?.(); }
  /** Scroll the mirror; past its top, fetch older rows first. */
  function scrollMirror(n) {
    if (n < 0 && mirror.viewTop + n < 0) { const rest = n + mirror.viewTop; mirror.scrollTop(); loadOlder(() => mirror.scroll(rest)); return; }
    mirror.scroll(n);
  }

  function enterCopy() {
    if (!mirror) return;
    const b = bufOf(mirror);
    copy = { cx: b.cursorX, cy: b.baseY + b.cursorY, ax: 0, ay: 0, sel: null, search: null, msg: "" };
    scroll = true; markDirty();
  }
  function exitCopy() { copy = null; scroll = false; mirror?.scrollBottom(); markDirty(); }
  /** Keep the copy cursor on screen by scrolling the mirror. */
  function followCursor() {
    const b = bufOf(mirror), h = focusRect().h;
    const wantUp = copy.cy < 0 ? copy.cy : 0;
    copy.cy = Math.max(0, Math.min(b.length - 1, copy.cy));
    const w = focusRect().w;
    copy.cx = Math.max(0, Math.min(w - 1, copy.cx));
    if (wantUp < 0) loadOlder(() => { copy.cy = Math.max(0, copy.cy + wantUp); followCursor(); });
    if (copy.cy < b.viewportY) mirror.scroll(copy.cy - b.viewportY);
    else if (copy.cy >= b.viewportY + h) mirror.scroll(copy.cy - (b.viewportY + h - 1));
  }
  const isWord = (ch) => /[\p{L}\p{N}_]/u.test(ch || "");
  function wordMove(dir, end) {
    const b = bufOf(mirror);
    let { cx: x, cy: y } = copy;
    const at = (xx, yy) => lineText(yy)[xx] || " ";
    const step = () => { x += dir; if (x < 0) { if (y === 0) { x = 0; return false; } y--; x = Math.max(0, lineText(y).length - 1); } else if (x >= Math.max(1, lineText(y).length)) { if (y >= b.length - 1) { x--; return false; } y++; x = 0; } return true; };
    if (end) { step(); while (!isWord(at(x, y)) && step()); while (isWord(at(x + 1, y)) && x + 1 < lineText(y).length) x++; }
    else if (dir > 0) { while (isWord(at(x, y)) && step()); while (!isWord(at(x, y)) && step()); }
    else { step(); while (!isWord(at(x, y)) && step()); while (x > 0 && isWord(at(x - 1, y))) x--; }
    copy.cx = x; copy.cy = y;
  }
  function searchCopy(q, dir) {
    if (!q) return false;
    const b = bufOf(mirror), lq = q.toLowerCase();
    for (let n = 1; n <= b.length; n++) {
      const y = ((copy.cy + dir * n) % b.length + b.length) % b.length;
      const t = lineText(y).toLowerCase();
      const i = dir > 0 || y !== copy.cy ? t.indexOf(lq) : t.lastIndexOf(lq, copy.cx - 1);
      if (i >= 0) { copy.cy = y; copy.cx = i; return true; }
    }
    return false;
  }
  function copyKey(k) {
    const b = bufOf(mirror), h = focusRect().h;
    const n = k.ctrl ? toUS(k.name) : k.name;
    if (copy.search) {
      // Typing a search: Enter runs it, Esc cancels.
      const s = copy.search;
      if (k.name === "enter") { copy.search = null; copy.last = { q: s.q, dir: s.dir }; if (!searchCopy(s.q, s.dir)) copy.msg = `not found: ${s.q}`; followCursor(); }
      else if (k.name === "esc") copy.search = null;
      else if (k.name === "backspace") s.q = s.q.slice(0, -1);
      else if (!k.ctrl && [...k.name].length === 1) s.q += k.name;
      markDirty(); return;
    }
    copy.msg = "";
    const line = lineText(copy.cy);
    if (k.name === "q" || k.name === "esc" || (k.ctrl && n === "c")) { if (copy.sel && k.name === "esc") copy.sel = null; else return exitCopy(); }
    else if (k.name === "h" || k.name === "left") copy.cx--;
    else if (k.name === "l" || k.name === "right") copy.cx++;
    else if (k.name === "k" || k.name === "up") copy.cy--;
    else if (k.name === "j" || k.name === "down") copy.cy++;
    else if (k.name === "0" || k.name === "home") copy.cx = 0;
    else if (k.name === "^") copy.cx = Math.max(0, line.search(/\S/));
    else if (k.name === "$" || k.name === "end") copy.cx = Math.max(0, line.replace(/\s+$/, "").length - 1);
    else if (k.name === "w") wordMove(1, false);
    else if (k.name === "b") wordMove(-1, false);
    else if (k.name === "e") wordMove(1, true);
    else if (k.name === "g") { copy.cy = 0; copy.cx = 0; loadAll(() => { copy.cy = 0; copy.cx = 0; followCursor(); }); }
    else if (k.name === "G") { copy.cy = b.length - 1; copy.cx = 0; }
    else if (k.name === "H") copy.cy = b.viewportY;
    else if (k.name === "L") copy.cy = b.viewportY + h - 1;
    else if (k.name === "M") copy.cy = b.viewportY + Math.floor(h / 2);
    else if (k.name === "pgup" || (k.ctrl && n === "b")) copy.cy -= h - 1;
    else if (k.name === "pgdn" || (k.ctrl && n === "f")) copy.cy += h - 1;
    else if (k.ctrl && n === "u") copy.cy -= Math.floor(h / 2);
    else if (k.ctrl && n === "d") copy.cy += Math.floor(h / 2);
    else if (k.name === "v" && k.ctrl) { copy.sel = copy.sel === "block" ? null : "block"; copy.ax = copy.cx; copy.ay = copy.cy; }
    else if (k.name === "v" || k.name === " ") { copy.sel = copy.sel === "char" ? null : "char"; copy.ax = copy.cx; copy.ay = copy.cy; }
    else if (k.name === "V") { copy.sel = copy.sel === "line" ? null : "line"; copy.ax = 0; copy.ay = copy.cy; }
    else if (k.name === "o" && copy.sel) { [copy.ax, copy.ay, copy.cx, copy.cy] = [copy.cx, copy.cy, copy.ax, copy.ay]; }
    else if (k.name === "y" || k.name === "enter") {
      // Nothing selected: y copies the cursor line (vim yy).
      const t = copy.sel ? selectedText(copy) : line.replace(/\s+$/, "");
      if (t) { copyToClipboard(t); setFlash(`copied ${t.length} chars${t.includes("\n") ? `, ${t.split("\n").length} lines` : ""}`); }
      return exitCopy();
    }
    else if (k.name === "/" || k.name === "?") { copy.search = { q: "", dir: k.name === "/" ? 1 : -1 }; loadAll(() => markDirty()); } // search covers the whole history
    else if ((k.name === "n" || k.name === "N") && copy.last) { if (!searchCopy(copy.last.q, k.name === "n" ? copy.last.dir : -copy.last.dir)) copy.msg = `not found: ${copy.last.q}`; }
    followCursor();
    markDirty();
  }

  // Clickable regions, rebuilt every frame: { y, x0, x1 (exclusive, 0-based
  // screen columns), act, btn (0 left, 2 right) }. hitOx = x of the block
  // currently being drawn.
  let hits = [], hitOx = 0;
  let hitOy = 0; // y of the block being drawn (pane area: below the tab bar)
  const hit = (y, x0, x1, act, btn = 0) => hits.push({ y: y + hitOy, x0: x0 + hitOx, x1: x1 + hitOx, act, btn });

  // Sidebar in herdr's style: a title row, then two lines per pane
  //   ○ name                     (glyph = state, bold when focused)
  //     folder · detail          (dim; the approval question when blocked)
  // and " new … menu" at the bottom. No numbers: Alt+1..9 still selects by position.
  const NAME_X = 3; // column where the name starts
  // Display name: user name, else the first prompt, else the command without
  // env wrappers / VAR=value / paths ("env X=1 /opt/bin/ta -m q" -> "ta -m q").
  function paneLabel(p) {
    if (p.name) return p.name;
    // The only pane of a space you named: it goes by the space's name
    // (not the first prompt, which reads like a sentence).
    const W = wss.find((x) => x.id === p.ws);
    if (W?.name && panes.filter((q) => q.ws === p.ws).length === 1) return W.name;
    if (p.first) return p.first;
    if (p.state === "parked" && p.agent) return `${p.agent} ${(p.sessionId || "").slice(0, 8)}`.trim();
    const a = [...(p.argv || [])];
    while (a.length && (basename(a[0]) === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a[0]))) a.shift();
    return a.length ? [basename(a[0]), ...a.slice(1)].join(" ") : p.id;
  }
  // Sidebar like herdr: "spaces" (workspaces, state rolled up) on top,
  // "agents" for the focused workspace below, then " new … menu".
  // The space on screen: an empty space you clicked (pendingWs) wins over the focused pane's.
  const curWs = () => (pendingWs && wss.some((w) => w.id === pendingWs) ? pendingWs : null) || panes.find((p) => p.id === focus)?.ws || wss[0]?.id;
  // ---- space order in the sidebar (config.sidebar.sort): "state" (default) = sections
  // WORKING (working + blocked), DONE, OLDER (idle, exited, shells), newest state change
  // first inside each (like the phone app; a pane's `changed`, not `activity`: agents
  // redraw every few seconds). "manual" = the server's order (drag, tsm ws move).
  // The server's order is never changed by this, so tsm ws move, drag in manual mode and
  // anything that counts spaces keep their meaning. While a menu, a rename or a drag is
  // open the order is frozen, so nothing jumps under the pointer.
  const SECTIONS = ["working", "done", "older"];
  const sectionOf = (st) => (st === "working" || st === "blocked" ? "working" : st === "done" ? "done" : "older");
  const RANKED = { blocked: 0, working: 1, done: 2 };
  const sortOn = () => (config.sidebar?.sort ?? "state") !== "manual";
  let frozenOrder = null;
  /** Spaces in display order: [{ ws, section }] (section null in manual mode). */
  function spaceOrder() {
    if (!sortOn()) { frozenOrder = null; return wss.map((x) => ({ ws: x, section: null })); }
    const freeze = !!(popup || renaming || wsDrag || splitDrag || dragging);
    if (freeze && frozenOrder) {
      const byId = new Map(wss.map((x) => [x.id, x]));
      const kept = frozenOrder.filter((o) => byId.has(o.ws.id)).map((o) => ({ ws: byId.get(o.ws.id), section: o.section }));
      for (const x of wss) if (!kept.some((o) => o.ws.id === x.id)) kept.push({ ws: x, section: "older" });
      return kept;
    }
    const info = wss.map((x, i) => {
      const ps = panes.filter((p) => p.ws === x.id);
      let best = null, t = 0;
      for (const p of ps) {
        const r = RANKED[p.state] ?? 3;
        if (best === null || r < best) best = r;
        t = Math.max(t, p.changed || 0);
      }
      const st = best === 0 ? "blocked" : best === 1 ? "working" : best === 2 ? "done" : "idle";
      return { ws: x, section: sectionOf(st), t, i };
    });
    info.sort((a, b) => SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section) || b.t - a.t || a.i - b.i);
    frozenOrder = info.map(({ ws, section }) => ({ ws, section }));
    return frozenOrder;
  }
  /** Rows of the spaces list: dividers ({ div }) between non-empty sections, then spaces ({ ws }). */
  function spaceItems() {
    const order = spaceOrder(), out = [];
    let last;
    for (const o of order) {
      if (o.section && o.section !== last) { out.push({ div: o.section }); last = o.section; }
      out.push({ ws: o.ws });
    }
    return out;
  }
  function sidebarRows(h) {
    const w = sideW();
    const r = [];
    const blank = () => `${bg(T.barBg)}${" ".repeat(w)}`;
    const head = (label, right = "") => `${bg(T.barBg)}${fg(T.dim)}${fit(` ${label}`, w - visibleLen(right) - 1)}${right} `;
    const cw = curWs();
    // ---- spaces: ui.spacesFrac of the height (drag the ─ line), scrolls to keep the current one visible
    // Up to every row the sidebar has: h minus the spaces header, the ─ line,
    // the agents header and the footer. The area keeps the dragged size even
    // when there are fewer spaces (empty rows below them, like herdr).
    const areaRows = Math.max(1, Math.min(h - 4, Math.round((h - 4) * (ui.spacesFrac ?? 0.45))));
    // Typing a new space's name: the box sits at the end of the list, where
    // the space will appear, and takes two of the area's rows.
    const adding = renaming?.id === "ws:new";
    const items0 = spaceItems();
    const spaceRows = Math.max(adding ? 0 : 1, Math.min(items0.length || 1, areaRows - (adding ? 2 : 0)));
    const ci = Math.max(0, items0.findIndex((it) => it.ws?.id === cw));
    const maxTop = Math.max(0, items0.length - spaceRows);
    // Wheel over the list scrolls it (spaceTop); otherwise follow the current space.
    const top = adding ? maxTop : spaceTop != null ? Math.min(spaceTop, maxTop) : Math.max(0, Math.min(ci - Math.floor(spaceRows / 2), maxTop));
    spaceView = { y0: 1, rows: spaceRows, maxTop, top, items: items0 };
    const counts = { blocked: 0, working: 0, done: 0 };
    for (const p of panes) if (counts[p.state] !== undefined) counts[p.state]++;
    const tally = [counts.blocked && `${fg(T.blocked)}◆${counts.blocked}`, counts.working && `${fg(T.working)}●${counts.working}`, counts.done && `${fg(T.done)}✓${counts.done}`].filter(Boolean).join(" ");
    const sess = process.env.TSM_SESSION && process.env.TSM_SESSION !== "default" ? ` [${process.env.TSM_SESSION}]` : "";
    r.push(head(`spaces${sess}${remoteName() ? ` @ ${remoteName()}` : ""}`, tally));
    hit(0, 0, w, "newWs", 2);
    const field = (label) => {
      const fw = w - NAME_X - 1, chars = [...renaming.value], start = Math.max(0, renaming.cur - fw + 1);
      let f = "";
      for (let c = start; c < start + fw; c++) { const ch = chars[c] ?? " "; f += c === renaming.cur ? `\x1b[7m${ch}\x1b[27m` : ch; }
      return `${bg(T.selBg)} ${fg(T.accent)}${label} ${bg(T.barBg)}${fg(T.text)}\x1b[4m${f}\x1b[24m${bg(T.selBg)} `;
    };
    for (let i = top; i < Math.min(items0.length, top + spaceRows); i++) {
      const it = items0[i];
      if (it.div) {
        // A section divider: "WORKING ───", dim, not clickable.
        const label = ` ${it.div.toUpperCase()} `;
        r.push(`${bg(T.barBg)}${fg(T.dim)}${label}${fg(T.border)}${"─".repeat(Math.max(0, w - strWidth(label) - 1))} `);
        hit(r.length - 1, 0, w, "noop");
        continue;
      }
      const x = it.ws, sel = x.id === cw || x.id === wsDrag?.id;
      const y = r.length;
      if (renaming?.id === `ws:${x.id}`) { r.push(field(stateGlyph(x.state))); hit(y, NAME_X, w, `renamefield:ws:${x.id}`); continue; }
      const glyph = x.state === "empty" ? "·" : stateGlyph(x.state);
      const n = x.panes.length > 1 ? `${fg(T.dim)}${x.panes.length}` : "";
      // Git, right-aligned and dim (herdr sidebar): branch ↑ahead ↓behind ±changed.
      // The branch is dropped first when the row is narrow; the name keeps at least 8 cells.
      let gs = "";
      if (x.git && config.sidebar?.git !== false) {
        const g = x.git, marks = [g.ahead && `${fg(T.done)}↑${g.ahead}`, g.behind && `${fg(T.blocked)}↓${g.behind}`, g.changed && `${fg(T.working)}±${g.changed}`].filter(Boolean).join(" ");
        const room = w - NAME_X - 1 - Math.max(8, strWidth(x.name) + 1) - visibleLen(n) - (n ? 1 : 0);
        // A worktree row already says its branch.
        const br = g.branch && !["main", "master"].includes(g.branch) && !(x.worktree && x.worktree.branch === g.branch) ? `${fg(T.dim)}${g.branch}` : "";
        const full = [br, marks].filter(Boolean).join(" ");
        if (full && visibleLen(full) <= room) gs = full;
        else if (marks && visibleLen(marks) <= room) gs = marks;
        else if (br && room >= 6) gs = `${fg(T.dim)}${fit(g.branch, room).trimEnd()}`;
        if (gs) gs += n ? " " : "";
      }
      const right = gs + n;
      // A worktree space sits under its repo's space: indented, "⎇ branch" (herdr worktree groups).
      // In sorted mode a worktree is only indented when its repo's space is the row above.
      const wt = x.worktree && (sortOn() ? items0[i - 1]?.ws?.id === x.worktree.parent || (items0[i - 1]?.ws?.worktree?.parent === x.worktree.parent && i > 0) : wss.some((y) => y.id === x.worktree.parent));
      const ind = wt ? "  " : "";
      const mark = wt ? `${fg(T.dim)}⎇ ` : "";
      const nm = wt ? x.name.replace(/^[^:]+:/, "") : x.name;
      r.push(`${sel ? bg(T.selBg) : bg(T.barBg)}${ind} ${fg(stateColor(x.state))}${glyph} ${mark}${fg(sel ? T.accent : T.text)}${sel ? "\x1b[1m" : ""}${fit(nm, w - NAME_X - visibleLen(right) - 1 - ind.length - (wt ? 2 : 0))}\x1b[22m${right} `);
      hit(y, 0, w, `ws:${x.id}`); hit(y, 0, w, `wsmenu:${x.id}`, 2);
    }
    if (adding) { r.push(field("+")); hit(r.length - 1, NAME_X, w, "renamefield:ws:new"); r.push(`${bg(T.selBg)}${fg(T.dim)}${fit("   name · Enter create · Esc cancel", w)}`); hit(r.length - 1, 0, w, "noop"); }
    else if (!wss.length) r.push(`${bg(T.barBg)}${fg(T.dim)}${fit("   no spaces yet", w)}`);
    // Empty rows down to the line; a click there does nothing.
    while (r.length < 1 + Math.max(areaRows, adding ? 3 : 0)) { r.push(blank()); hit(r.length - 1, 0, w, "noop"); }
    if (items0.length > spaceRows) { const more = `${top ? "↑" : " "}${top + spaceRows < items0.length ? "↓" : " "} ${wss.length}`; r[0] = head("spaces", `${fg(T.dim)}${more}`); }
    r.push(`${bg(T.barBg)}${fg(dragging === "split" ? T.accent : T.border)}${(dragging === "split" ? "━" : "─").repeat(w)}`);
    hit(r.length - 1, 0, w, "drag:split");
    // ---- agents: every space's agents grouped by space (sidebar.agents = "all",
    // the default), or only the current space's ("space").
    const W = wss.find((x) => x.id === cw);
    const allMode = (ui.agents ?? config.sidebar.agents ?? "all") !== "space";
    const agentsHead = r.length;
    const title = allMode ? "agents" : W ? `agents · ${W.name}` : "agents";
    r.push(head(title));
    hit(r.length - 1, 0, w, "new", 2);
    hit(r.length - 1, 0, w, "agentsMode");
    // Rows to draw: { ws } group headers (all mode, 1 row) and panes (2 rows).
    const items = [];
    if (allMode) {
      for (const x of spaceOrder().map((o) => o.ws)) {
        const ps = panes.filter((p) => p.ws === x.id);
        if (!ps.length) continue;
        if (wss.filter((y) => panes.some((p) => p.ws === y.id)).length > 1) items.push({ ws: x });
        pushTabs(x.id, ps);
      }
    } else pushTabs(cw, panes.filter((q) => q.ws === cw));
    const list = items.filter((i) => i.p).map((i) => i.p);
    function pushTabs(wsId, ps) {
      const ts = tabList.filter((t) => t.ws === wsId);
      if (ts.length <= 1) { for (const p of ps) items.push({ p }); return; }
      for (const t of ts) { items.push({ tab: t }); for (const p of ps.filter((q) => q.tab === t.id)) items.push({ p, inTab: true }); }
    }
    const rowsOf = (i) => (i.ws || i.tab ? 1 : 2);
    const room = h - 1 - r.length;
    // Scroll so the focused agent is visible (or where the wheel put it).
    let start = 0;
    const fi = items.findIndex((i) => i.p?.id === focus);
    // Items s..e fit when their rows plus the ↑ row (if s > 0) and a ↓ row fit.
    const fits = (s, e) => items.slice(s, e + 1).reduce((n, i) => n + rowsOf(i), 0) + (s > 0 ? 1 : 0) + (e < items.length - 1 ? 1 : 0) <= room;
    if (agentTop != null) start = Math.max(0, Math.min(agentTop, items.length - 1));
    else if (fi >= 0) {
      while (start < fi && !fits(start, fi)) start++;
      // Show the agent's space header too, but only when it still fits.
      if (start > 0 && items[start - 1]?.ws && fits(start - 1, fi)) start--;
    }
    agentView = { start, total: items.length, y0: r.length, rows: room };
    let shown = 0;
    if (start > 0) { r.push(`${bg(T.barBg)}${fg(T.dim)}${fit(`   ↑ ${items.slice(0, start).filter((i) => i.p).length} more`, w)}`); hit(r.length - 1, 0, w, "agentsUp"); }
    for (const it of items.slice(start)) {
      // Keep one row free for the ↓ note while more items follow.
      const reserve = it === items[items.length - 1] ? 0 : 1;
      if (it.tab) {
        if (r.length + 3 + reserve > h - 1) break;
        const t = it.tab, cur = panes.find((q) => q.id === focus)?.tab === t.id;
        if (renaming?.id === `tab:${t.id}`) { r.push(field("▸")); hit(r.length - 1, NAME_X, w, `renamefield:tab:${t.id}`); continue; }
        r.push(`${bg(T.barBg)}${fg(cur ? T.accent : T.dim)}${fit(`  ▸ ${t.name}`, w)}`);
        hit(r.length - 1, 0, w, `tab:${t.id}`); hit(r.length - 1, 0, w, `tabmenu:${t.id}`, 2);
        continue;
      }
      if (it.ws) {
        if (r.length + 3 + reserve > h - 1) break;
        const x = it.ws, cur = x.id === cw;
        r.push(`${bg(T.barBg)}${fg(cur ? T.accent : T.dim)}${fit(` ${x.name}`, w)}`);
        hit(r.length - 1, 0, w, `ws:${x.id}`); hit(r.length - 1, 0, w, `wsmenu:${x.id}`, 2);
        continue;
      }
      const p = it.p;
      if (r.length + 2 + reserve > h - 1) break;
      shown++;
      const sel = p.id === focus;
      const base = sel ? bg(T.selBg) : bg(T.barBg);
      const y0 = r.length;
      const glyph = p.state === "parked" ? "◌" : p.agent ? stateGlyph(p.state) : "·";
      if (renaming?.id === p.id) {
        const fw = w - NAME_X - 1;
        const chars = [...renaming.value];
        const start = Math.max(0, renaming.cur - fw + 1);
        let field = "";
        for (let c = start; c < start + fw; c++) { const ch = chars[c] ?? " "; field += c === renaming.cur ? `\x1b[7m${ch}\x1b[27m` : ch; }
        r.push(`${bg(T.selBg)} ${fg(stateColor(p.state))}${glyph} ${bg(T.barBg)}${fg(T.text)}\x1b[4m${field}\x1b[24m${bg(T.selBg)} `);
        hit(y0, NAME_X, w, `renamefield:${p.id}`);
        r.push(`${bg(T.selBg)}${fg(T.dim)}${fit("   Enter save · Esc cancel", w)}`);
        hit(y0 + 1, 0, w, "noop");
        continue;
      }
      const ind = it.inTab ? "  " : "";
      r.push(`${base}${ind} ${fg(stateColor(p.state))}${glyph} ${fg(sel ? T.accent : T.text)}${sel ? "\x1b[1m" : ""}${fit(paneLabel(p), w - NAME_X - ind.length)}\x1b[22m`);
      let sub;
      if (p.state === "blocked") sub = `${fg(T.blocked)}${fit(`   ${p.msg || "needs approval"}`, w)}`;
      else {
        const bits = [p.displayAgent || (p.agent === "tim-agent" ? "ta" : p.agent) || basename(p.argv?.[0] || "") || "shell"];
        if (p.state === "parked") bits.push("not started · click to open");
        // What it is doing says more than which agent it is: the status replaces the agent name.
        else if (p.state === "working" && p.status) { bits[0] = p.status; bits.push(ago(p.changed)); }
        else if (p.state === "working") bits.push(`working ${ago(p.changed)}`);
        else if (p.status) bits[0] = p.status;
        else if (p.state === "done") bits.push("done");
        else if (p.state === "exited") bits.push(`exited${p.exit != null ? " " + p.exit : ""}`);
        if (p.state !== "parked" && p.model) bits.push(p.model);
        if (p.tokens) bits.push(`${Math.round(p.tokens / 1000)}k`);
        sub = `${fg(T.dim)}${fit("   " + bits.join(" · "), w)}`;
      }
      r.push(`${base}${sub}`);
      for (const y of [y0, y0 + 1]) { hit(y, 0, w, `focus:${p.id}`); hit(y, 0, w, `menu:${p.id}`, 2); }
    }
    const above = items.slice(0, start).filter((i) => i.p).length;
    if (above + shown < list.length) {
      // Not all agents fit: say so (wheel scrolls, or drag the ─ line up).
      const more = `   ↓ ${list.length - shown - above} more · wheel / drag ─ up`;
      if (r.length < h - 1) { r.push(`${bg(T.barBg)}${fg(T.dim)}${fit(more, w)}`); hit(r.length - 1, 0, w, "agentsDown"); }
      // No row left for the note: the count goes in the agents header.
      else r[agentsHead] = head(title, `${fg(T.dim)}+${list.length - shown}`);
    }
    if (allMode && list.length && above + shown === list.length) r[agentsHead] = head(title, `${fg(T.dim)}${list.length}`);
    if (W && !list.length) r.push(`${bg(T.barBg)}${fg(T.dim)}${fit("   empty · new starts an agent here", w)}`);
    while (r.length < h - 1) r.push(blank());
    r.length = h - 1;
    const L = " + ws", R = update.available ? "↑ menu" : "menu";
    r.push(`${bg(T.barBg)}${fg(T.text)}${L}${" ".repeat(Math.max(1, w - L.length - R.length))}${fg(update.available ? T.accent : T.text)}${R}`);
    hit(h - 1, 0, L.length + 1, "newWs"); // the button makes a workspace; C-\\ c adds an agent to this one
    hit(h - 1, 0, L.length + 1, "newProfile", 2);
    hit(h - 1, w - R.length - 1, w, "mainMenu");
    hit(h - 1, w - R.length - 1, w, "mainMenu", 2);
    return r.slice(0, h).map((x) => x + `${ESC}[0m`);
  }

  const visibleLen = (s) => strWidth(s.replace(/\x1b\[[0-9;:?]*[a-zA-Z]/g, ""));
  const keyName = (k) => (Array.isArray(k) ? k[0] : k).replace("ctrl+", "C-").replace("alt+", "M-");
  const prefixList = () => (Array.isArray(config.prefix) ? config.prefix : [config.prefix]).filter(Boolean);

  // Kitty graphics inline: when the outer terminal speaks the protocol
  // (Ghostty, Kitty), the newest image of the focused pane is drawn over it.
  // Other terminals get the marker row and prefix i (open in the viewer).
  // Inline images (config.images = "inline", Ghostty/Kitty only).
  // tsm owns every placement in the outer terminal. Each frame it works out
  // the full set it wants (every image of every pane on screen, at its cell,
  // cropped to the pane rect) and only when that set differs from what is up:
  // delete ALL placements (a=d,d=a: image data stays uploaded) and place the
  // set again. Nothing is drawn for a pane that is not on screen, nothing
  // extends outside a pane, and nothing is left behind on focus change,
  // scroll or resize. Uploads (a=t, no display) happen once per image.
  const gfxGid = new Map();      // "pane:imgId" -> numeric kitty image id here
  const gfxUploaded = new Set(); // keys uploaded to the outer terminal
  const gfxPending = new Set();
  let gfxNext = 700000;
  let gfxShown = "";             // placement set last drawn (string key); "\u0000" = redraw all
  // Kitty: what is placed in the outer terminal now, "pane:imgId" -> the placing sequence.
  // Each picture has one placement with a fixed placement id (p=1 under its own image id),
  // so placing it again moves it, and only changes are sent (herdr does the same).
  let gfxPlaced = new Map();
  let gfxWant = new Map();
  const kittyGfx = () => /^(ghostty|kitty)$/i.test(process.env.TERM_PROGRAM || "") || /kitty/i.test(process.env.TERM || "");
  // Windows Terminal (1.22+) draws Sixel, not Kitty graphics. TSM_SIXEL=1
  // forces Sixel elsewhere (another Sixel terminal).
  const sixelGfx = () => !kittyGfx() && (!!process.env.WT_SESSION || process.env.TSM_SIXEL === "1");
  const inlineImages = () => config.images === "inline" && (kittyGfx() || sixelGfx());
  const sixelCache = new Map(); // "pane:id:cols:rows:x:y:w:h" -> sixel string
  const sixelData = new Map();  // "pane:id" -> base64 PNG
  let sixelRows = new Set();    // window rows a Sixel picture currently covers
  let sixelMod = null;
  const cellPx = { w: 9, h: 18 }; // updated from the terminal's CSI 16 t reply
  /** Upload images that visible placements need (async; the frame after the upload places them). */
  function syncImage() {
    if (!inlineImages()) return;
    for (const r of visibleRects()) {
      for (const pl of placements.get(r.id) || []) {
        const key = r.id + ":" + pl.id;
        if (gfxUploaded.has(key) || gfxPending.has(key)) continue;
        gfxPending.add(key);
        call("tsm.image.get", { pane: r.id, id: pl.id }).then(async (res) => {
          gfxPending.delete(key);
          const gid = gfxGid.get(key) ?? (gfxNext++);
          gfxGid.set(key, gid);
          if (sixelGfx()) { sixelMod ||= await import("./sixel.mjs"); sixelData.set(key, res.data); }
          else out.write(`${ESC}_Ga=t,f=100,q=2,i=${gid};${res.data}${ESC}\\`); // upload only, no placement
          gfxUploaded.add(key);
          markDirty();
        }).catch(() => gfxPending.delete(key));
      }
    }
  }
  /** Pane rects on screen in window cells: { id, x, y, w, h }. */
  function visibleRects() {
    if (!focus || overlay || popup || scratch) return [];
    const top = TOP(), px = paneX();
    const rs = split() ? view.rects : [focusRect()];
    return rs.filter((r) => r.id).map((r) => ({ id: r.id, x: px + r.x, y: top + r.y, w: r.w, h: r.h }));
  }
  /** The placement escape sequences wanted now (no delete), or "" for none. */
  let nextSixelRows = new Set();
  function gfxPlacements() {
    nextSixelRows = new Set();
    gfxWant = new Map();
    if (!inlineImages()) return "";
    // Scrolled back (scroll / copy mode, wheel in a split): pictures move with the
    // text. A placement's row is on the pane's live screen; the view shows it
    // `back` rows lower (before 0.5.32 they disappeared, then came back on the wrong rows).
    let seq = "";
    for (const r of visibleRects()) {
      const vt = r.id === focus ? mirror : others.get(r.id);
      const back = vt ? Math.max(0, (vt.baseTop ?? 0) - (vt.viewTop ?? 0)) : 0;
      const ims = images.get(r.id) || [];
      for (const pl of placements.get(r.id) || []) {
        const gid = gfxGid.get(r.id + ":" + pl.id);
        if (gid == null || !gfxUploaded.has(r.id + ":" + pl.id)) continue;
        const im = ims.find((x) => x.id === pl.id) || {};
        let cols = pl.c || im.w || 0, rows = pl.r || im.h || 0;
        if (!cols || !rows) continue;
        // Cell box of the image, then clip it to the pane rect.
        const left = pl.col | 0, topRow = (pl.row | 0) + back;
        if (topRow >= r.h || left >= r.w || topRow + rows <= 0 || left + cols <= 0) continue;
        const cut = { top: Math.max(0, -topRow), bottom: Math.max(0, topRow + rows - r.h), left: Math.max(0, -left), right: Math.max(0, left + cols - r.w) };
        // Source rectangle in pixels: the one the pane gave (pi crops a
        // partly scrolled image itself), or the whole image.
        const pxW = im.pxW || 0, pxH = im.pxH || 0;
        let sx = pl.x ?? 0, sy = pl.y ?? 0, sw = pl.w ?? (pxW ? pxW - sx : 0), sh = pl.h ?? (pxH ? pxH - sy : 0);
        if (cut.top || cut.bottom || cut.left || cut.right) {
          // Cut further where the pane edge hides it; needs the pixel size.
          if (!sw || !sh) continue;
          const fy0 = cut.top / rows, fy1 = cut.bottom / rows, fx0 = cut.left / cols, fx1 = cut.right / cols;
          sy += Math.round(sh * fy0); sh = Math.max(1, Math.round(sh * (1 - fy0 - fy1)));
          sx += Math.round(sw * fx0); sw = Math.max(1, Math.round(sw * (1 - fx0 - fx1)));
          rows -= cut.top + cut.bottom; cols -= cut.left + cut.right;
        }
        if (rows <= 0 || cols <= 0) continue;
        const crop = (pl.x != null || pl.y != null || pl.w != null || pl.h != null || cut.top || cut.bottom || cut.left || cut.right) && sw && sh ? `,x=${sx},y=${sy},w=${sw},h=${sh}` : "";
        const row = r.y + topRow + cut.top, col = r.x + left + cut.left;
        if (sixelGfx()) {
          const key = r.id + ":" + pl.id, data = sixelData.get(key);
          if (!data || !sixelMod) continue;
          const src = crop ? { x: sx, y: sy, w: sw, h: sh } : {};
          const ck = `${key}:${cols}:${rows}:${src.x ?? ""}:${src.y ?? ""}:${src.w ?? ""}:${src.h ?? ""}:${cellPx.w}x${cellPx.h}`;
          let six = sixelCache.get(ck);
          if (!six) {
            six = sixelMod.pngToSixel(data, { cols, rows, cellW: cellPx.w, cellH: cellPx.h, ...src }) || "";
            if (sixelCache.size > 40) sixelCache.clear();
            sixelCache.set(ck, six);
          }
          if (six) { seq += `${ESC}[${row + 1};${col + 1}H${six}`; for (let k = 0; k < rows; k++) nextSixelRows.add(row + k); }
          continue;
        }
        const one = `${ESC}[${row + 1};${col + 1}H${ESC}_Ga=p,i=${gid},p=1,c=${cols},r=${rows}${crop},C=1,q=2${ESC}\\`;
        gfxWant.set(gid, one);
        seq += one;
      }
    }
    return seq;
  }
  /** Placements to emit this frame: "" when nothing changed. */
  function gfxFrame() {
    const forced = gfxShown === "\u0000";
    const want = gfxPlacements();
    if (want === gfxShown) return "";
    gfxShown = want;
    if (sixelGfx()) {
      // A Sixel is part of the cells. Rows a picture covered and no longer
      // does: repaint their text next frame.
      for (const y of sixelRows) if (!nextSixelRows.has(y) && prevRows[y] !== undefined) { prevRows[y] = undefined; markDirty(); }
      sixelRows = nextSixelRows;
      return want;
    }
    // Forced redraw (cleared screen, cell size changed): all off, then the wanted set.
    if (forced) { gfxPlaced = gfxWant; return `${ESC}_Ga=d,d=a,q=2${ESC}\\` + want; }
    // Otherwise only the changes: remove what is no longer wanted, (re)place what moved.
    let s = "";
    for (const gid of gfxPlaced.keys()) if (!gfxWant.has(gid)) s += `${ESC}_Ga=d,d=i,i=${gid},p=1,q=2${ESC}\\`;
    for (const [gid, one] of gfxWant) if (gfxPlaced.get(gid) !== one) s += one;
    gfxPlaced = gfxWant;
    return s;
  }
  /** Leaving the terminal (detach, re-exec): no image of ours stays on it. */
  function gfxClearAll() {
    if (!gfxUploaded.size && !gfxShown) return "";
    gfxShown = ""; gfxPlaced = new Map(); gfxUploaded.clear(); sixelData.clear(); sixelCache.clear();
    return sixelGfx() ? "" : `${ESC}_Ga=d,d=A,q=2${ESC}\\`; // Sixel: the screen is cleared on exit anyway
  }
  function openImage() {
    const ims = images.get(focus); if (!ims?.length) return;
    call("tsm.image.open", { pane: focus, id: ims[ims.length - 1].id }).then((r) => {
      if (!r.cmd) return setFlash(`image saved: ${r.file}`);
      spawn(r.cmd[0], r.cmd[1], { detached: true, stdio: "ignore" }).unref();
      setFlash("image opened");
    }).catch((e) => setFlash(String(e.message || e)));
  }
  function statusRow() {
    const p = panes.find((x) => x.id === focus);
    let left;
    if (renaming) left = `${fg(T.accent)} rename ${fg(T.dim)}· Enter save · Esc cancel · empty = automatic name`;
    else if (overlay?.kind === "input") left = `${fg(T.accent)} ${overlay.label}: ${fg(T.text)}${overlay.value}█`;
    else if (overlay?.kind === "confirm") {
      left = `${fg(T.blocked)} ${overlay.label} ${bg(T.selBg)}${fg(T.blocked)} yes ${bg(T.barBg)} ${bg(T.selBg)}${fg(T.text)} no ${bg(T.barBg)}`;
      const x = 1 + strWidth(overlay.label) + 1;
      hits.push({ y: rows - 1, x0: x, x1: x + 5, act: "confirm:yes", btn: 0 }, { y: rows - 1, x0: x + 6, x1: x + 10, act: "confirm:no", btn: 0 });
    }
    else if (panes.find((x) => x.id === focus)?.state === "blocked" && !prefixArmed && !flash) {
      const q = panes.find((x) => x.id === focus);
      const label = ` ◆ ${q.msg || "waiting for approval"} `;
      left = `${fg(T.blocked)}${label}${bg(T.selBg)}${fg(T.done)} approve ${bg(T.barBg)} ${bg(T.selBg)}${fg(T.blocked)} deny ${bg(T.barBg)}`;
      const x = strWidth(label);
      hits.push({ y: rows - 1, x0: x, x1: x + 9, act: "approve", btn: 0 }, { y: rows - 1, x0: x + 10, x1: x + 16, act: "deny", btn: 0 });
    }
    else if (prefixArmed) left = `${fg(T.accent)} ${keyName(config.prefix)} …`;
    else if (copy) {
      const b = bufOf(mirror);
      const pos = b ? `${Math.max(0, b.baseY - b.viewportY)}/${b.baseY}` : "";
      left = copy.search ? `${fg(T.accent)} ${copy.search.dir > 0 ? "/" : "?"}${fg(T.text)}${copy.search.q}█` : copy.msg ? `${fg(T.blocked)} ${copy.msg}` : `${fg(T.working)} COPY${copy.sel ? ` · ${copy.sel === "line" ? "LINE" : copy.sel === "block" ? "BLOCK" : "SELECT"}` : ""} ${fg(T.dim)}[${pos}] hjkl w b · v V C-v select · y copy · / ? n search · q exit`;
    }
    else if (scroll) left = `${fg(T.working)} SCROLL ↑↓ PgUp PgDn g G · q exit`;
    else if (flash) left = `${fg(T.text)} ${flash}`;
    else if (pendingWs && !panes.some((q) => q.ws === pendingWs)) left = `${fg(T.dim)} empty space ${wss.find((w) => w.id === pendingWs)?.name || ""} — Enter new agent · s shell · r resume · x close`;
    // The status line is the pane's state only, never a picture hint (pictures show in the pane;
    // prefix i still opens the last one in the system viewer).
    else if (p) left = `${fg(stateColor(p.state))} ${stateGlyph(p.state)} ${p.state}${fg(T.dim)}  ${p.id}${p.sessionId ? " · " + p.sessionId.slice(0, 8) : ""}  ${p.cwd || ""}${p.title ? "  — " + p.title : ""}`;
    else left = `${fg(T.dim)} no panes — Enter new agent · r resume · q quit`;
    // Right side: the active prefix (all of them, so a prefix another app
    // grabs, like 1Password's Ctrl+\ on Windows, is not a mystery) as a help
    // button, then + (new space).
    const pre = prefixList().map(keyName).join(" / ");
    const right = config.showPrefix === false ? [[" + ", "newWs"]] : [[` ${pre} ? `, "help"], [" + ", "newWs"]];
    let rs = "", rw = 0;
    for (const [l, act] of right) { rs += act === "help" ? `${fg(T.dim)}${l}${bg(T.barBg)} ` : `${bg(T.selBg)}${fg(T.accent)}${l}${bg(T.barBg)} `; rw += strWidth(l) + 1; }
    let rx = cols - rw;
    for (const [l, act] of right) { hits.push({ y: rows - 1, x0: rx, x1: rx + strWidth(l), act, btn: 0 }); rx += strWidth(l) + 1; }
    const plain = left.replace(/\x1b\[[0-9;:?]*[a-zA-Z]/g, "");
    const lw = strWidth(plain);
    if (lw > cols - rw) left = fit(plain, cols - rw);
    return `${bg(T.barBg)}${left}${fg(T.dim)}${" ".repeat(Math.max(0, cols - rw - Math.min(lw, cols - rw)))}${rs}${ESC}[0m`;
  }

  function overlayRows() {
    if (!overlay || !["sessions", "help", "profiles", "menu", "find"].includes(overlay.kind)) return null;
    const w = paneCols(), h = paneRows();
    const lines = [];
    const pad = (s) => `${bg(T.barBg)}${s}${ESC}[0m`;
    if (overlay.kind === "help") {
      const pre = keyName(config.prefix);
      const b = Object.entries(config.bindings).map(([k, a]) => `  ${pre} ${k}  ${a}`);
      const d = Object.entries(config.keys).filter(([, a]) => !a.startsWith("select:")).map(([k, a]) => `  ${keyName(k)}  ${a}`);
      const all = ["", `  ${fg(T.accent)}tsm keys${fg(T.text)}`, "", ...b, ...d, `  M-1..9  select pane`, "", `  config: ~/.config/tsm/config.json  (tsm reload)`, "", `  any key closes`];
      for (const l of all) lines.push(pad(fg(T.text) + fit(l.replace(/\x1b\[[0-9;]*m/g, ""), w)));
      for (let y = 0; y < h; y++) hit(y, 0, w, "close");
    } else if (overlay.kind === "find") {
      const items = overlay.items;
      lines.push(pad(`${fg(T.accent)}${fit(`  go to  ${items.length} · spaces, tabs, panes   ↑↓ Enter · Esc · type to filter`, w)}`));
      lines.push(pad(`${fg(T.text)}${fit(`  › ${overlay.query}█`, w)}`));
      lines.push(pad(fg(T.border) + "─".repeat(w)));
      hit(0, 0, w, "close");
      const listH = h - lines.length;
      if (overlay.sel < overlay.top) overlay.top = overlay.sel;
      if (overlay.sel >= overlay.top + listH) overlay.top = overlay.sel - listH + 1;
      for (let i = overlay.top; i < Math.min(items.length, overlay.top + listH); i++) {
        const e = items[i], sel = i === overlay.sel;
        hit(lines.length, 0, w, `pick:${i}`);
        const kindW = 6, stW = 9;
        const ind = e.kind === "space" ? "" : e.kind === "tab" ? "  " : e.inTab ? "    " : "  ";
        const st = e.state ? `${fg(stateColor(e.state))}${stateGlyph(e.state)} ${fit(e.state, stW - 2)}` : " ".repeat(stW);
        const label = hl(fit(ind + e.label, Math.max(10, Math.floor(w * 0.45))), (e.match || []).map((i) => i + ind.length), sel);
        const rest = fit(e.detail || "", Math.max(0, w - 3 - kindW - stW - Math.floor(w * 0.45) - 2));
        lines.push(`${sel ? bg(T.selBg) : bg(T.barBg)}${fg(sel ? T.accent : T.dim)}${sel ? " › " : "   "}${fit(e.kind, kindW)}${st}${label} ${fg(T.dim)}${rest} ${ESC}[0m`);
      }
      if (!items.length) lines.push(pad(fg(T.dim) + fit("  nothing matches", w)));
    } else if (overlay.kind === "profiles" || overlay.kind === "menu") {
      const menu = overlay.kind === "menu";
      lines.push(pad(fg(T.accent) + fit(menu ? `  ${overlay.title}  (click, or ↑↓ Enter · Esc)` : "  new pane — pick a profile  (click, or ↑↓ Enter · Esc)", w)));
      lines.push(pad(fg(T.border) + "─".repeat(w)));
      overlay.items.forEach((k, i) => {
        const sel = i === overlay.sel;
        hit(lines.length, 0, w, `pick:${i}`);
        if (menu) { lines.push(`${sel ? bg(T.selBg) : bg(T.barBg)}${fg(sel ? T.accent : T.text)}${fit(`  ${sel ? "›" : " "} ${k.label}`, w)}${ESC}[0m`); return; }
        lines.push(`${sel ? bg(T.selBg) : bg(T.barBg)}${fg(sel ? T.accent : T.text)}${fit(`  ${sel ? "›" : " "} ${k}  ${fg(T.dim)}${config.profiles[k].argv.join(" ")}`.replace(/\x1b\[[0-9;]*m/g, ""), w)}${ESC}[0m`);
      });
    } else {
      const items = overlay.items || [];
      lines.push(pad(`${fg(T.accent)}${fit(`  sessions ${overlay.loading ? "(loading…)" : `${items.length}/${overlay.total ?? 0}`}   ↑↓ Enter open · Tab preview · Esc`, w)}`));
      lines.push(pad(`${fg(T.text)}${fit(`  › ${overlay.query}█`, w)}`));
      lines.push(pad(fg(T.border) + "─".repeat(w)));
      hit(0, 0, w, "close");
      const listH = h - lines.length - (overlay.preview ? 8 : 0);
      if (overlay.sel < overlay.top) overlay.top = overlay.sel;
      if (overlay.sel >= overlay.top + listH) overlay.top = overlay.sel - listH + 1;
      for (let i = overlay.top; i < Math.min(items.length, overlay.top + listH); i++) {
        const e = items[i], sel = i === overlay.sel;
        hit(lines.length, 0, w, `pick:${i}`);
        const live = e.pane ? "▶" : " ";
        const when = ago(e.mtime).padStart(4);
        const proj = basename(e.cwd || "") || "~";
        const title = e.name || e.first || "(empty)";
        const meta = `${e.model || ""} ${e.tokens ? Math.round(e.tokens / 1000) + "k" : ""}`.trim();
        const tw = Math.max(10, w - 4 - 5 - 16 - 2 - Math.min(18, meta.length) - 2);
        lines.push(`${sel ? bg(T.selBg) : bg(T.barBg)}${fg(e.pane ? T.done : T.dim)}${sel ? "›" : " "}${live} ${fg(T.dim)}${when} ${fg(T.accent)}${fit(proj, 15)} ${fg(sel ? T.text : T.text)}${fit(title, tw)} ${fg(T.dim)}${fit(meta, Math.min(18, meta.length))}${" ".repeat(Math.max(0, w - (4 + 5 + 16 + tw + 1 + Math.min(18, meta.length))))}${ESC}[0m`);
      }
      while (lines.length < h - (overlay.preview ? 8 : 0)) lines.push(pad(" ".repeat(w)));
      if (overlay.preview) {
        const e = items[overlay.sel];
        lines.push(pad(fg(T.border) + "─".repeat(w)));
        const pv = e ? [`id ${e.id}  ${e.created ? new Date(e.created).toLocaleString() : ""}`, `cwd ${e.cwd}`, `first: ${e.first}`, `last:  ${e.last}`, `file ${e.path}`, `${(e.size / 1e6).toFixed(1)} MB`, ""] : [];
        for (let i = 0; i < 7; i++) lines.push(pad(fg(T.dim) + fit("  " + (pv[i] || ""), w)));
      }
    }
    while (lines.length < h) lines.push(pad(" ".repeat(w)));
    return lines.slice(0, h);
  }

  // Shown when no pane is focused. Its keys work without the prefix.
  const WELCOME = [
    ["enter", "new agent here", "new"],
    ["p", "new pane from a profile…", "newProfile"],
    ["r", "resume a saved session…", "sessions"],
    ["?", "help", "help"],
    ["q", "quit tsm (detach)", "detach"],
  ];
  // Welcome page: built from live config so keys/profiles are always right.
  // Blocks: [title, [ [lhs, rhs, action?], ... ]]. Rows with an action are clickable.
  let sessionCount = null;
  function welcomeBlocks() {
    const pre = keyName(config.prefix);
    const kb = (act) => { const k = Object.keys(config.bindings).find((x) => config.bindings[x] === act); return k ? `${pre} ${k}` : ""; };
    const prof = Object.entries(config.profiles).slice(0, 6).map(([n, v]) => [n === config.defaultProfile ? `${n} *` : n, v.argv.join(" ")]);
    return [
      ["start", WELCOME.map(([k, label, act]) => [k, label, act])],
      ["what tsm does", [
        ["", "keeps agent panes alive when you detach"],
        ["", "live state: ● working  ◆ needs approval"],
        ["", "         ✓ finished   ○ idle"],
        ["", "approve / deny without switching panes"],
        ["", `search & resume ${sessionCount ?? "…"} saved sessions`],
        ["", "panes come back after tsm stop / reboot"],
      ]],
      [`keys  (prefix ${pre}, then)`, [
        [kb("new"), "new agent"], [kb("find"), "go to a space / tab / pane"], [kb("sessions"), "resume a session"], [kb("rename"), "rename pane"], [kb("attention"), "next one that needs you"],
        [kb("approve"), "approve"], [kb("deny"), "deny"], [kb("next"), "next pane"],
        [kb("copy"), "copy mode (v y / q)"], [kb("detach"), "detach"],
        ["M-1..9", "jump to pane"], [`${pre} T < >`, "new tab · prev · next tab"], [`${pre} e`, "scrollback in $EDITOR"], [`${pre} ${pre}`, `send ${pre} to the pane`],
        [`${pre} | / -`, "split right / below"], [`${pre} ←↑↓→`, "focus in a split (h l too)"],
        [`${pre} H L U D`, "narrower wider shorter taller"], [kb("unsplit"), "take pane out of split"],
      ].filter(([k]) => k)],
      ["mouse", [
        ["click", "pane in sidebar · + new · buttons"],
        ["right", "pane menu (rename, kill, move)"],
        ["wheel", "scroll back · over spaces: scroll the list"],
        ["drag │", "sidebar width · between panes: split size"],
        ["click", "a pane in a split focuses it"],
        ["drag ─", "more spaces / more agents"],
        ["drag", "select + copy · double-click copies a word"],
        ["ctrl-click", "open a URL"],
        ["shift", "+drag: terminal selection"],
      ]],
      ["from a shell", [
        ["tsm run", "\"prompt\"  agent, wait, print"],
        ["tsm ls", "panes and their state"],
        ["tsm send", "<pane> <text>"],
        ["tsm wait", "<pane>  until it stops"],
        ["tsm approve", "[pane]  answer an approval"],
        ["tsm stop", "shut down (agents resume)"],
      ]],
      ["profiles  (p to pick)", prof],
      ["config", [
        ["", "~/.config/tsm/config.json"],
        ["", "prefix, keys, profiles, hooks, theme"],
        ["", "apply: tsm reload"],
        ["", `cwd ${process.cwd()}`],
      ]],
    ];
  }

  // Lay blocks into 1 or 2 columns that fit the height. Order is kept; the
  // split point minimises the taller column; when even that does not fit,
  // the least important blocks are dropped (last in DROP first).
  const DROP = ["config", "profiles", "mouse", "from a shell", "what tsm does"];
  function welcomeLayout(w, h) {
    const colW = 48, two = w >= colW * 2 + 4;
    const renderBlock = ([title, items]) => {
      const lw = Math.min(14, Math.max(0, ...items.map(([k]) => strWidth(k))));
      const rows = [{ text: title, col: T.accent, bold: true }];
      for (const [k, v, act] of items) rows.push({ text: k ? `${k.padEnd(lw)}  ${v}` : v, col: act ? T.text : T.dim, key: k ? k.length : 0, keyW: lw, act });
      rows.push({ text: "" });
      return rows;
    };
    const head = [{ text: "tsm — session manager for ta & pi", col: T.accent, bold: true }, { text: "no panes yet · Enter starts an agent here", col: T.dim }, { text: "" }];
    let blocks = welcomeBlocks();
    const fitOnce = () => {
      const r = blocks.map(renderBlock);
      if (!two) { const c = [...head, ...r.flat()]; return { cols: [c], height: c.length - 1 }; }
      let best = null;
      for (let k = 1; k <= r.length; k++) {
        const L = [...head, ...r.slice(0, k).flat()], R = r.slice(k).flat();
        const height = Math.max(L.length, R.length) - 1;
        if (!best || height < best.height) best = { cols: R.length ? [L, R] : [L], height };
      }
      return best;
    };
    let lay = fitOnce();
    for (const name of DROP) {
      if (lay.height <= h) break;
      blocks = blocks.filter(([t]) => !t.startsWith(name));
      lay = fitOnce();
    }
    return { cols: lay.cols, colW: two ? colW : Math.min(w - 2, 60) };
  }

  let welcomeCache = null;
  // Focused pane is parked (not started): a card saying why and what to do,
  // with buttons, instead of an empty screen.
  const parkedInfo = new Map(); // pane id -> { text, herdr: { pane, status } }
  function parkedRow(y, h) {
    const w = paneCols();
    const p = panes.find((q) => q.id === focus);
    if (!p) return " ".repeat(w);
    const info = parkedInfo.get(p.id);
    const sid = (p.sessionId || "").slice(0, 8);
    const title = p.name || p.first || `${p.agent} ${sid}`;
    const lines = [
      { t: title, c: T.accent, b: true },
      { t: `${p.agent || "agent"} · session ${sid}${p.tokens ? ` · ${Math.round(p.tokens / 1000)}k tokens` : ""}`, c: T.dim },
      { t: "" },
    ];
    if (info?.herdr) {
      const busy = !["idle", "done", ""].includes(info.herdr.status);
      lines.push({ t: `This session is still open in herdr (pane ${info.herdr.pane}, ${info.herdr.status || "?"}).`, c: T.text });
      lines.push({ t: "One session can't run in two places at once.", c: T.dim });
      lines.push({ t: "" });
      if (busy) lines.push({ t: "It is working in herdr now — wait for it to finish, then move it.", c: T.working });
      else lines.push({ t: "  [ Enter ]  move it here (closes the herdr pane, resumes it in tsm)", c: T.done, act: "takeover" });
      lines.push({ t: "  [ m ]      move every idle session from herdr at once", c: T.text, act: "takeoverAll" });
    } else if (info) {
      lines.push({ t: info.text, c: T.blocked });
      lines.push({ t: "" });
      lines.push({ t: "  [ Enter ]  try again", c: T.text, act: "takeover" });
    } else {
      lines.push({ t: "starting…", c: T.dim });
    }
    if (p.last) { lines.push({ t: "" }); lines.push({ t: `last message: ${p.last.replace(/\s+/g, " ")}`, c: T.dim }); }
    const top = Math.max(0, Math.floor((h - lines.length) / 2));
    const L = lines[y - top];
    if (!L || !L.t) return " ".repeat(w);
    const x0 = 4;
    if (L.act) hit(y, paneX() + x0, paneX() + w, L.act);
    return `${" ".repeat(x0)}${L.b ? "\x1b[1m" : ""}${fg(L.c || T.text)}${fit(L.t, w - x0)}${ESC}[0m`;
  }
  // A space with no panes: say so and offer what to start in it.
  function emptyWsRow(y, h) {
    const w = paneCols();
    const W = wss.find((x) => x.id === pendingWs);
    const prof = config.defaultProfile;
    const lines = [
      { t: W?.name || "space", c: T.accent, b: true },
      { t: `${W?.cwd || ""} · no panes`, c: T.dim },
      { t: "" },
      { t: `  [ Enter ]  new ${basename(config.profiles[prof]?.argv?.[0] || prof)} here`, c: T.done, act: "emptyNew" },
      { t: "  [ s ]      a shell here", c: T.text, act: "emptyShell" },
      { t: "  [ r ]      resume a saved session here", c: T.text, act: "emptyResume" },
      { t: "  [ x ]      close this space", c: T.dim, act: "emptyClose" },
    ];
    const top = Math.max(0, Math.floor((h - lines.length) / 2));
    const L = lines[y - top];
    if (!L || !L.t) return " ".repeat(w);
    const x0 = 4;
    if (L.act) hit(y, paneX() + x0, paneX() + w, L.act);
    return `${" ".repeat(x0)}${L.b ? "\x1b[1m" : ""}${fg(L.c || T.text)}${fit(L.t, w - x0)}${ESC}[0m`;
  }
  async function emptyAct(what) {
    const W = wss.find((x) => x.id === pendingWs);
    if (!W) return;
    try {
      if (what === "new") await call("tsm.new", { ws: W.id, cwd: W.cwd, profile: config.defaultProfile });
      else if (what === "shell") await call("tsm.new", { ws: W.id, cwd: W.cwd, profile: "shell" });
      else if (what === "resume") { resumeInto = W.id; openSessions(); }
      else if (what === "close") overlay = confirmNow({ label: `close empty space ${W.name}?`, done: () => { pendingWs = null; return call("tsm.ws.close", { ws: W.id }); } });
    } catch (e) { setFlash(e.message); }
    markDirty();
  }
  let resumeInto = null; // space a resume from the empty-space card goes to
  let stayEmpty = null;  // set by the server just before the snapshot that follows a space emptying

  async function takeover(all) {
    try {
      if (all) {
        setFlash("moving idle sessions from herdr…");
        const r = await call("tsm.takeoverAll", {});
        setFlash(`moved ${r.moved.length}${r.skipped.length ? `, ${r.skipped.length} busy in herdr (skipped)` : ""}${r.failed.length ? `, ${r.failed.length} failed` : ""}`);
      } else if (focus) {
        setFlash("moving from herdr…");
        await call("tsm.start", { pane: focus, takeover: true });
        parkedInfo.delete(focus);
        setFlash("moved here");
      }
    } catch (e) { parkedInfo.set(focus, { text: e.message, herdr: null }); setFlash(e.message); }
  }

  function welcomeRow(y, h) {
    const w = paneCols();
    if (y === 0 || !welcomeCache) welcomeCache = welcomeLayout(w, h);
    const { cols: columns, colW } = welcomeCache;
    const height = Math.max(...columns.map((c) => c.length));
    const top = Math.max(0, Math.floor((h - height) / 2));
    const gap = 4;
    const width = columns.length * colW + (columns.length - 1) * gap;
    const x0 = Math.max(0, Math.floor((w - width) / 2));
    let line = " ".repeat(x0), used = x0;
    columns.forEach((c, ci) => {
      const r = c[y - top];
      const cx = x0 + ci * (colW + gap);
      if (used < cx) { line += " ".repeat(cx - used); used = cx; }
      if (!r || !r.text) { line += " ".repeat(colW); used += colW; return; }
      const t = fit(r.text, colW);
      if (r.key) line += `${fg(T.working)}${t.slice(0, r.keyW)}${fg(r.col)}${t.slice(r.keyW)}${ESC}[39m`;
      else line += `${r.bold ? "\x1b[1m" : ""}${fg(r.col)}${t}${ESC}[22;39m`;
      if (r.act) hit(y, paneX() + cx, paneX() + cx + colW, r.act);
      used += colW;
    });
    if (y - top >= height || y < top) line = "";
    return `${line}${" ".repeat(Math.max(0, w - strWidth(line.replace(/\x1b\[[0-9;]*m/g, ""))))}${ESC}[0m`;
  }

  // Floating menu box, positioned at the click and kept on screen.
  function popupBox() {
    const p = popup;
    const inner = Math.min(cols - 4, Math.max(strWidth(p.title) + 2, ...p.items.map((i) => strWidth(i.label) + (i.hint ? strWidth(i.hint) + 3 : 0))) + 2);
    const w = inner + 2, h = p.items.length + 2 + (p.title ? 2 : 0);
    let x = p.x, y = p.y + 1;                       // open just below the pointer
    if (x + w > cols) x = Math.max(0, cols - w);
    if (y + h > rows - 1) y = Math.max(0, p.y - h); // flip above if no room below
    if (y + h > rows - 1) y = Math.max(0, rows - 1 - h);
    const B = `${bg(T.barBg)}${fg(T.border)}`;
    const lines = [];
    lines.push(`${B}╭${"─".repeat(inner)}╮`);
    if (p.title) {
      lines.push(`${B}│${fg(T.accent)}\x1b[1m ${fit(p.title, inner - 1)}\x1b[22m${fg(T.border)}│`);
      lines.push(`${B}├${"─".repeat(inner)}┤`);
    }
    p.items.forEach((it, i) => {
      const sel = i === p.sel;
      const hint = it.hint ? ` ${it.hint} ` : "";
      const label = fit(` ${it.label}`, inner - strWidth(hint));
      const c = it.danger ? T.blocked : sel ? T.accent : T.text;
      lines.push(`${B}│${sel ? bg(T.selBg) : bg(T.barBg)}${fg(c)}${label}${fg(T.dim)}${hint}${bg(T.barBg)}${fg(T.border)}│`);
      hits.push({ y: y + lines.length - 1, x0: x + 1, x1: x + 1 + inner, act: `popup:${i}`, btn: 0 });
    });
    lines.push(`${B}╰${"─".repeat(inner)}╯`);
    hits.push({ y: -1, x0: 0, x1: 0, act: "popup-box", btn: 0, box: { x, y, w, h } });
    return { x, y, w, lines: lines.map((l) => l + `${ESC}[0m`) };
  }

  // Overwrite columns [x, x+w) of a rendered row with `text` (exactly w cells).
  // Keeps the row's colours on both sides; a wide char cut by an edge
  // becomes a space.
  function splice(row, x, w, text) {
    let head = "", tail = "", sgr = "", col = 0, i = 0, padTail = 0;
    const esc = () => { const m = /^\x1b\[[0-9;:?]*[a-zA-Z]/.exec(row.slice(i)); if (!m) return false; if (m[0].endsWith("m")) sgr += m[0]; return m[0]; };
    while (i < row.length && col < x) {
      const e = row[i] === "\x1b" && esc();
      if (e) { head += e; i += e.length; continue; }
      const ch = String.fromCodePoint(row.codePointAt(i)), cw = strWidth(ch);
      i += ch.length;
      if (col + cw > x) { head += " ".repeat(x - col); col += cw; break; } // its right half is under the box
      head += ch; col += cw;
    }
    while (col < x) { head += " "; col++; }
    while (i < row.length && col < x + w) {
      const e = row[i] === "\x1b" && esc();
      if (e) { i += e.length; continue; }
      const ch = String.fromCodePoint(row.codePointAt(i)), cw = strWidth(ch);
      i += ch.length;
      if (col + cw > x + w) padTail = col + cw - (x + w);
      col += cw;
    }
    tail = " ".repeat(padTail) + row.slice(i);
    return `${head}${ESC}[0m${text}${ESC}[0m${sgr}${tail}`;
  }

  function render() {
    frameTimer = null;
    if (gone || !dirty) return;
    dirty = false;
    lastFrame = Date.now();
    // herdr: while a pane is mid-frame (?2026h ... ?2026l), render nothing; the parse of the
    // closing ?2026l marks dirty again. A stuck bracket gets forced after 1 s, and the
    // cursor is hidden meanwhile (herdr: no cursor while synchronized output is active).
    paintSynced = anyPaneSynced();
    if (paintSynced && !paintForce) {
      dirty = true;
      if (cursorOn) { out.write(`${ESC}[?25l`); cursorOn = false; }
      // Safety net for a program that died mid-frame (herdr's VT also clears the mode on a
      // resize): after 5 s the stuck mode is cleared and the screen painted anyway.
      if (!syncFallback) syncFallback = setTimeout(() => {
        syncFallback = null;
        const ts = [mirror, scratch?.term, ...(split() ? view.rects.map((r) => others.get(r.id)) : [])];
        for (const t of ts) if (inSync(t)) t.write(`${ESC}[?2026l`);
        markDirty();
      }, 5000);
      return;
    }
    if (!paintSynced && syncFallback) { clearTimeout(syncFallback); syncFallback = null; }
    paintForce = false;
    const h = paneRows(), sw = sideW(), px = paneX(), top = TOP(), full = rows - 1;
    hits = [];
    hitOx = px ? 0 : paneCols() + 1; hitOy = 0;
    const side = sw ? sidebarRows(full) : null;
    hitOx = px; hitOy = top;
    const ov = overlayRows();
    hitOx = 0; hitOy = 0;
    const bar0 = top ? (mobile() ? switcherRow() : tabBarRow()) : null;
    const cell = null;
    const rowsOut = [];
    for (let sy = 0; sy < full; sy++) {
      const y = sy - top;
      hitOy = top;
      if (y < 0) {
        const bar = `${fg(T.border)}│${ESC}[0m`;
        rowsOut.push(!sw ? bar0 : px ? side[sy] + bar + bar0 : bar0 + bar + side[sy]);
        continue;
      }
      const isParked = !ov && panes.find((q) => q.id === focus)?.state === "parked";
      const emptyWs = !ov && pendingWs && wss.some((w) => w.id === pendingWs) && !panes.some((q) => q.ws === pendingWs);
      if (emptyWs) { const er = emptyWsRow(y, h); if (!sw) rowsOut.push(er); else if (px) rowsOut.push(side[sy] + `${fg(T.border)}│${ESC}[0m` + er); else rowsOut.push(er + `${fg(T.border)}│${ESC}[0m` + side[sy]); continue; }
      const pr = ov ? ov[y] : isParked && !split() ? parkedRow(y, h) : mirror && split() ? splitRow(y) : mirror ? paneRow(y, cell) : welcomeRow(y, h);
      const bar = `${fg(dragging === "width" ? T.accent : T.border)}${dragging === "width" ? "┃" : "│"}${ESC}[0m`;
      if (!sw) rowsOut.push(pr);
      else if (px) rowsOut.push(side[sy] + bar + pr);
      else rowsOut.push(pr + bar + side[sy]);
    }
    hitOy = 0;
    // Scrollbar on the focused pane's right edge while scrolled back (herdr:
    // only shown when there is real scrollback). Click/drag on it jumps.
    sbar = null;
    if (mirror && !ov && config.scrollbar !== false) {
      const b = bufOf(mirror);
      if (b.baseY > 0 && b.viewportY < b.baseY) {
        const fr = focusRect();
        const total = b.baseY + fr.h, thumbH = Math.max(1, Math.round((fr.h * fr.h) / total));
        const thumbY = Math.round((b.viewportY / Math.max(1, b.baseY)) * (fr.h - thumbH));
        const sx = px + fr.x + fr.w - 1;
        for (let yy = 0; yy < fr.h; yy++) {
          const on = yy >= thumbY && yy < thumbY + thumbH;
          rowsOut[top + fr.y + yy] = splice(rowsOut[top + fr.y + yy], sx, 1, `${fg(on ? T.accent : T.border)}${on ? "┃" : "│"}${ESC}[0m`);
        }
        sbar = { x: sx, y0: top + fr.y, h: fr.h, thumbH };
      }
    }
    // The scratch terminal floats over the pane area: a box, centered.
    if (scratch) {
      const bw = Math.min(scratch.term.cols + 2, paneCols()), bh = Math.min(scratch.term.rows + 2, paneRows());
      const bx = paneX() + Math.max(0, Math.floor((paneCols() - bw) / 2)), by = TOP() + Math.max(0, Math.floor((paneRows() - bh) / 2));
      const edge = (l, m, r, inner) => `${fg(T.accent)}${l}${fg(T.border)}${m}${fg(T.accent)}${r}${ESC}[0m`;
      rowsOut[by] = splice(rowsOut[by], bx, bw, edge("┌", "─".repeat(bw - 2), "┐"));
      for (let i = 0; i < bh - 2; i++) rowsOut[by + 1 + i] = splice(rowsOut[by + 1 + i], bx, bw, `${fg(T.accent)}│${ESC}[0m${paneRow(i, null, scratch.term, bw - 2)}${fg(T.accent)}│${ESC}[0m`);
      rowsOut[by + bh - 1] = splice(rowsOut[by + bh - 1], bx, bw, edge("└", "─".repeat(Math.max(0, bw - 14)) + " prefix f ", "┘"));
    }
    rowsOut.push(statusRow());
    lastToastBoxes = toastBoxes();
    for (const b of lastToastBoxes) b.lines.forEach((l, i) => { rowsOut[b.y + i] = splice(rowsOut[b.y + i], b.x, b.w, l); });
    if (popup) {
      const box = popupBox();
      box.lines.forEach((l, i) => { const yy = box.y + i; if (yy < rowsOut.length) rowsOut[yy] = splice(rowsOut[yy], box.x, box.w, l); });
    }
    let s = `${ESC}[?2026h${ESC}[?25l`;
    let rowsChanged = false;
    for (let y = 0; y < rowsOut.length; y++) {
      if (prevRows[y] === rowsOut[y]) continue;
      s += `${ESC}[${y + 1};1H${ESC}[0m${rowsOut[y]}${ESC}[0m`;
      if (sixelRows.has(y)) rowsChanged = true;
    }
    prevRows = rowsOut;
    // Sixel pictures live in the cells: a text row repainted under one erased
    // that part of it, so draw the pictures again this frame.
    if (rowsChanged) gfxShown = "\u0000";
    // Cursor
    let curPos = `${ESC}[?25l`;
    cursorOn = false;
    if (!(overlay || popup || renaming || scroll || !mirror)) {
      const cur = mirror.cursor, hidden = mirror.modes.cursorHidden;
      const fr = focusRect(), cs = curStep(cur, hidden, Date.now());
      if (curTimer) { clearTimeout(curTimer); curTimer = null; }
      if (cs.nextAt) { curTimer = setTimeout(() => { curTimer = null; markDirty(); }, Math.max(1, cs.nextAt - Date.now())); curTimer.unref?.(); }
      if (cs.show) {
        curPos = `${ESC}[${top + fr.y + cs.y + 1};${px + fr.x + cs.x + 1}H${ESC}[?25h`;
        cursorOn = true;
      } else if (cs.nextAt) curPos = `${ESC}[${top + fr.y + cur.y + 1};${px + fr.x + cur.x + 1}H`;
    } else curReset();
    s += curPos;
    // Inline images: only when the wanted placement set changed (see gfxFrame).
    { const g = gfxFrame(); if (g) s += g + curPos; }
    s += `${ESC}[?2026l`;
    out.write(s);
    syncModes();
    syncTitle();
  }

  // Outer terminal window / tab title (herdr ui.window_title): space · agent,
  // with ◆N when agents need you. config.windowTitle = false leaves it alone.
  let lastTitle = null;
  function syncTitle() {
    if (config.windowTitle === false) return;
    const p = panes.find((q) => q.id === focus);
    const W = wss.find((w) => w.id === (pendingWs || p?.ws));
    const need = panes.filter((q) => q.state === "blocked").length;
    const sess = process.env.TSM_SESSION && process.env.TSM_SESSION !== "default" ? `[${process.env.TSM_SESSION}]` : "";
    let t;
    if (typeof config.windowTitle === "string" && config.windowTitle) {
      // herdr ui.window_title: {hostname} {workspace} {tab} {pane} {terminal_title}, plus {attention} (◆N).
      const tab = tabList.find((x) => x.id === p?.tab);
      const vals = { hostname: hostname().replace(/\.local$/, ""), workspace: W?.name || "", tab: tab?.name || "", pane: p?.name || "", terminal_title: p?.title || "", attention: need ? `◆${need}` : "", session: sess };
      t = config.windowTitle.replace(/\{(\w+)\}/g, (m, k) => (k in vals ? vals[k] : m));
    } else {
      t = `tsm${sess}${remoteName() ? "@" + remoteName() : ""}: ` + ([need ? `◆${need}` : "", W?.name, p ? paneLabel(p) : ""].filter(Boolean).join(" · ") || "tsm");
    }
    t = t.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100);
    if (t === lastTitle) return;
    lastTitle = t;
    out.write(`${ESC}]2;${t}\x07`);
  }

  // Mirror the focused pane's input modes on the outer terminal.
  function syncModes() {
    const m = mirror && !overlay && !popup && !renaming ? mirror.modes : {};
    const want = {
      ck: !!m.appCursorKeys, bp: !!m.bracketedPaste || !!renaming, focus: true,
      // tsm itself needs clicks (sidebar, buttons): button+drag tracking is on
      // whenever config.mouse is, regardless of what the pane asked for.
      mouse: config.mouse === false ? (overlay ? "none" : m.mouse || "none") : (m.mouse === "any" && !overlay ? "any" : "drag"),
      kitty: overlay ? 0 : kitty,
    };
    let s = "";
    if (want.ck !== outerModes.ck) s += want.ck ? `${ESC}[?1h` : `${ESC}[?1l`;
    if (want.bp !== outerModes.bp) s += want.bp ? `${ESC}[?2004h` : `${ESC}[?2004l`;
    if (want.focus !== outerModes.focus) s += want.focus ? `${ESC}[?1004h` : `${ESC}[?1004l`;
    if (want.mouse !== outerModes.mouse) {
      s += `${ESC}[?1000l${ESC}[?1002l${ESC}[?1003l`;
      const on = { x10: "9", vt200: "1000", drag: "1002", any: "1003" }[want.mouse];
      if (on) s += `${ESC}[?${on}h${ESC}[?1006h`;
    }
    if (want.kitty !== outerModes.kitty) s += `${ESC}[=${want.kitty};1u`;
    if (s) out.write(s);
    outerModes = want;
  }

  // ---------- input ----------
  // CSI code[:shifted[:base]] [; mods[:event]] [; text] u
  const KITTY_RE = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d*)(?::(\d))?)?(?:;[\d:]*)?u/;
  function parseKitty(s) {
    const m = KITTY_RE.exec(s);
    if (!m) return null;
    return { code: Number(m[3] || m[1]), raw: Number(m[1]), mod: Math.max(0, Number(m[4] || 1) - 1), type: m[5] || "1", len: m[0].length };
  }
  // Legacy input on a Russian layout: map the letter to the US key in the same place.
  const RU = "йцукенгшщзхъфывапролджэячсмитьбю";
  const US = "qwertyuiop[]asdfghjkl;'zxcvbnm,.";
  const toUS = (ch) => { const i = RU.indexOf(ch.toLowerCase()); return i < 0 ? ch : ch === ch.toLowerCase() ? US[i] : US[i].toUpperCase(); };
  const kittyMod = (mods) => 1 + (mods.has("shift") ? 1 : 0) + (mods.has("alt") ? 2 : 0) + (mods.has("ctrl") ? 4 : 0);
  function matcher(spec) {
    const arrow = /^(?:(ctrl|alt|shift)\+)?(?:(ctrl|alt|shift)\+)?(up|down|left|right)$/.exec(spec.toLowerCase());
    if (arrow) {
      const mods = new Set([arrow[1], arrow[2]].filter(Boolean));
      const m = 1 + (mods.has("shift") ? 1 : 0) + (mods.has("alt") ? 2 : 0) + (mods.has("ctrl") ? 4 : 0);
      const fin = { up: "A", down: "B", right: "C", left: "D" }[arrow[3]];
      const seqs = [`\x1b[1;${m}${fin}`];
      if (mods.size === 1 && mods.has("alt")) seqs.push(`\x1b\x1b[${fin}`); // iTerm2/Terminal.app legacy
      return (s) => { for (const q of seqs) if (s.startsWith(q)) return q.length; return 0; };
    }
    const legacy = keySeq(spec);
    const parts = spec.toLowerCase().split("+");
    const key = spec.endsWith("+") ? "+" : parts.pop();
    const mods = new Set(parts);
    const code = key.length === 1 ? key.charCodeAt(0) : ({ enter: 13, tab: 9, esc: 27, space: 32, backspace: 127 })[key];
    const want = kittyMod(mods) - 1;
    return (s) => {
      if (s.startsWith(legacy)) return legacy.length;
      const k = code && parseKitty(s);
      return k && k.code === code && k.mod === want && k.type === "1" ? k.len : 0;
    };
  }
  let prefixM, direct, prefixKeys = [];
  function buildKeys() {
    const list = (Array.isArray(config.prefix) ? config.prefix : [config.prefix]).filter(Boolean);
    const ms = list.map(matcher);
    prefixM = (s) => { for (const m of ms) { const l = m(s); if (l) return l; } return 0; };
    prefixKeys = list.map((k) => ({ seq: keySeq(k), name: keyOf(keySeq(k)).name }));
    direct = Object.entries(config.keys).map(([k, a]) => [matcher(k), a]);
  }
  buildKeys();

  /** Decode one key from a chunk (legacy or kitty) to a simple name for commands. */
  function keyOf(s) {
    const kk = parseKitty(s);
    if (kk) {
      const c = kk.code, mod = kk.mod;
      const name = c === 13 ? "enter" : c === 27 ? "esc" : c === 9 ? "tab" : c === 127 ? "backspace" : String.fromCodePoint(c);
      const nm = mod & 1 && name.length === 1 ? name.toUpperCase() : name;
      return { name: mod & 2 && !(mod & 4) && (nm === "backspace" || nm === "b" || nm === "f") ? `M-${nm}` : nm, ctrl: !!(mod & 4), len: kk.len };
    }
    const named = [["\x1b[1;3D", "M-left"], ["\x1b[1;3C", "M-right"], ["\x1b[1;5D", "M-left"], ["\x1b[1;5C", "M-right"], ["\x1bb", "M-b"], ["\x1bf", "M-f"], ["\x1b\x7f", "M-backspace"],
      ["\x1b[A", "up"], ["\x1b[B", "down"], ["\x1bOA", "up"], ["\x1bOB", "down"], ["\x1b[D", "left"], ["\x1b[C", "right"], ["\x1bOD", "left"], ["\x1bOC", "right"], ["\x1b[3~", "delete"], ["\x1b[1~", "home"], ["\x1b[4~", "end"], ["\x1bOH", "home"], ["\x1bOF", "end"], ["\x1b[5~", "pgup"], ["\x1b[6~", "pgdn"], ["\x1b[Z", "S-tab"], ["\x1b[H", "home"], ["\x1b[F", "end"], ["\r", "enter"], ["\t", "tab"], ["\x7f", "backspace"], ["\x08", "backspace"]];
    for (const [q, n] of named) if (s.startsWith(q)) return { name: n, len: q.length };
    if (s === "\x1b") return { name: "esc", len: 1 };
    if (s.startsWith("\x1b[") || s.startsWith("\x1bO")) { const m = /^\x1b[\[O][0-9;:?]*[ -\/]*[@-~]/.exec(s); return { name: "unknown", len: m ? m[0].length : s.length }; }
    const cp = s.codePointAt(0);
    if (cp < 32) return { name: String.fromCharCode(cp + 96), ctrl: true, len: 1 };
    const ch = String.fromCodePoint(cp);
    return { name: ch, len: ch.length };
  }

  function forward(s) { if (scratch) return send(FRAME.J, JSON.stringify({ method: "scratchInput", data: s })); if (focus) send(FRAME.I, s); }

  // Kitty keyboard "report event types" (flag 2, pi-tui asks for flags 7)
  // makes the terminal send key releases (…:3u / …:3A) and repeats (…:2u).
  // A release of a key tsm consumed (prefix, the key after it, direct keys)
  // must not be read as a new key nor leak to the pane on its own.
  const KITTY_EVENT_RE = /^\x1b\[(\d*)(?::\d*)*(?:;\d*:([23]))([u~A-Za-z])/;
  const swallowed = new Set();
  function kittyEvent(s) {
    const k = parseKitty(s);
    if (k) return k.type === "2" || k.type === "3" ? { code: String(k.code), type: k.type, len: k.len } : null;
    const m = KITTY_EVENT_RE.exec(s);
    return m ? { code: m[1] || m[3], type: m[2], len: m[0].length } : null;
  }
  function swallow(s) {
    const k = parseKitty(s);
    swallowed.add(k ? String(k.code) : String(toUS(String.fromCodePoint(s.codePointAt(0))).codePointAt(0)));
  }

  // Is the terminal window in front? (focus reports, ?1004). A turn that ends
  // while you are in another app or tab is "out of sight": it gets the sound.
  function onTermFocus(on) {
    if (on === termFocused) return;
    termFocused = on;
    // herdr's ui.redraw_on_focus_gained (default on): back at the window, paint our own
    // surface again from the mirrors - no program is asked to redraw. A terminal or the
    // OS may have left stale pixels there while we were away (a display change, a tab
    // switch); repainting all rows and placing the pictures again clears them.
    if (on) { prevRows = []; gfxShown = "\u0000"; markDirty(); }
    // Back at the window: notices that came while you were away start their time now.
    if (on && toasts.length) { const n = Date.now(); for (const t of toasts) t.at = n; scheduleToasts(); markDirty(); }
    send(FRAME.J, { method: "visible", visible: on });
    if (mirror?.modes?.sendFocusMode) forward(on ? "\x1b[I" : "\x1b[O");
  }
  function onInput(buf) {
    lastInputAt = Date.now(); // full frame rate while you type (see frameGap)
    let s = buf.toString("utf8");
    while (s.length) {
      if (s.startsWith("\x1b[I") || s.startsWith("\x1b[O")) { onTermFocus(s[2] === "I"); s = s.slice(3); continue; }
      // Reply to CSI 16 t (cell size in pixels): CSI 6 ; h ; w t. Sixel pictures are scaled with it.
      { const m = /^\x1b\[6;(\d+);(\d+)t/.exec(s); if (m) { cellPx.h = Number(m[1]) || cellPx.h; cellPx.w = Number(m[2]) || cellPx.w; sixelCache.clear(); gfxShown = "\u0000"; markDirty(); send(FRAME.J, { method: "cellsize", w: cellPx.w, h: cellPx.h }); s = s.slice(m[0].length); continue; } }
      const ev = kittyEvent(s);
      if (ev) {
        // Releases/repeats: drop while tsm owns the keyboard, or when the press was ours.
        const ours = overlay || popup || renaming || scroll || prefixArmed || swallowed.has(ev.code);
        if (ev.type === "3") swallowed.delete(ev.code);
        if (!ours) forward(s.slice(0, ev.len));
        s = s.slice(ev.len);
        continue;
      }
      { const ml = mouseLen(s); if (ml) { onMouse(s.slice(0, ml)); s = s.slice(ml); continue; } }
      if (renaming) {
        if (s.startsWith("\x1b[200~")) { const e = s.indexOf("\x1b[201~"); const end = e < 0 ? s.length : e + 6; renameInsert(s.slice(6, e < 0 ? s.length : e)); s = s.slice(end); continue; }
        const run = /^[^\x00-\x1f\x7f\x1b]+/.exec(s);
        if (run) { renameInsert(run[0]); s = s.slice(run[0].length); continue; }
        const k = keyOf(s); swallow(s); s = s.slice(k.len); renameKey(k); continue;
      }
      if (popup) { const k = keyOf(s); swallow(s); s = s.slice(k.len); popupKey(k); continue; }
      if (overlay) { const k = keyOf(s); swallow(s); s = s.slice(k.len); overlayKey(k); continue; }
      if (copy) { const k = keyOf(s); swallow(s); s = s.slice(k.len); copyKey(k); continue; }
      if (scroll) { const k = keyOf(s); swallow(s); s = s.slice(k.len); scrollKey(k); continue; }
      if (prefixArmed) {
        const k = keyOf(s); swallow(s); s = s.slice(k.len);
        prefixArmed = false;
        inputRestore();

        if (!config.bindings[k.name] && [...k.name].length === 1) k.name = toUS(k.name);
        const act = config.bindings[k.name];
        const pk = prefixKeys.find((x) => x.name === k.name);
        if (k.ctrl && pk) forward(pk.seq); // prefix twice sends it through
        else if (act && !k.ctrl) action(act);
        else if (/^[1-9]$/.test(k.name)) action(`select:${k.name}`);
        markDirty();
        continue;
      }
      const pl = prefixM(s);
      if (!pl && pendingWs && wss.some((w) => w.id === pendingWs) && !panes.some((q) => q.ws === pendingWs)) {
        // Empty-space card: Enter new agent, s shell, r resume, x close.
        const k = keyOf(s);
        if (!direct.some(([m]) => m(s))) {
          swallow(s); s = s.slice(k.len);
          const n = toUS(k.name);
          if (k.name === "enter") emptyAct("new"); else if (n === "s") emptyAct("shell"); else if (n === "r") emptyAct("resume"); else if (n === "x") emptyAct("close");
          continue;
        }
      }
      if (!pl && focus && panes.find((q) => q.id === focus)?.state === "parked") {
        // Parked pane: no process to type into. Enter = move here, m = move all.
        const k = keyOf(s);
        if (!direct.some(([m]) => m(s))) {
          swallow(s); s = s.slice(k.len);
          if (k.name === "enter") takeover(false);
          else if (toUS(k.name) === "m") takeover(true);
          continue;
        }
      }
      if (!pl && !focus && !mirror) {
        const k = keyOf(s); swallow(s); s = s.slice(k.len);
        const name = toUS(k.name) === "s" ? "r" : k.name; // old key keeps working
        const w = WELCOME.find(([key]) => key === name || (key.length === 1 && toUS(name) === key));
        if (w) action(w[2]);
        else setFlash("no pane — Enter starts an agent, r resumes a session, q quits");
        continue;
      }
      if (pl) { swallow(s); prefixArmed = true; s = s.slice(pl); inputAscii(); markDirty(); continue; }
      // The scratch terminal owns the keyboard, except for the prefix and direct keys above.
      if (scratch) { const k = keyOf(s); swallow(s); forward(s.slice(0, k.len)); s = s.slice(k.len); continue; }
      let hit = false;
      for (const [m, a] of direct) { const l = m(s); if (l) { swallow(s); s = s.slice(l); action(a); hit = true; break; } }
      if (hit) continue;
      const ml = mouseLen(s);
      if (ml) { onMouse(s.slice(0, ml)); s = s.slice(ml); continue; }
      // Forward everything up to the next possible prefix/escape boundary.
      let i = 1;
      while (i < s.length && s[i] !== "\x1b" && !prefixM(s.slice(i)) && !direct.some(([m]) => m(s.slice(i)))) i++;
      forward(s.slice(0, i));
      s = s.slice(i);
    }
  }

  // ---------- mouse ----------
  const MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([mM])/;
  const mouseLen = (s) => MOUSE_RE.exec(s)?.[0].length || 0;
  let pressed = null; // { act } from the press, run on release over the same target

  // Split divider under a pane-area cell, from the layout the server sent.
  function dividerAt(lx, ly) {
    const rs = view.rects;
    // Vertical divider (side by side): the column right after a pane, on its rows.
    const left = rs.find((r) => lx === r.x + r.w && ly >= r.y && ly < r.y + r.h);
    if (left) return borderFor(left.id, "h");
    const above = rs.find((r) => ly === r.y + r.h && lx >= r.x && lx < r.x + r.w);
    if (above) return borderFor(above.id, "v");
    return null;
  }
  // The split of `dir` whose "a" side ends right at this pane: walk the tree.
  function borderFor(id, dir) {
    const rect = { x: 0, y: 0, w: paneCols(), h: paneRows() };
    const { borders } = layoutCompute(view.tree, rect);
    const r = view.rects.find((q) => q.id === id);
    return borders.find((b) => b.dir === dir && (dir === "h" ? b.at === r.x + r.w && r.y >= b.y && r.y < b.y + b.h : b.at === r.y + r.h && r.x >= b.x && r.x < b.x + b.w)) || null;
  }

  function hitAt(x, y, btn) {
    for (let i = hits.length - 1; i >= 0; i--) {
      const h = hits[i];
      if (h.y === y && x >= h.x0 && x < h.x1 && h.btn === btn) return h.act;
    }
    return null;
  }

  // ---- toasts ----
  const TOAST_MS = { done: 6000, blocked: 15000, info: 6000 };
  function toastCfg() { return config.toasts === false ? null : { max: 3, ...(typeof config.toasts === "object" ? config.toasts : {}) }; }
  /** Compare the old and new pane lists: a state change to done/blocked on a pane you are not looking at makes a toast. */
  function toastsFrom(prev, next) {
    if (!toastCfg() || !prev.length) return;
    const was = new Map(prev.map((p) => [p.id, p.state]));
    for (const p of next) {
      const before = was.get(p.id);
      // A pane that left done/blocked (you opened it, or it moved on): its toast goes.
      if (before !== p.state && !["done", "blocked"].includes(p.state)) dropToast(p.id);
      if (before === undefined || before === p.state) continue;
      if (p.state !== "done" && p.state !== "blocked") continue;
      if (watching(p.id)) continue;
      const W = wss.find((w) => w.id === p.ws);
      const who = paneLabelFor(p, next);
      addToast({ pane: p.id, kind: p.state, title: p.state === "blocked" ? `◆ ${who} needs you` : `✓ ${who} finished`,
        // The agent's name (ta, claude, …) only with toasts.agent on (default off: one agent, no news).
        body: p.state === "blocked" ? (p.msg || "approval or a question") : [W?.name !== who ? W?.name : "", toastCfg().agent ? (p.agent === "tim-agent" ? "ta" : p.agent) : ""].filter(Boolean).join(" · ") });
    }
    for (const t of toasts) if (t.pane && !next.some((p) => p.id === t.pane)) dropToast(t.pane);
  }
  function watching(id) {
    if (!termFocused) return false;
    if (id === focus && !overlay) return true;
    return !!(view?.rects?.some((r) => r.id === id) && split() && !overlay);
  }
  function paneLabelFor(p, list) { const save = panes; panes = list; try { return paneLabel(p); } finally { panes = save; } }
  function addToast(t) {
    const cfg = toastCfg(); if (!cfg) return;
    if (t.pane) toasts = toasts.filter((x) => x.pane !== t.pane);
    toasts.push({ ...t, key: Math.random().toString(36).slice(2), at: Date.now() });
    while (toasts.length > cfg.max) toasts.shift();
    scheduleToasts(); markDirty();
  }
  function dropToast(paneId) { const n = toasts.length; toasts = toasts.filter((t) => t.pane !== paneId); if (toasts.length !== n) markDirty(); }
  function scheduleToasts() {
    clearTimeout(toastTimer);
    if (!toasts.length) return;
    const now = Date.now();
    const next = Math.min(...toasts.map((t) => t.at + (TOAST_MS[t.kind] || 6000))) - now;
    toastTimer = setTimeout(() => {
      // Away from the window: keep them until you are back (their time restarts then).
      if (!termFocused) { scheduleToasts(); return; }
      const n = Date.now(); toasts = toasts.filter((t) => n < t.at + (TOAST_MS[t.kind] || 6000)); markDirty(); scheduleToasts();
    }, Math.max(termFocused ? 50 : 2000, next));
    toastTimer.unref?.();
  }
  /** Boxes: right-aligned in the pane area, stacked from the top. Returns [{ x, y, w, lines, toast }]. */
  function toastBoxes() {
    if (!toasts.length || overlay) return [];
    const px = paneX(), pw = paneCols();
    const w = Math.min(Math.max(24, Math.floor(pw * 0.4)), 46, pw - 2);
    if (w < 16) return [];
    const boxes = []; let y = TOP();
    for (const t of [...toasts].reverse()) {
      const col = t.kind === "blocked" ? T.blocked : t.kind === "done" ? T.done : T.accent;
      const inner = w - 2;
      const lines = [
        `${bg(T.selBg || T.barBg)}${fg(col)}╭${"─".repeat(inner)}╮${ESC}[0m`,
        `${bg(T.selBg || T.barBg)}${fg(col)}│${"\x1b[1m"}${fit(" " + t.title, inner - 2)}\x1b[22m${fg(T.dim)} ×${fg(col)}│${ESC}[0m`,
      ];
      if (t.body) lines.push(`${bg(T.selBg || T.barBg)}${fg(col)}│${fg(T.text)}${fit(" " + t.body, inner)}${fg(col)}│${ESC}[0m`);
      lines.push(`${bg(T.selBg || T.barBg)}${fg(col)}╰${fit(t.pane ? "─ click to open " : "", inner).replace(/ /g, "─").replace("─click─to─open─", " click to open ")}╯${ESC}[0m`);
      if (y + lines.length > rows - 1) break;
      boxes.push({ x: px + pw - w - 1, y, w, lines, toast: t });
      y += lines.length;
    }
    return boxes;
  }

  function onMouse(seq) {
    const m = MOUSE_RE.exec(seq);
    const code = Number(m[1]), X = Number(m[2]), Y = Number(m[3]), release = m[4] === "m";
    const x = X - 1, y = Y - 1;               // 0-based screen cell
    const motion = !!(code & 32), wheel = !!(code & 64);
    const btn = code & 3;
    if (!release && !motion && !wheel) lastClick = { x, y };
    if (renaming && !release && !motion && !wheel) {
      const a = hitAt(x, y, 0);
      if (a === `renamefield:${renaming.id}`) {
        // Click inside the field moves the cursor.
        const fx = x - (paneX() ? 0 : paneCols() + 1) - NAME_X;
        const start = Math.max(0, renaming.cur - (sideW() - NAME_X - 1) + 1);
        renaming.cur = Math.max(0, Math.min([...renaming.value].length, start + fx));
        markDirty();
        return;
      }
      if (a !== "noop") endRename(true);
      return;
    }
    if (renaming) return;
    if (!popup && !wheel && !motion && btn === 0) {
      const b = lastToastBoxes.find((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.lines.length);
      if (b) {
        if (!release) return;            // act on release
        toasts = toasts.filter((t) => t !== b.toast); scheduleToasts(); markDirty();
        const closeX = x >= b.x + b.w - 3 && y === b.y + 1;
        if (!closeX && b.toast.pane && panes.some((p) => p.id === b.toast.pane)) select(b.toast.pane);
        return;
      }
    }
    if (popup) {
      if (wheel) { popup.sel = Math.max(0, Math.min(popup.items.length - 1, popup.sel + (btn === 0 ? -1 : 1))); markDirty(); return; }
      if (motion) { const a = hitAt(x, y, 0); if (a?.startsWith("popup:")) { const i = Number(a.slice(6)); if (i !== popup.sel) { popup.sel = i; markDirty(); } } return; }
      if (!release) return;               // act on release
      const a = hitAt(x, y, 0);
      if (a?.startsWith("popup:")) return runPopup(Number(a.slice(6)));
      const box = hits.find((h) => h.act === "popup-box")?.box;
      const inside = box && x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
      if (!inside) { popup = null; markDirty(); } // click outside closes
      return;
    }
    // Dragging a border: the │ between sidebar and pane (width), or the ─
    // under the spaces (how many spaces show). Motion arrives with button 0
    // held (mode 1002); release ends it and saves.
    if (dragging) {
      if (motion || !release) {
        if (dragging === "width") {
          const w = config.sidebar.position === "right" ? cols - 1 - x : x;
          if (clampSide(w) !== sideW()) { ui.sidebarWidth = clampSide(w); relayout(); }
        } else {
          // The line sits right under the last space row: row y means y - 1 spaces.
          const h = rows - 1, frac = Math.max(0, Math.min(1, (y - 1) / Math.max(1, h - 4)));
          if (Math.abs(frac - (ui.spacesFrac ?? 0.45)) > 0.001) { ui.spacesFrac = frac; markDirty(); }
        }
        return;
      }
      dragging = null; saveUi(ui); markDirty();
      return;
    }
    const sw = sideW(), borderX = paneX() ? sw : paneCols();
    if (!overlay && sw && !motion && !wheel && !release && btn === 0 && y < rows - 1) {
      if (x === borderX) { dragging = "width"; pressed = null; markDirty(); return; }
      if (hitAt(x, y, 0) === "drag:split") { dragging = "split"; pressed = null; markDirty(); return; }
    }
    // Wheel over the spaces list scrolls it.
    const sx0 = paneX() ? 0 : paneCols() + 1;
    if (wheel && !overlay && sw && agentView && x >= sx0 && x < sx0 + sw && y >= agentView.y0 && y < agentView.y0 + agentView.rows) {
      agentTop = Math.max(0, Math.min(agentView.total - 1, (agentTop ?? agentView.start) + (btn === 0 ? -2 : 2)));
      markDirty();
      return;
    }
    if (wheel && !overlay && sw && spaceView && x >= sx0 && x < sx0 + sw && y >= spaceView.y0 && y < spaceView.y0 + spaceView.rows) {
      // From the running value, not the last frame: a fast wheel sends several events per frame.
      spaceTop = Math.max(0, Math.min(spaceView.maxTop, (spaceTop ?? spaceView.top) + (btn === 0 ? -3 : 3)));
      markDirty();
      return;
    }
    const ay = y - TOP(); // row inside the pane area (below the tab bar)
    // The pane area holds a pane only when one is shown there: the empty-space card,
    // the parked card and the welcome page are clickable cards, not terminal text.
    const cardShown = (pendingWs && wss.some((w) => w.id === pendingWs) && !panes.some((q) => q.ws === pendingWs)) || (panes.find((q) => q.id === focus)?.state === "parked" && !split()) || !mirror;
    let inPane = !overlay && !cardShown && ay >= 0 && ay < paneRows() && x >= paneX() && x < paneX() + paneCols();

    // ---- split view: divider drags, click-to-focus, per-slot coordinates
    if (splitDrag) {
      if (motion || !release) {
        const pos = splitDrag.dir === "h" ? x - paneX() : ay;
        const ratio = (pos - splitDrag.start) / Math.max(1, splitDrag.span - 1);
        if (Math.abs(ratio - splitDrag.last) > 0.004) { splitDrag.last = ratio; send(FRAME.J, { method: "ratio", ws: curWs(), path: splitDrag.path, ratio }); }
        return;
      }
      splitDrag = null; markDirty();
      return;
    }
    if (inPane && split() && !scroll) {
      const lx = x - paneX(), ly = ay;
      const slot = view.rects.find((r) => lx >= r.x && lx < r.x + r.w && ly >= r.y && ly < r.y + r.h);
      if (!slot) {
        // On a divider: press starts a resize drag.
        if (!motion && !wheel && !release && btn === 0) {
          const b = dividerAt(lx, ly);
          if (b) { splitDrag = { path: b.path, dir: b.dir, start: b.start, span: b.span, last: -1 }; pressed = null; markDirty(); }
        }
        return;
      }
      if (slot.id !== focus) {
        // Wheel over a pane that is not focused scrolls its own view; a click focuses it.
        if (wheel) { const t = others.get(slot.id); if (t) { t.scroll(btn === 0 ? -wheelLines() : wheelLines()); markDirty(); } return; }
        if (!motion && !release && (btn === 0 || btn === 2)) { select(slot.id); pressed = { act: "noop", b: btn }; }
        return;
      }
      // Focused slot: fall through with coordinates relative to it.
      var slotX = slot.x, slotY = slot.y;
    }

    // Pane area: hand it to the app if it asked for the mouse.
    if (inPane && mirror && mirror.modes.mouse !== "none" && !scroll) {
      const mode = mirror.modes.mouse;
      if (motion && mode !== "any" && !(mode === "drag" && btn !== 3)) return;
      if (mode === "x10" && (release || motion)) return;
      const px = x - paneX() - (slotX || 0) + 1, py = ay - (slotY || 0) + 1;
      if (px < 1 || py < 1 || px > focusRect().w || py > focusRect().h) return; // dragged out of its slot
      const enc = mirror.modes.mouseEncoding;
      if (enc === "SGR" || enc === "SGR_PIXELS") forward(`\x1b[<${code};${px};${py}${m[4]}`);
      else if (px < 223 && py < 223) forward(`\x1b[M${String.fromCharCode(32 + (release ? 3 | (code & ~3) : code), 32 + px, 32 + py)}`);
      return;
    }
    // Mouse selection in the focused pane (app does not want the mouse, or
    // copy mode is on): press + drag selects, release copies. Double-click
    // copies the word under the pointer (tmux/herdr token copy).
    // Scrollbar: press/drag jumps the view to that position.
    if ((sbarDrag || (sbar && x === sbar.x && y >= sbar.y0 && y < sbar.y0 + sbar.h && !release && !wheel && btn === 0)) && mirror) {
      if (release) { sbarDrag = false; return; }
      sbarDrag = true;
      const b = bufOf(mirror);
      const f = Math.max(0, Math.min(1, (y - sbar.y0) / Math.max(1, sbar.h - 1)));
      mirror.scroll(Math.round(f * b.baseY) - b.viewportY);
      scroll = b.viewportY < b.baseY;
      markDirty();
      return;
    }
    // Ctrl/Cmd(=meta)-click on a URL opens it (herdr: Ctrl-click OSC 8 / visible URLs).
    if (inPane && mirror && !wheel && !motion && btn === 0 && (code & 16 || code & 8)) {
      if (release) return;
      const fr = focusRect();
      const lx = x - paneX() - (slotX ?? fr.x), ly = ay - (slotY ?? fr.y);
      const show = (url) => { if (url) { openUrl(url); setFlash(`open ${url.length > 70 ? url.slice(0, 67) + "…" : url}`); } };
      const url = urlAt(mirror, lx, ly);
      if (url) { show(url); return; }
      // Not in our copy: ask the server, which keeps OSC 8 links.
      const bb = bufOf(mirror);
      call("tsm.linkAt", { pane: focus, x: lx, y: ly, scrolledBack: bb.baseY - bb.viewportY }).then((r) => show(r?.uri), () => { });
      return;
    }
    if (inPane && mirror && !wheel && btn === 0 && config.mouseSelect !== false) {
      const fr = focusRect();
      const cx = x - paneX() - (slotX ?? fr.x), cyScreen = ay - (slotY ?? fr.y);
      const inSlot = cx >= 0 && cyScreen >= 0 && cx < fr.w && cyScreen < fr.h;
      const by = bufOf(mirror).viewportY + Math.max(0, Math.min(fr.h - 1, cyScreen));
      const bx = Math.max(0, Math.min(fr.w - 1, cx));
      if (!release && !motion && inSlot) {
        const now = Date.now();
        if (lastSel && now - lastSel.t < 400 && lastSel.x === bx && lastSel.y === by) {
          // Double-click: the word (non-space run) under the pointer.
          const t = lineText(by);
          let a = bx, b = bx;
          if (t[bx] && /\S/.test(t[bx])) { while (a > 0 && /\S/.test(t[a - 1])) a--; while (b < t.length - 1 && /\S/.test(t[b + 1])) b++; const w = t.slice(a, b + 1).replace(/^[("'`\[<]+|[)"'`\]>.,;:]+$/g, ""); if (w) { copyToClipboard(w); setFlash(`copied: ${w.length > 60 ? w.slice(0, 57) + "…" : w}`); } }
          lastSel = null; mouseSel = null; if (copy && !copy.sel) exitCopy(); return;
        }
        lastSel = { t: now, x: bx, y: by };
        mouseSel = { x: bx, y: by, moved: false };
        return;
      }
      if (mouseSel && motion) {
        if (!mouseSel.moved) { if (!copy) enterCopy(); copy.sel = "char"; copy.ax = mouseSel.x; copy.ay = mouseSel.y; mouseSel.moved = true; }
        copy.cx = bx; copy.cy = by;
        // Dragging past the top/bottom edge scrolls.
        if (cyScreen < 0) mirror.scroll(-1); else if (cyScreen >= fr.h) mirror.scroll(1);
        markDirty(); return;
      }
      if (mouseSel && release) {
        const moved = mouseSel.moved; mouseSel = null;
        if (moved && copy?.sel) { const t = selectedText(copy); if (t) { copyToClipboard(t); setFlash(`copied ${t.length} chars${t.includes("\n") ? `, ${t.split("\n").length} lines` : ""}`); } exitCopy(); return; }
        if (!moved) return; // plain click in the pane
      }
    }
    // Wheel over the pane (app does not want the mouse): scrollback.
    if (wheel) {
      if (overlay?.items) { overlay.sel = Math.max(0, Math.min(overlay.items.length - 1, overlay.sel + (btn === 0 ? -3 : 3))); markDirty(); return; }
      if (!mirror || overlay) return;
      // A full-screen program (alternate screen, no scrollback) that did not ask
      // for the mouse: send the wheel as ↑/↓ keys, as most terminals do
      // (less, man, vim without mouse, git log…). config.wheelArrows = false: off.
      if (mirror.modes.altScreen && config.wheelArrows !== false) {
        const key = btn === 0 ? (mirror.modes.appCursorKeys ? "\x1bOA" : "\x1b[A") : (mirror.modes.appCursorKeys ? "\x1bOB" : "\x1b[B");
        forward(key.repeat(wheelLines()));
        return;
      }
      scrollMirror(btn === 0 ? -wheelLines() : wheelLines());
      const b = bufOf(mirror);
      scroll = b.viewportY < b.baseY;
      markDirty();
      return;
    }
    // Drag a space up/down the list to reorder it (herdr: drag workspaces in the sidebar).
    if (wsDrag) {
      if (motion) { if (y !== wsDrag.y0) wsDrag.moved = true; wsDrag.overY = y; markDirty(); return; }
      if (release) {
        const d = wsDrag; wsDrag = null; markDirty();
        if (d.moved && spaceView) {
          // Row under the pointer -> the space shown there; dropping below the last one = end.
          const idx = spaceView.top + (y - spaceView.y0);
          const target = idx >= wss.length ? null : wss[Math.max(0, idx)]?.id;
          const from = wss.findIndex((w) => w.id === d.id);
          if (target !== d.id) call("tsm.ws.move", { ws: d.id, before: target == null ? null : idx > from ? wss[idx + 1]?.id ?? null : target }).catch((e) => setFlash(e.message));
          pressed = null;
          return;
        }
        // No move: a normal click (falls through).
      }
    }
    if (motion) return;
    const b = btn === 2 ? 2 : btn === 0 ? 0 : -1;
    if (b < 0) return;
    // Buttons fire on release over the same target (a drag off cancels).
    if (!release) {
      pressed = { act: hitAt(x, y, b), b };
      if (!pressed.act && overlay && overlay.kind !== "sessions") pressed.act = "close";
      if (b === 0 && pressed.act?.startsWith("ws:") && !sortOn()) wsDrag = { id: pressed.act.slice(3), y0: y, moved: false, overY: y };
      return;
    }
    const act = hitAt(x, y, b);
    const p = pressed; pressed = null;
    // A click on a workspace selects it. Renaming is the menu or the prefix
    // key, not a double-click (a double-click kept opening the rename box).
    if (b === 0 && act?.startsWith("focus:") && act === p?.act) {
      const now = Date.now();
      if (lastFocusClick.act === act && now - lastFocusClick.t < 400) { lastFocusClick = { act: "", t: 0 }; return startRename(act.slice(6)); }
      lastFocusClick = { act, t: now };
    }
    if (!p || !act || act !== p.act) { if (p?.act === "close" && !act) mouseAct("close"); return; }
    mouseAct(act);
  }

  function mouseAct(act) {
    const [kind, arg] = [act.split(":")[0], act.slice(act.indexOf(":") + 1)];
    if (kind === "noop" || kind === "drag") return;
    if (kind === "agentsUp" || kind === "agentsDown") { agentTop = Math.max(0, (agentTop ?? agentView?.start ?? 0) + (kind === "agentsUp" ? -4 : 4)); markDirty(); return; }
    if (kind === "agentsMode") { ui.agents = (ui.agents ?? config.sidebar.agents ?? "all") === "space" ? "all" : "space"; saveUi(ui); agentTop = null; setFlash(ui.agents === "all" ? "agents: all spaces" : "agents: current space only"); return; }
    if (kind === "takeover") return takeover(false);
    if (kind.startsWith("empty")) return emptyAct(kind.slice(5).toLowerCase());
    if (kind === "takeoverAll") return takeover(true);
    if (kind === "tab") return selectTab(arg);
    if (kind === "tabnew") { const p = panes.find((q) => q.id === focus); return newTabIn(arg, p?.ws === arg ? p.cwd : wss.find((w) => w.id === arg)?.cwd).catch((e) => setFlash(e.message)); }
    if (kind === "tabmenu") return tabMenu(arg);
    if (kind === "ws") return selectWs(arg);
    if (kind === "wsmenu") return wsMenu(arg);
    if (kind === "focus") { if (copy) copy = null; if (scroll) { mirror?.scrollBottom(); scroll = false; } agentTop = null; return select(arg); }
    if (kind === "close") { overlay = null; markDirty(); return; }
    if (kind === "confirm") { const o = overlay; overlay = null; if (arg === "yes") o?.done(); markDirty(); return; }
    if (kind === "pick") {
      const o = overlay;
      const i = Number(arg);
      if (o.sel === i || o.kind !== "sessions") { o.sel = i; overlayKey({ name: "enter", len: 0 }); }
      else { o.sel = i; markDirty(); } // sessions: first click selects, second opens
      return;
    }
    if (kind === "kill") { const p = panes.find((q) => q.id === arg); overlay = confirmNow({ label: `kill ${p?.name || arg}?`, done: () => call("tsm.kill", { pane: arg }) }); markDirty(); return; }
    if (kind === "menu") return paneMenu(arg);
    if (kind === "newProfile") return profileMenu();
    if (kind === "mainMenu") return mainMenu();
    action(act);
  }

  function paneMenu(id) {
    const p = panes.find((q) => q.id === id);
    if (!p) return;
    const items = [
      { label: "focus", run: () => select(id) },
      ...(p.state === "blocked" ? [{ label: "approve", run: () => call("tsm.answer", { pane: id, approve: true }) }, { label: "deny", run: () => call("tsm.answer", { pane: id, approve: false }) }] : []),
      { label: "rename…", run: () => startRename(id) },
      { label: "new pane in same folder", run: () => call("tsm.new", { cwd: p.cwd, profile: config.defaultProfile }) },
      { label: "new tab in this space", hint: kbHint("newTab"), run: () => newTabIn(p.ws, p.cwd) },
      { label: "split right (new agent)", run: () => call("tsm.split", { pane: id, dir: "h", profile: config.defaultProfile }) },
      { label: "split below (new agent)", run: () => call("tsm.split", { pane: id, dir: "v", profile: config.defaultProfile }) },
      ...(focus && focus !== id ? [{ label: "show next to current", run: () => call("tsm.split", { pane: focus, target: id, dir: "h" }) }] : []),
      ...(view.rects.some((r) => r.id === id) && split() ? [{ label: "take out of split", run: () => call("tsm.unsplit", { pane: id }) }] : []),
      { label: "move up", run: () => call("tsm.move", { pane: id, delta: -1 }) },
      { label: "move down", run: () => call("tsm.move", { pane: id, delta: 1 }) },
      { label: "kill", danger: true, run: () => { overlay = confirmNow({ label: `kill ${p.name || id}?`, done: () => call("tsm.kill", { pane: id }) }); } },
    ];
    popup = { ...lastClick, title: paneLabel(p), items, sel: 0 };
    markDirty();
  }

  // Restart / update from the menu. Both are the live handoff: the new server
  // takes over every pane, this window reconnects by itself.
  async function restartTsm() {
    setFlash(update.live === false ? "restarting tsm… every agent stops and resumes on its session (Windows has no live handoff)" : "restarting tsm… (agents keep running)");
    try { await call("tsm.handoff", {}, 20000); } catch (e) { setFlash(`restart failed: ${e.message}`); }
  }
  async function updateTsm() {
    setFlash(`updating tsm ${update.running} → ${update.available?.version}… ${update.live === false ? "(every agent stops and resumes on its session)" : "(agents keep running)"}`);
    try { const r = await call("tsm.update", {}, 600000); if (r?.upToDate) setFlash(`tsm ${r.version} is up to date`); } catch (e) { setFlash(`update failed: ${e.message}`); }
  }
  async function checkTsmUpdate() {
    setFlash("checking for a tsm update…");
    try {
      const v = await call("tsm.version", { fetch: true }, 30000);
      update = { ...update, running: v.running, available: v.available };
      if (!v.available) setFlash(`tsm ${v.running} is up to date`);
      else setFlash(v.available.notice);
      markDirty();
    } catch (e) { setFlash(e.message); }
  }
  function mainMenu() {
    const pre = keyName(config.prefix);
    const kb = (act) => { const k = Object.keys(config.bindings).find((x) => config.bindings[x] === act); return k ? `${pre} ${k}` : ""; };
    const items = [
      { label: "new agent", hint: kb("new"), run: () => action("new") },
      { label: "new from profile…", hint: kb("newProfile"), run: () => { lastClick = { ...popupAt }; profileMenu(); } },
      { label: "new space…", hint: kb("newWs"), run: () => action("newWs") },
      { label: "new tab", hint: kb("newTab"), run: () => action("newTab") },
      { label: "resume session…", hint: kb("sessions"), run: () => action("sessions") },
      ...(config.colors === "own" ? [] : [{ label: `theme: ${themeName}…`, hint: kb("theme"), run: () => { lastClick = { ...popupAt }; themeMenu(); } }]),
      { label: "sound…", hint: kb("sound"), run: () => { lastClick = { ...popupAt }; soundMenu(); } },
      { label: "settings…", hint: kb("settings"), run: () => { lastClick = { ...popupAt }; settingsMenu(); } },
      { label: "go to…", hint: kb("find"), run: () => action("find") },
      { label: "keys & help", hint: kb("help"), run: () => action("help") },
      { label: "detach (agents keep running)", hint: kb("detach"), run: () => action("detach") },
      // Like ta's /update: new code in, agents keep running (live handoff).
      // The server's platform decides (a Windows server restarts every agent;
      // this window may be a Mac attached over --machine).
      ...(update.available ? [{ label: `update tsm to ${update.available.version}${update.live === false ? " (restarts agents)" : ""}`, run: () => updateTsm() }] : []),
      { label: update.live === false ? "restart tsm (restarts every agent)" : "restart tsm (agents keep running)", run: () => restartTsm() },
      { label: update.available ? `tsm ${update.running} · ${update.available.version} available` : `tsm ${update.running || "?"} · check for update`, run: () => checkTsmUpdate() },
    ];
    const popupAt = { ...lastClick };
    popup = { ...lastClick, title: "", items, sel: 0 };
    markDirty();
  }

  // Sound settings, like herdr's settings popup: on/off, which sound for
  // "finished" and for "needs you", volume. Picking a sound plays it.
  async function soundMenu() {
    const at = { ...lastClick };
    const s = await call("tsm.sound", {});
    const items = [
      { label: s.enabled ? "sounds: on" : "sounds: off", hint: "toggle", run: async () => { const r = await call("tsm.sound", { enabled: !s.enabled }); setFlash(`sounds ${r.enabled ? "on" : "off"}`); } },
      { label: `agent finished: ${s.done || "silent"}…`, run: () => { lastClick = at; pickSound("done", s); } },
      { label: `needs you: ${s.request || "silent"}…`, run: () => { lastClick = at; pickSound("request", s); } },
      { label: `volume: ${Math.round((s.volume ?? 0.6) * 100)}%…`, run: () => { lastClick = at; volumeMenu(s); } },
      { label: `also for the pane in view: ${s.focused ? "yes" : "no"}`, hint: "toggle", run: () => call("tsm.sound", { focused: !s.focused }).then((r) => setFlash(r.focused ? "chime also for the pane in view" : "chime only for panes out of view")) },
      { label: "play test", run: () => call("tsm.sound", { test: "done" }) },
    ];
    popup = { ...at, title: "sounds", items, sel: 0 };
    markDirty();
  }
  function pickSound(kind, s) {
    const at = { ...lastClick };
    const cur = s[kind] || "";
    const items = [{ label: "silent", hint: cur ? "" : "current", run: () => call("tsm.sound", { [kind]: "" }).then(() => setFlash(`${kind === "done" ? "finished" : "needs you"}: silent`)) }]
      .concat(s.available.map((n) => ({ label: n, hint: n === cur ? "current" : "", run: () => call("tsm.sound", { [kind]: n, test: kind }).then(() => setFlash(`${kind === "done" ? "finished" : "needs you"}: ${n}`)) })));
    popup = { ...at, title: kind === "done" ? "sound when an agent finishes" : "sound when an agent needs you", items, sel: Math.max(0, items.findIndex((i) => i.label === cur)) };
    markDirty();
  }
  function volumeMenu() {
    const at = { ...lastClick };
    const items = [0.2, 0.4, 0.6, 0.8, 1].map((v) => ({ label: `${Math.round(v * 100)}%`, run: () => call("tsm.sound", { volume: v, test: "done" }) }));
    popup = { ...at, title: "volume", items, sel: 2 };
    markDirty();
  }

  // Settings (herdr settings popup): the switches people change, written to
  // ~/.config/tsm/config.json (the rest of the file is kept). Click or Enter toggles.
  function settingsMenu() {
    const at = { ...lastClick };
    const on = (v) => (v ? "on" : "off");
    const set = (key, value, msg) => call("tsm.config.set", { key, value }).then(() => { setFlash(msg); lastClick = at; settingsMenu(); });
    const toastsOn = config.toasts !== false;
    const notifyOn = !!config.notify;
    const items = [
      { label: `cards when an agent finishes: ${on(toastsOn)}`, hint: "toggle", run: () => set("toasts", toastsOn ? false : null, `cards ${on(!toastsOn)}`) },
      { label: `agent name on cards (ta, claude…): ${on(!!config.toasts?.agent)}`, hint: "toggle", run: () => set("toasts.agent", config.toasts?.agent ? null : true, `agent name on cards ${on(!config.toasts?.agent)}`) },
      { label: `desktop notifications: ${on(notifyOn)}`, hint: "toggle", run: () => set("notify", notifyOn ? null : { done: true, blocked: true }, `desktop notifications ${on(!notifyOn)}`) },
      { label: "sounds…", run: () => { lastClick = at; soundMenu(); } },
      { label: `git in the sidebar: ${on(config.git !== false)}`, hint: "toggle", run: () => set("git", config.git === false ? null : false, `git ${on(config.git === false)}`) },
      { label: `new panes follow cd: ${on(config.followCwd !== false)}`, hint: "toggle", run: () => set("followCwd", config.followCwd === false ? null : false, `follow cd ${on(config.followCwd === false)}`) },
      { label: `shell when an agent quits: ${on(config.shellAfterAgent !== false)}`, hint: "toggle", run: () => set("shellAfterAgent", config.shellAfterAgent === false ? null : false, `shell after agent ${on(config.shellAfterAgent === false)}`) },
      { label: `screen history across restart: ${on(config.history !== false)}`, hint: "toggle", run: () => set("history", config.history === false ? null : false, `history ${on(config.history === false)}`) },
      { label: `scrollbar: ${on(config.scrollbar !== false)}`, hint: "toggle", run: () => set("scrollbar", config.scrollbar === false ? null : false, `scrollbar ${on(config.scrollbar === false)}`) },
      { label: `wheel: ${config.mouseScrollLines ?? 3} lines`, hint: "1 3 5 10", run: () => { const n = { 1: 3, 3: 5, 5: 10 }[config.mouseScrollLines ?? 3] ?? 1; return set("mouseScrollLines", n === 3 ? null : n, `wheel ${n} lines`); } },
      { label: `spaces sorted by state: ${on(sortOn())}`, hint: "toggle (off = your order, drag to move)", run: () => set("sidebar.sort", sortOn() ? "manual" : null, sortOn() ? "spaces: your order (drag to move)" : "spaces sorted: working, done, older") },
      { label: `sidebar on the ${config.sidebar?.position === "right" ? "right" : "left"}`, hint: "toggle", run: () => set("sidebar.position", config.sidebar?.position === "right" ? null : "right", "sidebar moved") },
      { label: `new pane runs: ${config.defaultProfile}`, hint: Object.keys(config.profiles).join(" "), run: () => { const ks = Object.keys(config.profiles); const n = ks[(ks.indexOf(config.defaultProfile) + 1) % ks.length]; return set("defaultProfile", n, `new panes run ${n}`); } },
      { label: "theme…", run: () => { lastClick = at; themeMenu(); } },
      { label: "check config (tsm doctor)", run: () => call("tsm.doctor", {}).then((r) => setFlash(r.problems ? `${r.problems} config problem${r.problems === 1 ? "" : "s"}: run tsm doctor` : "config ok")) },
    ];
    popup = { ...at, title: "settings  (~/.config/tsm/config.json)", items, sel: popup?.title?.startsWith("settings") ? popup.sel : 0 };
    markDirty();
  }
  async function themeMenu() {
    const at = { ...lastClick };
    const cur = await currentSetting();
    const items = themeNames().map((n) => ({
      label: n, hint: n === cur.name ? "current" : n === "ta" ? "ta's own" : n === "pi" ? "follow pi" : "",
      run: async () => {
        if (cur.forcedByEnv) return setFlash(`TA_THEME=${cur.name} is set; unset it to switch here`);
        await setTaTheme(n);   // ta setting; the watcher repaints this and every other tsm
        await applyTheme();
        setFlash(`theme ${n} — ta panes pick it up on their next start`);
      },
    }));
    popup = { ...at, title: "theme (shared with ta)", items, sel: Math.max(0, items.findIndex((i) => i.label === cur.name)) };
    markDirty();
  }

  function profileMenu() {
    const cwd = panes.find((p) => p.id === focus)?.cwd || process.cwd();
    const items = Object.entries(config.profiles).map(([n, v]) => ({
      label: n, hint: n === config.defaultProfile ? "default" : basename(v.argv[0]),
      run: () => call("tsm.new", { cwd, profile: n }),
    }));
    popup = { ...lastClick, title: "new pane", items, sel: 0 };
    markDirty();
  }

  // Workspace name editing reuses the inline field, shown on the space's row.
  function selectTab(tabId) {
    const ps = panes.filter((p) => p.tab === tabId);
    if (!ps.length) return setFlash("empty tab");
    call("tsm.tab.focus", { tab: tabId }).catch((e) => setFlash(e.message));
  }
  function tabMenu(tabId) {
    const t = tabList.find((x) => x.id === tabId);
    if (!t) return;
    const items = [
      { label: "open", run: () => selectTab(tabId) },
      { label: "rename…", run: () => startRenameTab(tabId) },
      { label: "new tab in this space", run: () => call("tsm.tab.new", { ws: t.ws, profile: config.defaultProfile }) },
      { label: `close (kills ${t.panes.length} pane${t.panes.length === 1 ? "" : "s"})`, danger: true, run: () => { overlay = confirmNow({ label: `close tab ${t.name} and its ${t.panes.length} panes?`, done: () => call("tsm.tab.close", { tab: tabId }) }); } },
    ];
    popup = { ...lastClick, title: t.name, items, sel: 0 };
    markDirty();
  }
  function startRenameTab(tabId, fresh = false) {
    const t = tabList.find((x) => x.id === tabId);
    if (!t) return;
    popup = null; overlay = null;
    // A fresh tab: empty box (typing names it; Enter on empty keeps "tab N").
    const v0 = fresh ? "" : t.name;
    renaming = { id: `tab:${tabId}`, value: v0, cur: [...v0].length, orig: fresh ? "" : t.name, fresh,
      save: (v) => v !== t.name && call("tsm.tab.rename", { tab: tabId, name: v }).then(() => setFlash(`tab renamed to ${v || "(default)"}`)) };
    markDirty();
  }
  function startRenameWs(wsId) {
    const W = wss.find((x) => x.id === wsId);
    if (!W) return;
    popup = null; overlay = null;
    renaming = { id: `ws:${wsId}`, value: W.name, cur: [...W.name].length, orig: W.name,
      save: (v) => v !== W.name && call("tsm.ws.rename", { ws: wsId, name: v }).then(() => setFlash(`space renamed to ${v || "(folder name)"}`)) };
    markDirty();
  }
  function startNewWs() {
    popup = null;
    const cwd = panes.find((p) => p.id === focus)?.cwd || process.cwd();
    renaming = { id: "ws:new", value: "", cur: 0, orig: "", cwd,
      save: (v) => call("tsm.ws.new", { name: v || undefined, cwd, profile: config.defaultProfile }).then((r) => setFlash(`new space ${r.workspace.name}`)) };
    markDirty();
  }
  /** The tab bar: " 1 ", " 2 name " … then " + ". Current tab highlighted; others show their state when not idle. */
  // Narrow layout: one row listing every pane, the current one highlighted.
  // Click or Alt+1..9 switches; the sidebar and splits are hidden.
  function switcherRow() {
    const w = paneCols();
    const list = panes.filter((p) => p.ws);
    let s = "", x = 0;
    list.forEach((p, i) => {
      const cur = p.id === focus;
      const label = ` ${i < 9 ? i + 1 + " " : ""}${fit(paneLabel(p), 14)} `;
      const sw = strWidth(label);
      if (x + sw + 1 > w) return;
      hits.push({ y: 0, x0: paneX() + x, x1: paneX() + x + sw, act: `focus:${p.id}`, btn: 0 });
      s += `${cur ? bg(T.accent) + fg(T.barBg) + "\x1b[1m" : bg(T.barBg) + fg(stateColor(p.state))}${label}\x1b[22m${cur ? bg(T.barBg) : ""}`;
      x += sw;
    });
    return `${s}${bg(T.barBg)}${" ".repeat(Math.max(0, w - x))}${ESC}[0m`;
  }
  // Floating scratch terminal (prefix f): a shell over the current view.
  // The same key closes it; typing `exit` inside closes it too.
  function toggleScratch() {
    if (scratch) { const id = scratch.id; scratch.term.dispose(); scratch = null; call("tsm.scratch.close", { pane: id }); markDirty(); return; }
    call("tsm.scratch", { from: focus, cwd: panes.find((q) => q.id === focus)?.cwd }).then(() => markDirty()).catch((e) => setFlash("scratch: " + (e.message || e)));
  }
  function tabBarRow() {
    const w = paneCols(), x0 = paneX();
    const ws = curWs();
    const ts = ws ? tabList.filter((t) => t.ws === ws) : [];
    const curTab = panes.find((p) => p.id === focus)?.tab;
    let s = "", x = 0;
    ts.forEach((t, i) => {
      const num = String(i + 1);
      const named = t.name && !/^tab \d+$/.test(t.name);
      const mark = t.id !== curTab && ["working", "blocked", "done"].includes(t.state) ? ` ${fg(stateColor(t.state))}${stateGlyph(t.state)}` : "";
      const cur = t.id === curTab;
      const label = `  ${num}${named ? " " + t.name : ""}  `;
      let seg = `${cur ? bg(T.accent) + fg(T.barBg) + "\x1b[1m" : bg(T.barBg) + fg(T.dim)}${label}\x1b[22m${mark}${cur ? bg(T.barBg) : ""}`;
      let sw = strWidth(label) + (mark ? 2 : 0);
      if (x + sw + 4 > w) return; // no room: the rest stays in the sidebar
      hits.push({ y: 0, x0: x0 + x, x1: x0 + x + sw, act: `tab:${t.id}`, btn: 0 }, { y: 0, x0: x0 + x, x1: x0 + x + sw, act: `tabmenu:${t.id}`, btn: 2 });
      s += seg; x += sw;
    });
    if (ws) {
      const plus = "  +  ";
      hits.push({ y: 0, x0: x0 + x, x1: x0 + x + plus.length, act: `tabnew:${ws}`, btn: 0 });
      s += `${bg(T.barBg)}${fg(T.text)}${plus}`; x += plus.length;
    }
    return `${s}${bg(T.barBg)}${" ".repeat(Math.max(0, w - x))}${ESC}[0m`;
  }
  /** New tab in a space with an agent (the default profile) in it, and go there. */
  // herdr prompt_new_tab_name (default on): the new tab opens with its name
  // box; Enter keeps what you type, Esc keeps the default "tab N".
  // config.promptNewTabName = false skips it.
  function newTabIn(wsId, cwd) {
    return call("tsm.tab.new", { ws: wsId, cwd, profile: config.defaultProfile }).then((r) => {
      if (config.promptNewTabName === false) return setFlash(`new tab ${r.tab.name} in ${wss.find((w) => w.id === wsId)?.name || wsId}`);
      // The tab reaches tabList with the next state broadcast: open the box once it is there.
      const t0 = Date.now();
      const open = () => {
        if (tabList.some((x) => x.id === r.tab.id)) { startRenameTab(r.tab.id, true); return; }
        if (Date.now() - t0 < 2000) setTimeout(open, 50);
      };
      open();
    });
  }
  function kbHint(act) { const k = Object.keys(config.bindings).find((x) => config.bindings[x] === act); return k ? `${keyName(config.prefix)} ${k}` : ""; }
  function wsMenu(wsId) {
    const W = wss.find((x) => x.id === wsId);
    if (!W) return;
    const items = [
      { label: "open", run: () => selectWs(wsId) },
      { label: "new agent here", run: () => call("tsm.new", { ws: wsId, cwd: W.cwd, profile: config.defaultProfile }) },
      { label: "new tab", hint: kbHint("newTab"), run: () => newTabIn(wsId, W.cwd) },
      ...(W.git || W.worktree ? [{ label: "new worktree…", run: () => { overlay = { kind: "input", label: `new worktree of ${W.worktree ? W.name.split(":")[0] : W.name}, branch`, value: "", done: (b) => b.trim() && call("tsm.worktree.create", { ws: W.worktree?.parent || wsId, cwd: W.worktree?.repo || W.cwd, branch: b.trim() }).then((r) => setFlash(`worktree ${r.path}`), (e) => setFlash(e.message)) }; } }] : []),
      ...(W.worktree ? [{ label: "remove worktree (keeps the branch)", danger: true, run: () => { overlay = confirmNow({ label: `close ${W.name} and remove ${W.worktree.path}?`, done: () => call("tsm.worktree.remove", { ws: wsId }).then((r) => setFlash(`removed ${r.path}, branch ${r.branch} kept`), (e) => setFlash(e.message)) }); } }] : []),
      { label: "rename…", run: () => startRenameWs(wsId) },
      { label: "new space…", run: () => startNewWs() },
      { label: "move up", run: () => call("tsm.ws.move", { ws: wsId, delta: -1 }) },
      { label: "move down", run: () => call("tsm.ws.move", { ws: wsId, delta: 1 }) },
      { label: `close (kills ${W.panes.length} pane${W.panes.length === 1 ? "" : "s"})`, danger: true, run: () => { overlay = confirmNow({ label: `close space ${W.name} and its ${W.panes.length} panes?`, done: () => call("tsm.ws.close", { ws: wsId }) }); } },
    ];
    popup = { ...lastClick, title: W.name, items, sel: 0 };
    markDirty();
  }

  function startRename(id) {
    const p = panes.find((q) => q.id === id);
    if (!p) return;
    popup = null; overlay = null;
    // Start from the shown name so a small fix does not mean retyping.
    const v = paneLabel(p);
    renaming = { id, value: v, cur: [...v].length, orig: p.name || "" };
    markDirty();
  }
  function endRename(save) {
    const r = renaming;
    renaming = null;
    markDirty();
    if (!save || !r) return;
    const v = r.value.trim();
    if (v === r.orig && !r.save) return;
    if (r.save) return Promise.resolve(r.save(v)).catch((e) => setFlash(e.message));
    call("tsm.rename", { pane: r.id, name: v }).then(() => setFlash(v ? `renamed to ${v}` : "name cleared"), (e) => setFlash(e.message));
  }
  // Text typed or pasted into the field (no control chars, newlines -> spaces).
  function renameInsert(text) {
    const t = text.replace(/\x1b\[20[01]~/g, "").replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "");
    if (!t) return;
    const c = [...renaming.value];
    c.splice(renaming.cur, 0, ...t);
    renaming.value = c.slice(0, 80).join("");
    renaming.cur = Math.min(80, renaming.cur + [...t].length);
    markDirty();
  }
  function renameKey(k) {
    const r = renaming, c = [...r.value], n = c.length;
    const word = (dir) => { let i = r.cur; if (dir < 0) { while (i > 0 && c[i - 1] === " ") i--; while (i > 0 && c[i - 1] !== " ") i--; } else { while (i < n && c[i] === " ") i++; while (i < n && c[i] !== " ") i++; } return i; };
    const name = k.ctrl ? toUS(k.name) : k.name;
    if (k.name === "enter") return endRename(true);
    if (k.name === "esc" || (k.ctrl && name === "c")) return endRename(false);
    if (k.name === "left" || (k.ctrl && name === "b")) r.cur = Math.max(0, r.cur - 1);
    else if (k.name === "right" || (k.ctrl && name === "f")) r.cur = Math.min(n, r.cur + 1);
    else if (k.name === "home" || (k.ctrl && name === "a")) r.cur = 0;
    else if (k.name === "end" || (k.ctrl && name === "e")) r.cur = n;
    else if (k.name === "M-left" || k.name === "M-b") r.cur = word(-1);
    else if (k.name === "M-right" || k.name === "M-f") r.cur = word(1);
    else if (k.name === "backspace") { if (r.cur > 0) { c.splice(r.cur - 1, 1); r.cur--; } }
    else if (k.name === "delete" || (k.ctrl && name === "d")) c.splice(r.cur, 1);
    else if (k.ctrl && name === "w" || k.name === "M-backspace") { const i = word(-1); c.splice(i, r.cur - i); r.cur = i; }
    else if (k.ctrl && name === "u") { c.splice(0, r.cur); r.cur = 0; }
    else if (k.ctrl && name === "k") c.splice(r.cur);
    else if (!k.ctrl && [...k.name].length === 1) return renameInsert(k.name);
    else return;
    r.value = c.join("");
    markDirty();
  }

  function runPopup(i) {
    const it = popup?.items[i];
    popup = null;
    markDirty();
    if (it) Promise.resolve(it.run()).catch((e) => setFlash(e.message));
  }

  function popupKey(k) {
    const n = popup.items.length;
    const name = toUS(k.name);
    if (k.name === "esc" || (k.ctrl && name === "c")) popup = null;
    else if (k.name === "up" || k.name === "S-tab" || (k.ctrl && name === "p")) popup.sel = (popup.sel - 1 + n) % n;
    else if (k.name === "down" || k.name === "tab" || (k.ctrl && name === "n")) popup.sel = (popup.sel + 1) % n;
    else if (k.name === "enter" || k.name === " ") return runPopup(popup.sel);
    else if (/^[1-9]$/.test(k.name) && Number(k.name) <= n) return runPopup(Number(k.name) - 1);
    else {
      // First letter jumps to (and runs) the first matching item.
      const i = popup.items.findIndex((it) => it.label.toLowerCase().startsWith(name.toLowerCase()));
      if (i >= 0) return runPopup(i);
    }
    markDirty();
  }

  const lastInWs = new Map(); // ws id -> last focused pane id
  function selectWs(wsId) {
    spaceTop = null; // jump the list back to following the current space
    const ps = panes.filter((p) => p.ws === wsId);
    if (!ps.length) { pendingWs = wsId; prevRows = []; markDirty(); return; } // shows the empty-space card
    const remembered = lastInWs.get(wsId);
    select((ps.find((p) => p.id === remembered) || ps.find((p) => p.state !== "parked") || ps[0]).id);
  }
  let pendingWs = null;
  function select(id) {
    if (!id) return;
    if (pendingWs) { pendingWs = null; prevRows = []; markDirty(); }
    if (id !== focus) send(FRAME.J, { method: "focus", pane: id });
  }

  function setFlash(m) { flash = m; clearTimeout(flashTimer); flashTimer = setTimeout(() => { flash = ""; markDirty(); }, 3000); markDirty(); }

  async function action(a) {
    const idx = panes.findIndex((p) => p.id === focus);
    try {
      if (a.startsWith("select:")) { const p = panes.filter((x) => x.ws === curWs())[Number(a.slice(7)) - 1]; if (p) select(p.id); return; }
      switch (a) {
        case "next": case "prev": {
          const ps = panes.filter((p) => p.ws === curWs());
          const i = ps.findIndex((p) => p.id === focus);
          if (ps.length) select(ps[(i + (a === "next" ? 1 : -1) + ps.length) % ps.length].id);
          break;
        }
        case "attention": {
          const order = ["blocked", "done"];
          for (const st of order) {
            const cand = [...panes.slice(idx + 1), ...panes.slice(0, idx + 1)].find((p) => p.state === st && p.id !== focus);
            if (cand) return select(cand.id);
          }
          setFlash("nothing needs you");
          break;
        }
        case "new": {
          const wsId = pendingWs || curWs();
          const W = wss.find((x) => x.id === wsId);
          await call("tsm.new", { ws: wsId, cwd: panes[idx]?.ws === wsId ? panes[idx].cwd : W?.cwd || process.cwd(), profile: config.defaultProfile });
          break;
        }
        case "newWs": overlay = null; startNewWs(); break;
        case "nextWs": case "prevWs": {
          if (!wss.length) break;
          // The order the sidebar shows (sorted by state, or manual).
          const list = spaceOrder().map((o) => o.ws);
          const i = Math.max(0, list.findIndex((x) => x.id === curWs()));
          selectWs(list[(i + (a === "nextWs" ? 1 : -1) + list.length) % list.length].id);
          break;
        }
        case "renameWs": { const W = wss.find((x) => x.id === curWs()); if (W) startRenameWs(W.id); break; }
        case "newProfile": lastClick = { x: paneX() + 2, y: 1 }; profileMenu(); break;
        case "sessions": openSessions(); break;
        case "find": openFinder(); break;
        case "scratch": toggleScratch(); break;
        case "image": openImage(); break;
        case "rename": if (focus) startRename(focus); break;
        case "kill": if (focus) overlay = confirmNow({ label: `kill ${panes[idx]?.name || focus}?`, done: () => call("tsm.kill", { pane: focus }) }); break;
        case "detach": quit(); return;
        case "splitH": case "splitV": {
          if (!focus) break;
          const r = await call("tsm.split", { pane: focus, dir: a === "splitH" ? "h" : "v", profile: config.defaultProfile });
          setFlash(`split: ${r.pane.id} ${a === "splitH" ? "right" : "below"}`);
          break;
        }
        case "unsplit": if (focus && split()) { await call("tsm.unsplit", { pane: focus }); setFlash("taken out of the split (still in the sidebar)"); } break;
        case "editScrollback": if (focus) await call("tsm.editScrollback", { pane: focus }); break;
        case "newTab": { const p = panes.find((q) => q.id === focus); const ws = p?.ws || curWs(); if (ws) await newTabIn(ws, p?.cwd || wss.find((w) => w.id === ws)?.cwd); break; }
        case "nextTab": case "prevTab": {
          const p = panes.find((q) => q.id === focus); if (!p) break;
          const ts = tabList.filter((t) => t.ws === p.ws && t.panes.length);
          if (ts.length < 2) { setFlash("one tab in this space · C-\\ T makes another"); break; }
          const i = ts.findIndex((t) => t.id === p.tab);
          selectTab(ts[(i + (a === "nextTab" ? 1 : -1) + ts.length) % ts.length].id);
          break;
        }
        case "renameTab": { const p = panes.find((q) => q.id === focus); if (p) startRenameTab(p.tab); break; }
        case "lastPane": if (prevFocus && panes.some((q) => q.id === prevFocus)) select(prevFocus); else setFlash("no previous pane"); break;
        case "swapLeft": case "swapRight": case "swapUp": case "swapDown": {
          if (!split()) { setFlash("swap works inside a split"); break; }
          const r = await call("tsm.swapDir", { pane: focus, dir: a.slice(4).toLowerCase() }).catch((e) => ({ error: e.message }));
          if (r?.error || !r?.ok) setFlash(r?.error || "no pane in that direction");
          break;
        }
        case "focusLeft": case "focusRight": case "focusUp": case "focusDown":
          if (split()) await call("tsm.focusDir", { dir: a.slice(5).toLowerCase() });
          break;
        case "growH": case "shrinkH": case "growV": case "shrinkV":
          if (split()) await call("tsm.resizePane", { pane: focus, dir: a.endsWith("H") ? "h" : "v", delta: a.startsWith("grow") ? 4 : -4 }).catch(() => setFlash("no split in that direction"));
          break;
        case "help": overlay = { kind: "help" }; break;
        case "theme": lastClick = { x: paneX() + 2, y: 1 }; await themeMenu(); break;
        case "sound": lastClick = { x: paneX() + 2, y: 1 }; await soundMenu(); break;
        case "settings": lastClick = { x: paneX() + 2, y: 1 }; settingsMenu(); break;
        case "scroll": case "copy": if (mirror) enterCopy(); break;
        case "approve": case "deny": {
          // The blocked pane: the focused one if blocked, else the first blocked.
          const p = panes[idx]?.state === "blocked" ? panes[idx] : panes.find((x) => x.state === "blocked");
          if (!p) { setFlash("no agent is waiting for approval"); break; }
          await call("tsm.answer", { pane: p.id, approve: a === "approve" });
          setFlash(`${a === "approve" ? "approved" : "denied"}: ${p.name || p.id}`);
          break;
        }
        case "moveUp": if (focus) await call("tsm.move", { pane: focus, delta: -1 }); break;
        case "moveDown": if (focus) await call("tsm.move", { pane: focus, delta: 1 }); break;
        default: setFlash(`unknown action ${a}`);
      }
    } catch (e) { setFlash(e.message); }
    markDirty();
  }

  let searchTimer = null;
  function openSessions() {
    overlay = { kind: "sessions", query: "", items: [], sel: 0, top: 0, loading: true, preview: false };
    querySessions();
  }
  function querySessions() {
    const o = overlay;
    call("tsm.sessions", { query: o.query, limit: 500 }).then((r) => {
      if (overlay !== o) return;
      o.items = r.sessions; o.total = r.total; o.loading = false; o.sel = Math.min(o.sel, Math.max(0, o.items.length - 1)); markDirty();
    }, (e) => setFlash(e.message));
  }

  // ---- live finder (herdr prefix+g): spaces, tabs and panes, fuzzy-filtered ----
  // Pane rows match on name, first prompt, agent, folder, session id and pane id.
  // Highlight matched characters (indices into the label before fit; ignore if fit changed it).
  function hl(s, idx, sel) {
    if (!idx?.length) return `${fg(sel ? T.accent : T.text)}${s}`;
    const set = new Set(idx);
    let out = "", on = null;
    [...s].forEach((ch, i) => { const m = set.has(i); if (m !== on) { out += m ? `${fg(T.accent)}\x1b[1m` : `\x1b[22m${fg(sel ? T.accent : T.text)}`; on = m; } out += ch; });
    return out + "\x1b[22m";
  }
  function findRows() {
    const rows = [];
    for (const W of wss) {
      const ps = panes.filter((p) => p.ws === W.id);
      rows.push({ kind: "space", id: W.id, label: W.name, detail: `${ps.length} pane${ps.length === 1 ? "" : "s"} · ${W.cwd || ""}`, state: ps.length ? W.state : "", hay: [W.name, W.cwd].join(" ") });
      const ts = tabList.filter((t) => t.ws === W.id);
      const multi = ts.length > 1;
      for (const t of ts) {
        if (multi) rows.push({ kind: "tab", id: t.id, label: `${t.name}`, detail: `in ${W.name} · ${t.panes.length} pane${t.panes.length === 1 ? "" : "s"}`, state: t.state, hay: [t.name, W.name].join(" ") });
        for (const p of ps.filter((q) => q.tab === t.id)) {
          const lab = paneLabel(p);
          const det = [(p.agent === "tim-agent" ? "ta" : p.agent) || basename(p.argv?.[0] || ""), p.cwd?.replace(process.env.HOME || "~", "~"), p.sessionId ? p.sessionId.slice(0, 8) : "", p.id].filter(Boolean).join(" · ");
          rows.push({ kind: "pane", id: p.id, label: lab, detail: `${W.name} · ${det}`, state: p.state, inTab: multi, hay: [lab, p.first, p.agent, p.cwd, p.sessionId, p.id, W.name, p.title].filter(Boolean).join(" ") });
        }
      }
    }
    return rows;
  }
  function filterFind() {
    const o = overlay;
    const q = o.query.trim();
    const all = findRows();
    if (!q) { o.items = all.map((r) => ({ ...r, match: [] })); }
    else {
      // Every word must match (in any field); the label match is highlighted and counts most.
      const words = q.split(/\s+/);
      const scored = [];
      for (const r of all) {
        let total = 0, lab = null, ok = true;
        for (const wd of words) {
          const ml = fuzzy(wd, r.label), mh = ml || fuzzy(wd, r.hay);
          if (!mh) { ok = false; break; }
          total += ml ? ml.score * 2 : mh.score;
          if (ml && !lab) lab = ml.idx;
        }
        if (ok) scored.push({ ...r, match: lab || [], score: total + (r.kind === "pane" ? 5 : 0) });
      }
      o.items = scored.sort((a, b) => b.score - a.score);
    }
    // Start on the current pane, so Enter right away is harmless and ↓ moves on.
    o.sel = q ? 0 : Math.max(0, o.items.findIndex((r) => r.kind === "pane" && r.id === focus));
    o.top = 0;
  }
  function openFinder() {
    overlay = { kind: "find", query: "", items: [], sel: 0, top: 0 };
    filterFind();
    markDirty();
  }
  function findGo(r) {
    if (!r) return;
    if (r.kind === "pane") return select(r.id);
    if (r.kind === "tab") return selectTab(r.id);
    return selectWs(r.id);
  }
  function overlayKey(k) {
    const o = overlay;
    if (o.kind === "find") {
      const n = o.items.length;
      if (k.name === "esc") overlay = null;
      else if (k.name === "up" || k.name === "S-tab" || (k.ctrl && k.name === "p") || (k.ctrl && k.name === "k")) o.sel = Math.max(0, o.sel - 1);
      else if (k.name === "down" || k.name === "tab" || (k.ctrl && k.name === "n") || (k.ctrl && k.name === "j")) o.sel = Math.min(n - 1, o.sel + 1);
      else if (k.name === "pgup") o.sel = Math.max(0, o.sel - (paneRows() - 4));
      else if (k.name === "pgdn") o.sel = Math.min(n - 1, o.sel + (paneRows() - 4));
      else if (k.name === "enter") { const r = o.items[o.sel]; overlay = null; findGo(r); }
      else {
        if (k.name === "backspace") o.query = [...o.query].slice(0, -1).join("");
        else if (k.ctrl && k.name === "u") o.query = "";
        else if (k.ctrl && k.name === "w") o.query = o.query.replace(/\S*\s*$/, "");
        else if (k.name === "space") o.query += " ";
        else if (!k.ctrl && [...k.name].length === 1) o.query += k.name;
        else return;
        filterFind();
      }
      markDirty(); return;
    }
    if (o.kind === "help") { overlay = null; markDirty(); return; }
    if (o.kind === "confirm") { overlay = null; if (k.name === "y") o.done(); markDirty(); return; }
    if (o.kind === "input") {
      if (k.name === "enter") { overlay = null; o.done(o.value); }
      else if (k.name === "esc") overlay = null;
      else if (k.name === "backspace") o.value = [...o.value].slice(0, -1).join("");
      else if (!k.ctrl && k.name.length >= 1 && [...k.name].length === 1) o.value += k.name;
      markDirty(); return;
    }
    if (o.kind === "profiles" || o.kind === "menu") {
      if (k.name === "esc") overlay = null;
      else if (o.kind === "menu" && k.name === "enter") { overlay = null; Promise.resolve(o.items[o.sel].run()).catch((e) => setFlash(e.message)); }
      else if (k.name === "up" || (k.ctrl && k.name === "p")) o.sel = Math.max(0, o.sel - 1);
      else if (k.name === "down" || (k.ctrl && k.name === "n")) o.sel = Math.min(o.items.length - 1, o.sel + 1);
      else if (k.name === "enter") {
        overlay = null;
        const cwd = panes.find((p) => p.id === focus)?.cwd || process.cwd();
        call("tsm.new", { cwd, profile: o.items[o.sel] }).catch((e) => setFlash(e.message));
      }
      markDirty(); return;
    }
    // sessions
    const n = o.items.length;
    if (k.name === "esc") overlay = null;
    else if (k.name === "up" || (k.ctrl && k.name === "p")) o.sel = Math.max(0, o.sel - 1);
    else if (k.name === "down" || (k.ctrl && k.name === "n")) o.sel = Math.min(n - 1, o.sel + 1);
    else if (k.name === "pgup") o.sel = Math.max(0, o.sel - (paneRows() - 4));
    else if (k.name === "pgdn") o.sel = Math.min(n - 1, o.sel + (paneRows() - 4));
    else if (k.name === "tab") o.preview = !o.preview;
    else if (k.name === "enter") {
      const e = o.items[o.sel];
      overlay = null;
      if (e) {
        if (e.pane) select(e.pane);
        else { const ws = resumeInto; resumeInto = null; call("tsm.open", { session: e.id, ws }).catch((er) => setFlash(er.message)); }
      }
    } else {
      if (k.name === "backspace") o.query = [...o.query].slice(0, -1).join("");
      else if (k.ctrl && k.name === "u") o.query = "";
      else if (!k.ctrl && [...k.name].length === 1) o.query += k.name;
      else return;
      o.sel = 0; o.top = 0;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(querySessions, 60);
    }
    markDirty();
  }

  function scrollKey(k) {
    const step = { up: -1, down: 1, pgup: -(paneRows() - 1), pgdn: paneRows() - 1, k: -1, j: 1 }[k.name];
    if (step) scrollMirror(step);
    else if (k.name === "g" || k.name === "home") { mirror.scrollTop(); loadOlder(() => mirror.scrollTop()); }
    else if (k.name === "G" || k.name === "end") mirror.scrollBottom();
    else if (k.name === "q" || k.name === "esc" || k.name === "enter") { mirror.scrollBottom(); scroll = false; }
    markDirty();
  }

  // ---------- lifecycle ----------
  function relayout() {
    welcomeCache = null;
    cols = out.columns || cols; rows = out.rows || rows;
    send(FRAME.J, { method: "resize", cols: paneCols(), rows: paneRows() });
    // In a split the server answers with new rects + snapshots; until then keep the slot size.
    if (!split()) mirror?.resize(paneCols(), paneRows());
    prevRows = [];
    // Pictures: the terminal keeps placements across a resize at their old cells (stacked
    // or stretched over the redrawn text). Delete all of ours and place them again.
    out.write(`${ESC}[2J${inlineImages() && kittyGfx() ? `${ESC}_Ga=d,d=a,q=2${ESC}\\` : ""}`);
    gfxShown = "\u0000"; // force the next frame to place the wanted set
    markDirty();
  }

  let quitting = false;
  let reconnecting = false;
  /**
   * After a handoff: wait for the new server's socket, tear this instance
   * down (stdin, resize, signal and theme listeners, timers, socket) and run
   * attach() again in this same process. No child process: a client used to
   * spawnSync a nested `tsm a` per handoff, so N restarts stacked N clients
   * on one tty, and a stuck inner one swallowed the keys.
   */
  async function reattach() {
    if (quitting) return;
    quitting = true;
    clog("reconnect after handoff");
    out.write(gfxClearAll());
    teardown();
    // A handoff may have installed new client code (tsm update/restart). A
    // reconnect in this process would keep the old code forever: run the
    // installed client instead when its version differs.
    // Newer client code installed by the handoff: this process keeps its old
    // code (a re-exec cannot work: the shell owns the terminal's foreground
    // group, so a new client started from here is a background job and stops
    // on its first read). Reconnect and tell the user to reattach once.
    const have = installedVersion();
    if (have && have !== START_VERSION) staleClient = have;
    for (let i = 0; i < 100; i++) {
      const ok = await new Promise((res) => { const t = net.createConnection(SOCK); t.on("connect", () => { t.destroy(); res(true); }); t.on("error", () => res(false)); });
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // Same process, same terminal: the new instance redraws everything.
    attach({ ...opts, pane: focus || opts.pane, reattached: true }).catch((e) => { clog(`reattach failed: ${e.stack || e.message}`); process.stderr.write(`tsm: reattach failed: ${e.message}\n`); process.exit(1); });
  }
  /** Version of the code installed on disk now (may be newer than this process). */
  function installedVersion() {
    try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version; } catch { return null; }
  }
  /** Remove everything this attach() registered on the process, so another attach() can own the terminal. */
  function teardown() {
    gone = true;
    process.stdin.removeListener("data", onInput);
    out.removeListener("resize", relayout);
    process.removeListener("SIGTERM", onSigTerm);
    process.removeListener("SIGHUP", onSigHup);
    process.removeListener("uncaughtException", onUncaught);
    try { stopTheme?.(); } catch { }
    for (const t of [frameTimer, flashTimer, toastTimer, syncFallback, curTimer]) clearTimeout(t);
    syncFallback = curTimer = null; paintForce = false;
    frameTimer = null;
    try { sock.removeAllListeners("close"); sock.destroy(); } catch { }
  }
  function quit(msg) {
    if (quitting) return;
    quitting = true;
    inputRestore();
    out.write(gfxClearAll()); // no image of this client stays on the terminal
    out.write(`${ESC}[23;2t`); // restore the title saved on attach
    out.write(`${ESC}[=0;1u${ESC}[?1000l${ESC}[?1002l${ESC}[?1003l${ESC}[?1006l${ESC}[?2004l${ESC}[?1004l${ESC}[?1l${ESC}[0m${ESC}[?25h${ESC}[?1049l`);
    try { process.stdin.setRawMode(false); } catch { }
    sock.destroy();
    clog(`detach${msg ? ": " + msg : ""}`);
    if (msg) process.stderr.write(`tsm: ${msg}\n`);
    process.exit(0);
  }

  if (staleClient) setTimeout(() => addToast({ title: `tsm ${staleClient} installed`, body: `${keyName(config.prefix)} d, tsm: reload`, kind: "info" }), 800);
  clog(`attach pid ${process.pid} ${cols}x${rows} TERM_PROGRAM=${process.env.TERM_PROGRAM || "?"}${remoteName() ? " remote " + remoteName() : ""}${process.env.TSM_SESSION ? " session " + process.env.TSM_SESSION : ""}`);
  const onUncaught = (e) => { clog(`uncaught ${e.stack || e.message}`); quit(`error: ${e.message} (see ${CLIENT_LOG})`); };
  const onSigTerm = () => quit(), onSigHup = () => quit();
  process.on("uncaughtException", onUncaught);
  // A reattach keeps the alternate screen and the saved title of the first attach.
  if (!opts.reattached) out.write(`${ESC}[22;2t${ESC}[?1049h${ESC}[2J${ESC}[H`); // 22;2t: save the window title, restored on exit
  // Sixel terminals: ask for the cell size in pixels (CSI 16 t); the reply is read in onInput.
  if (config.images === "inline") out.write(`${ESC}[16t`);
  else out.write(`${ESC}[2J${ESC}[H`);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", onInput);
  if (!opts.reattached) { process.stdin.on("end", () => quit()); out.on("error", () => quit()); }
  out.on("resize", relayout);
  process.on("SIGTERM", onSigTerm);
  process.on("SIGHUP", onSigHup);
  // Colours: ta's theme now, and again whenever its setting changes
  // (its /settings, another tsm, pi's theme when ta follows pi).
  await applyTheme();
  if (!gone) stopTheme = await watchTheme(() => { if (!gone) applyTheme().then(() => themeName !== "own" && setFlash(`theme: ${themeName}`)); });
}
