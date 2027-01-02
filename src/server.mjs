// tsm server: owns the PTYs. One unix socket, three kinds of peers:
//  - agents inside panes speaking herdr's JSON-lines API (ta's
//    HerdrReporter, pi's herdr-agent-state extension): pane.report_agent,
//    pane.report_agent_session, pane.report_metadata, pane.release_agent,
//    agent.list. Panes get HERDR_ENV=1 + HERDR_SOCKET_PATH + HERDR_PANE_ID,
//    so both harnesses report here with no changes.
//  - the CLI (tsm ls/new/send/wait/...): JSON lines, method "tsm.*".
//  - attached TUI clients: after {"method":"tsm.attach"} the connection
//    switches to binary frames (see FRAME below) for raw pane output.
// Status also comes from OSC 7501 (program status) and resume argv from
// OSC 7577 (MAC-checked with a per-pane token) parsed off the pane output.
import net from "node:net";
import { hostname as osHostname } from "node:os";
import { existsSync, unlinkSync, readFileSync, writeFileSync, renameSync, appendFileSync, realpathSync, readdirSync as require_readdir, mkdirSync, statSync, openSync, readSync, closeSync, copyFileSync, fsyncSync } from "node:fs";
import { AdoptedPty } from "./adopted.mjs";
import { randomBytes, createHash } from "node:crypto";
import { spawn as spawnChild, execFileSync, spawnSync as spawnSyncChild } from "node:child_process";
import { basename, join, dirname, resolve as resolvePath } from "node:path";
import pty from "node-pty";
import { makeHerdrApi, HerdrError } from "./herdr-api.mjs";
import { makeAgents } from "./agents.mjs";
import { runInPane } from "./pane-run.mjs";
import { makeRemote } from "./remote.mjs";
import * as UPDATE from "./update.mjs";
import * as PLAT from "./platform.mjs";
import { History, attachHistory } from "./history.mjs";
import { loadEngine, createVT, engineName, engineStatus } from "./vt.mjs";
import { SOCK, DIR as TSM_DIR, STATE_FILE, LOG_FILE, HOME, CONFIG_FILE, loadConfig, lineReader, keyBytes, logTo, writeFileAtomic } from "./common.mjs";
import * as index from "./index.mjs";
import * as L from "./layout.mjs";
import * as detect from "./detect.mjs";
import { loadPlugins } from "./plugins.mjs";
// Started by a previous server handing its panes over (tsm restart): path of its meta file.
const ADOPT = (() => { const i = process.argv.indexOf("--adopt"); return i > 0 ? process.argv[i + 1] : null; })();

let config = loadConfig();
// ---------- version / update (ta's release cycle, src/update.mjs) ----------
// The version is package.json's. A newer GitHub Release of dev0psai/tsm =
// "update available" (checked at start and hourly, cached 1 h per host);
// clients show it in the menu and the footer. Update = install the release
// tarball into every npm install of tsm, then the live restart.
const CODE_DIR = PLAT.modPath("..", import.meta.url).replace(/[\\/]$/, "");
const RUNNING = { version: UPDATE.VERSION, at: Date.now() };
let updateInfo = { running: RUNNING.version, available: null, checked: 0 };
async function checkUpdate({ force = false } = {}) {
  if (config.updateCheck === false) return updateInfo;
  const u = await UPDATE.checkUpdate(RUNNING.version, { force });
  const prev = updateInfo.available?.version;
  updateInfo = { running: RUNNING.version, checked: Date.now(), available: u ? { version: u.version, notice: u.notice } : null };
  if (u && u.version !== prev) { log("update available", RUNNING.version, "->", u.version); broadcastSoon(); }
  return updateInfo;
}
/** The code a restart would load: every src/*.mjs must parse. Returns the problem, or "". */
/** server.mjs the next server should run: the caller's (tsm restart / update), else where `tsm` on PATH resolves, else this one. */
function handoffTarget(fromCaller) {
  const ok = (f) => f && existsSync(f) && !execCheck(f);
  if (ok(fromCaller)) return fromCaller;
  for (const d of PLAT.pathDirs()) {
    // Windows: npm puts tsm.cmd shims next to node_modules\tsm.
    const cands = PLAT.IS_WIN ? [join(d, "node_modules", "tsm", "src", "server.mjs")] : [];
    try { const b = realpathSync(join(d, "tsm")); cands.push(join(dirname(dirname(b)), "src", "server.mjs")); } catch { }
    for (const f of cands) if (ok(f)) return f;
  }
  return PLAT.modPath("./server.mjs", import.meta.url);
}
/**
 * The node to start a new server with (live restart). Usually this server's own node, but
 * that binary can be broken under a running process: Homebrew upgraded node 26.0.0 ->
 * 26.15.1 and removed the libllhttp it links, so the running server (already loaded)
 * was fine but every new `node` from that path died at start, and a live restart said
 * "src/adopted.mjs does not parse" (2026-12-28). Try it, then node next to the tsm
 * install, then node on PATH, and use the first that runs.
 */
let workingNode = null;
function nodeForChildren() {
  const runs = (n) => { try { return /^v\d/.test(execFileSync(n, ["--version"], { timeout: 10000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()); } catch { return false; } };
  if (workingNode && runs(workingNode)) return workingNode;
  const exe = PLAT.IS_WIN ? "node.exe" : "node";
  const cands = [process.execPath];
  // <prefix>/lib/node_modules/tsm -> <prefix>/bin/node ; Windows <prefix>/node_modules/tsm -> <prefix>/node.exe
  for (let d = CODE_DIR, i = 0; i < 4; i++, d = dirname(d)) cands.push(join(d, "bin", exe), join(d, exe));
  for (const dir of (process.env.PATH || "").split(PLAT.IS_WIN ? ";" : ":")) if (dir) cands.push(join(dir, exe));
  for (const c of [...new Set(cands)]) if (existsSync(c) && runs(c)) { if (c !== process.execPath) log("node for new processes:", c, `(this server's ${process.execPath} does not start)`); return (workingNode = c); }
  return process.execPath;
}
function syntaxError(f) {
  try { execFileSync(nodeForChildren(), ["--check", f], { timeout: 20000, stdio: ["ignore", "ignore", "pipe"] }); return ""; }
  catch (e) { const msg = String(e.stderr || "").trim().split("\n").find((l) => /Error/.test(l)) || e.message; return `${f} does not parse (${msg.slice(0, 200)})`; }
}
function execCheck(f) { return syntaxError(f); }
function codeCheck() {
  for (const f of require_readdir(join(CODE_DIR, "src")).filter((x) => x.endsWith(".mjs"))) {
    const bad = syntaxError(join(CODE_DIR, "src", f)); if (bad) return bad.replace(join(CODE_DIR, "src") + (PLAT.IS_WIN ? "\\" : "/"), "src/");
  }
  return "";
}
const TSM_VERSION = UPDATE.VERSION;
const log = (...a) => logTo(LOG_FILE, a.join(" ")); // capped, rolls to server.log.1

// ---------- frames (attached clients) ----------
// [type u8][len u32be][payload]. Types: J=json, O=output(payload: paneId\0bytes), I=input (client->server)
export const FRAME = { J: 0x4a, O: 0x4f, I: 0x49 };
function frame(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const h = Buffer.allocUnsafe(5);
  h[0] = type; h.writeUInt32BE(body.length, 1);
  return Buffer.concat([h, body]);
}

// ---------- panes ----------
const panes = new Map(); // id -> pane
let order = [];          // display order of pane ids (grouped by workspace when shown)
let nextId = 1;
// Workspaces: project containers, like herdr's. Every pane belongs to one.
const workspaces = new Map(); // id -> { id, name, cwd, created }
let wsOrder = [];
let nextWs = 1;

const RANK = { blocked: 4, working: 3, done: 2, idle: 1, exited: 0 };
function wsInfo(w) {
  const ps = order.map((id) => panes.get(id)).filter((p) => p.ws === w.id && !p.scratch);
  const state = ps.reduce((best, p) => ((RANK[p.state] ?? 0) > (RANK[best] ?? -1) ? p.state : best), ps.length ? "idle" : "empty");
  return { id: w.id, name: w.name, cwd: w.cwd, state, panes: ps.map((p) => p.id), created: w.created, git: gitOf(w), worktree: w.worktree || null, metadata: wsMetaLive(w) };
}
/** Shell pid, tty and foreground processes of a pane (ps on Unix; the pid only on Windows). */
async function processInfo(p) {
  const pid = p.pty?.pid ?? null;
  const out = { pane_id: p.id, shell_pid: pid, tty: null, foreground_process_group_id: null, foreground_processes: [] };
  if (!pid || PLAT.IS_WIN) return out;
  try {
    const one = execFileSync("ps", ["-o", "tty=,tpgid=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim().split(/\s+/);
    if (one[0] && one[0] !== "??" && one[0] !== "?") out.tty = one[0].startsWith("/dev/") ? one[0] : `/dev/${one[0]}`;
    const fg = Number(one[1]);
    if (fg > 0) {
      out.foreground_process_group_id = fg;
      const rows = execFileSync("ps", ["-axo", "pid=,pgid=,comm=,args="], { encoding: "utf8", timeout: 3000 }).split("\n");
      for (const r of rows) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(r);
        if (!m || Number(m[2]) !== fg) continue;
        const cpid = Number(m[1]);
        let cwd = null;
        try { cwd = execFileSync("lsof", ["-a", "-p", String(cpid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 2000 }).split("\n").find((l) => l.startsWith("n"))?.slice(1) || null; } catch { }
        out.foreground_processes.push({ pid: cpid, name: basename(m[3]), argv0: m[3], cmdline: m[4], argv: m[4].split(/\s+/), cwd });
      }
    }
  } catch { }
  return out;
}
/** herdr workspace.report_metadata: display tokens per source; expired ones dropped. */
function wsMetaLive(w) {
  const out = {};
  for (const [src, m] of Object.entries(w.meta || {})) {
    if (m.expires && m.expires < Date.now()) { delete w.meta[src]; continue; }
    Object.assign(out, m.tokens);
  }
  for (const k of Object.keys(out)) if (out[k] == null) delete out[k];
  return Object.keys(out).length ? out : null;
}
/** Space name for a folder: the git repo it is in (herdr: name from repo), else the folder. */
function wsName(cwd) {
  if (!cwd) return "~";
  for (let d = cwd; d && d !== "/" && d !== HOME; d = d.slice(0, d.lastIndexOf("/")) || "/") if (existsSync(join(d, ".git"))) return basename(d);
  return basename(cwd) || "~";
}
function createWs({ name, cwd, id, created, autoName, worktree, after, meta } = {}) {
  id ||= `w${nextWs++}`;
  const n = Number(String(id).slice(1));
  if (n >= nextWs) nextWs = n + 1;
  const w = { id, name: name || wsName(cwd), cwd: cwd && existsSync(cwd) ? cwd : HOME, created: created || Date.now() };
  // A name derived from the folder follows the space's folder; one you typed stays.
  w.autoName = autoName ?? (!name || name === wsName(cwd) || name === basename(cwd || ""));
  // Linked git worktree (herdr worktree provenance): { repo, branch, path, parent }.
  if (worktree) { w.worktree = worktree; w.autoName = false; }
  if (meta && typeof meta === "object") w.meta = meta; // workspace.report_metadata, kept across restarts
  workspaces.set(id, w);
  // A worktree space goes right after its repo's space and the worktrees already there.
  const pi = after ? wsOrder.indexOf(after) : -1;
  if (pi >= 0) { let j = pi + 1; while (j < wsOrder.length && workspaces.get(wsOrder[j])?.worktree?.parent === after) j++; wsOrder.splice(j, 0, id); }
  else wsOrder.push(id);
  emit("workspace.created", { workspace_id: id, name: w.name, cwd: w.cwd });
  broadcastSoon(); saveSoon();
  return w;
}
/** Workspace for a new pane: explicit id/name, else the one whose folder matches, else a new one. */
function resolveWs(a) {
  if (a.ws && workspaces.has(a.ws)) return workspaces.get(a.ws);
  if (a.ws) { const byName = [...workspaces.values()].find((w) => w.name === a.ws); if (byName) return byName; return createWs({ name: a.ws, cwd: a.cwd }); }
  if (a.newWs) return createWs({ name: a.wsName, cwd: a.cwd });
  const cwd = a.cwd && existsSync(a.cwd) ? realp(a.cwd) : null;
  const same = cwd && [...workspaces.values()].find((w) => realp(w.cwd) === cwd);
  return same || createWs({ cwd: a.cwd });
}
function findWs(ref) {
  if (ref == null || ref === "") return null;
  ref = String(ref);
  if (workspaces.has(ref)) return workspaces.get(ref);
  if (/^\d+$/.test(ref)) return workspaces.get(wsOrder[Number(ref) - 1]);
  const all = [...workspaces.values()];
  return all.find((w) => w.name === ref) || all.find((w) => w.name.toLowerCase().includes(ref.toLowerCase())) || null;
}
function removeWs(id, killPanes) {
  if (!workspaces.has(id)) return;
  if (killPanes) for (const pid of order.filter((x) => panes.get(x)?.ws === id)) removePane(pid);
  workspaces.delete(id);
  emit("workspace.closed", { workspace_id: id });
  for (const t of tabsOf(id)) removeTab(t);
  wsOrder = wsOrder.filter((x) => x !== id);
  broadcast(); saveSoon();
}
let size = { cols: 120, rows: 40 }; // full pane area of the last-resized client
/**
 * herdr's sizing rule: one foreground window decides pane sizes - the one you last typed in,
 * clicked, resized or attached. Other windows showing the same pane draw it at that size.
 * Before 0.5.79 every attached window resized the panes it showed to its own slot, in turn:
 * with two windows of different sizes on one pane, the agent redrew for one size and then the
 * other, and its output landed under its own prompt.
 */
let foreground = null;
function promote(c) {
  if (!c?.binary || foreground === c) return false;
  foreground = c;
  if (c.cols && c.rows) size = { cols: c.cols, rows: c.rows };
  return true;
}

// ---------- split layouts ----------
// One tree per space (see layout.mjs). No tree, or a single leaf = the
// focused pane fills the area (the pre-split behaviour). The server keeps the
// trees so every client and `tsm split` see the same layout.
// Tabs (herdr tabs): a space holds one or more tabs; each tab has its own
// split layout and its own panes. Tab id = "<ws>:t<N>". A pane's tab is p.tab.
const layouts = new Map(); // tab id -> tree
const tabs = new Map();    // tab id -> { id, ws, name, created }
let tabOrder = [];
function tabsOf(wsId) { return tabOrder.filter((t) => tabs.get(t)?.ws === wsId); }
function createTab({ ws, name, id, created } = {}) {
  if (!id) { let k = 1; while (tabs.has(`${ws}:t${k}`)) k++; id = `${ws}:t${k}`; }
  const t = { id, ws, name: name || "", created: created || Date.now() };
  tabs.set(id, t);
  // Keep a space's tabs together in tabOrder.
  const last = tabOrder.map((x, i) => [x, i]).filter(([x]) => tabs.get(x)?.ws === ws).pop();
  if (last) tabOrder.splice(last[1] + 1, 0, id); else tabOrder.push(id);
  emit("tab.created", { tab_id: id, workspace_id: ws, name: t.name });
  broadcastSoon(); saveSoon();
  return t;
}
/**
 * Move spaces as one block (herdr workspace.move_block): ids keep their given
 * order and land before `before` (null = at the end). A worktree's parent
 * brings its worktrees along. Emits workspace.reordered.
 */
function moveBlock(ids, before) {
  ids = ids.map((x) => findWs(x)?.id).filter(Boolean);
  if (!ids.length) throw new Error("no workspaces to move");
  // A repo space moves with its worktree spaces.
  const block = [];
  for (const id of ids) { if (!block.includes(id)) block.push(id); for (const x of wsOrder) if (workspaces.get(x)?.worktree?.parent === id && !block.includes(x)) block.push(x); }
  if (before && block.includes(before)) return { ok: true, order: [...wsOrder] }; // onto itself: nothing to do
  const beforeId = before ? findWs(before)?.id : null;
  if (before && !beforeId) throw new Error(`no workspace ${before}`);
  const was = wsOrder.join(",");
  wsOrder = wsOrder.filter((x) => !block.includes(x));
  const at = beforeId ? wsOrder.indexOf(beforeId) : wsOrder.length;
  wsOrder.splice(at, 0, ...block);
  if (wsOrder.join(",") !== was) { emit("workspace.reordered", { workspace_ids: [...wsOrder], moved: block }); broadcast(); saveSoon(); }
  return { ok: true, order: [...wsOrder] };
}
/** The tab a new pane joins: the given one, else the space's first tab (made if missing). */
function tabFor(wsId, want) {
  if (want && tabs.get(want)?.ws === wsId) return want;
  return tabsOf(wsId)[0] || createTab({ ws: wsId }).id;
}
function removeTab(id) {
  if (!tabs.has(id)) return;
  tabs.delete(id); layouts.delete(id);
  tabOrder = tabOrder.filter((x) => x !== id);
  emit("tab.closed", { tab_id: id });
}
function tabInfo(t) {
  const ps = order.filter((id) => panes.get(id)?.tab === t.id);
  const st = ps.map((id) => panes.get(id).state).reduce((best, x) => ((RANK[x] ?? 0) > (RANK[best] ?? -1) ? x : best), ps.length ? "idle" : "empty");
  return { id: t.id, ws: t.ws, name: t.name || `tab ${t.id.split(":t")[1]}`, panes: ps, state: st };
}
function layoutOf(tabId) { return layouts.get(tabId) || null; }
function setLayout(tabId, tree) {
  tree = L.prune(tree, (id) => panes.has(id) && panes.get(id).tab === tabId);
  if (tree == null || L.isLeaf(tree)) layouts.delete(tabId); else layouts.set(tabId, tree);
  emit("layout.updated", { tab_id: tabId, workspace_id: tabs.get(tabId)?.ws || null, tree: layouts.get(tabId) || null });
  for (const c of clients) if (c.binary) sendView(c);
  broadcast(); saveSoon();
}
/** Panes a client shows: the focused pane's space layout, or just the focused pane. */
function viewOf(c) {
  const p = c.focus && panes.get(c.focus) && !panes.get(c.focus).scratch ? panes.get(c.focus) : null;
  if (!p) return { tree: null, rects: [] };
  const t = layoutOf(p.tab);
  const tree = t && L.has(t, p.id) ? t : p.id;
  const rects = L.compute(tree, { x: 0, y: 0, w: c.cols || size.cols, h: c.rows || size.rows }, "", { panes: [], borders: [] }, config.gap | 0).panes;
  return { tree, rects };
}
/** Size each pane to its slot in the view of a client that shows it (else the full area). */
/** Make the program repaint its whole screen: shrink its terminal a row and put it back. */
function nudgeRedraw(p) {
  if (!p?.pty) return;
  const c = p.term.cols, r = p.term.rows;
  try { p.pty.resize(c, Math.max(2, r - 1)); } catch { }
  setTimeout(() => { try { if (p.pty && p.term.cols === c && p.term.rows === r) p.pty.resize(c, r); } catch { } }, 150);
}
let importedNudged = false;
/** herdr's rule: panes imported in a live handoff (or with restored history) get ONE resize
 *  nudge right after the first client attaches - not lazily when each pane is first shown.
 *  A nudge on show made the program repaint and scroll (pi-tui clears the screen and its
 *  scrollback on every height change) exactly as you switched to that pane. */
function nudgeImportedPanes() {
  const list = order.map((id) => panes.get(id)).filter((p) => p?.redrawOnShow && p.pty && !p.lazy);
  if (!list.length) return;
  for (const p of list) {
    p.redrawOnShow = false;
    const c = p.term.cols, r = p.term.rows;
    const low = r > 2 ? [c, r - 1] : [Math.max(4, c - 1), r]; // herdr: a row less, or a column on a 2-row pane
    try { p.pty.resize(low[0], low[1]); } catch { }
    setTimeout(() => { try { p.pty?.resize(c, r); } catch { } }, 80).unref?.();
  }
  log("handoff nudge", list.length, "panes");
}
function fitPanes() {
  const want = new Map();
  // The foreground window first (herdr): its slot sizes are the panes' sizes. Other windows add
  // only panes the foreground one does not show.
  if (foreground && (!clients.has(foreground) || !foreground.binary)) foreground = null;
  if (!foreground) foreground = [...clients].reverse().find((x) => x.binary) || null;
  const order = foreground ? [foreground, ...[...clients].filter((x) => x !== foreground)] : [...clients];
  for (const c of order) if (c.binary) for (const r of viewOf(c).rects) if (!want.has(r.id)) want.set(r.id, { cols: Math.max(2, r.w), rows: Math.max(2, r.h) });
  // Only panes on someone's screen are resized; the rest keep their size
  // until shown (no resize churn for agents nobody is looking at).
  for (const [id, s] of want) {
    const p = panes.get(id);
    if (!p) continue;
    // Skip only when both the mirror and the pty are known to be at the slot
    // size. A pane taken over in a live handoff (p.ptySizeUnknown) is resized
    // once anyway: its pty may be at a size the mirror never had (an earlier
    // handoff, `stty rows` inside it), and an agent drawing 48 rows into a
    // 46-row slot loses its input box borders and pushes the status line off.
    const pc = p.pty?.cols ?? p.term.cols, pr = p.pty?.rows ?? p.term.rows;
    if (!p.ptySizeUnknown && p.term.cols === s.cols && p.term.rows === s.rows && pc === s.cols && pr === s.rows) continue;
    try { p.pty?.resize(s.cols, s.rows); p.term.resize(s.cols, s.rows); p.ptySizeUnknown = false; } catch { }
    checkPins(p); // reflow moves pictures with their lines
  }
}
/** ta (it was called tim-agent until 0.8.75): an agent name in reports, a command in argv. */
function isTa(name) { return name === "ta" || name === "tim-agent"; }
/**
 * The command to start ta with: "ta", or "ta" on a machine whose ta is older than the
 * rename (0.8.75) and has only that command. Anything else is left as it is.
 */
let taCmd = null;
function taArgv(argv) {
  if (!argv?.length || !isTa(argv[0])) return argv;
  if (taCmd == null) {
    const has = (n) => PLAT.pathDirs().some((d) => PLAT.exeNames(n).some((x) => existsSync(join(d, x))));
    taCmd = has("ta") ? "ta" : has("tim-agent") ? "tim-agent" : "ta";
  }
  return [taCmd, ...argv.slice(1)];
}
/** A placement as sent to windows: row = its screen row now, read from its pin (negative once scrolled up). */
function plOut(x) {
  const { pin, ...rest } = x;
  return { ...rest, row: pin ? pin.row : x.row };
}
/** Placements whose text is gone (erased, scrolled out of the buffer) are dropped, as Ghostty drops them. */
function livePlacements(p) {
  const pls = p.placements || [];
  if (pls.some((x) => x.pin && !x.pin.alive)) p.placements = pls.filter((x) => !x.pin || x.pin.alive);
  return p.placements.map(plOut).filter((x) => x.row != null);
}
function imagesMsg(p) {
  return { type: "images", pane: p.id, images: (p.images || []).map(({ id, w, h, pxW, pxH }) => ({ id, w, h, pxW, pxH })), placements: livePlacements(p) };
}
/** After output or a resize: tell the windows when any picture moved (its text scrolled, rewrapped or was erased). */
function checkPins(p) {
  if (!p.placements?.length && !p.pinSig) return;
  const sig = p.placements.map((x) => `${x.id}@${x.pin ? x.pin.row : x.row}`).join(" ");
  if (sig === p.pinSig) return;
  p.pinSig = sig;
  sendImagesSoon(p);
}
function dropPlacements(p, keep = () => false) {
  for (const x of p.placements || []) if (!keep(x)) x.pin?.dispose();
  p.placements = (p.placements || []).filter(keep);
}
// pi redraws as "delete all placements, place the visible ones": tell the
// window once per burst, not once per sequence.
function sendImagesSoon(p) {
  if (p.imgTimer) return;
  p.imgTimer = setTimeout(() => { p.imgTimer = null; if (panes.has(p.id)) sendImages(p); }, 16);
}
function sendImages(p) {
  const msg = JSON.stringify(imagesMsg(p));
  for (const c of clients) if (shown(c, p.id)) c.json(msg, true);
}
function shown(c, id) { return c.binary && (c.focus === id || c.shown?.has(id) || c.scratch === id); }
function sendView(c) {
  fitPanes();
  const { tree, rects } = viewOf(c);
  const before = c.shown || new Set();
  c.shown = new Set(rects.map((r) => r.id));
  c.json({ type: "layout", tree, rects });
  // Panes that just became visible need their screen; the focused one gets the full snapshot path.
  for (const id of c.shown) if (!before.has(id) && id !== c.focus) sendPaneSnap(c, id);
  sendScratch(c);
}

function sendScratch(c) {
  // The floating scratch terminal, sized to the box the window draws for it.
  if (!c.scratch || !panes.has(c.scratch)) return;
  const sp = panes.get(c.scratch);
  const sc = Math.max(20, Math.floor((c.cols || size.cols) * 0.8)), sr = Math.max(6, Math.floor((c.rows || size.rows) * 0.6));
  if (sp.term.cols !== sc || sp.term.rows !== sr) { try { sp.pty?.resize(sc, sr); sp.term.resize(sc, sr); } catch { } }
  c.json({ type: "scratch", pane: sp.id, cols: sc, rows: sr, data: snapshot(sp) });
}

function paneInfo(p) {
  const e = p.sessionPath ? index.list().find((x) => x.path === p.sessionPath) : p.sessionId ? index.list().find((x) => x.id === p.sessionId) : null;
  return {
    id: p.id, ws: p.ws, tab: p.tab, name: p.name || e?.name || "", cwd: p.cwd, profile: p.profile, argv: p.argv, labels: p.labels || {},
    state: p.state, msg: p.msg || "", agent: p.agent || "", title: p.title || "",
    session: p.sessionPath || "", sessionId: p.sessionId || "", resume: p.resumeArgv || null,
    model: e?.model || "", tokens: e?.tokens || 0, first: e?.first || "", last: e?.last || "",
    created: p.created, changed: p.changed, activity: p.activity, exit: p.exitCode ?? null, pid: p.pty?.pid ?? null,
    size: p.term ? { cols: p.term.cols, rows: p.term.rows, ptyCols: p.pty?.cols ?? null, ptyRows: p.pty?.rows ?? null } : null,
    detect: p.reported ? "reported" : p.scrapeAgent ? `screen:${p.scrapeAgent}` : "",
    status: statusText(p), displayAgent: metaLive(p)?.display_agent || "",
  };
}

function setState(p, state, msg) {
  if (state === "idle" && p.state === "working") state = "done"; // finished a turn
  if (state === "idle" && p.state === "done") state = "done";    // stays done until seen
  if (p.state === state && (msg ?? "") === (p.msg ?? "")) return;
  const prev = p.state;
  p.state = state; p.msg = msg || ""; p.changed = Date.now();
  if (state === "done" && [...clients].some((c) => c.focus === p.id && c.visible)) p.state = "idle";
  log("state", p.id, prev, "->", p.state, p.msg);
  if (p.state !== prev || (msg ?? "")) emit("pane.agent_status_changed", statusData(p), p);
  if (p.state !== prev) {
    runHook(p);
    notifyState(p, prev);
    // Paired phones: a turn finished, an agent waits for you, or a pane exited badly.
    const kind = p.state === "done" ? "done" : p.state === "blocked" ? "blocked" : p.state === "exited" && p.exitCode ? "failed" : null;
    if (kind && !p.scratch) {
      const w = workspaces.get(p.ws);
      try { remote.notify({ kind, pane: p.id, space: w?.name || p.ws, name: p.name || null, msg: p.msg || null, sessionId: p.sessionId || null }); } catch { }
    }
    // herdr: request alerts always; done only for panes you are not watching.
    if (p.state === "blocked") playSound("request", p);
    // A finished turn becomes "done" only when nobody watches the pane (else idle),
    // so "done" alone means "finished out of sight". config.sound.focused = true
    // plays it for the watched pane too.
    else if (prev === "working" && (p.state === "done" || (p.state === "idle" && soundCfg().focused))) playSound("done", p);
  }
  broadcast();
  saveSoon();
}

// ---------- event subscriptions (herdr events.subscribe) ----------
// A subscriber sends {"method":"events.subscribe","params":{"subscriptions":[
//   {"type":"pane.agent_status_changed"},            // all panes (pane_id optional, unlike herdr)
//   {"type":"pane.output_matched","pane_id":"p3","match":{"type":"regex","value":"PASS"}},
//   {"type":"pane.created"}, {"type":"pane.closed"}, {"type":"pane.exited"},
//   {"type":"workspace.created"|"workspace.closed"|"workspace.renamed"}, {"type":"layout.updated"} ]}}
// and then reads one JSON line per event: {"event":"…","data":{…}}.
// Same envelope and names as herdr, so a herdr client works against tsm.
const subscribers = new Set();
const EVENT_TYPES = new Set(["pane.message", "tab.created", "tab.closed", "tab.renamed", "pane.agent_status_changed", "pane.output_matched", "pane.created", "pane.closed", "pane.exited", "pane.focused", "pane.updated", "workspace.created", "workspace.closed", "workspace.renamed", "workspace.updated", "workspace.reordered", "layout.updated", "worktree.created"]);
function parseSubs(params) {
  const list = params?.subscriptions;
  if (!Array.isArray(list) || !list.length) throw new Error("subscriptions: non-empty array required");
  return list.map((s) => {
    if (!EVENT_TYPES.has(s?.type)) throw new Error(`unknown event type ${s?.type}`);
    const out = { type: s.type, pane: s.pane_id ? findPane(s.pane_id)?.id || s.pane_id : null };
    if (s.type === "pane.output_matched") {
      const v = s.match?.value ?? s.match ?? s.pattern;
      if (v == null) throw new Error("pane.output_matched needs match.value");
      out.re = s.match?.type === "substring" || s.match?.type === "contains" ? new RegExp(String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : new RegExp(String(v), s.match?.flags || "");
      out.seen = new Set(); // one event per matching line
    }
    return out;
  });
}
function statusData(p) {
  return { pane_id: p.id, workspace_id: p.ws, agent_status: p.state === "parked" || p.state === "exited" ? "unknown" : p.state, agent: p.agent || null, display_agent: p.name || null, title: p.title || null, message: p.msg || null, session_id: p.sessionId || null };
}
function emitTo(c, event, data, p) {
  for (const s of c.subs || []) {
    if (s.type !== event || s.re) continue;
    if (s.pane && p && s.pane !== p.id) continue;
    if (!c.sock.destroyed) c.sock.write(JSON.stringify({ event, data }) + "\n");
    return;
  }
}
function emit(event, data, p) { for (const c of subscribers) emitTo(c, event, data, p); pluginFire(event, data); }
let pluginFire = () => { };
const pluginCtx = () => ({
  version: TSM_VERSION,
  panes: () => order.map((id) => paneInfo(panes.get(id))),
  focus: (id) => { for (const c of clients) if (c.binary) focus(c, id); },
  send: (id, text) => { const p = panes.get(id); try { p?.pty?.write(String(text)); } catch { } },
  notify: (title, body) => { for (const c of clients) if (c.binary) c.json({ type: "notify", title: String(title), body: String(body || "") }); },
  log: (m) => log("plugin:", m),
});
/** Output-match subscriptions: check the pane's screen after it prints (throttled). */
function matchSoon(p) {
  if (p.matchTimer) return;
  p.matchTimer = setTimeout(() => { p.matchTimer = null; if (panes.has(p.id)) matchOutput(p); }, 150);
}
function matchOutput(p) {
  if (!subscribers.size) return;
  for (const c of subscribers) for (const s of c.subs) {
    if (!s.re || (s.pane && s.pane !== p.id)) continue;
    for (const line of screenText(p).split("\n")) {
      s.re.lastIndex = 0;
      if (!line.trim() || !s.re.test(line) || s.seen.has(line)) continue;
      s.seen.add(line);
      if (s.seen.size > 500) s.seen.clear();
      if (!c.sock.destroyed) c.sock.write(JSON.stringify({ event: "pane.output_matched", data: { pane_id: p.id, workspace_id: p.ws, line, matched_line: line } }) + "\n");
    }
  }
}

// ---------- sounds (herdr [ui.sound]) ----------
// Settings: config.sound, overridden by ~/.tsm/sound.json (written by the
// sound menu / `tsm sound`), so changing them never rewrites config.json.
const SOUND_FILE = join(TSM_DIR, "sound.json");
function soundCfg() {
  let o = {};
  try { o = JSON.parse(readFileSync(SOUND_FILE, "utf8")); } catch { }
  return { ...config.sound, ...o, agents: { ...(config.sound?.agents || {}), ...(o.agents || {}) } };
}
function setSoundCfg(patch) {
  let o = {};
  try { o = JSON.parse(readFileSync(SOUND_FILE, "utf8")); } catch { }
  o = { ...o, ...patch, agents: { ...(o.agents || {}), ...(patch.agents || {}) } };
  writeFileAtomic(SOUND_FILE, JSON.stringify(o, null, 1));
  return soundCfg();
}
// macOS names (Glass, Funk…) have Windows stand-ins in C:\Windows\Media.
const WIN_SOUND = { Glass: "Windows Notify System Generic", Funk: "Windows Exclamation", Ping: "Windows Ding", Hero: "tada", Submarine: "Windows Notify Messaging" };
export function soundPath(v) {
  if (!v) return null;
  if (v.includes("/") || v.includes("\\")) return v.replace(/^~(?=[\\/])/, HOME);
  const names = PLAT.IS_WIN ? [v, WIN_SOUND[v]].filter(Boolean) : [v];
  for (const n of names) for (const d of PLAT.defaultSoundDirs()) for (const ext of [".aiff", ".mp3", ".wav", ".m4a", ""]) { const f = join(d, n + ext); if (existsSync(f)) return f; }
  return null;
}
let lastSound = 0;
function playSound(kind, p) {
  const s = soundCfg();
  if (!s.enabled) return;
  const ag = p?.agent && s.agents?.[p.agent];
  if (ag === "off") return;
  if (!s[kind]) return;
  // Several agents finishing together: one sound, not a chord.
  if (Date.now() - lastSound < 400) return;
  lastSound = Date.now();
  // Clients attached over SSH (tsm --machine) play it on the machine you sit at.
  const att = [...clients].filter((cl) => cl.binary);
  for (const cl of att) if (cl.remote) cl.json({ type: "sound", kind, name: s[kind], volume: s.volume ?? 0.6 });
  log("sound", kind, p?.id || "", s[kind]);
  // Here too, unless everyone watching is remote (a server on Linux has no speakers you hear).
  if (att.length && att.every((cl) => cl.remote)) return;
  const file = soundPath(s[kind]);
  if (!file) return;
  const cmd = PLAT.soundCommand(file, Math.max(0, Math.min(1, Number(s.volume ?? 0.6))));
  if (!cmd) return;
  const c = spawnChild(cmd[0], cmd[1], { detached: true, stdio: "ignore", windowsHide: true });
  c.on("error", () => { });
  c.unref();
}
/** macOS notification centre (herdr ui.toast.delivery = "system"). */
function notifyDesktop(title, body) {
  // Over SSH: the attached Mac shows it.
  for (const cl of clients) if (cl.binary && cl.remote) cl.json({ type: "notify", title, body });
  if (process.platform !== "darwin" && !PLAT.IS_WIN) return;
  const [cmd, args] = PLAT.notifyCommand(title, String(body).slice(0, 240));
  const c = spawnChild(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
  c.on("error", () => { });
  c.unref();
}
/** Agent state changes as desktop notifications, when config.notify is on (off by default; sounds are the default alert). */
function notifyState(p, prev) {
  const n = config.notify;
  if (!n || watched(p)) return;
  const name = p.name || p.agent || p.id;
  const W = workspaces.get(p.ws)?.name || "";
  if (p.state === "blocked" && n.blocked !== false) notifyDesktop(`◆ ${name} needs you`, `${W ? W + " · " : ""}${p.msg || "approval"}`);
  else if (p.state === "done" && prev === "working" && n.done !== false) notifyDesktop(`✓ ${name} finished`, W);
}
/** Is somebody looking at this pane right now (focused or in a visible split)? */
function watched(p) { return [...clients].some((c) => c.binary && c.visible && (c.focus === p.id || c.shown?.has(p.id))); }

function runHook(p) {
  const cmd = config.hooks?.[p.state];
  if (!cmd) return;
  const [sh, ...shArgs] = PLAT.shellCommand(cmd);
  const c = spawnChild(sh, shArgs, {
    detached: true, stdio: "ignore", windowsHide: true,
    env: { ...process.env, TSM_PANE: p.id, TSM_NAME: paneInfo(p).name, TSM_STATE: p.state, TSM_MSG: p.msg || "", TSM_CWD: p.cwd },
  });
  c.unref();
}

function createPane({ argv, cwd, name, profile, env = {}, id, resumeArgv, sessionPath, created, ws, lazy, agent, labels, restoring, tab, adopted, screen, token: oldToken, cols, rows, scratch }) {
  id ||= `p${nextId++}`;
  ws = (ws && workspaces.has(ws) ? workspaces.get(ws) : resolveWs({ cwd })).id;
  const prof = config.profiles[profile] || null;
  argv = argv?.length ? argv : prof?.argv || config.profiles[config.defaultProfile]?.argv || ["ta"];
  argv = taArgv(argv);
  argv = argv.flat();
  cwd = cwd && existsSync(cwd) ? cwd : HOME;
  const token = oldToken || randomBytes(16).toString("hex"); // a handed-over pane keeps its token
  const penv = {
    ...process.env, ...(prof?.env || {}), ...env,
    TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "tsm", TERM_PROGRAM_VERSION: TSM_VERSION,
    // Windows: herdr clients (ta, pi hooks) prepend \\.\pipe\ themselves, so pass the bare pipe name.
    HERDR_ENV: "1", HERDR_SOCKET_PATH: PLAT.isPipe(SOCK) ? SOCK.slice("\\\\.\\pipe\\".length) : SOCK, HERDR_PANE_ID: id,
    TSM: SOCK, TSM_PANE: id, OSC7577_TOKEN: token,
    // Both prefixes: ta 0.8.75+ reads TA_* (and maps it onto the old names), older ta only TIM_AGENT_*.
    TA_PROGRAM_STATUS: "1", TIM_AGENT_PROGRAM_STATUS: "1",
    // tsm draws pictures inline (config.images "inline"): tell ta it
    // may send them (ta 0.8.34+ keeps them off inside tsm unless asked).
    ...(config.images === "inline" ? { TA_TSM_IMAGES: "1", TIM_AGENT_TSM_IMAGES: "1" } : {}),
  };
  // Parent terminal / multiplexer / agent session ids must not leak into panes.
  for (const k of ["TMUX", "TMUX_PANE", "HERDR_WORKSPACE_ID", "REX_BLOCK", "HC_TERMINAL_ID", "ITERM_SESSION_ID", "TERM_SESSION_ID", "KITTY_WINDOW_ID", "WEZTERM_PANE", "GHOSTTY_SURFACE_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_SESSION_ID"]) if (!(k in env)) delete penv[k];
  // The live terminal keeps the screen + liveScrollback rows as xterm cells
  // (cols × 12 bytes per row). Everything older (up to `scrollback` rows in
  // total) is kept compactly as text + colours in p.hist (src/history.mjs).
  // An adopted pane's mirror starts at the size its pty had in the old server
  // (its screen snapshot was drawn at that size), not at the window size.
  const term = createVT({ cols: cols || size.cols, rows: rows || size.rows, scrollback: liveRows() });
  const hist = new History(Math.max(0, (config.scrollback ?? 5000) - liveRows()));
  attachHistory(term, hist);
  const p = {
    id, ws, tab: scratch ? null : tabFor(ws, tab), scratch: !!scratch, name: name || "", cwd, profile: profile || "", argv, env, token, term, hist,
    state: lazy ? "parked" : "idle", msg: "", agent: agent || "", title: "", labels: (labels && typeof labels === "object") ? { ...labels } : {}, sessionPath: sessionPath || "", sessionId: sessionPath ? sessionIdOf(sessionPath) : "", resumeArgv: resumeArgv || null,
    kitty: [0], created: created || Date.now(), changed: Date.now(), activity: Date.now(), exitCode: null, pty: null, lazy: !!lazy, penv, isShell: isShellArgv(argv),
  };
  if (!p.sessionId && argv.includes("--session")) p.sessionId = argv[argv.indexOf("--session") + 1] || "";
  if (lazy) { registerPane(p); return p; }
  if (adopted) {
    // Its screen as the old server had it, then live output on top.
    if (screen) term.write(screen);
    spawnInto(p, adopted);
    registerPane(p);
    return p;
  }
  if (restoring) loadHistory(p);
  registerPane(p);
  if (restoring && p.resumeArgv?.length) queueRestore(p); else spawnInto(p);
  return p;
}
// Agents resumed at server start launch one at a time, config.restoreDelayMs
// apart (herdr session.startup_per_agent_delay_ms, default 100), so 30 agents
// do not hit the CPU and the model router in the same instant. Their panes and
// layout are there at once; each shows "starting" until its turn.
const restoreQueue = [];
let restoreTimer = null;
function queueRestore(p) {
  const ms = Number(config.restoreDelayMs ?? 100);
  if (!(ms > 0)) return spawnInto(p);
  p.state = "starting";
  restoreQueue.push(p);
  if (!restoreTimer) restoreTimer = setTimeout(nextRestore, 0);
}
function nextRestore() {
  restoreTimer = null;
  const p = restoreQueue.shift();
  if (!p) return;
  if (panes.has(p.id) && !p.pty) { p.state = "idle"; log("resume", p.id, "(" + restoreQueue.length + " queued)"); spawnInto(p); broadcastSoon(); }
  if (restoreQueue.length) restoreTimer = setTimeout(nextRestore, Number(config.restoreDelayMs ?? 100));
}

/** Start a parked (lazy) pane's process. Refuses when herdr still has it open. */
async function startPane(p, { takeover = false } = {}) {
  if (!p.lazy || p.pty) return p;
  const hit = await herdrHolder(p);
  if (hit && takeover) {
    // Move the session over: only when herdr's agent is not mid-turn.
    if (!["idle", "done", "unknown", undefined, null].includes(hit.agent_status)) throw new Error(`session ${p.sessionId.slice(0, 8)} is ${hit.agent_status} in herdr pane ${hit.pane_id} — wait for it to finish`);
    await herdrCall(HERDR_SOCK(), "pane.close", { pane_id: hit.pane_id });
    log("takeover", p.id, "closed herdr pane", hit.pane_id);
    // Give the agent a moment to exit and drop its session lock.
    for (let i = 0; i < 20 && (await herdrHolder(p)); i++) await new Promise((r) => setTimeout(r, 250));
  } else if (hit) {
    const e = new Error(`session ${p.sessionId.slice(0, 8)} is open in herdr pane ${hit.pane_id} (${hit.agent_status || "?"}) — close it there first, or move it here`);
    e.herdr = { pane: hit.pane_id, status: hit.agent_status || "" };
    throw e;
  }
  p.lazy = false; p.state = "idle"; p.changed = Date.now();
  spawnInto(p);
  broadcast(); saveSoon();
  return p;
}

/** Is this pane's agent session open in a herdr pane right now? */
async function herdrHolder(p) {
  if (p.force || !p.sessionId) return null;
  try {
    const r = await herdrCall(HERDR_SOCK(), "agent.list");
    return (r.agents || []).find((a) => a.tokens?.session === p.sessionId || (a.agent_session?.value && sessionIdOf(a.agent_session.value) === p.sessionId) || (p.sessionPath && a.agent_session?.value && realp(a.agent_session.value) === realp(p.sessionPath))) || null;
  } catch { return null; } // herdr not running: nothing to conflict with
}

function spawnInto(p, adopted) {
  const { id, argv, cwd, term } = p;
  const penv = p.penv;
  let proc;
  try {
    // Handoff: the process is already running; take its terminal over.
    // Windows: npm shims (tim-agent.cmd) resolve to node + the script; Unix: argv as is.
    const run = PLAT.spawnArgv(argv, penv, existsSync, readFileSync);
    proc = adopted || pty.spawn(run[0], run.slice(1), { name: "xterm-256color", cols: size.cols, rows: size.rows, cwd, env: penv, ...(PLAT.IS_WIN ? { useConpty: true } : {}) });
  } catch (e) {
    log("spawn failed", argv.join(" "), e.message);
    throw new Error(`spawn failed: ${argv[0]}: ${e.message}`);
  }
  p.pty = proc;
  // Replies the emulator generates (cursor position, DA, kitty query) go to the app.
  term.onReply((d) => { try { proc.write(d); } catch { } });
  term.onTitle((t) => { p.title = t; broadcastSoon(); scrapeSoon(p); });
  // OSC 9;4 progress (some agents report busy that way); kept for detection.
  term.onOsc(9, (d) => { if (d.startsWith("4;")) { p.progress = d; scrapeSoon(p); } return false; });
  term.onOsc(7501, (d) => { onStatusOsc(p, d); return true; });
  // OSC 7 file://host/path: the shell says where it is (instant; the poll covers shells that don't).
  term.onOsc(7, (d) => { try { const u = new URL(d); if (u.protocol === "file:") setCwd(p, decodeURIComponent(u.pathname)); } catch { } return false; });
  term.onOsc(7577, (d) => { onResumeOsc(p, d); return true; });
  // Kitty graphics (APC G ...), as pi-tui uses them:
  //  - a=T,f=100,…,i=<id>,c=<cols>,r=<rows>,m=1;<chunk> … m=0;<chunk>:
  //    upload a PNG and show it at the cursor cell;
  //  - a=p,i=<id>,c,r[,x,y,w,h]: show an uploaded image at the cursor cell,
  //    x/y/w/h = the source rectangle in pixels (crop when partly scrolled off);
  //  - a=d,d=a|A: remove every placement (A also the data), d=i|I: one image.
  //    pi starts every redraw with d=a, then places what is visible.
  p.images = [];       // { id, w, h (cells), pxW, pxH, data (base64 PNG) }
  p.imgChunk = null;
  p.placements = [];   // { id, row, col, c, r, x, y, w, h, z } (pane screen cells / source px)
  let placeAt = null; // { x, y } from OSC 7578;k@row,col (ConPTY can reorder the cursor move)
  const place = (id, kv) => {
    const cur = placeAt || term.cursor || { x: 0, y: 0 };
    const n = (k) => (kv[k] != null && kv[k] !== "" ? Number(kv[k]) || 0 : undefined);
    // Pinned to its text line in the pane's emulator (vt.pin): it moves with scrolling and
    // reflow and dies with its line, like a Kitty placement in Ghostty (herdr's model).
    const pl = { id, row: cur.y, col: cur.x, c: n("c") || 0, r: n("r") || 0, pin: term.pin?.(cur.y) || null };
    for (const k of ["x", "y", "w", "h", "z"]) if (n(k) !== undefined) pl[k] = n(k);
    // A placement id (p=) replaces that placement; without one Kitty adds a
    // placement, but pi never shows the same image twice: replace by image id.
    dropPlacements(p, (x) => x.id !== id);
    p.placements.push(pl);
  };
  // Windows: ConPTY drops APC, so ta wraps each Kitty APC body as
  // OSC 7578;k;<base64> (OSC passes ConPTY byte for byte). Same handling.
  term.onOsc(7578, (d) => {
    // k;<b64>  or  k@row,col;<b64> (1-based cell where the picture goes)
    const m = /^k(?:@(\d+),(\d+))?;(.*)$/s.exec(d);
    if (!m) return false;
    placeAt = m[1] ? { y: Number(m[1]) - 1, x: Number(m[2]) - 1 } : null;
    try { onKitty(Buffer.from(m[3], "base64").toString("latin1")); } catch { }
    placeAt = null;
    return true;
  });
  const onKitty = (payload) => {
    if (!payload.startsWith("G")) return;
    // Control fields end at the first semicolon (Kitty) or newline.
    const cut = payload.search(/[\n;]/);
    const head = (cut < 0 ? payload : payload.slice(0, cut)).slice(1);
    const kv = Object.fromEntries(head.split(",").map((x) => x.split("=")).filter((x) => x.length === 2));
    const data = cut < 0 ? "" : payload.slice(cut + 1);
    if (kv.a === "q") return; // capability query: no image
    if (kv.a === "d") {
      const d = kv.d || "a";
      if (d === "i" || d === "I") {
        dropPlacements(p, (x) => x.id !== kv.i);
        if (d === "I") p.images = p.images.filter((im) => im.id !== kv.i);
      } else {
        // a/A (all), and anything else (by cell, column, z…): pi only uses a,
        // A and i/I; clearing everything is the safe reading of the rest.
        dropPlacements(p);
        if (d === "A") p.images = p.images.filter((im) => p.imgChunk?.id === im.id);
      }
      p.imgChunk = null;
      sendImagesSoon(p);
      return;
    }
    if (process.env.TSM_DEBUG_KITTY) log("kitty", p.id, head, "cursor", JSON.stringify(placeAt || term.cursor));
    if (kv.a === "p") {
      const id = kv.i || p.images[p.images.length - 1]?.id;
      if (id) { place(id, kv); sendImagesSoon(p); }
      return;
    }
    if (kv.f || kv.a === "T" || kv.a === "t") {
      // Start of an upload. a=T also shows it, at the cursor cell now.
      const id = kv.i || String(p.images.length + 1);
      // r= on an upload that also crops (y=/h=, pi-tui drawing a picture already partly
      // scrolled off) is the height of that crop, not of the picture: keeping it as the
      // picture's height made later full placements stretch or squash it as you scrolled.
      const cropped = kv.y != null || kv.h != null;
      p.imgChunk = { id, w: Number(kv.c ?? kv.s) || 0, h: cropped ? 0 : Number(kv.r ?? kv.v) || 0, cropRows: cropped ? Number(kv.r) || 0 : 0, cropH: cropped ? Number(kv.h) || 0 : 0, data: "" };
      if (kv.a === "T") place(id, kv);
    }
    if (!p.imgChunk) return;
    p.imgChunk.data += data;
    if (p.imgChunk.data.length > 12_000_000) {
      // ~9 MB PNG: not kept. Its placement (a=T) goes too, or the window leaves a blank
      // picture-sized gap. Windows showing the pane get a toast saying why.
      const id = p.imgChunk.id; p.imgChunk = null;
      if (!p.images.some((x) => x.id === id)) { dropPlacements(p, (x) => x.id !== id); sendImagesSoon(p); }
      log("image too large, dropped", p.id, id);
      for (const c of clients) if (shown(c, p.id)) c.json({ type: "toast", title: `${p.name || p.id}: picture not shown`, body: "over 9 MB, too large to draw inline", kind: "info" });
      return;
    }
    if (kv.m === "1") return; // more chunks follow
    const im = p.imgChunk; p.imgChunk = null;
    if (!im.data) return;
    // Pixel size from the PNG header (IHDR): needed to crop a placement that
    // has no source rectangle when it is cut by the pane edge.
    try { const b = Buffer.from(im.data.slice(0, 44), "base64"); if (b[1] === 0x50 && b[2] === 0x4e) { im.pxW = b.readUInt32BE(16); im.pxH = b.readUInt32BE(20); } } catch { }
    // Height in cells of the whole picture, when only a crop's height was given:
    // rows scale with source pixels (cropRows for cropH px -> pxH px).
    if (!im.h && im.cropRows && im.cropH && im.pxH) im.h = Math.max(1, Math.round((im.cropRows * im.pxH) / im.cropH));
    delete im.cropRows; delete im.cropH;
    const prev = p.images.find((x) => x.id === im.id);
    if (prev) Object.assign(prev, im); else p.images.push(im);
    while (p.images.length > 8) {
      // Drop the oldest image that is not on screen.
      const k = p.images.findIndex((x) => !p.placements.some((pl) => pl.id === x.id));
      p.images.splice(k < 0 ? 0 : k, 1);
    }
    sendImagesSoon(p);
  };
  term.onApc?.(onKitty);
  // Kitty keyboard protocol: track flags so the client can mirror them.
  term.onCsi({ prefix: ">", final: "u" }, (ps) => { p.kitty.push(Number(ps[0]) || 0); kittyChanged(p); return true; });
  term.onCsi({ prefix: "<", final: "u" }, (ps) => { const n = Math.max(1, Number(ps[0]) || 1); for (let i = 0; i < n && p.kitty.length > 1; i++) p.kitty.pop(); kittyChanged(p); return true; });
  term.onCsi({ prefix: "=", final: "u" }, (ps) => {
    const f = Number(ps[0]) || 0, mode = Number(ps[1]) || 1, cur = p.kitty[p.kitty.length - 1];
    p.kitty[p.kitty.length - 1] = mode === 1 ? f : mode === 2 ? cur | f : cur & ~f; kittyChanged(p); return true;
  });
  term.onCsi({ prefix: "?", final: "u" }, () => { proc.write(`\x1b[?${p.kitty[p.kitty.length - 1]}u`); return true; });
  // Window ops: 16 t = cell size in pixels, 14 t = text area in pixels. Answered from the
  // attached terminal's cell size (pi-tui sizes pictures with it; Windows: 9x18 fallback, real 10x20).
  // Other reports (18 t, title push/pop …) go to xterm as before.
  term.onCsi({ final: "t" }, (ps) => {
    const op = Number(ps[0]);
    if (op === 16) { proc.write(`\x1b[6;${cellSize.h};${cellSize.w}t`); return true; }
    if (op === 14) { proc.write(`\x1b[4;${cellSize.h * term.rows};${cellSize.w * term.cols}t`); return true; }
    return false;
  });
  proc.onData((d) => {
    p.activity = Date.now(); p.trimmed = false;
    scrapeSoon(p);
    // Output-match check after xterm has parsed the chunk (its write is async: starting the
    // timer before the parse could read the screen too early and never recheck).
    term.write(d, subscribers.size ? () => { if (subscribers.size) matchSoon(p); } : undefined);
    // Pictures move with their text: check their pins once this write is parsed.
    if (p.placements?.length || p.pinSig) term.write("", () => checkPins(p));
    for (const c of clients) if (shown(c, p.id)) c.out(FRAME.O, Buffer.concat([Buffer.from(p.id + "\0"), Buffer.from(d, "utf8")]));
    for (const c of observers.get(p.id) || []) observeLine(c, { type: "output", data: d });
  });
  proc.onExit(({ exitCode, signal }) => {
    p.exitCode = exitCode; p.pty = null;
    log("exit", p.id, exitCode, signal ? `signal ${signal}` : "");
    // Killed from outside (system shutdown or logoff, console closed, a signal) while the
    // agent had a session to resume: not a quit. Keep the pane as it is, with its resume
    // command, so the next server start brings the agent back. (a Windows reboot, 2026-12-28:
    // Windows ended the agents first, each became a shell, and the state saved at shutdown
    // was three PowerShells with nothing to resume.)
    if (!p.isShell && !p.killing && p.resumeArgv?.length && !p.released && killedFromOutside(exitCode, signal)) {
      p.state = "exited"; p.changed = Date.now();
      log("agent killed from outside", p.id, "(kept for resume)");
      saveSoon();
      return;
    }
    p.state = "exited"; p.changed = Date.now();
    emit("pane.exited", { pane_id: p.id, workspace_id: p.ws, exit_code: exitCode }, p);
    runHook(p);
    // An agent (ta, pi, claude…) quit: the pane stays and becomes a shell in
    // the same folder, like herdr, so `ta` / `pi` can be run again right there.
    // A shell that exits closes its pane (typing `exit` means "close this").
    if (p.scratch) { for (const c of clients) if (c.scratch === p.id) { c.scratch = null; c.json({ type: "scratch", pane: null }); } return removePane(p.id); }
    // The agent asked to be started again (OSC 7577 relaunch=, within the last minute): same pane,
    // same folder, same pane token and env, plus what it passed (e.g. TA_UPDATED_FROM).
    if (p.relaunch && !p.killing && Date.now() - p.relaunch.at < 60_000) return relaunchPane(p, exitCode);
    p.relaunch = null;
    if (!p.isShell && config.shellAfterAgent !== false && !p.killing) return toShell(p, exitCode);
    if (p.released || (exitCode === 0 && config.closeOnExit !== false)) {
      // `exit` in the space's last pane closes the space too (agent quit ->
      // shell -> exit = "I'm done here"). Killing a pane from the menu keeps
      // the emptied space with its start card.
      // Only a pane that exited by itself (not one already removed by kill / close).
      const last = panes.has(p.id) && !p.killing && !order.some((id) => id !== p.id && panes.get(id)?.ws === p.ws);
      removePane(p.id);
      if (last && config.closeEmptyWs !== false && workspaces.has(p.ws)) { log("space closed: last pane exited", p.ws); removeWs(p.ws, false); }
    } else { broadcast(); saveSoon(); }
  });
}

// ---------- live working folder (herdr new_cwd = follow) ----------
// p.cwd is where the pane is now: OSC 7 reports, else a poll of the pane
// process's folder (one lsof for all panes every 2 s). New panes, splits and
// tabs open there; a space named after its folder follows its first pane.
function setCwd(p, dir) {
  if (!dir || dir === p.cwd || !panes.has(p.id)) return;
  p.cwd = dir;
  const w = workspaces.get(p.ws);
  if (w && order.find((id) => panes.get(id)?.ws === w.id) === p.id && w.cwd !== dir) {
    w.cwd = dir;
    if (w.autoName) { const n = wsName(dir); if (n !== w.name) { w.name = n; emit("workspace.renamed", { workspace_id: w.id, name: n }); } }
  }
  broadcastSoon(); saveSoon();
}
let cwdPolling = false;
function pollCwds() {
  // Windows has no lsof: folders follow OSC 7 there (PowerShell prompt hook, agents).
  if (PLAT.IS_WIN || cwdPolling || config.followCwd === false) return;
  const byPid = new Map();
  for (const p of panes.values()) if (p.pty?.pid) byPid.set(p.pty.pid, p);
  if (!byPid.size) return;
  cwdPolling = true;
  const c = spawnChild("lsof", ["-a", "-d", "cwd", "-p", [...byPid.keys()].join(","), "-Fpn"], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  c.stdout.on("data", (d) => { out += d; });
  c.on("error", () => { cwdPolling = false; });
  c.on("close", () => {
    cwdPolling = false;
    let pid = 0;
    for (const l of out.split("\n")) {
      if (l[0] === "p") pid = Number(l.slice(1));
      else if (l[0] === "n" && byPid.has(pid)) setCwd(byPid.get(pid), l.slice(1));
    }
  });
}

// ---------- git worktrees ----------
/** Where new checkouts go (herdr [worktrees].directory): <dir>/<repo>/<branch>. */
function wtDir() { return String(config.worktrees?.directory || join(HOME, ".tsm", "worktrees")).replace(/^~(?=\/|$)/, HOME); }
function git(cwd, args) {
  return new Promise((res, rej) => {
    const c = spawnChild("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let out = "", err = "";
    c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; });
    c.on("error", rej);
    c.on("close", (code) => (code === 0 ? res(out) : rej(new Error((err || out).trim().split("\n").pop() || `git ${args[0]} failed`))));
  });
}
/** The repo a worktree command is about: --ws (its space's folder), --cwd, or the asking client's pane. Main checkout root + name + its space. */
async function wtRepo(a, client) {
  const w = a.ws ? findWs(a.ws) : null;
  if (a.ws && !w) throw new Error(`no workspace ${a.ws}`);
  const cwd = a.cwd ? String(a.cwd).replace(/^~(?=\/|$)/, HOME) : w ? (w.worktree?.repo || w.cwd) : (client?.focus && panes.get(client.focus)?.cwd) || HOME;
  // --git-common-dir points at the main repo's .git even from a linked worktree.
  const common = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => { throw new Error(`${cwd} is not in a git repository`); })).trim();
  const root = basename(common) === ".git" ? dirname(common) : common; // bare repo: the repo dir itself
  const name = basename(root).replace(/\.git$/, "");
  const parent = [...workspaces.values()].find((x) => !x.worktree && x.cwd && realp(x.cwd) === realp(root)) || (w && !w.worktree ? w : null);
  return { root, name, parent };
}

// ---------- status text (herdr state labels) ----------
function metaLive(p) { const m = p.meta; if (!m) return null; if (m.expires && Date.now() > m.expires) { p.meta = null; return null; } return m; }
/** One line about what the agent is doing: a hook's label for this state, its title, else the agent's own message. */
function statusText(p) {
  const m = metaLive(p);
  const lab = m?.state_labels?.[p.state];
  if (lab) return lab;
  if (p.state === "working") return m?.title || p.activityMsg || "";
  return m?.title || "";
}

// ---------- git status per space (herdr sidebar git) ----------
// Branch, ahead/behind upstream and changed-file count for each space's folder.
// Refreshed in the background (one git call per repo, deduplicated by repo
// root), at most every 5 s per repo, and when a pane in it goes idle.
const gitCache = new Map(); // repo dir -> { branch, ahead, behind, changed, at, busy }
const gitRootOf = new Map(); // folder -> repo root or ""
function repoRoot(dir) {
  if (gitRootOf.has(dir)) return gitRootOf.get(dir);
  let root = "";
  for (let d = dir; d && d !== "/"; d = d.slice(0, d.lastIndexOf("/")) || "/") if (existsSync(join(d, ".git"))) { root = d; break; }
  gitRootOf.set(dir, root);
  return root;
}
function gitOf(w) {
  if (config.git === false || !w.cwd) return null;
  const root = repoRoot(w.cwd);
  if (!root) return null;
  const g = gitCache.get(root);
  if (!g || (!g.busy && Date.now() - g.at > 5000)) refreshGit(root);
  return g && g.branch != null ? { branch: g.branch, ahead: g.ahead, behind: g.behind, changed: g.changed, root } : null;
}
function refreshGit(root) {
  const g = gitCache.get(root) || { at: 0 };
  if (g.busy) return;
  g.busy = true; gitCache.set(root, g);
  const c = spawnChild("git", ["-C", root, "--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=normal"], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  let out = "";
  c.stdout.on("data", (d) => { out += d; if (out.length > 4e6) c.kill(); });
  c.on("error", () => { g.busy = false; g.at = Date.now(); });
  c.on("close", (code) => {
    g.busy = false; g.at = Date.now();
    if (code !== 0) { g.branch = null; return; }
    let branch = "", ahead = 0, behind = 0, changed = 0, oid = "";
    for (const l of out.split("\n")) {
      if (l.startsWith("# branch.head ")) branch = l.slice(14);
      else if (l.startsWith("# branch.oid ")) oid = l.slice(13);
      else if (l.startsWith("# branch.ab ")) { const m = /\+(\d+) -(\d+)/.exec(l); if (m) { ahead = +m[1]; behind = +m[2]; } }
      else if (l && l[0] !== "#") changed++;
    }
    if (branch === "(detached)") branch = oid.slice(0, 7);
    const was = JSON.stringify([g.branch, g.ahead, g.behind, g.changed]);
    Object.assign(g, { branch, ahead, behind, changed });
    if (JSON.stringify([branch, ahead, behind, changed]) !== was) broadcastSoon();
  });
}
// Keep it fresh while something is attached: every 5 s for the spaces on screen.
function pollGit() {
  if (config.git === false || ![...clients].some((c) => c.binary)) return;
  const seen = new Set();
  for (const w of workspaces.values()) { const r = w.cwd && repoRoot(w.cwd); if (r && !seen.has(r)) { seen.add(r); const g = gitCache.get(r); if (!g || Date.now() - g.at > 4500) refreshGit(r); } }
}

/** The pane's command is a shell (not an agent): it closes when it exits. */
function isShellArgv(argv) {
  const b = basename(String(argv?.[0] || ""));
  return /^-?(zsh|bash|sh|fish|dash|ksh|tcsh|csh|nu|xonsh)$/.test(b) || /^(powershell|pwsh|cmd)(\.exe)?$/i.test(b) || (b === "env" && isShellArgv(argv.slice(1)));
}
/**
 * Did the system end this process (shutdown, logoff, console closed, a kill signal), as
 * opposed to the program exiting by itself? Windows: the NTSTATUS exit codes for that.
 * Unix: a terminating signal.
 */
function killedFromOutside(exitCode, signal) {
  if (PLAT.IS_WIN) {
    const c = (exitCode >>> 0);
    // 0x40010004 DBG_TERMINATE_PROCESS (system shutdown / TerminateProcess by the session),
    // 0xC000013A STATUS_CONTROL_C_EXIT (console closed / Ctrl+Break),
    // 0xC0000142 STATUS_DLL_INIT_FAILED (a process started while the session is shutting down).
    return c === 0x40010004 || c === 0xC000013A || c === 0xC0000142;
  }
  return !!signal && ["SIGTERM", "SIGHUP", "SIGKILL"].includes(typeof signal === "number" ? ({ 15: "SIGTERM", 1: "SIGHUP", 9: "SIGKILL" })[signal] : signal);
}
/** Replace an exited agent with a login shell in the same pane, folder and tab. */
function relaunchPane(p, exitCode) {
  const r = p.relaunch; p.relaunch = null;
  if (!panes.has(p.id)) return;
  p.argv = r.argv; p.penv = { ...p.penv, ...r.env, OSC7577_TOKEN: p.token };
  p.state = "idle"; p.msg = ""; p.changed = Date.now(); p.exitCode = null;
  try { spawnInto(p); } catch (e) { log("relaunch failed", p.id, e.message); return toShell(p, exitCode); }
  log("relaunched", p.id, r.argv.slice(0, 3).join(" "), "after exit", exitCode);
  broadcast(); saveSoon();
}
function toShell(p, exitCode) {
  if (!panes.has(p.id)) return;
  const shell = config.profiles.shell?.argv || PLAT.userShell();
  // Agent identity is gone with the process; the session stays findable via search/resume.
  const was = p.agent || basename(p.argv[0]);
  p.argv = shell; p.profile = "shell"; p.isShell = true;
  p.agent = ""; p.reported = false; p.scrapeAgent = undefined; p.detectRule = null;
  p.resumeArgv = null; p.released = false;
  p.sessionPath = ""; p.sessionId = "";
  p.state = "idle"; p.msg = ""; p.changed = Date.now(); p.exitCode = null;
  // The agent may have left modes on (bracketed paste, app cursor keys, mouse,
  // alt screen, kitty keys, hidden cursor): reset them, so the shell starts
  // from a clean terminal and typed text is not wrapped as a paste.
  p.kitty = [0];
  p.term.write("\x1b[?2004l\x1b[?1l\x1b>\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?1049l\x1b[?25h\x1b[0m");
  kittyChanged(p);
  p.term.write(`\r\n\x1b[2m── ${was} exited${exitCode ? ` (${exitCode})` : ""} · shell in ${p.cwd} ──\x1b[0m\r\n`);
  try { spawnInto(p); } catch (e) { log("shell after agent failed", p.id, e.message); removePane(p.id); return; }
  log("shell after agent", p.id, was, exitCode);
  broadcast(); saveSoon();
}

function registerPane(p) {
  const { id, ws, argv, cwd } = p;
  panes.set(id, p);
  // Insert after the last pane of the same workspace, keeping groups together.
  const last = order.map((x, i) => [x, i]).filter(([x]) => panes.get(x)?.ws === ws).pop();
  if (last) order.splice(last[1] + 1, 0, id); else order.push(id);
  const n = Number(id.slice(1));
  if (n >= nextId) nextId = n + 1;
  log(p.lazy ? "parked" : "spawn", id, argv.join(" "), "in", cwd);
  emit("pane.created", { pane_id: id, workspace_id: ws, argv, cwd }, p);
  broadcast(); saveSoon();
  return p;
}

function kittyChanged(p) {
  for (const c of clients) if (c.focus === p.id && c.binary) c.json({ type: "kitty", pane: p.id, flags: p.kitty[p.kitty.length - 1] });
}

function removePane(id) {
  const p = panes.get(id);
  if (!p) return;
  for (const c of observers.get(id) || []) { observeLine(c, { type: "closed" }); c.sock.end(); }
  observers.delete(id);
  p.killing = true; // its exit must not respawn a shell
  try { p.pty?.kill(); } catch { }
  try { p.term.dispose(); } catch { }
  panes.delete(id);
  agents.forget(id);
  emit("pane.closed", { pane_id: id, workspace_id: p.ws }, p);
  const idx = order.indexOf(id);
  order = order.filter((x) => x !== id);
  const sameWs = order.filter((x) => panes.get(x).ws === p.ws);
  // A pane leaving a split hands focus to its layout neighbour.
  const t = layoutOf(p.tab);
  const rest = t ? L.leaves(L.remove(t, id)) : [];
  if (t) { const nt = L.remove(t, id); if (nt == null || L.isLeaf(nt)) layouts.delete(p.tab); else layouts.set(p.tab, nt); }
  // Last pane of a tab that is not the space's only tab: the tab goes too.
  const sameTab = order.filter((x) => panes.get(x).tab === p.tab);
  if (!sameTab.length && tabs.has(p.tab) && tabsOf(p.ws).length > 1) removeTab(p.tab);
  const next = rest.find((x) => panes.has(x)) || sameTab[0] || sameWs[0] || order[Math.min(idx, order.length - 1)] || null;
  for (const c of clients) if (c.binary && c.focus !== id && c.shown?.has(id)) sendView(c);
  for (const c of clients) if (c.focus === id) {
    // Last pane of its space gone: tell the client to stay in that space (it
    // shows "new agent / shell / resume") instead of jumping to another space.
    if (!sameWs.length && workspaces.has(p.ws) && c.binary) c.json({ type: "emptyWs", ws: p.ws });
    c.focus = next; if (c.binary) sendSnapshot(c);
  }
  broadcast(); saveSoon();
}

// ---------- screen detection for agents that do not report ----------
// A pane is scraped while it has a manifest agent (from its command line) and
// has never reported over the socket / OSC 7501. Any such report marks it
// `reported` for good: hooks always win over the screen, like herdr's
// "authoritative hook" integrations.
const SCRAPE_MS = 250;          // at most every 250 ms per pane, on output/title change
const IDLE_CONFIRM_MS = 700;    // herdr AGENT_PENDING_IDLE_CAP: working -> idle must hold this long
function scrapeAgent(p) {
  if (p.reported || config.detect === false || !p.pty) return null;
  if (p.scrapeAgent === undefined) p.scrapeAgent = detect.agentFromArgv(p.argv) || null;
  return p.scrapeAgent;
}
function scrapeSoon(p) {
  if (!scrapeAgent(p)) return;
  // Trailing check: the frame that ends a burst (spinner gone, prompt back)
  // must be read even when it lands inside the throttle window.
  clearTimeout(p.settleTimer);
  p.settleTimer = setTimeout(() => { p.settleTimer = null; scrapeNow(p); }, SCRAPE_MS + 50);
  if (p.scrapeTimer) return;
  const wait = Math.max(0, (p.scrapedAt || 0) + SCRAPE_MS - Date.now());
  p.scrapeTimer = setTimeout(() => { p.scrapeTimer = null; scrapeNow(p); }, wait);
}
function scrapeNow(p) {
  const agent = scrapeAgent(p);
  if (!agent || !panes.has(p.id)) return;
  p.scrapedAt = Date.now();
  let r;
  try { r = detect.detect(agent, { screen: screenText(p, { lines: 0 }), title: p.title || "", progress: p.progress || "" }); }
  catch (e) { log("detect failed", p.id, agent, e.message); return; }
  if (!r || r.skip || r.state === "unknown") return;
  p.agent ||= agent;
  p.detectRule = r.rule;
  if (r.state === "idle" && p.state === "working") {
    // Spinners blink between frames; only trust idle after it holds for
    // IDLE_CONFIRM_MS. A later non-idle reading cancels it (below).
    p.pendingIdle ||= Date.now();
    const left = IDLE_CONFIRM_MS - (Date.now() - p.pendingIdle);
    if (left > 0) { clearTimeout(p.idleTimer); p.idleTimer = setTimeout(() => { p.idleTimer = null; scrapeNow(p); }, left + 20); return; }
  }
  p.pendingIdle = 0;
  clearTimeout(p.idleTimer); p.idleTimer = null;
  const msg = r.state === "blocked" ? blockedLine(p) : "";
  setState(p, r.state, msg);
}
/** The question an agent is asking, for the sidebar: last line with a '?'. */
function blockedLine(p) {
  const lines = screenText(p).split("\n").map((l) => l.trim()).filter(Boolean);
  for (let k = lines.length - 1; k >= 0 && k >= lines.length - 15; k--) if (/\?\s*$/.test(lines[k]) && lines[k].length < 120) return lines[k];
  return "needs approval";
}

function onStatusOsc(p, data) {
  const kv = Object.fromEntries(data.split(":").map((s) => { const i = s.indexOf("="); return [s.slice(0, i), s.slice(i + 1)]; }));
  // Only a real status report makes the agent authoritative; a bare "?"
  // capability query (Claude Code sends one at start) does not.
  if (!kv.state) return;
  if (!p.reported) log("reported via osc7501", p.id, kv.state, kv.app || "");
  p.reported = true;
  let msg = "";
  if (kv.msg) try { msg = Buffer.from(kv.msg, "base64").toString("utf8"); } catch { }
  if (kv.app) p.agent ||= kv.app;
  const st = kv.state === "error" ? "idle" : kv.state;
  // A message with a working report says what it is doing (ta: "compacting", a tool, …).
  const am = st === "working" ? msg : "";
  if (am !== (p.activityMsg || "")) { p.activityMsg = am; broadcastSoon(); }
  if (["working", "blocked", "idle", "done"].includes(st)) setState(p, st === "done" ? (p.state === "working" ? "idle" : "done") : st, st === "blocked" ? msg : "");
}

function onResumeOsc(p, data) {
  const i = data.lastIndexOf(":mac=");
  if (i < 0) return;
  const body = data.slice(0, i), mac = data.slice(i + 5);
  if (createHash("sha256").update(`${body}:${p.token}`).digest("hex") !== mac) return log("osc7577 bad mac", p.id);
  const kv = Object.fromEntries(body.split(":").map((s) => { const j = s.indexOf("="); return [s.slice(0, j), s.slice(j + 1)]; }));
  if (kv.clear) { p.resumeArgv = null; p.released = true; }
  else if (kv.argv) p.resumeArgv = kv.argv.split(",").map((x) => Buffer.from(x, "base64").toString("utf8"));
  // relaunch=<argv like argv=> [env=<base64 JSON object>]: the agent is about to exit and wants
  // tsm to run this in the same pane (ta's /update on Windows: no execve there, and a parent
  // ta waiting on its child doubled each tab's memory). Run once, on the next exit.
  if (kv.relaunch) {
    const argv = kv.relaunch.split(",").map((x) => Buffer.from(x, "base64").toString("utf8")).filter(Boolean);
    let env = {};
    if (kv.env) try { const o = JSON.parse(Buffer.from(kv.env, "base64").toString("utf8")); if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v); } catch { }
    if (argv.length) { p.relaunch = { argv, env, at: Date.now() }; log("relaunch requested", p.id, argv.slice(0, 3).join(" ")); }
  }
  saveSoon();
}

// ---------- herdr-compatible API ----------
function sessionIdOf(path) { return basename(String(path)).replace(/\.jsonl$/, "").split("_").pop(); }

async function herdr(method, params) {
  const p = panes.get(params?.pane_id);
  switch (method) {
    case "notification.show": return api("tsm.notify", params || {});
    case "pane.report_agent_session":
      if (!p) throw new Error("unknown pane");
      if (params.agent) p.agent = params.agent;
      if (params.agent_session_path) { p.sessionPath = params.agent_session_path; p.sessionId = sessionIdOf(p.sessionPath); index.touch(p.sessionPath).then(broadcastSoon, () => { }); }
      broadcastSoon(); saveSoon();
      return { ok: true };
    case "pane.report_agent":
      if (!p) throw new Error("unknown pane");
      if (!p.reported) log("reported via socket", p.id, params.state, params.agent || "");
      p.reported = true;
      if (params.agent) p.agent = params.agent;
      if (params.agent_session_path && params.agent_session_path !== p.sessionPath) { p.sessionPath = params.agent_session_path; p.sessionId = sessionIdOf(p.sessionPath); }
      if (Array.isArray(params.resume_argv)) p.resumeArgv = params.resume_argv;
      if (params.state === "idle" && p.sessionPath) index.touch(p.sessionPath).then(broadcastSoon, () => { });
      { const am = params.state === "working" ? String(params.message || "") : ""; if (am !== (p.activityMsg || "")) { p.activityMsg = am; broadcastSoon(); } }
      setState(p, params.state, params.state === "blocked" ? params.message : "");
      return { ok: true };
    case "pane.report_metadata": {
      // herdr: custom title / display agent / per-state labels / tokens from hooks, optional TTL.
      if (!p) throw new Error("unknown pane");
      const m = p.meta || {};
      if (params.seq != null && m.seq != null && params.seq < m.seq) return { ok: true, ignored: "stale seq" };
      if (params.clear_title) delete m.title; else if (params.title != null) m.title = String(params.title);
      if (params.clear_display_agent) delete m.display_agent; else if (params.display_agent != null) m.display_agent = String(params.display_agent);
      if (params.clear_state_labels) m.state_labels = {};
      if (params.state_labels) m.state_labels = { ...(m.state_labels || {}), ...params.state_labels };
      if (params.tokens) m.tokens = { ...(m.tokens || {}), ...params.tokens };
      m.seq = params.seq ?? m.seq; m.source = params.source || m.source;
      m.expires = params.ttl_ms ? Date.now() + Number(params.ttl_ms) : null;
      p.meta = m;
      broadcastSoon();
      return { ok: true };
    }
    case "pane.release_agent":
      if (p) { p.released = true; p.resumeArgv = null; saveSoon(); }
      return { ok: true };
    // herdr workspace.move_block: these spaces, in this order, go before before_workspace_id (null = end).
    case "workspace.move_block": return api("tsm.ws.moveBlock", params || {});
    // workspace.list / agent.list: answered by the herdr layer (herdr-api.mjs), full herdr shapes.
    default:
      throw new Error(`unsupported method ${method}`);
  }
}

let cellSize = { w: 9, h: 18 }; // pixels per cell of the attached terminal (client's CSI 16 t), pi-tui's default until one says
const agents = makeAgents({ log, findPane: (id) => findPane(id), panes });
const remote = makeRemote({ log, sock: SOCK, dir: TSM_DIR, getConfig: () => config, version: TSM_VERSION });
/**
 * Turns of a pi/ta session file, read from its tail: {role, text} for
 * user/assistant text, {role:"tool", name, args, isError} for tool calls.
 */
/** What the user typed: without context blocks the agent attaches (recalled memories, system reminders). */
function stripInjected(t) {
  return String(t).replace(/<(hindsight_memories|system-reminder|context_file|memories)[^>]*>[\s\S]*?<\/\1>/g, "").replace(/<(hindsight_memories|system-reminder)[^>]*>[\s\S]*$/, "").trim();
}
function sessionTurns(file, limit) {
  const size = statSync(file).size, want = Math.min(size, 8 << 20);
  const fd = openSync(file, "r"), buf = Buffer.alloc(want);
  try { readSync(fd, buf, 0, want, size - want); } finally { closeSync(fd); }
  let lines = buf.toString("utf8").split("\n");
  if (want < size) lines = lines.slice(1);
  const turns = [];
  const text = (c) => typeof c === "string" ? c : (c || []).filter((x) => x.type === "text").map((x) => x.text).join("\n");
  for (const l of lines) {
    if (!l.startsWith('{"type":"message"')) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    const m = e.message; if (!m) continue;
    if (m.role === "user") { const t = stripInjected(text(m.content)); if (t) turns.push({ role: "user", text: t.slice(0, 20000), at: e.timestamp }); }
    else if (m.role === "assistant") {
      const t = text(m.content).trim(); if (t) turns.push({ role: "assistant", text: t.slice(0, 40000), at: e.timestamp });
      for (const c of m.content || []) if (c.type === "toolCall") turns.push({ role: "tool", name: c.name, args: JSON.stringify(c.arguments ?? {}).slice(0, 2000), at: e.timestamp });
    }
  }
  return turns.slice(-limit);
}
const herdrApi = makeHerdrApi({
  api: (method, params, client) => api(method, params, client?.binary ? client : undefined),
  panes, workspaces, tabs,
  order: () => order, wsOrder: () => wsOrder, tabOrder: () => tabOrder,
  paneOf: (id) => (id == null ? null : panes.get(String(id)) || findPane(String(id))),
  metaOf: (p) => metaLive(p),
  // The pane a CLI call is "focused" on: the first attached window's.
  // No window attached: the pane last focused, else the first pane (herdr always has a focused pane).
  focusOf: (client) => (client?.binary ? client.focus : [...clients].find((c) => c.binary)?.focus) || (panes.has(lastFocused) ? lastFocused : null) || order.find((id) => panes.has(id)) || null,
});

// ---------- herdr import ----------
// Windows herdr listens on a named pipe named after %APPDATA%\herdr\herdr.sock.
const HERDR_SOCK = () => process.env.TSM_HERDR_SOCKET || config.herdrSocket || (PLAT.IS_WIN
  ? "\\\\.\\pipe\\" + join(process.env.APPDATA || join(HOME, "AppData", "Roaming"), "herdr", "herdr.sock")
  : join(HOME, ".config", "herdr", "herdr.sock"));
// Reads herdr's live snapshot over its socket (read-only) and recreates the
// workspaces here. Agent panes come back on their sessions: ta via
// tokens.session, pi via agent_session path. Other panes become shells in
// their folder (or are skipped with opts.agentsOnly).
function herdrCall(sock, method, params = {}) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(sock);
    let buf = "";
    const t = setTimeout(() => { s.destroy(); reject(new Error("herdr did not answer")); }, 5000);
    s.on("error", (e) => { clearTimeout(t); reject(new Error(`herdr socket ${sock}: ${e.message}`)); });
    s.on("connect", () => s.write(JSON.stringify({ id: "tsm:import", method, params }) + "\n"));
    s.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(t); s.destroy();
      try { const m = JSON.parse(buf.slice(0, nl)); m.error ? reject(new Error(m.error.message || "herdr error")) : resolve(m.result); } catch (e) { reject(e); }
    });
  });
}

async function importHerdr(opts = {}) {
  const sock = opts.socket || HERDR_SOCK();
  const r = await herdrCall(sock, "session.snapshot");
  const snap = r.snapshot || r;
  const plan = [];
  const taBin = config.profiles.tim?.argv?.[0] || "ta";
  const piBin = config.profiles.pi?.argv?.[0] || "pi";
  const taken = new Set([...panes.values()].map((p) => p.sessionPath && realp(p.sessionPath)).filter(Boolean));
  const takenIds = new Set([...panes.values()].map((p) => p.sessionId).filter(Boolean));
  for (const hw of snap.workspaces || []) {
    const hp = (snap.panes || []).filter((p) => p.workspace_id === hw.workspace_id);
    const items = [];
    for (const p of hp) {
      const cwd = p.foreground_cwd || p.cwd || HOME;
      let argv = null, sessionPath = "", kind = p.agent || "shell";
      if (isTa(p.agent) && p.tokens?.session) {
        argv = [taBin, "--session", p.tokens.session];
        if (takenIds.has(p.tokens.session)) { items.push({ skip: "already open", kind, cwd }); continue; }
      } else if (p.agent === "pi" && p.agent_session?.value) {
        sessionPath = p.agent_session.value;
        argv = [piBin, "--session", sessionPath];
        if (taken.has(realp(sessionPath))) { items.push({ skip: "already open", kind, cwd }); continue; }
      } else if (opts.agentsOnly) { items.push({ skip: "not an agent", kind, cwd }); continue; }
      // A readable name: herdr's terminal title when it is not just the command line.
      const t = (p.terminal_title_stripped || "").replace(/^π\s*-\s*/, "").replace(/\s*-\s*[\w.-]+$/, "").trim();
      const title = /^(clear;|ta|ta\b|pi\b)/.test(t) ? "" : t;
      items.push({ argv, cwd, kind, sessionPath, title });
    }
    plan.push({ name: hw.label || `herdr ${hw.number}`, cwd: items.find((i) => i.cwd)?.cwd || HOME, items });
  }
  if (opts.dryRun) return { plan, workspaces: plan.filter((w) => w.items.some((i) => !i.skip)).length, panes: plan.reduce((n, w) => n + w.items.filter((i) => !i.skip).length, 0) };
  let made = 0, ws = 0;
  for (const w of plan) {
    const todo = w.items.filter((i) => !i.skip);
    if (!todo.length) continue;
    const existing = [...workspaces.values()].find((x) => x.name === w.name);
    const W = existing || createWs({ name: w.name, cwd: w.cwd });
    if (!existing) ws++;
    for (const i of todo) {
      // Stagger starts: 50+ agents at once would stampede the router.
      // Parked: nothing starts until you open the pane, so herdr and tsm
      // never run the same session at once, and 50+ agents do not boot together.
      try { createPane({ argv: i.argv || undefined, profile: i.argv ? "" : "shell", cwd: i.cwd, ws: W.id, sessionPath: i.sessionPath, lazy: true, agent: i.argv ? i.kind : "", name: i.title }); made++; }
      catch (e) { log("import failed", w.name, e.message); }
    }
  }
  log("imported from herdr", ws, "workspaces", made, "panes");
  return { workspaces: ws, panes: made, plan };
}

// ---------- tsm API ----------
/** A space by id or name -> the pane to talk to there: its agent (last focused), else its first pane. */
function spacePane(ref) {
  if (ref == null || ref === "") return null;
  const r = String(ref).toLowerCase();
  const w = workspaces.get(String(ref)) || [...workspaces.values()].find((x) => (x.name || "").toLowerCase() === r);
  if (!w) return null;
  const ps = order.map((id) => panes.get(id)).filter((p) => p && p.ws === w.id && !p.scratch);
  return ps.find((p) => p.agent && p.id === lastFocused) || ps.find((p) => p.agent) || ps[0] || null;
}
function findPane(ref) {
  if (ref == null || ref === "") return null;
  ref = String(ref);
  if (panes.has(ref)) return panes.get(ref);
  if (/^\d+$/.test(ref)) return panes.get(order[Number(ref) - 1]) || panes.get(`p${ref}`);
  const all = [...panes.values()];
  return all.find((p) => p.name === ref) || all.find((p) => p.sessionId && p.sessionId.startsWith(ref)) || all.find((p) => paneInfo(p).name.toLowerCase().includes(ref.toLowerCase())) || null;
}

function realp(x) { try { return realpathSync.native(x); } catch { return x; } }

/** Pid holding a session's lock file, or 0 (no lock, or the owner is gone). */
function sessionLockPid(sessionPath) {
  try {
    const lock = sessionPath + ".lock";
    if (!existsSync(lock)) return 0;
    const pid = Number(String(readFileSync(lock, "utf8")).trim().split(/\s+/)[0]);
    if (!pid) return 0;
    try { process.kill(pid, 0); return pid; } catch { return 0; } // stale lock
  } catch { return 0; }
}
async function openSession(ref, opts = {}) {
  await index.refresh();
  const hit = typeof ref === "object" ? ref : index.byId(ref);
  if (!hit) throw new Error(`no session matches ${ref}`);
  if (Array.isArray(hit)) throw new Error(`ambiguous: ${hit.slice(0, 5).map((e) => e.id.slice(0, 8)).join(" ")}`);
  const open = [...panes.values()].find((p) => p.sessionPath && realp(p.sessionPath) === realp(hit.path));
  if (open) return open;
  // Never run a session twice: refuse while herdr has it open (tsm.start with
  // takeover moves it over instead; --force skips the check).
  const held = !opts.force && await herdrHolder({ sessionId: hit.id, sessionPath: hit.path });
  if (held) throw new Error(`session ${hit.id.slice(0, 8)} is open in herdr pane ${held.pane_id} (${held.agent_status || "?"}): close it there first, or move it with tsm takeover`);
  // A live agent holds the session (its lock file has the owner pid): refuse
  // here, before a pane exists, instead of opening one that then exits.
  const lockPid = !opts.force ? sessionLockPid(hit.path) : 0;
  if (lockPid) throw new Error(`session ${hit.id.slice(0, 8)} is open in another process (pid ${lockPid}); close it there first`);
  const prof = opts.profile || config.defaultProfile;
  const base = config.profiles[prof]?.argv || ["ta"];
  return createPane({ argv: [...base, "--session", hit.id], cwd: hit.cwd, profile: prof, sessionPath: hit.path, name: opts.name, ws: opts.ws && workspaces.has(opts.ws) ? opts.ws : undefined });
}

function waitFor(p, states, timeout) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      if (!panes.has(p.id)) return resolve({ state: "gone" });
      if (states.includes(p.state)) return resolve({ state: p.state, msg: p.msg });
      if (timeout && Date.now() - t0 > timeout) return resolve({ state: p.state, timeout: true });
      setTimeout(tick, 150);
    };
    tick();
  });
}

/**
 * Text of a pane: the visible screen, the whole scrollback (all), or the last
 * N non-empty-trailing lines of scrollback + screen (lines), like herdr's
 * `pane read --source recent --lines N`.
 */
function screenText(p, { all = false, lines: n = 0 } = {}) {
  if (p.lazy || !p.term) return "";
  const t = p.term;
  // Older rows live in the compact history (normal screen only: the alternate
  // screen of a full-screen app has no scrollback of its own).
  const out = (all || n) && !t.modes.altScreen && p.hist ? joinWrapped(p.hist) : [];
  const end = Math.min(t.length, t.viewTop + t.rows);
  const from = all || n ? 0 : t.viewTop;
  for (let y = from; y < end; y++) out.push(t.line(y)?.text(true) ?? "");
  while (out.length && !out[out.length - 1]) out.pop();
  return (n ? out.slice(-n) : out).join("\n");
}

/** History rows for the handoff file: [[sgr, wrapped], ...]. */
function histRows(h) { const out = []; for (let i = 0; i < h.length; i++) { const r = h.row(i); out.push(r.wrapped ? [r.sgr, 1] : [r.sgr]); } return out; }
/** History rows as text lines (rows are per screen row, like xterm's buffer). */
function joinWrapped(h) { return h.text(); }
/** Rows kept as live xterm cells (screen excluded). */
/** A shell-safe single quote. */
const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

/**
 * Read or write a file on the machine the pane runs on (herdr-core's `hc file`).
 * Bytes travel base64 between the server and the pane's shell, so it works for a
 * remote tsm too. Caps: 8 MB.
 */
async function fileOp(a) {
  const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
  if (!p.pty) throw new Error(`${p.id} has no program running`);
  const op = a.op;
  if (op === "read") {
    const out = await runInPane(p, `f=${shq(a.path)}; [ -f "$f" ] || { echo "NOFILE"; exit 0; }; wc -c < "$f" | tr -d ' ' | { read n; [ "$n" -gt 8388608 ] && { echo TOOBIG; exit 0; }; }; base64 < "$f" | tr -d '\\n'`);
    if (out.trim() === "NOFILE") throw new Error(`no file ${a.path}`);
    if (out.trim() === "TOOBIG") throw new Error(`${a.path} is over 8 MB`);
    return { path: a.path, data: out.trim() };
  }
  if (op === "write") {
    const buf = Buffer.from(String(a.data || ""), "base64");
    if (buf.length > 8388608) throw new Error("over 8 MB");
    const b64 = buf.toString("base64");
    const out = await runInPane(p, `f=${shq(a.path)}; d=$(mktemp); printf %s ${shq(b64)} | base64 -d > "$d" && mkdir -p "$(dirname "$f")" && mv "$d" "$f" && wc -c < "$f" | tr -d ' '`);
    return { path: a.path, bytes: Number(out.trim()) || buf.length };
  }
  throw new Error(`tsm file: op is read or write, not ${op}`);
}

/** Active port forwards: key -> { server, pane, listen, host, port }. */
const forwards = new Map();

/**
 * Forward a local TCP port to host:port on the pane's machine (Rex's `forward`).
 * A tiny Node relay is started *inside the pane's shell* so it runs on the pane's
 * machine even when tsm is remote. It listens on 127.0.0.1 there and bridges to
 * the target, and it never touches the pane's terminal after it backgrounds itself.
 * `tsm fwd ls` / `tsm fwd stop <pane>:<port>` manage them. They die with the pane's shell.
 */
function fwdOp(a) {
  if (a.op === "list") return { forwards: [...forwards.values()].map(({ pane, listen, host, port }) => ({ pane, listen, host, port })) };
  if (a.op === "stop") { const f = forwards.get(a.id); if (!f) return { stopped: false }; forwards.delete(a.id); return { stopped: true, id: a.id }; }
  const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
  const listen = Number(a.listen) || Number(a.port), port = Number(a.port), host = a.host || "127.0.0.1";
  if (!listen || !port) throw new Error("usage: tsm fwd <pane> <local-port> <host>:<port>");
  const id = `${p.id}:${listen}`;
  if (forwards.has(id)) throw new Error(`already forwarding on ${listen} for ${p.id}`);
  // The relay: listen locally, connect to host:port, pipe both ways. One file, inline.
  const relay = `const n=require('net');const s=n.createServer(c=>{const q=[];c.on('data',d=>q.push(d));const r=n.connect(${port},${JSON.stringify(host)},()=>{c.removeAllListeners('data');q.forEach(d=>r.write(d));c.pipe(r);r.pipe(c)});r.on('error',()=>c.destroy());c.on('error',()=>r.destroy())});s.listen(${listen},'127.0.0.1',()=>console.log('FWD_OK'))`;
  // Detach with setsid so the relay outlives this command, but print its pid first
  // (runInPane needs that line to know the command finished).
  const b64 = Buffer.from(relay).toString("base64");
  const out = runInPane(p, `echo FWD_OK; nohup node -e "$(printf %s ${shq(b64)} | base64 -d)" >/dev/null 2>&1 &`);
  forwards.set(id, { pane: p.id, listen, host, port });
  log("fwd", `${p.id} ${listen} -> ${host}:${port}`);
  return out.then(() => ({ id, listen, host, port }));
}

/**
 * An agent closing the space, tab or pane it runs in ends itself. On 2026-12-27 a
 * test script started from inside this session's pane made a pane in the same space
 * ("tsm new" puts it next to the caller), then closed that space: the session that
 * ran the script was killed with it. a.from = the caller's TSM_PANE; a.self = true
 * means "yes, close my own" (the user typed it on purpose: --self).
 */
function guardSelf(a, hits, what) {
  const me = a.from && panes.get(a.from);
  if (!me || a.self || !hits(me)) return;
  throw new Error(`refusing: this command runs in pane ${me.id}, which is in ${what}; closing it would end the caller too. Run it from another terminal, or add --self`);
}

/** macOS: the launchd session this server runs in ("Aqua" = the login session; "Background" = ssh & co: no keychain for its panes). */
let macSessionName;
function macSession() {
  if (process.platform !== "darwin") return null;
  if (macSessionName === undefined) { try { macSessionName = execFileSync("launchctl", ["managername"], { encoding: "utf8", timeout: 3000 }).trim() || null; } catch { macSessionName = null; } }
  return macSessionName;
}

function liveRows() { return Math.max(50, Math.min(Number(config.liveScrollback ?? 200), Number(config.scrollback ?? 5000))); }

function writeInput(p, text, enter) {
  if (!p.pty) throw new Error("pane has exited");
  const bp = p.term.modes.bracketedPaste && text.includes("\n");
  p.pty.write(bp ? `\x1b[200~${text}\x1b[201~` : text);
  // Enter must arrive as its own key, not inside the typed burst: TUIs
  // (pi-tui included) treat fast multi-byte input as a paste.
  if (enter) setTimeout(() => p.pty?.write("\r"), 150);
}

/** Spawn a pane and type a first prompt once the agent is ready (quiet output). */
async function sendWhenReady(p, prompt) {
  // ta 0.8.39+ opens an agent channel once its UI is up: send the prompt
  // through it (the same path as typing, but only after the editor takes input).
  // Typing it at bracketed-paste time left it unsubmitted in the box about 1 in 3
  // times (phone test 2026-12-27: the prompt sat at "working", never submitted).
  // ta says "not ready" for a moment after it attaches (its UI is up, its command handler
  // is not): keep asking, every 200 ms for up to 10 s. Before 0.5.87 the first failure fell
  // through to typing, and the typed text sat unsubmitted in the box (a phone's first
  // message was lost, 2026-12-31). Only an agent that never becomes ready,
  // or refuses for another reason, gets the typed fallback.
  const tCh = Date.now();
  for (let i = 0; i < 150 && p.pty; i++) {
    if (agents.list().some((x) => x.pane === p.id && x.sessionId)) {
      try { await agents.command({ pane: p.id, command: { type: "prompt", message: prompt } }); log("prompt", p.id, `via agent channel after ${Date.now() - tCh}ms`); return; }
      catch (e) {
        log("prompt", p.id, "agent channel:", e.message, /not ready/.test(e.message) && Date.now() - tCh < 10000 ? "(retrying)" : "");
        if (!/not ready/.test(e.message) || Date.now() - tCh >= 10000) break;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
    // An agent that never opens a channel (pi, claude, an old ta): fall back below.
    if (i === 15 && !isTa(p.argv?.[0] ? basename(String(p.argv[0])).replace(/\.(cmd|exe)$/i, "") : "")) break;
  }
  // Ready = the app turned on bracketed paste (pi-tui does this when its
  // editor is live) and output has been quiet for a moment. Plain programs
  // that never enable it get the quiet-output fallback after 8 s.
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    await new Promise((r) => setTimeout(r, 100));
    if (!p.pty) return;
    const quiet = Date.now() - p.activity > 300;
    if (p.term.modes.bracketedPaste && quiet) break;
    if (Date.now() - t0 > 8000 && Date.now() - p.activity > 1000) break;
  }
  log("prompt", p.id, `ready after ${Date.now() - t0}ms`, p.term.modes.bracketedPaste ? "(bp)" : "(quiet)");
  writeInput(p, prompt, true);
}

async function api(method, a = {}, client) {
  switch (method) {
    case "tsm.seen": {
      // Someone looked at the pane outside a window (the phone opened its chat): a finished
      // turn counts as seen, as focusing it in a window does (done -> idle, changed = now).
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      if (p.state !== "done") return { seen: false, state: p.state };
      p.state = "idle"; p.changed = Date.now();
      log("state", p.id, "done -> idle (seen)", a.by || "");
      emit("pane.agent_status_changed", statusData(p), p); // phones and event subscribers update too
      broadcast(); saveSoon();
      return { seen: true, state: p.state };
    }
    case "tsm.ping": {
      const m = process.memoryUsage();
      if (a.gc && typeof globalThis.gc === "function") globalThis.gc(); // TSM_NODE_FLAGS=--expose-gc: measure what is kept, not garbage
      const m2 = a.gc ? process.memoryUsage() : m;
      const r = { pid: process.pid, panes: panes.size, mem: { rss: m2.rss, heapUsed: m2.heapUsed, external: m2.external, arrayBuffers: m2.arrayBuffers }, session: macSession(), engine: engineStatus() };
      // a.detail: what each pane holds (live terminal rows, compact history, images), for memory work.
      if (a.detail) r.detail = [...panes.values()].map((p) => ({
        id: p.id, state: p.state, cols: p.term?.cols, rows: p.term?.rows, termRows: p.term?.length ?? null,
        histRows: p.hist?.length ?? 0, histKB: Math.round((p.hist?.bytes ?? 0) / 1024),
        images: (p.images || []).length, imageKB: Math.round((p.images || []).reduce((n, i) => n + (i.data?.length || i.size || 0), 0) / 1024),
        placements: (p.placements || []).length, lazy: !!p.lazy,
      }));
      return r;
    }
    case "tsm.focus": {
      // Show a pane in the attached window(s): the asking client when it is
      // one, else every attached window (herdr pane.focus from a script).
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      const targets = client?.binary ? [client] : [...clients].filter((c) => c.binary);
      for (const c of targets) { focus(c, p.id); sendSnapshot(c); }
      broadcast();
      return { ok: true, clients: targets.length };
    }
    case "tsm.handoff": { const t = handoffTarget(a.serverPath); const bad = execCheck(t); if (bad) throw new Error(`${bad}: not restarting (the server keeps running)`); return await handoff({ serverPath: t }); }
    case "tsm.version": return { version: RUNNING.version, ...(await checkUpdate({ force: !!a.fetch })), dir: CODE_DIR, install: UPDATE.prefixOf(CODE_DIR) ? "release" : "checkout", startedAt: RUNNING.at };
    case "tsm.update": {
      // Menu "update tsm": the latest release into every npm install, then the live restart.
      if (PLAT.IS_WIN) return await updateWindows(a);
      const r = await UPDATE.selfUpdate(RUNNING.version, { force: !!a.force, log: (m) => log("update:", m) });
      if (!r && !a.force) return { upToDate: true, version: RUNNING.version };
      const bad = codeCheck();
      if (bad) throw new Error(`${bad} after installing ${r?.to}: not restarting (the server keeps running ${RUNNING.version})`);
      log("update:", RUNNING.version, "->", r?.to, "installed in", (r?.installed || []).join(", "), "- live restart");
      // The fresh install: its server.mjs (brew: the newly linked keg; npm: the running prefix first).
      const inst = r?.server || (r?.installed || []).map((pfx) => join(pfx, "lib", "node_modules", "tsm", "src", "server.mjs")).find((f) => existsSync(f));
      return { ...(await handoff({ serverPath: inst || a.serverPath })), from: RUNNING.version, to: r?.to, installed: r?.installed, failed: r?.failed };
    }
    case "tsm.list": return { panes: order.filter((id) => !panes.get(id).scratch).map((id) => paneInfo(panes.get(id))), workspaces: wsOrder.map((id) => wsInfo(workspaces.get(id))), tabs: tabOrder.map((id) => tabInfo(tabs.get(id))) };
    case "tsm.import.herdr": return await importHerdr(a);
    // ---- tabs (herdr tab list/create/rename/close/focus)
    case "tsm.tab.list": {
      const w = a.ws ? findWs(a.ws) : null;
      return { tabs: tabOrder.filter((id) => !w || tabs.get(id).ws === w.id).map((id) => tabInfo(tabs.get(id))) };
    }
    case "tsm.tab.new": {
      // New tab in a space (default: the asking client's), with an agent in it.
      const fp = client?.focus && panes.get(client.focus);
      const w = a.ws ? findWs(a.ws) : fp ? workspaces.get(fp.ws) : null;
      if (!w) throw new Error(`no workspace ${a.ws ?? ""}`);
      const t = createTab({ ws: w.id, name: a.name });
      let p = null;
      if (a.pane !== false) p = createPane({ argv: a.argv, cwd: a.cwd || fp?.cwd || w.cwd, profile: a.profile || (a.argv?.length ? "" : config.defaultProfile), ws: w.id, tab: t.id });
      if (client && p) focus(client, p.id);
      return { tab: tabInfo(t), pane: p ? paneInfo(p) : null };
    }
    case "tsm.tab.renumber": {
      // Tab ids of each space (or one, a.ws) back to t1, t2, … in tab order.
      // Panes, split layouts and clients follow; the tab names stay.
      const which = a.ws ? [findWs(a.ws)?.id].filter(Boolean) : [...wsOrder];
      const moved = [];
      for (const wsId of which) {
        const ids = tabsOf(wsId);
        const want = ids.map((_, i) => `${wsId}:t${i + 1}`);
        if (ids.every((id, i) => id === want[i])) continue;
        // Two steps (old -> temp -> new) so a new id never collides with an old one.
        const tmp = ids.map((id, i) => `${wsId}:r${i + 1}`);
        const step = (from, to) => {
          for (let i = 0; i < from.length; i++) {
            const t = tabs.get(from[i]); if (!t) continue;
            tabs.delete(from[i]); t.id = to[i]; tabs.set(to[i], t);
            if (layouts.has(from[i])) { layouts.set(to[i], layouts.get(from[i])); layouts.delete(from[i]); }
            for (const q of panes.values()) if (q.tab === from[i]) q.tab = to[i];
            tabOrder = tabOrder.map((x) => (x === from[i] ? to[i] : x));
            for (const c of clients) if (c.lastInTab?.has(from[i])) { c.lastInTab.set(to[i], c.lastInTab.get(from[i])); c.lastInTab.delete(from[i]); }
          }
        };
        step(ids, tmp); step(tmp, want);
        ids.forEach((id, i) => { if (id !== want[i]) moved.push(`${id} -> ${want[i]}`); });
      }
      if (moved.length) { for (const c of clients) if (c.binary) sendView(c); broadcast(); saveSoon(); }
      return { moved };
    }
    case "tsm.tab.rename": {
      const t = tabs.get(a.tab); if (!t) throw new Error(`no tab ${a.tab}`);
      t.name = a.name || ""; emit("tab.renamed", { tab_id: t.id, name: t.name }); broadcast(); saveSoon(); return { ok: true };
    }
    case "tsm.tab.close": {
      // Kills the tab's panes. The last tab of a space stays (empty) unless a.force.
      const t = tabs.get(a.tab); if (!t) throw new Error(`no tab ${a.tab}`);
      guardSelf(a, (p) => p.tab === t.id, `tab ${t.id}`);
      for (const id of order.filter((x) => panes.get(x)?.tab === t.id)) removePane(id);
      if (tabsOf(t.ws).length > 1 || a.force) removeTab(t.id);
      broadcast(); saveSoon(); return { ok: true };
    }
    case "tsm.tab.focus": {
      const t = tabs.get(a.tab); if (!t) throw new Error(`no tab ${a.tab}`);
      const ps = order.filter((x) => panes.get(x)?.tab === t.id);
      if (client && ps.length) focus(client, (a.pane && ps.includes(a.pane) ? a.pane : null) || ps.find((x) => client.lastInTab?.get(t.id) === x) || ps[0]);
      return { ok: true, panes: ps };
    }
    case "tsm.tab.movePane": {
      // Move a pane into another tab of its space (or a new one: tab "new").
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      const dest = a.tab === "new" ? createTab({ ws: p.ws }).id : a.tab;
      if (tabs.get(dest)?.ws !== p.ws) throw new Error("tab must be in the pane's space");
      if (layoutOf(p.tab)) setLayout(p.tab, L.remove(layoutOf(p.tab), p.id));
      p.tab = dest; broadcast(); saveSoon();
      for (const c of clients) if (c.binary && (c.focus === p.id || c.shown?.has(p.id))) { c.shown = new Set(); sendSnapshot(c); }
      return { ok: true, tab: dest };
    }
    case "tsm.ws.list": return { workspaces: wsOrder.map((id) => wsInfo(workspaces.get(id))) };
    case "tsm.ws.new": {
      const w = createWs({ name: a.name, cwd: a.cwd });
      let p = null;
      if (a.pane !== false) p = createPane({ cwd: w.cwd, profile: a.profile || config.defaultProfile, ws: w.id, argv: a.argv });
      if (client && p) focus(client, p.id);
      return { workspace: wsInfo(w), pane: p ? paneInfo(p) : null };
    }
    case "tsm.ws.reportMetadata": {
      const w = findWs(a.ws); if (!w) throw new Error(`no workspace ${a.ws}`);
      const tokens = a.tokens && typeof a.tokens === "object" ? a.tokens : {};
      const keys = Object.keys(tokens);
      if (keys.length > 16 || keys.some((k) => !/^[A-Za-z0-9_-]{1,32}$/.test(k))) throw new Error("tokens: at most 16 keys, [A-Za-z0-9_-]{1,32}");
      w.meta ||= {};
      const cur = w.meta[a.source] || {};
      if (a.seq != null && cur.seq != null && a.seq < cur.seq) return { ok: true, ignored: "stale seq" };
      const ttl = Number(a.ttl_ms) || 0;
      w.meta[a.source] = { tokens: { ...(cur.tokens || {}), ...tokens }, seq: a.seq ?? cur.seq ?? null, expires: ttl ? Date.now() + Math.min(ttl, 86400000) : null };
      broadcastSoon();
      return { ok: true };
    }
    case "tsm.agent.list": return { agents: agents.list() };
    case "tsm.agent.history": {
      // The conversation so far from the pane's session file: user/assistant text and tool calls (newest last).
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      const file = p.sessionPath || (p.sessionId && index.list().find((x) => x.id === p.sessionId)?.path);
      if (!file || !existsSync(file)) return { pane: p.id, turns: [] };
      return { pane: p.id, turns: sessionTurns(file, Math.min(400, Number(a.limit) || 60)) };
    }
    case "tsm.remote.status": return remote.status();
    case "tsm.remote.pair": return await remote.pair(String(a.name || "phone").slice(0, 60));
    case "tsm.remote.unpair": return remote.unpair(String(a.phone || ""));
    case "tsm.agent.command": return await agents.command(a);
    case "tsm.redraw": {
      // Make programs repaint their whole screen (a stale or half-drawn one):
      // shrink the terminal by a row and put it back. TUIs (ta, pi)
      // redraw everything on a resize.
      const list = a.all ? order.map((id) => panes.get(id)).filter((p) => p?.pty && !p.lazy && !p.scratch) : [findPane(a.pane)].filter(Boolean);
      if (!a.all && !list.length) throw new Error(`no pane ${a.pane}`);
      for (const p of list) nudgeRedraw(p);
      return { redrawn: list.map((p) => p.id) };
    }
    case "tsm.edges": {
      // Which sides of the pane touch another pane of its tab's split.
      const p = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      if (!p) throw new Error(`no pane ${a.pane}`);
      const t = layoutOf(p.tab);
      const rect = { x: 0, y: 0, w: size.cols, h: size.rows };
      const has = (d) => !!(t && L.has(t, p.id) && L.neighbor(t, p.id, d, rect));
      return { pane: p.id, left: has("left"), right: has("right"), up: has("up"), down: has("down") };
    }
    case "tsm.processInfo": {
      // herdr PaneProcessInfo: shell pid, tty, foreground process group and its processes.
      const p = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      if (!p) throw new Error(`no pane ${a.pane}`);
      return await processInfo(p);
    }
    case "tsm.ws.rename": {
      const w = findWs(a.ws); if (!w) throw new Error(`no workspace ${a.ws}`);
      const old = w.name;
      w.name = a.name || wsName(w.cwd); w.autoName = !a.name;
      // The pane of a one-pane space that carried the space's old name goes by the new one: its
      // own name wins in the agents list and the window title, so "harness" stayed after the
      // space was renamed "ta" (2026-12-31). A pane named something else keeps its name.
      const ps = order.map((id) => panes.get(id)).filter((p) => p?.ws === w.id && !p.scratch);
      if (ps.length === 1 && ps[0].name && ps[0].name === old) ps[0].name = "";
      emit("workspace.renamed", { workspace_id: w.id, name: w.name }); broadcast(); saveSoon(); return { ok: true };
    }
    // ---- git worktrees (herdr worktree list/create/open/remove) ----
    // A worktree is a normal space whose folder is a linked checkout of a repo;
    // it sits right under its repo's space in the sidebar.
    case "tsm.worktree.list": {
      const { root } = await wtRepo(a, client);
      const out = await git(root, ["worktree", "list", "--porcelain"]);
      const list = [];
      let cur = null;
      for (const l of out.split("\n")) {
        if (l.startsWith("worktree ")) { cur = { path: l.slice(9), branch: "", head: "", bare: false }; list.push(cur); }
        else if (cur && l.startsWith("HEAD ")) cur.head = l.slice(5, 12);
        else if (cur && l.startsWith("branch ")) cur.branch = l.slice(7).replace(/^refs\/heads\//, "");
        else if (cur && l === "bare") cur.bare = true;
        else if (cur && l === "detached") cur.branch = "";
      }
      for (const w of list) w.workspace = [...workspaces.values()].find((x) => x.cwd && realp(x.cwd) === realp(w.path))?.id || null;
      return { repo: root, worktrees: list };
    }
    case "tsm.worktree.create": case "tsm.worktree.open": {
      // open --path: the repo is the one that checkout belongs to.
      const { root, name, parent } = await wtRepo(method === "tsm.worktree.open" && a.path && !a.cwd && !a.ws ? { cwd: String(a.path) } : a, client);
      const branch = String(a.branch || "").trim();
      let path = a.path ? resolvePath(String(a.path).replace(/^~(?=\/|$)/, HOME)) : "";
      if (method === "tsm.worktree.open") {
        // An existing checkout: by path, or the one that has the branch.
        if (!path) {
          if (!branch) throw new Error("open needs --path or --branch");
          const l = (await api("tsm.worktree.list", { cwd: root })).worktrees.find((w) => w.branch === branch);
          if (!l) throw new Error(`no worktree has branch ${branch} (tsm worktree create --branch ${branch})`);
          path = l.path;
        }
        if (!existsSync(path)) throw new Error(`no checkout at ${path}`);
      } else {
        if (!branch) throw new Error("create needs --branch");
        if (!path) path = join(wtDir(), name, branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, ""));
        if (existsSync(path)) throw new Error(`${path} already exists (tsm worktree open --path ${path})`);
        mkdirSync(dirname(path), { recursive: true });
        // Existing local branch: check it out; else a new branch from --base (or HEAD).
        const exists = await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
        await git(root, exists ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, ...(a.base ? [String(a.base)] : [])]);
      }
      const already = [...workspaces.values()].find((x) => x.cwd && realp(x.cwd) === realp(path));
      if (already) { if (client) { const p = order.find((id) => panes.get(id)?.ws === already.id); if (p) focus(client, p); } return { workspace: wsInfo(already), path, existed: true }; }
      const wbranch = branch || (await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
      const w = createWs({ name: a.label || `${name}:${wbranch}`, cwd: path, worktree: { repo: root, branch: wbranch, path, parent: parent?.id || null }, after: parent?.id });
      let p = null;
      if (a.pane !== false) p = createPane({ cwd: path, ws: w.id, profile: a.profile || config.defaultProfile, argv: a.argv });
      emit("worktree.created", { workspace_id: w.id, path, branch: wbranch, repo: root });
      if (client && p && a.focus !== false) focus(client, p.id);
      broadcast(); saveSoon();
      return { workspace: wsInfo(w), path, pane: p ? paneInfo(p) : null };
    }
    case "tsm.worktree.remove": {
      // Close the space (its panes) and run git worktree remove; the branch stays.
      const w = findWs(a.ws); if (!w) throw new Error(`no workspace ${a.ws}`);
      if (!w.worktree) throw new Error(`${w.name} is not a worktree space`);
      const { repo, path } = w.worktree;
      // Check first so a dirty checkout keeps its panes.
      if (!a.force) {
        const dirty = (await git(path, ["status", "--porcelain"]).catch(() => "")).trim();
        if (dirty) throw new Error(`${path} has uncommitted changes (${dirty.split("\n").length} files); commit them or use --force`);
      }
      const parent = w.worktree.parent;
      removeWs(w.id, true);
      await git(repo, ["worktree", "remove", ...(a.force ? ["--force"] : []), path]);
      if (client && parent && workspaces.has(parent)) { const p = order.find((id) => panes.get(id)?.ws === parent); if (p) focus(client, p); }
      return { ok: true, path, branch: w.worktree.branch };
    }
    case "tsm.ws.close": { const w = findWs(a.ws); if (!w) throw new Error(`no workspace ${a.ws}`); guardSelf(a, (p) => p.ws === w.id, `space ${w.id} (${w.name})`); removeWs(w.id, true); return { ok: true }; }
    case "tsm.ws.move": {
      // By a delta (menu "move up/down"), or to a slot (drag): to = index, or before = workspace id.
      const w = findWs(a.ws); if (!w) throw new Error(`no workspace ${a.ws}`);
      const i = wsOrder.indexOf(w.id);
      if (a.delta != null) {
        // One step = past the neighbouring block (a repo space with its worktrees counts as one).
        const top = (id) => workspaces.get(id)?.worktree?.parent && wsOrder.includes(workspaces.get(id).worktree.parent) ? workspaces.get(id).worktree.parent : id;
        const blocks = [];
        for (const id of wsOrder) { const t = top(id); if (!blocks.includes(t)) blocks.push(t); }
        const me = blocks.indexOf(top(w.id));
        const j = Math.max(0, Math.min(blocks.length - 1, me + Math.sign(Number(a.delta) || 0)));
        if (j === me) return { ok: true, order: [...wsOrder] };
        return moveBlock([top(w.id)], j < me ? blocks[j] : blocks[j + 1] ?? null);
      }
      const before = a.before !== undefined ? a.before : a.to != null ? wsOrder[Math.max(0, Number(a.to))] ?? null : null;
      return moveBlock([w.id], before);
    }
    case "tsm.ws.moveBlock": return moveBlock(a.workspace_ids || a.ws_ids || [], a.before_workspace_id ?? a.before ?? null);
    case "tsm.pane.toWs": {
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      const w = a.ws === "new" ? createWs({ cwd: p.cwd }) : findWs(a.ws); if (!w) throw new Error(`no workspace ${a.ws}`);
      if (layoutOf(p.tab)) setLayout(p.tab, L.remove(layoutOf(p.tab), p.id));
      p.ws = w.id; p.tab = tabFor(w.id, a.tab);
      order = order.filter((x) => x !== p.id);
      const last = order.map((x, i) => [x, i]).filter(([x]) => panes.get(x).ws === w.id).pop();
      if (last) order.splice(last[1] + 1, 0, p.id); else order.push(p.id);
      broadcast(); saveSoon(); return { ok: true, ws: w.id };
    }
    case "tsm.scratch": {
      if (client?.scratch && panes.has(client.scratch)) return { pane: paneInfo(panes.get(client.scratch)) };
      const from = panes.get(a.from);
      const sp = config.scratchProfile && config.profiles[config.scratchProfile];
      const p = createPane({ argv: a.argv || sp?.argv || PLAT.userShell(), cwd: a.cwd || from?.cwd, name: a.name || "scratch", profile: sp ? config.scratchProfile : "", ws: from?.ws || [...panes.values()].find((q) => q.ws)?.ws, scratch: true });
      if (client) { client.scratch = p.id; sendScratch(client); }
      return { pane: paneInfo(p) };
    }
    case "tsm.scratch.close": {
      const p = panes.get(a.pane);
      if (p?.scratch) { for (const c of clients) if (c.scratch === p.id) c.scratch = null; removePane(p.id); }
      return { ok: true };
    }
    case "tsm.images": { const p = panes.get(a.pane); if (!p) throw new Error(`no pane ${a.pane}`); const m = imagesMsg(p); return { images: m.images, placements: m.placements }; }
    case "tsm.image.get": {
      const p = panes.get(a.pane); const im = p?.images?.find((x) => x.id === String(a.id)) || p?.images?.at(-1);
      if (!im) throw new Error("no image");
      return { id: im.id, w: im.w, h: im.h, data: im.data };
    }
    case "tsm.image.open": {
      const p = panes.get(a.pane); const im = p?.images?.find((x) => x.id === String(a.id)) || p?.images?.at(-1);
      if (!im) throw new Error("no image");
      const { imageFile } = await import("./images.mjs");
      const f = imageFile(im);
      return { file: f, cmd: PLAT.openCommand(f) };
    }
    case "tsm.new": {
      // From inside a pane (a.from = $TSM_PANE) with no space given: the new
      // pane opens as a new tab of that pane's space, so it is visible there.
      // Before 0.5.1 it joined the space's first tab unsplit, and showed only
      // in the sidebar (Windows report).
      const from = !a.ws && !a.newWs && a.from ? panes.get(a.from) : null;
      const w = from && workspaces.has(from.ws) ? workspaces.get(from.ws) : resolveWs({ ws: a.ws, cwd: a.cwd, newWs: a.newWs, wsName: a.wsName });
      const tabId = a.tab === "new" || (from && !a.tab) ? createTab({ ws: w.id, name: a.tabName || a.name }).id : a.tab;
      const p = createPane({ argv: a.argv, cwd: a.cwd || w.cwd, name: a.name, profile: a.profile || (a.argv?.length ? "" : config.defaultProfile), env: a.env, ws: w.id, tab: tabId });
      if (a.prompt) sendWhenReady(p, a.prompt);
      if (client && a.focus !== false) focus(client, p.id);
      return { pane: paneInfo(p) };
    }
    case "tsm.open": {
      const p = await openSession(a.session, a);
      if (client) focus(client, p.id);
      return { pane: paneInfo(p) };
    }
    case "tsm.sessions": {
      const all = await index.refresh();
      const hits = index.search(all, a.query).slice(0, a.limit || 200);
      const live = new Map([...panes.values()].filter((p) => p.sessionPath).map((p) => [realp(p.sessionPath), p.id]));
      return { sessions: hits.map((e) => ({ ...e, pane: live.get(realp(e.path)) || null })), total: all.length };
    }
    case "tsm.start": {
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      if (a.force) p.force = true;
      await startPane(p, { takeover: !!a.takeover });
      for (const c of clients) if (c.binary && (c.focus === p.id || c.shown?.has(p.id))) sendSnapshot(c);
      return { pane: paneInfo(p) };
    }
    case "tsm.takeoverAll": {
      // Move every parked pane whose session herdr holds and is idle: close the
      // herdr pane, start it here. Busy (working/blocked) ones are skipped.
      const out = { moved: [], skipped: [], failed: [] };
      const ids = order.filter((id) => panes.get(id)?.lazy && (!a.ws || panes.get(id).ws === findWs(a.ws)?.id));
      for (const id of ids) {
        const p = panes.get(id);
        const hit = await herdrHolder(p);
        if (hit && !["idle", "done"].includes(hit.agent_status)) { out.skipped.push({ pane: id, herdr: hit.pane_id, status: hit.agent_status }); continue; }
        if (a.dryRun) { out.moved.push({ pane: id, herdr: hit?.pane_id || null }); continue; }
        try { await startPane(p, { takeover: true }); out.moved.push({ pane: id, herdr: hit?.pane_id || null }); }
        catch (e) { out.failed.push({ pane: id, error: e.message }); }
      }
      return out;
    }
    case "tsm.send": {
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      if (p.lazy) { await startPane(p); await sendWhenReady(p, a.text ?? ""); return { ok: true, started: true }; }
      writeInput(p, a.text ?? "", a.enter !== false);
      return { ok: true };
    }
    case "tsm.msg": {
      // A message from another pane or machine (tsm msg): typed into the target like a
      // prompt, but labelled with who sent it, kept in the pane's inbox, and announced
      // with a toast in every window (click opens the pane). Before 0.5.43 a plain
      // tsm send from a Windows host landed as an anonymous prompt nobody noticed (2026-12-28).
      // Target: a pane (id, name, session), or a space (id or name): its agent pane, so an
      // address survives the pane being closed and reopened under a new id.
      const p = findPane(a.pane) || spacePane(a.pane);
      if (!p) throw new Error(`no pane or space ${a.pane} (tsm ls)`);
      const text = String(a.text ?? "").trim(); if (!text) throw new Error("message required");
      const from = String(a.from || "?").slice(0, 80);
      const body = `[message from ${from}] ${text}`;
      const m = { from, text, at: Date.now() };
      (p.inbox ||= []).push(m); if (p.inbox.length > 50) p.inbox.shift();
      log("msg", p.id, "from", from, text.length, "chars");
      if (p.lazy) { await startPane(p); await sendWhenReady(p, body); }
      else if (agents.list().some((x) => x.pane === p.id && x.sessionId)) {
        // ta: through its agent channel; while it works the message waits for the turn to end.
        const busy = p.state === "working";
        try { await agents.command({ pane: p.id, command: { type: busy ? "follow_up" : "prompt", message: body } }); }
        catch { writeInput(p, body, true); }
      } else writeInput(p, body, a.enter !== false);
      // The alert says who asks whom by space name: "✉ tsm-mobile → tsm" (sender → receiver), the
      // machine only when the sender is on another one. Before 0.5.90 it read "✉ p12 ← <machine>
      // p249 (tsm)": pane ids on one side, a machine on the other, nothing to recognise.
      const to = workspaces.get(p.ws)?.name || paneInfo(p).name || p.id;
      const here = config.hostName || osHostname().replace(/\.local$/, "").split(".")[0];
      const fromWho = a.fromSpace || a.fromPane
        ? `${a.fromHost && a.fromHost !== here ? a.fromHost + " " : ""}${a.fromSpace || a.fromPane}`
        : (a.fromHost || from); // old senders (before 0.5.90) only send the label
      for (const c of clients) if (c.binary) c.json({ type: "toast", title: `✉ ${fromWho} → ${to}`, body: text.length > 140 ? text.slice(0, 137) + "…" : text, kind: "info", pane: p.id });
      // Use the window's sender and receiver labels for the paired phones too.
      if (!p.scratch) {
        const msg = text.length > 300 ? text.slice(0, 297) + "…" : text;
        try { remote.notify({ kind: "message", pane: p.id, space: to, name: p.name || null, from: fromWho, msg, sessionId: p.sessionId || null }); } catch { }
      }
      if (a.sound !== false) playSound("request", p);
      emit("pane.message", { pane_id: p.id, workspace_id: p.ws, from, text }, p);
      return { ok: true, pane: p.id, delivered: p.state === "working" ? "queued after the current turn" : "sent" };
    }
    case "tsm.inbox": {
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      return { pane: p.id, messages: (p.inbox || []).slice(-(Number(a.n) || 20)) };
    }
    case "tsm.keys": {
      const p = findPane(a.pane); if (!p?.pty) throw new Error(`no pane ${a.pane}`);
      if (a.data != null) { p.pty.write(a.data); return { ok: true }; }
      // Named keys, herdr send-keys style: ["ctrl+c"], ["down", "enter"].
      for (const k of a.keys || []) { p.pty?.write(keyBytes(k)); await new Promise((r) => setTimeout(r, 60)); }
      return { ok: true };
    }
    case "tsm.get": {
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      return { pane: paneInfo(p) };
    }
    case "tsm.waitOutput": {
      // herdr `pane wait-output`: block until the screen (or scrollback) matches.
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      let re;
      // ^ and $ match at line starts/ends (herdr matches per line).
      try { re = new RegExp(a.pattern, (a.flags || "").includes("m") ? a.flags : (a.flags || "") + "m"); } catch (e) { throw new Error(`bad pattern: ${e.message}`); }
      const t0 = Date.now();
      while (true) {
        if (!panes.has(p.id)) return { matched: false, state: "gone" };
        const text = screenText(p, { all: !!a.all });
        const m = re.exec(text);
        if (m) return { matched: true, match: m[0], state: p.state };
        if (a.timeout && Date.now() - t0 > a.timeout) return { matched: false, timeout: true, state: p.state };
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    case "tsm.wait": {
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      return await waitFor(p, a.states || ["idle", "done", "blocked", "exited"], a.timeout);
    }
    case "tsm.capture": {
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      if (p.lazy) return { text: `(parked: ${p.argv.join(" ")} — not started yet; focus it or tsm start ${p.id})` };
      if (a.ansi) {
        // Colours and styles kept (herdr pane read --ansi): the serializer's output.
        const live = p.term.serialize({ scrollback: a.all ? liveRows() : 0 });
        const old = a.all && p.hist?.length && !p.term.modes.altScreen ? p.hist.ansi() + "\r\n" : "";
        return { text: old + live };
      }
      return { text: screenText(p, { all: !!a.all, lines: Number(a.lines) || 0 }) };
    }
    case "tsm.answer": {
      // Answer a blocked agent's permission dialog without focusing it.
      // Key sequences per agent come from config.answers (pi-tui select list:
      // "No" is first, so deny = Esc, approve = Down + Enter).
      const p = findPane(a.pane); if (!p?.pty) throw new Error(`no pane ${a.pane}`);
      if (p.state !== "blocked" && !a.force) throw new Error(`${p.id} is not blocked (${p.state})`);
      const keys = (config.answers?.[p.agent] || config.answers?.default || {})[a.approve ? "approve" : "deny"];
      if (!keys) throw new Error(`no answer keys for agent ${p.agent || "?"}`);
      for (const k of keys) { p.pty?.write(k); await new Promise((r) => setTimeout(r, 120)); }
      return { ok: true };
    }
    case "tsm.split": {
      // Split `pane` (default: the asking client's focus) and start a new pane
      // next to it (dir h = side by side, v = stacked). a.target = existing
      // pane to place there instead of starting one.
      const p = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      if (!p) throw new Error(a.pane ? `no pane ${a.pane}` : "no pane to split");
      const dir = a.dir === "v" ? "v" : "h";
      let q;
      if (a.target) {
        q = findPane(a.target); if (!q) throw new Error(`no pane ${a.target}`);
        if (q.id === p.id) throw new Error("cannot split a pane with itself");
        const old = layoutOf(q.tab);
        if (old && L.has(old, q.id)) setLayout(q.tab, L.remove(old, q.id));
        if (q.ws !== p.ws) await api("tsm.pane.toWs", { pane: q.id, ws: p.ws });
        q.tab = p.tab;
      } else {
        q = createPane({ argv: a.argv, cwd: a.cwd || p.cwd, name: a.name, profile: a.profile || (a.argv?.length ? "" : config.defaultProfile), ws: p.ws, tab: p.tab });
        if (a.prompt) sendWhenReady(q, a.prompt);
      }
      const cur = layoutOf(p.tab);
      const base = cur && L.has(cur, p.id) ? cur : p.id;
      setLayout(p.tab, L.split(base, p.id, q.id, dir, Number(a.ratio) || 0.5));
      if (client && a.focus !== false) focus(client, q.id);
      return { pane: paneInfo(q), layout: layoutOf(p.tab) };
    }
    case "tsm.unsplit": {
      // Take a pane out of its space's split (it keeps running, listed in the sidebar).
      const p = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      if (!p) throw new Error(`no pane ${a.pane}`);
      const t = layoutOf(p.tab);
      if (!t || !L.has(t, p.id)) return { ok: true, layout: t };
      const rest = L.leaves(L.remove(t, p.id));
      setLayout(p.tab, L.remove(t, p.id));
      for (const c of clients) if (c.focus === p.id && rest[0]) focus(c, rest[0]);
      return { ok: true, layout: layoutOf(p.tab) };
    }
    // ---- layout export / apply (herdr layout export/apply) ----
    // Export: a space as JSON: name, folder, tabs, and per tab a tree whose
    // leaves are pane specs { name, cwd, profile | argv }. Agents are saved by
    // profile (a resume would tie the copy to the same session). Apply builds
    // it in a new space (or "ws": an existing one, as new tabs).
    case "tsm.layout.export": {
      const fp = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      const w = a.ws ? findWs(a.ws) : fp ? workspaces.get(fp.ws) : null;
      if (!w) throw new Error(`no workspace ${a.ws ?? ""}`);
      const spec = (id) => {
        const p = panes.get(id);
        const o = { name: p.name || "", cwd: p.cwd };
        if (p.isShell && p.profile !== "shell" && !config.profiles[p.profile]) o.profile = "shell";
        else if (p.profile && config.profiles[p.profile]) o.profile = p.profile;
        else if (p.agent && config.profiles[isTa(p.agent) ? "tim" : p.agent]) o.profile = isTa(p.agent) ? "tim" : p.agent;
        else o.argv = p.argv;
        return o;
      };
      const walk = (n) => (L.isLeaf(n) ? spec(n) : { dir: n.dir, ratio: Math.round(n.ratio * 1000) / 1000, a: walk(n.a), b: walk(n.b) });
      const out = { tsmLayout: 1, name: w.name, cwd: w.cwd, tabs: [] };
      for (const tid of tabsOf(w.id)) {
        const t = tabs.get(tid), tree = layoutOf(tid);
        const ps = order.filter((id) => panes.get(id)?.tab === tid);
        if (!ps.length) continue;
        // Panes not in the split (one per tab without a split, or extra ones) follow as their own entries.
        const inTree = tree ? L.leaves(tree) : [];
        const main = tree ? null : ps[0];
        out.tabs.push({ name: t.name, tree: tree ? walk(tree) : spec(main), extra: ps.filter((id) => id !== main && !inTree.includes(id)).map(spec) });
      }
      return out;
    }
    case "tsm.layout.apply": {
      const L0 = a.layout;
      if (!L0 || L0.tsmLayout !== 1 || !Array.isArray(L0.tabs)) throw new Error("not a tsm layout (tsm layout save)");
      const base = a.cwd || L0.cwd;
      const w = a.ws ? findWs(a.ws) : createWs({ name: a.name || L0.name, cwd: base && existsSync(base) ? base : HOME });
      if (!w) throw new Error(`no workspace ${a.ws}`);
      const fresh = !a.ws;
      const made = [];
      const mk = (o, tabId) => {
        const cwd = o.cwd && existsSync(o.cwd) ? o.cwd : w.cwd;
        const p = createPane({ argv: o.argv, profile: o.argv ? "" : (o.profile && config.profiles[o.profile] ? o.profile : config.defaultProfile), cwd, name: o.name || "", ws: w.id, tab: tabId });
        made.push(p.id);
        return p.id;
      };
      const build = (n, tabId) => (n.dir ? { dir: n.dir === "v" ? "v" : "h", ratio: Math.max(0.1, Math.min(0.9, Number(n.ratio) || 0.5)), a: build(n.a, tabId), b: build(n.b, tabId) } : mk(n, tabId));
      L0.tabs.forEach((t, i) => {
        // A new space starts with one tab: the first one in the file uses it.
        const tab = fresh && i === 0 ? tabsOf(w.id)[0] || createTab({ ws: w.id, name: t.name }).id : createTab({ ws: w.id, name: t.name }).id;
        if (tabs.get(tab) && t.name) tabs.get(tab).name = t.name;
        const tree = build(t.tree, tab);
        for (const e of t.extra || []) mk(e, tab);
        if (!L.isLeaf(tree)) setLayout(tab, tree);
      });
      broadcast(); saveSoon();
      if (client && made[0]) focus(client, made[0]);
      return { ws: w.id, panes: made };
    }
    case "tsm.layout": {
      const fp = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      const w = a.ws ? findWs(a.ws) : fp ? workspaces.get(fp.ws) : null;
      if (!w) throw new Error(`no workspace ${a.ws ?? a.pane ?? ""}`);
      const tabId = a.tab || (fp && fp.ws === w.id ? fp.tab : tabsOf(w.id)[0]);
      const t = layoutOf(tabId);
      return { ws: w.id, tab: tabId, tree: t, panes: t ? L.compute(t, { x: 0, y: 0, w: size.cols, h: size.rows }, "", { panes: [], borders: [] }, config.gap | 0).panes : [] };
    }
    case "tsm.resizePane": {
      // Grow (delta > 0) / shrink a pane by cells: dir h = width, v = height.
      const p = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      if (!p) throw new Error(`no pane ${a.pane}`);
      const t = layoutOf(p.tab);
      if (!t || !L.has(t, p.id)) throw new Error(`${p.id} is not in a split`);
      layouts.set(p.tab, L.resizeBy(t, p.id, a.dir === "v" ? "v" : "h", Number(a.delta) || 0, { x: 0, y: 0, w: size.cols, h: size.rows }));
      for (const c of clients) if (c.binary) { c.shown = new Set(); sendSnapshot(c); }
      saveSoon();
      return { ok: true, layout: layoutOf(p.tab) };
    }
    case "tsm.resizeDir": {
      // herdr pane.resize: move the pane's nearest border toward a direction by a ratio.
      const p = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      if (!p) throw new Error(`no pane ${a.pane}`);
      const t = layoutOf(p.tab);
      if (!t || !L.has(t, p.id)) return { changed: false, pane: p.id };
      const next = L.resizeDir(t, p.id, a.direction, a.amount == null ? 0.05 : Number(a.amount));
      const changed = JSON.stringify(next) !== JSON.stringify(t);
      if (changed) { layouts.set(p.tab, next); for (const c of clients) if (c.binary) { c.shown = new Set(); sendSnapshot(c); } saveSoon(); }
      return { changed, pane: p.id };
    }
    case "tsm.neighbor": {
      // The pane next to one in a direction (herdr pane.neighbor), by geometry; null at the edge.
      const p = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      if (!p) throw new Error(`no pane ${a.pane}`);
      const t = layoutOf(p.tab);
      if (!t || !L.has(t, p.id)) return { pane: p.id, neighbor: null };
      return { pane: p.id, neighbor: L.neighbor(t, p.id, a.direction, { x: 0, y: 0, w: client?.cols || size.cols, h: client?.rows || size.rows }) };
    }
    case "tsm.swapPanes": {
      const p = findPane(a.pane), q = findPane(a.with);
      if (!p || !q) throw new Error("no such pane");
      if (p.ws !== q.ws) throw new Error("panes are in different spaces");
      const t = layoutOf(p.tab);
      if (!t || !L.has(t, p.id) || !L.has(t, q.id)) throw new Error("both panes must be in the split");
      setLayout(p.tab, L.swap(t, p.id, q.id));
      return { ok: true, layout: layoutOf(p.tab) };
    }
    case "tsm.history": {
      // Older rows for a client that scrolls past its live copy (B, 0.4.0):
      // rows [from, to) of the compact history, oldest = 0, as terminal output.
      const p = findPane(a.pane); if (!p?.hist) return { total: 0, data: "", from: 0 };
      const total = p.hist.length, to = Math.min(total, a.to ?? total), from = Math.max(0, a.from ?? to - 1000);
      return { total, from, to, dropped: p.hist.dropped, data: p.hist.ansi(from, to) };
    }
    case "tsm.linkAt": {
      // OSC 8 hyperlink under a cell of the pane's visible screen (the client's
      // copy may lack it: the serializer drops OSC 8 on attach).
      const p = findPane(a.pane); if (!p?.term) return { uri: null };
      return { uri: p.term.linkAt(a.x | 0, p.term.viewTop + (a.y | 0) - (a.scrolledBack | 0)) };
    }
    case "tsm.editScrollback": {
      // herdr keys.edit_scrollback: the pane's whole scrollback in $EDITOR, in a
      // new pane split below; it closes itself when the editor quits.
      const p = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      if (!p) throw new Error(`no pane ${a.pane}`);
      const file = join(TSM_DIR, `scrollback-${p.id}-${Date.now()}.txt`);
      writeFileSync(file, screenText(p, { all: true }) + "\n");
      const editor = a.editor || process.env.VISUAL || process.env.EDITOR || (PLAT.IS_WIN ? "notepad" : "vi");
      // +$ : start at the end (vi/vim/nvim/nano/micro all accept a +line).
      const argv = PLAT.IS_WIN
        ? PLAT.shellCommand(`${editor} "${file}" & del "${file}"`)
        : ["/bin/sh", "-c", `${editor} + '${file.replace(/'/g, "'\\''")}'; rm -f '${file.replace(/'/g, "'\\''")}'`];
      const q = createPane({ argv, cwd: p.cwd, name: `scrollback ${p.name || p.id}`, ws: p.ws, tab: p.tab, profile: "" });
      const cur = layoutOf(p.tab);
      setLayout(p.tab, L.split(cur && L.has(cur, p.id) ? cur : p.id, p.id, q.id, "v", 0.35));
      if (client) focus(client, q.id);
      return { pane: paneInfo(q), file };
    }
    case "notification.show": case "tsm.notify": {
      // herdr notification.show: a desktop notification (+ the request sound).
      const title = String(a.title ?? a.params?.title ?? "tsm"), body = String(a.body ?? a.message ?? a.text ?? "");
      if (a.desktop !== false) notifyDesktop(title, body);
      for (const c of clients) if (c.binary) c.json({ type: "toast", title, body, kind: a.kind === "done" ? "done" : "info" });
      if (a.sound !== false) playSound(a.kind === "done" ? "done" : "request", null);
      for (const c of clients) if (c.binary) c.json({ type: "flash", text: `${title}${body ? ": " + body : ""}` });
      return { ok: true };
    }
    case "tsm.swapDir": {
      // Swap the pane with its neighbour in a direction (herdr prefix+shift+hjkl).
      const p = findPane(a.pane) || (client?.focus && panes.get(client.focus));
      if (!p) throw new Error(`no pane ${a.pane}`);
      const t = layoutOf(p.tab);
      if (!t || !L.has(t, p.id)) return { ok: false };
      const n = L.neighbor(t, p.id, a.dir, { x: 0, y: 0, w: client?.cols || size.cols, h: client?.rows || size.rows });
      if (!n) return { ok: false };
      setLayout(p.tab, L.swap(t, p.id, n));
      return { ok: true, with: n };
    }
    case "tsm.focusDir": {
      if (!client?.focus) throw new Error("no focus");
      const p = panes.get(client.focus);
      const t = layoutOf(p.tab);
      if (!t || !L.has(t, p.id)) return { ok: false };
      const n = L.neighbor(t, p.id, a.dir, { x: 0, y: 0, w: client.cols || size.cols, h: client.rows || size.rows });
      if (n) focus(client, n);
      return { ok: !!n, pane: n };
    }
    case "tsm.sound": {
      // Read or change sound settings; a.test = "done"|"request" plays it now.
      let s = soundCfg();
      const patch = {};
      for (const k of ["enabled", "done", "request", "volume", "focused"]) if (a[k] !== undefined) patch[k] = a[k];
      if (a.agent) patch.agents = { [a.agent]: a.agentMode };
      if (Object.keys(patch).length) { s = setSoundCfg(patch); log("sound settings", JSON.stringify(patch)); }
      if (a.test) { lastSound = 0; const was = s.enabled; if (!was) return { ...s, warning: "sounds are off" }; playSound(a.test, null); }
      const list = [];
      for (const d of ["/System/Library/Sounds", join(HOME, "Library/Sounds")]) { try { for (const f of require_readdir(d)) list.push(f.replace(/\.(aiff|mp3|wav|m4a)$/, "")); } catch { } }
      return { ...s, available: [...new Set(list)].sort() };
    }
    case "tsm.explain": {
      // herdr `agent explain`: how a pane's state is decided.
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      const agent = a.agent || p.scrapeAgent || detect.agentFromArgv(p.argv) || p.agent;
      const out = { pane: p.id, state: p.state, source: p.reported ? "reported by the agent (hook / OSC 7501)" : scrapeAgent(p) ? "screen detection" : "none (no manifest for this command)" };
      if (agent) Object.assign(out, detect.explain(agent, { screen: screenText(p), title: p.title || "", progress: p.progress || "" }));
      return out;
    }
    case "tsm.kill": { const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`); guardSelf(a, (q) => q.id === p.id, `pane ${p.id}`); removePane(p.id); return { ok: true }; }
    case "tsm.file": return await fileOp(a);
    case "tsm.fwd": return fwdOp(a);
    case "tsm.label": {
      // herdr-core style: key=value tags on a pane, kept across restart. value "" removes a key.
      const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`);
      const set = a.set || {};
      for (const [k, v] of Object.entries(set)) {
        if (!/^[A-Za-z0-9_.:-]{1,40}$/.test(k)) throw new Error(`bad label name ${k}`);
        if (v === "" || v == null) delete p.labels[k]; else p.labels[k] = String(v).slice(0, 200);
      }
      saveSoon(); broadcastSoon();
      return { pane: p.id, labels: p.labels };
    }
    case "tsm.rename": { const p = findPane(a.pane); if (!p) throw new Error(`no pane ${a.pane}`); p.name = a.name || ""; broadcast(); saveSoon(); return { ok: true }; }
    case "tsm.move": {
      const i = order.indexOf(a.pane); if (i < 0) throw new Error("no pane");
      const j = Math.max(0, Math.min(order.length - 1, i + a.delta));
      order.splice(i, 1); order.splice(j, 0, a.pane); broadcast(); saveSoon(); return { ok: true };
    }
    case "tsm.reload": config = loadConfig(); remote.reconfigure(); for (const c of clients) if (c.binary) c.json({ type: "config" }); return { ok: true };
    case "tsm.doctor": { const { checkConfig } = await import("./doctor.mjs"); const p = checkConfig(); return { problems: p.length, list: p }; }
    case "tsm.config.set": {
      // One setting (dotted path, e.g. "sidebar.git") written to the config
      // file; the rest of the file is kept. Then everything reloads.
      const path = String(a.key || "").split(".").filter(Boolean);
      if (!path.length || path.some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) throw new Error("bad key");
      let raw = {};
      if (existsSync(CONFIG_FILE)) { try { raw = JSON.parse(readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "")); } catch (e) { throw new Error(`config is not valid JSON, not touching it: ${e.message}`); } }
      let o = raw;
      for (const k of path.slice(0, -1)) { if (typeof o[k] !== "object" || o[k] === null || Array.isArray(o[k])) o[k] = {}; o = o[k]; }
      if (a.value === null || a.value === undefined) delete o[path[path.length - 1]]; else o[path[path.length - 1]] = a.value;
      mkdirSync(dirname(CONFIG_FILE), { recursive: true });
      const tmp = CONFIG_FILE + ".tmp";
      writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n");
      renameSync(tmp, CONFIG_FILE);
      config = loadConfig();
      remote.reconfigure(); // a relay set now connects at once (no restart)
      for (const c of clients) if (c.binary) c.json({ type: "config" });
      broadcast();
      return { ok: true, key: path.join("."), value: a.value ?? null };
    }
    case "tsm.shutdown": setTimeout(() => shutdown(), 50); return { ok: true };
    default: throw new Error(`unknown method ${method}`);
  }
}

// ---------- clients ----------
const clients = new Set();
// Bare terminal streams (herdr terminal session observe / terminal attach):
// pane id -> Set of connections that get its raw output as JSON lines
// {"type":"output","data":"<ansi>"} after a {"type":"snapshot"} line.
const observers = new Map();
function observeLine(c, o) { if (!c.sock.destroyed && c.sock.writableLength < 8 << 20) c.sock.write(JSON.stringify(o) + "\n"); else if (c.sock.writableLength >= 8 << 20) c.sock.destroy(); }

function snapshot(p) {
  // Mode bits the serializer does not carry.
  const m = p.term.modes;
  let extra = "";
  if (m.appCursorKeys) extra += "\x1b[?1h";
  if (m.appKeypad) extra += "\x1b=";
  const mouse = { x10: "\x1b[?9h", vt200: "\x1b[?1000h", drag: "\x1b[?1002h", any: "\x1b[?1003h" }[m.mouse];
  if (mouse) extra += mouse + "\x1b[?1006h";
  if (m.focusEvents) extra += "\x1b[?1004h";
  if (m.cursorHidden) extra += "\x1b[?25l";
  return p.term.serialize({ scrollback: liveRows() }) + extra;
}

function sendSnapshot(c) {
  sendView(c);
  const p = c.focus ? panes.get(c.focus) : null;
  c.json({ type: "snapshot", pane: p?.id || null, data: p ? snapshot(p) : "", kitty: p ? p.kitty[p.kitty.length - 1] : 0, cols: p?.term.cols || size.cols, rows: p?.term.rows || size.rows });
  // The pane's images as the client should know them now (it may have missed the update while detached).
  if (p) c.json(imagesMsg(p));
}
/** Screen of a non-focused pane in the client's split view. */
function sendPaneSnap(c, id) {
  const p = panes.get(id);
  if (!p) return;
  c.json({ type: "panesnap", pane: id, data: p.lazy ? "" : snapshot(p), cols: p.term.cols, rows: p.term.rows });
}

let lastFocused = null; // the pane last focused in any window (herdr's focused pane with no window attached)
function focus(c, id) {
  if (!panes.has(id)) return;
  c.focus = id;
  lastFocused = id;
  const p = panes.get(id);
  (c.lastInTab ||= new Map()).set(p.tab, id);
  // Parked: start it, unless herdr still holds the session. Then the client
  // shows what to do (move here / open in herdr) instead of a blank pane.
  if (p.lazy) startPane(p).then(() => { if (c.focus === id && c.binary) sendSnapshot(c); }, (e) => { if (c.binary) c.json({ type: "parkedBlocked", pane: id, text: e.message, herdr: e.herdr || null }); });
  if (p.state === "done" && c.visible) { p.state = "idle"; p.changed = Date.now(); }
  if (c.binary) sendSnapshot(c);
  broadcast();
}

let bcTimer = null;
function broadcastSoon() { if (!bcTimer) bcTimer = setTimeout(() => { bcTimer = null; broadcast(); }, 100); }
function broadcast() {
  for (const c of clients) if (c.scratch) sendScratch(c);
  const list = order.map((id) => paneInfo(panes.get(id)));
  const msg = JSON.stringify({ type: "panes", panes: list, workspaces: wsOrder.map((id) => wsInfo(workspaces.get(id))), tabs: tabOrder.map((id) => tabInfo(tabs.get(id))), update: { running: updateInfo.running, available: updateInfo.available, live: !PLAT.IS_WIN } });
  for (const c of clients) if (c.binary) c.json(msg, true);
}

function onClientFrame(c, type, body) {
  if (type === FRAME.I) {
    if (promote(c)) { fitPanes(); for (const o of clients) if (o.binary && o !== c && o.focus) sendSnapshot(o); }
    const p = c.focus && panes.get(c.focus);
    if (p?.pty) { p.pty.write(body.toString("utf8")); p.term.scrollBottom(); }
    return;
  }
  if (type !== FRAME.J) return;
  let m; try { m = JSON.parse(body.toString("utf8")); } catch { return; }
  if (m.method === "scratchInput") { const p = c.scratch && panes.get(c.scratch); try { p?.pty?.write(String(m.data ?? "")); } catch { } return; }
  if (m.method === "focus") return focus(c, m.pane);
  if (m.method === "cellsize") {
    // The real terminal's cell size in pixels (its CSI 16 t reply): panes asking CSI 16 t get it.
    const w = m.w | 0, h = m.h | 0;
    if (w > 2 && w < 200 && h > 2 && h < 400) cellSize = { w, h };
    return;
  }
  if (m.method === "resize") {
    const cols = Math.max(20, m.cols | 0), rows = Math.max(5, m.rows | 0);
    if (cols === c.cols && rows === c.rows && cols === size.cols && rows === size.rows) return;
    c.cols = cols; c.rows = rows;
    promote(c); size = { cols, rows }; // resizing a window makes it the foreground one
    // Re-send every visible screen at its new size (the reflowed text lives here).
    // No focus yet (during attach): just size; focus() sends the snapshot.
    if (c.binary && c.focus) { c.shown = new Set(); sendSnapshot(c); } else fitPanes();
    return;
  }
  if (m.method === "ratio") {
    // Drag of a split divider: { ws, path, ratio }
    const tabId = m.tab || (c.focus && panes.get(c.focus)?.tab);
    const t = layoutOf(tabId);
    if (!t) return;
    layouts.set(tabId, L.setRatio(t, String(m.path || ""), Number(m.ratio)));
    for (const o of clients) if (o.binary) { o.shown = new Set(); sendSnapshot(o); }
    saveSoon();
    return;
  }
  if (m.method === "visible") { c.visible = !!m.visible; if (c.visible && c.focus) focus(c, c.focus); return; }
  // Everything else: same API as the CLI, answered with the request id.
  api(m.method, m.params || {}, c).then((r) => c.json({ type: "reply", id: m.id, result: r }), (e) => c.json({ type: "reply", id: m.id, error: e.message }));
}

function handle(sock) {
  const c = { sock, binary: false, focus: null, visible: true, cols: 0, rows: 0, shown: new Set() };
  c.json = (o, raw) => { if (!sock.destroyed) sock.write(frame(FRAME.J, raw ? o : JSON.stringify(o))); };
  c.out = (t, b) => { if (!sock.destroyed && sock.writableLength < 8 << 20) sock.write(frame(t, b)); };
  let pending = Buffer.alloc(0);
  const onBinary = (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 5) {
      const len = pending.readUInt32BE(1);
      if (pending.length < 5 + len) break;
      const t = pending[0], body = pending.subarray(5, 5 + len);
      pending = pending.subarray(5 + len);
      onClientFrame(c, t, body);
    }
  };
  // herdr clients need error.code (their response type requires it).
  const reply = (id, result, error, code) => { if (!sock.destroyed) sock.write(JSON.stringify(error ? { id, error: { code: code || "error", message: error } } : { id, result }) + "\n"); };
  const reader = lineReader(async (m) => {
    if (c.binary || c.agent) return;
    if (m.method === "events.subscribe" || m.method === "tsm.subscribe") {
      // herdr-style subscription: this connection becomes an event stream.
      try { c.subs = parseSubs(m.params); } catch (e) { return reply(m.id, null, e.message); }
      c.events = true; subscribers.add(c);
      sock.write(JSON.stringify({ id: m.id, result: { type: "subscription_started" } }) + "\n");
      // Current state first, so a client never misses what happened before it
      // subscribed (herdr: "already-matching states are delivered").
      if (m.params?.snapshot !== false) for (const id of order) { const p = panes.get(id); emitTo(c, "pane.agent_status_changed", statusData(p), p); }
      return;
    }
    if (m.method === "tsm.agent.attach" || m.method === "tsm.agent.stream") {
      // This connection becomes an agent channel (ta) or an agent event stream (relay, app).
      c.agent = true;
      const rest = reader.stop();
      const ok = (m.method === "tsm.agent.attach" ? agents.attach : agents.stream)(sock, m.params, (err, result) => reply(m.id, result, err));
      if (!ok) { sock.end(); return; }
      if (rest) sock.emit("data", Buffer.from(rest)); // lines sent right after the attach
      return;
    }
    if (m.method === "tsm.observe" || m.method === "terminal.session.observe") {
      // Read-only (or with input: true, read-write) stream of one pane's terminal.
      const p = findPane(m.params?.pane ?? m.params?.pane_id ?? m.params?.terminal_id);
      if (!p) return reply(m.id, null, `no pane ${m.params?.pane ?? ""}`);
      c.observe = p.id; c.input = !!m.params?.input;
      if (!observers.has(p.id)) observers.set(p.id, new Set());
      observers.get(p.id).add(c);
      reply(m.id, { type: "observe_started", pane: p.id, cols: p.term.cols, rows: p.term.rows });
      observeLine(c, { type: "snapshot", cols: p.term.cols, rows: p.term.rows, data: snapshot(p) });
      return;
    }
    // On an observe connection with input: {"type":"input","data":"…"} lines type into the pane.
    if (c.observe && c.input && m.type === "input") { const p = panes.get(c.observe); try { p?.pty?.write(String(m.data ?? "")); } catch { } return; }
    if (m.method === "tsm.attach") {
      c.binary = true; clients.add(c);
      foreground = c; // the window just attached is where you are (herdr: attach promotes)
      c.remote = !!m.params?.remote; // attached through tsm --machine (SSH)
      // One client per terminal: a client attaching on the same tty as an
      // older one (a leftover from before a reattach, a second `tsm` typed in
      // the same tab) replaces it; the old one is told to exit, so it cannot
      // keep reading the keyboard.
      c.tty = m.params?.tty || null; c.pid = m.params?.pid || null;
      // A stopped (SIGTTIN/SIGTSTP) or wedged client cannot read the message:
      // after a moment it gets SIGTERM, then SIGKILL (only that pid, only
      // when it is still a tsm client on this terminal).
      if (c.tty) for (const o of clients) if (o !== c && o.binary && o.tty === c.tty && o.pid !== c.pid) {
        log("client on", c.tty, "replaced: pid", o.pid, "->", c.pid);
        try { o.json({ type: "replaced", by: c.pid }); } catch { }
        const stillThere = () => { try { process.kill(o.pid, 0); return true; } catch { return false; } };
        setTimeout(() => { try { o.sock.destroy(); } catch { } if (o.pid && stillThere()) { try { process.kill(o.pid, "SIGCONT"); process.kill(o.pid, "SIGTERM"); } catch { } } }, 500);
        setTimeout(() => { if (o.pid && stillThere()) { log("client pid", o.pid, "did not exit: SIGKILL"); try { process.kill(o.pid, "SIGKILL"); } catch { } } }, 2500);
      }
      if (m.params?.cols) onClientFrame(c, FRAME.J, Buffer.from(JSON.stringify({ method: "resize", cols: m.params.cols, rows: m.params.rows })));
      c.focus = findPane(m.params?.pane)?.id || order.find((id) => ["blocked", "done"].includes(panes.get(id).state)) || order[0] || null;
      // version + code: a window running older client code reloads itself into this one (client reattach).
      sock.write(JSON.stringify({ id: m.id, result: { ok: true, version: TSM_VERSION, code: CODE_DIR, node: process.execPath } }) + "\n");
      if (c.focus) focus(c, c.focus); else { broadcast(); sendSnapshot(c); }
      // Imported panes are repainted once, right after the first client attaches (herdr).
      if (!importedNudged) { importedNudged = true; setTimeout(nudgeImportedPanes, 300).unref?.(); }
      return;
    }
    try {
      if (m.method?.startsWith("tsm.")) { reply(m.id, await api(m.method, m.params)); return; }
      // herdr API: the hook calls tsm always took, then the herdr 0.9.5 surface.
      let r;
      try { r = await herdr(m.method, m.params); } catch (e) { if (!/^unsupported method/.test(e.message)) throw e; }
      if (r === undefined) r = await herdrApi(m.method, m.params, c);
      if (r === undefined) throw new HerdrError("unsupported_method", `tsm does not implement herdr method ${m.method}`);
      reply(m.id, r);
    } catch (e) { reply(m.id, null, e.message, e.code || (m.method?.startsWith("tsm.") ? undefined : /not found|no pane|no workspace|no tab/.test(e.message) ? "not_found" : "internal_error")); }
  });
  sock.on("data", (d) => {
    if (c.agent) return; // agents.mjs reads this socket now
    if (c.binary) return onBinary(d);
    const s = d.toString("utf8");
    const nl = s.indexOf("\n");
    // Bytes after the attach line belong to the binary stream.
    if (nl >= 0 && /^\{[^\n]*"method":"tsm\.attach"/.test(s.slice(0, nl))) {
      reader(s.slice(0, nl + 1));
      const rest = d.subarray(Buffer.byteLength(s.slice(0, nl + 1)));
      if (rest.length) onBinary(rest);
      return;
    }
    reader(s);
  });
  sock.on("error", () => { });
  sock.on("close", () => { clients.delete(c); subscribers.delete(c); if (c.observe) observers.get(c.observe)?.delete(c); if (foreground === c) { foreground = null; if (c.binary) fitPanes(); } });
}

// ---------- persistence ----------
let saveTimer = null;
function saveSoon() { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; save(); }, 300); }
// Layout safety (herdr session-backups/ + session-snapshots/):
// - a state.json that cannot be read is copied to state-backups/ before
//   anything overwrites it (newest 3 kept), and saving stays off until a
//   copy exists;
// - every save may first copy the previous layout to state-snapshots/,
//   at most every 15 min, unchanged ones skipped, newest 48 kept.
const BACKUP_DIR = join(TSM_DIR, "state-backups"), SNAP_DIR = join(TSM_DIR, "state-snapshots");
let saveBlocked = false; // a bad state.json that could not be preserved
function keepNewest(dir, n) {
  try { const fs = require_readdir(dir).filter((f) => f.endsWith(".json")).sort(); for (const f of fs.slice(0, Math.max(0, fs.length - n))) unlinkSync(join(dir, f)); } catch { }
}
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
function preserveBadState(why) {
  try {
    mkdirSync(BACKUP_DIR, { recursive: true });
    const to = join(BACKUP_DIR, `state-${stamp()}.json`);
    writeFileSync(to, readFileSync(STATE_FILE));
    keepNewest(BACKUP_DIR, 3);
    log("state.json unreadable (" + why + "); original kept at", to);
    saveBlocked = false;
  } catch (e) { saveBlocked = true; log("state.json unreadable and could not be preserved; saving is off until it can be:", e.message); }
}
function snapshotPrevious() {
  if (config.stateSnapshots === false) return;
  try {
    if (!existsSync(STATE_FILE)) return;
    mkdirSync(SNAP_DIR, { recursive: true });
    const fs = require_readdir(SNAP_DIR).filter((f) => f.endsWith(".json")).sort();
    const last = fs.at(-1);
    if (last && Date.now() - statSync(join(SNAP_DIR, last)).mtimeMs < 15 * 60e3) return;
    const cur = readFileSync(STATE_FILE);
    if (last && readFileSync(join(SNAP_DIR, last)).equals(cur)) return;
    writeFileSync(join(SNAP_DIR, `state-${stamp()}.json`), cur);
    keepNewest(SNAP_DIR, 48);
  } catch (e) { log("state snapshot failed", e.message); }
}
let saveFrozen = false; // set while restarting: the dying panes must not rewrite the saved state
function save() {
  if (saveFrozen) return;
  if (saveBlocked) { preserveBadState("retry"); if (saveBlocked) return; }
  snapshotPrevious();
  const data = { version: 3, nextId, nextWs, tabs: tabOrder.map((id) => tabs.get(id)), layouts: Object.fromEntries(layouts), workspaces: wsOrder.map((id) => workspaces.get(id)), panes: order.map((id) => panes.get(id)).map((p) => ({
    id: p.id, ws: p.ws, name: p.name, cwd: p.cwd, profile: p.profile, argv: p.argv, env: p.env, labels: p.labels && Object.keys(p.labels).length ? p.labels : undefined,
    tab: p.tab, resumeArgv: p.resumeArgv, sessionPath: p.sessionPath, created: p.created, released: !!p.released, lazy: !!p.lazy, agent: p.agent,
  })) };
  // Temp file, fsync, rename: a power cut leaves the previous state, never half of one.
  const tmp = STATE_FILE + ".tmp";
  const fd = openSync(tmp, "w");
  try { writeFileSync(fd, JSON.stringify(data, null, 1)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, STATE_FILE);
}

function restore() {
  if ((!config.restore && !ADOPT) || !existsSync(STATE_FILE)) return;
  let s; try { s = JSON.parse(readFileSync(STATE_FILE, "utf8")); if (!s || typeof s !== "object" || !Array.isArray(s.workspaces || [])) throw new Error("not a tsm state"); } catch (e) { preserveBadState(e.message); return; }
  nextId = s.nextId || 1;
  nextWs = s.nextWs || 1;
  for (const w of s.workspaces || []) createWs(w);
  for (const t of s.tabs || []) if (workspaces.has(t.ws)) createTab(t);
  if (ADOPT) for (const q of s.panes || []) adoptState.set(q.id, q);
  const adopted = ADOPT ? adoptFrom(ADOPT) : new Set();
  for (const q of s.panes || []) {
    if (q.released || adopted.has(q.id)) continue;
    // Agents come back through their resume command; profile panes restart;
    // ad-hoc commands (tsm new -- cmd) are not re-run.
    if (q.lazy) { try { createPane({ ...q, lazy: true }); } catch (e) { log("restore failed", q.id, e.message); } continue; }
    const argv = q.resumeArgv?.length ? q.resumeArgv : q.profile ? null : undefined;
    if (argv === undefined) continue;
    try { createPane({ ...q, argv: argv || undefined, restoring: true }); } catch (e) { log("restore failed", q.id, e.message); }
  }
  // Splits come back with whatever panes did (ad-hoc ones drop out).
  for (const [key, t] of Object.entries(s.layouts || {})) {
    const tabId = tabs.has(key) ? key : workspaces.has(key) ? tabsOf(key)[0] : null; // v2: keyed by space
    if (!tabId) continue;
    const tree = L.prune(L.sanitize(t), (id) => panes.has(id) && panes.get(id).tab === tabId);
    if (tree && !L.isLeaf(tree)) layouts.set(tabId, tree);
  }
}

// ---------- memory: idle scrollback ----------
// A pane's scrollback (config.scrollback lines, default 5000) costs ~13 MB
// when full. A pane nobody has looked at and that printed nothing for
// config.trimIdleAfterMin (15) minutes keeps its last config.idleScrollback
// (500) lines (measured: ~1.4 MB for a full 5000-line pane, ~0.5 MB at 1000). Visible panes are never trimmed. config.trimIdleAfterMin = 0
// turns it off.
function trimIdleScrollback() {
  const mins = Number(config.trimIdleAfterMin ?? 15);
  if (!(mins > 0)) return;
  const keep = Math.max(100, Number(config.idleScrollback ?? 500));
  const now = Date.now();
  let n = 0;
  for (const p of panes.values()) {
    if (!p.term || p.lazy || p.trimmed) continue;
    if (now - (p.activity || 0) < mins * 60e3) continue;
    if ([...clients].some((c) => c.focus === p.id || c.shown?.has(p.id))) continue;
    if ((p.hist?.length || 0) + p.term.length <= keep + p.term.rows) continue;
    if (p.hist) p.hist.keepLast(Math.max(0, keep - liveRows()));
    // Shrinking the limit drops the oldest lines; putting it back lets new
    // output grow again. (xterm frees the old rows on the shrink.)
    // xterm applies the limit asynchronously: raise it again a moment later,
    // or the trim is undone.
    if (keep < liveRows()) {
      p.term.setScrollback(keep);
      setTimeout(() => { try { p.term.setScrollback(liveRows()); } catch { } }, 200);
    }
    p.trimmed = true; n++;
  }
  if (n) log("trimmed idle scrollback of", n, "pane(s) to", keep, "lines");
}

// ---------- lifecycle ----------
let server;
// ---------- screen history across restarts (herdr experimental pane_history) ----------
// On shutdown each pane's scrollback is kept as plain text (~/.tsm/history/<id>.txt,
// last config.historyLines lines). On restore it is shown above the new
// process's output with a divider, so a shell or a log you were reading is
// still there. config.history = false turns it off.
const HIST_DIR = join(TSM_DIR, "history");
function saveHistory() {
  if (config.history === false) return;
  try { mkdirSync(HIST_DIR, { recursive: true }); } catch { }
  const keep = new Set();
  for (const p of panes.values()) {
    if (p.lazy || !p.term) continue;
    const text = screenText(p, { all: true }).split("\n").slice(-(config.historyLines || 2000)).join("\n").replace(/\s+$/, "");
    if (!text) continue;
    try { writeFileSync(join(HIST_DIR, `${p.id}.txt`), text); keep.add(`${p.id}.txt`); } catch { }
  }
  // Drop files of panes that are gone.
  try { for (const f of require_readdir(HIST_DIR)) if (!keep.has(f)) unlinkSync(join(HIST_DIR, f)); } catch { }
}
function loadHistory(p) {
  if (config.history === false) return;
  const f = join(HIST_DIR, `${p.id}.txt`);
  if (!existsSync(f)) return;
  try {
    const text = readFileSync(f, "utf8");
    const when = new Date(statSync(f).mtimeMs).toLocaleString();
    // Into the emulator only (the process never sees it). Full-screen agents
    // redraw over the visible part; the history stays in scrollback above.
    p.term.write(text.replace(/\n/g, "\r\n") + `\r\n\x1b[2m──── restored from before restart (${when}) ────\x1b[0m\r\n`);
    p.redrawOnShow = true; // the program draws over this text: repaint it once when shown
    unlinkSync(f);
  } catch (e) { log("history restore failed", p.id, e.message); }
}

// ---------- live handoff (herdr update --handoff) ----------
// tsm restart: this server starts a new one (new code), hands it every pane's
// pty master fd plus its screen and state, and exits without killing anything.
// Agents keep running mid-turn; clients reattach to the new server.
// fds travel over a Unix socket with SCM_RIGHTS (Python helper: Node has no
// fd passing); the new server inherits them as extra stdio.
async function handoff(opts = {}) {
  // The new server opens its own relay connection; this one comes back if the handoff fails.
  remote.stop();
  try { return await handoffInner(opts); } catch (e) { remote.start(true); throw e; }
}
async function handoffInner(opts = {}) {
  if (PLAT.IS_WIN) return restartResume(opts);
  const live = order.map((id) => panes.get(id)).filter((p) => p?.pty && !p.lazy && (p.pty._fd ?? p.pty.fd) != null);
  const dir = join(TSM_DIR, "handoff");
  mkdirSync(dir, { recursive: true });
  const meta = {
    version: 1, from: process.pid, at: Date.now(),
    size: { cols: size.cols, rows: size.rows },
    panes: live.map((p, i) => ({ id: p.id, fdIndex: i, pid: p.pty.pid, screen: snapshot(p), hist: p.hist ? histRows(p.hist) : null, images: p.images || [], placements: livePlacements(p), cols: p.pty.cols || p.term.cols, rows: p.pty.rows || p.term.rows,
      state: p.state, msg: p.msg, agent: p.agent, reported: !!p.reported, title: p.title, token: p.token, kitty: p.kitty,
      sessionPath: p.sessionPath, sessionId: p.sessionId, isShell: !!p.isShell, activity: p.activity, changed: p.changed, cwd: p.cwd, meta: p.meta || null, activityMsg: p.activityMsg || "", inbox: p.inbox || [] })),
  };
  save();
  // Who is doing this handoff (PLAT.handoffPending): written before meta.json, so that never stands alone.
  writeFileSync(join(dir, "owner"), String(process.pid));
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  // Stop reading: from here the new server owns the output.
  for (const p of live) { try { p.pty._socket?.pause(); p.pty._socket?.removeAllListeners("data"); p.pty._rs?.pause(); p.pty._rs?.removeAllListeners("data"); } catch { } }
  // Free the socket path for the new server; clients reconnect to it.
  await new Promise((r) => { try { server.close(() => r()); } catch { r(); } setTimeout(r, 300); });
  if (!PLAT.isPipe(SOCK)) { try { unlinkSync(SOCK); } catch { } }
  const fds = live.map((p) => p.pty._fd ?? p.pty.fd);
  const { fork } = await import("node:child_process");
  const out = openSync(LOG_FILE, "a");
  // The new server runs the code `tsm` points at now: after an update (or a
  // switch from a checkout to a release install) that is the new install,
  // not the folder this server was started from. a.serverPath: the caller's.
  // Tests: hold the socket-free gap open so a racing `tsm` hits it every time.
  if (process.env.TSM_TEST_HANDOFF_GAP_MS) await new Promise((r) => setTimeout(r, Number(process.env.TSM_TEST_HANDOFF_GAP_MS)));
  const next = handoffTarget(opts.serverPath);
  log("handoff: new server from", next);
  const child = spawnChild(nodeForChildren(), [...PLAT.SERVER_NODE_FLAGS, next, "--adopt", join(dir, "meta.json")], {
    detached: true, cwd: HOME, env: { ...process.env, TSM_HANDOFF_FDS: String(fds.length) },
    stdio: ["ignore", out, out, ...fds],
  });
  child.unref();
  if (child.pid) writeFileSync(join(dir, "owner"), `${process.pid} ${child.pid}`);
  log("handoff: started", child.pid, "with", fds.length, "panes");
  void fork;
  // Our clients: tell them to reconnect, then go.
  for (const c of clients) if (c.binary) c.json({ type: "reconnect" });
  setTimeout(() => process.exit(0), 300);
  return { ok: true, pid: child.pid, panes: fds.length };
}
/**
 * Windows update: download + verify the release, save, stop the panes and
 * exit; src/win-update.mjs (a copy, started through WMI) installs it once this
 * process has let go of conpty.node, then starts the server again. Agents
 * resume on their sessions. `a.tgz`: install this local tarball instead of
 * downloading.
 */
async function updateWindows(a = {}) {
  let tgz = a.tgz, to = a.to || "", prefixes, setup = "";
  // Installed with the Windows installer (winget): update with the new installer.
  if (!tgz && UPDATE.installKind(CODE_DIR) === "winget") {
    const d = await UPDATE.downloadSetup(RUNNING.version, { force: !!a.force, keepDir: TSM_DIR, log: (m) => log("update:", m) });
    if (!d) return { upToDate: true, version: RUNNING.version };
    setup = d.setup; to = d.to;
    prefixes = [UPDATE.prefixOf(CODE_DIR)]; // %LOCALAPPDATA%\Programs\tsm
  } else if (!tgz) {
    const r = await UPDATE.selfUpdate(RUNNING.version, { force: !!a.force, deferInstall: true, keepDir: TSM_DIR, log: (m) => log("update:", m) });
    if (!r) return { upToDate: true, version: RUNNING.version };
    tgz = r.deferred.tgz; to = r.to; prefixes = r.deferred.prefixes;
  } else {
    if (!existsSync(tgz)) throw new Error(`no such file: ${tgz}`);
    to = UPDATE.tarballVersion(tgz); // from its package.json, and a wrong file is refused while the server still runs
    const local = join(TSM_DIR, `update-${Date.now()}.tgz`);
    copyFileSync(tgz, local); tgz = local;
  }
  prefixes ||= UPDATE.installs();
  if (!prefixes.length) throw new Error("this tsm is not an npm install; nothing to update");
  const n = panes.size;
  save(); try { saveHistory(); } catch { }
  // The helper runs from a copy: the original is part of the install npm replaces.
  const selfCopy = join(TSM_DIR, `win-update-${process.pid}.mjs`);
  copyFileSync(join(CODE_DIR, "src", "win-update.mjs"), selfCopy);
  const params = join(TSM_DIR, `win-update-${process.pid}.json`);
  const launcher = join(UPDATE.pkgDirOf(prefixes[0]), "src", "win-launch.mjs");
  writeFileSync(params, JSON.stringify({
    waitPid: process.pid, tgz, to, setup, prefix: prefixes[0], node: nodeForChildren(), nodeFlags: PLAT.SERVER_NODE_FLAGS,
    logFile: LOG_FILE, launcher, env: { ...process.env, TSM_WAIT_PID: String(process.pid) }, envFile: join(TSM_DIR, `launch-upd-${process.pid}.json`), cwd: HOME, selfCopy,
  }));
  // Same start path as the server itself: hidden, outside our job object, de-elevated.
  let helperPid = 0;
  try { helperPid = PLAT.startHiddenWin([nodeForChildren(), selfCopy, params], { cwd: HOME, spawnSync: spawnSyncChild }); }
  catch (e) { throw new Error(`could not start the update helper: ${e.message}`); }
  const r = { stdout: String(helperPid || "(task)") };
  log("update: helper pid", String(r.stdout).trim(), "installs", setup || tgz, "into", prefixes[0], "after this server exits");
  await new Promise((res) => { try { server.close(() => res()); } catch { res(); } setTimeout(res, 300); });
  saveFrozen = true;
  for (const p of panes.values()) { p.killing = true; try { p.pty?.kill(); } catch { } }
  for (const c of clients) if (c.binary) c.json({ type: "reconnect" });
  setTimeout(() => process.exit(0), 300);
  return { ok: true, from: RUNNING.version, to, panes: n, resumed: true, deferred: true, startedAt: RUNNING.at };
}
/**
 * Windows: a ConPTY cannot be handed to another process, so a restart there is
 * save → stop the panes → start the new server, which resumes every agent on
 * its session (what `tsm restart --hard` does on macOS / Linux). Clients are
 * told to reconnect, as with the live handoff.
 */
async function restartResume(opts = {}) {
  const n = panes.size;
  save();
  try { saveHistory(); } catch { }
  await new Promise((r) => { try { server.close(() => r()); } catch { r(); } setTimeout(r, 300); });
  // Stop the panes without their exit handlers rewriting the saved state.
  saveFrozen = true;
  for (const p of panes.values()) { p.killing = true; try { p.pty?.kill(); } catch { } }
  const next = handoffTarget(opts.serverPath);
  log("restart (resume): new server from", next);
  // The new server must not be our child (it would share our job object), and
  // must not start before the pipe is free: it waits for this pid to exit.
  const launcher = join(dirname(next), "win-launch.mjs");
  const env = { ...process.env, TSM_WAIT_PID: String(process.pid) };
  let pid = 0;
  try { pid = PLAT.startDetachedWin({ node: nodeForChildren(), launcher, env, cwd: HOME, envFile: join(TSM_DIR, `launch-${process.pid}.json`), spawnSync: spawnSyncChild, writeFileSync }); }
  catch (e) { log("restart (resume) failed:", e.message); saveFrozen = false; throw e; }
  for (const c of clients) if (c.binary) c.json({ type: "reconnect" });
  setTimeout(() => process.exit(0), 300);
  return { ok: true, pid, panes: n, resumed: true };
}
/** In the new server: take the handed-over panes back (fds 3, 4, … in meta order). */
/**
 * Put inherited fds in non-blocking mode. Node has no fcntl, so a short perl
 * (in every macOS and Linux base system) sets it on the shared open file
 * description it inherits. Returns the fds that could not be set.
 */
function setNonBlocking(fds) {
  if (PLAT.IS_WIN || !fds.length) return [];
  const script = 'use Fcntl; my @bad; for my $i (0..$#ARGV) { my $n = 3 + $i; if (open(my $h, "+<&=", $n)) { my $f = fcntl($h, F_GETFL, 0); push @bad, $ARGV[$i] unless defined $f && fcntl($h, F_SETFL, $f | O_NONBLOCK) } else { push @bad, $ARGV[$i] } } print join(" ", @bad)';
  try {
    const r = spawnSyncChild("perl", ["-e", script, ...fds.map(String)], { stdio: ["ignore", "pipe", "pipe", ...fds], encoding: "utf8", timeout: 5000 });
    if (r.status !== 0) return fds;
    return r.stdout.trim() ? r.stdout.trim().split(/\s+/).map(Number) : [];
  } catch { return fds; }
}
function adoptFrom(metaFile) {
  let meta; try { meta = JSON.parse(readFileSync(metaFile, "utf8")); } catch (e) { log("handoff: no meta", e.message); return new Set(); }
  const got = new Set();
  if (meta.size) { size.cols = meta.size.cols; size.rows = meta.size.rows; }
  // Inherited pty masters may be blocking: one full input buffer froze the whole server (2026-12-25).
  const nb = setNonBlocking(meta.panes.map((q) => 3 + q.fdIndex));
  if (nb.length) log("handoff: O_NONBLOCK could not be set on fds", nb.join(" "));
  for (const q of meta.panes) {
    const fd = 3 + q.fdIndex;
    try {
      try { process.kill(q.pid, 0); } catch { log("handoff: pane gone", q.id); continue; }
      const ap = new AdoptedPty(fd, q.pid, q.cols, q.rows);
      const st = adoptState.get(q.id);
      if (!st) { log("handoff: no state for", q.id); continue; }
      const p = createPane({ ...st, adopted: ap, screen: q.screen, token: q.token, cols: q.cols, rows: q.rows });
      p.ptySizeUnknown = true; // see fitPanes: resize the pty to its slot when next shown, even if the sizes look equal
      p.redrawOnShow = true; // and repaint it once then (its screen may be stale)
      if (q.hist && p.hist) for (const [sgr, w] of q.hist) p.hist.push(sgr, !!w);
      Object.assign(p, { state: q.state, msg: q.msg, agent: q.agent, reported: q.reported, title: q.title, kitty: q.kitty || [0], sessionPath: q.sessionPath, sessionId: q.sessionId, isShell: q.isShell, activity: q.activity, changed: q.changed, cwd: q.cwd, meta: q.meta, activityMsg: q.activityMsg });
      if (Array.isArray(q.inbox)) p.inbox = q.inbox;
      // Images uploaded before the handoff: pi never sends an image twice.
      if (Array.isArray(q.images)) p.images = q.images;
      // Pins do not survive the process: pin again at each placement's row on the restored screen.
      // (after the restored screen is parsed; ones above the screen are gone with the old buffer).
      if (Array.isArray(q.placements)) {
        // abs = saved by 0.5.40 and older (row is from when it was placed, not now): dropped,
        // the program places them again on its redraw after the handoff.
        const keep = q.placements.filter((x) => x.abs == null && x.row != null && x.row >= 0 && x.row < p.term.rows);
        p.term.write("", () => { p.placements = keep.map((x) => ({ ...x, pin: p.term.pin?.(x.row) || null })); checkPins(p); });
      }
      got.add(q.id);
    } catch (e) { log("handoff: adopt failed", q.id, e.message); }
  }
  try { unlinkSync(metaFile); } catch { }
  log("handoff: adopted", got.size, "of", meta.panes.length, "panes from pid", meta.from);
  // A brew upgrade kept the old keg until now (the old server ran from it). Old kegs no
  // process uses any more go now; one an attached window still runs from goes on a later restart.
  if (UPDATE.installKind(CODE_DIR) === "brew" && !process.env.TSM_DIR) setTimeout(() => UPDATE.cleanupBrew((m) => log(m), CODE_DIR), 15_000).unref();
  adoptState.clear(); // every pane's saved fields were kept for the server's lifetime
  return got;
}
const adoptState = new Map(); // id -> saved pane fields, filled by restore() before adopting

function shutdown() {
  // Nothing here may throw: an exception would be swallowed by the
  // uncaughtException logger and leave the server running.
  try { save(); } catch (e) { log("save on shutdown failed", e.message); }
  try { saveHistory(); } catch (e) { log("history save failed", e.message); }
  for (const p of panes.values()) { try { p.pty?.kill(); } catch { } }
  try { server?.close(); } catch { }
  if (!PLAT.isPipe(SOCK)) { try { unlinkSync(SOCK); } catch { } }
  process.exit(0);
}

export async function start() {
  // Terminal engine (src/vt.mjs): config.engine or TSM_ENGINE, default xterm.
  // An add-on engine that is missing or broken falls back to xterm (never blocks the start).
  await loadEngine(process.env.TSM_ENGINE || config.engine || "xterm");
  { const e = engineStatus(); if (e.error) log(`engine "${e.wanted}" not used: ${e.error}; running on ${e.running}`); }
  // Windows restart: wait for the old server (TSM_WAIT_PID) to let go of the pipe.
  const wait = Number(process.env.TSM_WAIT_PID || 0);
  if (wait) {
    delete process.env.TSM_WAIT_PID;
    for (let i = 0; i < 100; i++) { try { process.kill(wait, 0); } catch { break; } await new Promise((r) => setTimeout(r, 100)); }
  }
  // A plain start during a live handoff (not the handoff server itself): wait
  // for the handoff server to take the socket, then leave it the job.
  if (!ADOPT) {
    for (let i = 0; i < 150 && PLAT.handoffPending(TSM_DIR, { existsSync, statSync }); i++) {
      if ((await PLAT.probeServer(SOCK, { net })).state === "up") break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  // Windows named pipes are not files: always probe; only a Unix socket file is unlinked.
  if (PLAT.isPipe(SOCK) || existsSync(SOCK)) {
    const pr = await PLAT.probeServer(SOCK, { net });
    if (pr.state === "up") { process.stderr.write("tsm server already running\n"); process.exit(1); }
    // Running but closed to us (elevated / other user): don't take the name
    // (it would fail with EADDRINUSE) and don't delete its socket.
    if (pr.state === "denied") { log("not starting:", PLAT.deniedMessage(SOCK, pr.code)); process.stderr.write(`tsm: ${PLAT.deniedMessage(SOCK, pr.code)}\n`); process.exit(1); }
    if (!PLAT.isPipe(SOCK)) { try { unlinkSync(SOCK); } catch { } }
  }
  listen();
}

function listen() {
  server = net.createServer(handle);
  // Two servers started together (a named pipe on Windows is not an atomic
  // lock): the other one won the name. Exit quietly instead of an uncaught
  // EADDRINUSE; the launcher finds the winner's server.
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") { log("another server already listens on", SOCK, "- exiting"); setTimeout(() => process.exit(0), 50); return; }
    log("server error", e.stack || e.message);
  });
  server.listen(SOCK, () => {
    log("listening", SOCK, "pid", process.pid, "engine", engineName());
    // Integrations installed from an older release (the agent skill, hooks): bring them up to this one.
    // Only the default instance: a TSM_DIR throwaway (tests) must not rewrite the user's ~/.agents, ~/.pi.
    if (!process.env.TSM_DIR && !process.env.TSM_NO_INTEGRATION_REFRESH) import("./integrations.mjs").then((m) => { for (const l of m.refreshInstalled()) log("integration updated:", l); }).catch(() => { });
    // For the CLI to find a server that accepts connections but no longer answers (hung).
    try { writeFileSync(join(TSM_DIR, "server.pid"), `${process.pid}\n`); } catch { }
    restore();
    remote.start(); // phones through the relay (config "relay"), when paired
    loadPlugins(join(HOME, ".config", "tsm", "plugins"), pluginCtx(), log).then((pl) => { if (pl.fire) { pluginFire = pl.fire; pluginFire("server.started", { panes: order.length }); } }).catch((e) => log("plugins:", e.message));
    index.refresh().catch(() => { });
    setInterval(() => index.refresh().then(broadcastSoon, () => { }), 30000).unref();
    setInterval(pollCwds, 2000).unref();
    setInterval(pollGit, 5000).unref();
    setInterval(trimIdleScrollback, Number(process.env.TSM_TRIM_EVERY_MS) || 5 * 60e3).unref();
    // Release check: shortly after start, then hourly (cached 1 h per host, like ta).
    setTimeout(() => checkUpdate(), 3000).unref();
    setInterval(() => checkUpdate(), Number(process.env.TSM_UPDATE_EVERY_MS) || UPDATE.TTL_MS).unref();
  });
  // SIGHUP does not exist on Windows (Node emits SIGINT / SIGBREAK there).
  for (const s of PLAT.IS_WIN ? ["SIGTERM", "SIGINT", "SIGBREAK"] : ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, shutdown);
  process.on("uncaughtException", (e) => log("uncaught", e.stack || e.message));
}

if (process.argv[1] && import.meta.url.endsWith(basename(process.argv[1]))) start();
