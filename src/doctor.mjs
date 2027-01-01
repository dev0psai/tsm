// tsm doctor: check ~/.config/tsm/config.json against the settings tsm knows
// (unknown keys, misspellings, wrong types, broken profiles / key names /
// sounds) and the tools tsm calls (afplay, git, lsof, osascript, open, $EDITOR).
// Also used by `tsm reload` to warn about the same config problems.
import { IS_WIN, pathDirs, exeNames } from "./platform.mjs";
import { existsSync, readFileSync, accessSync, constants } from "node:fs";
import { join, delimiter } from "node:path";
import { DEFAULT_CONFIG, CONFIG_FILE, keySeq } from "./common.mjs";

// Settings that are read but not in DEFAULT_CONFIG (off/on switches and tunables).
// Value: the type, or a list of allowed types, or a validator.
const TYPES = {
  prefix: ["string", "array"], bindings: "object", keys: "object", sidebar: "object", mouse: "boolean",
  defaultProfile: "string", autoStart: "boolean", prefixAsciiInput: "boolean", tabBar: "boolean", borderLabels: ["boolean", "string"], worktrees: "object", profiles: "object", hooks: "object", notify: ["boolean", "object"],
  mouseScrollLines: "number", engine: "string", liveScrollback: "number", colorDepth: "string", wheelArrows: "boolean", showPrefix: "boolean", sound: "object", answers: "object", restore: "boolean", scrollback: "number", fps: "number", streamFps: "number",
  colors: "string", theme: "object",
  // Not in the defaults:
  toasts: ["boolean", "object"], history: "boolean", historyLines: "number", windowTitle: "boolean", git: "boolean",
  shellAfterAgent: "boolean", scrollbar: "boolean", mouseSelect: "boolean", followCwd: "boolean", detect: "boolean",
  closeOnExit: "boolean", herdrSocket: "string",
  border: "string", gap: "number", mobileBelow: "number", relay: "string", hostName: "string", phoneProfile: "string", phoneProfiles: "array", images: "string", scratchProfile: "string",
};
const SUB = {
  sidebar: { width: "number", position: "string", agents: "string", git: "boolean", sort: "string" },
  sound: { enabled: "boolean", done: "string", request: "string", volume: "number", agents: "object", focused: "boolean" },
  notify: { done: "boolean", blocked: "boolean" },
  toasts: { max: "number", agent: "boolean" },
  hooks: { blocked: "string", done: "string", exit: "string", exited: "string", working: "string", idle: "string" },
};
const ACTIONS = new Set([
  "new", "next", "prev", "attention", "sessions", "rename", "kill", "detach", "help", "copy", "theme", "approve", "deny",
  "newProfile", "moveUp", "moveDown", "newWs", "renameWs", "nextWs", "prevWs", "sound", "splitH", "splitV", "focusLeft", "focusRight",
  "focusUp", "focusDown", "shrinkH", "growH", "shrinkV", "growV", "unsplit", "lastPane", "swapLeft", "swapRight", "editScrollback",
  "newTab", "nextTab", "prevTab", "renameTab", "find", "settings",
]);

const typeOf = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);
/** Edit distance, for "did you mean". */
function dist(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1));
  return d[a.length][b.length];
}
function suggest(k, known) {
  let best = null, bd = 99;
  for (const x of known) { const v = dist(k, x); if (v < bd) { bd = v; best = x; } }
  return best && bd <= Math.max(2, Math.floor(k.length / 3)) ? best : null;
}
function onPath(cmd) {
  // Windows has no execute bit: existing is enough, under any of the shim names.
  const ok = (f) => { try { accessSync(f, IS_WIN ? constants.F_OK : constants.X_OK); return true; } catch { return false; } };
  if (cmd.includes("/") || cmd.includes("\\")) return ok(cmd) ? cmd : null;
  for (const d of pathDirs()) for (const n of exeNames(cmd)) { const f = join(d, n); if (ok(f)) return f; }
  return null;
}

/** Problems in the user's config file: [{ level: "error"|"warn", path, msg }]. */
export function checkConfig(file = CONFIG_FILE) {
  const out = [];
  if (!existsSync(file)) return out;
  let raw;
  try { raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch (e) { return [{ level: "error", path: file, msg: `not valid JSON: ${e.message}` }]; }
  if (typeOf(raw) !== "object") return [{ level: "error", path: file, msg: "must be a JSON object" }];
  const known = Object.keys(TYPES);
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("//") || k.startsWith("_") || k === "$schema") continue; // comments
    if (!(k in TYPES)) { const s = suggest(k, known); out.push({ level: "warn", path: k, msg: `unknown setting${s ? ` (did you mean "${s}"?)` : ""}, ignored` }); continue; }
    const want = [].concat(TYPES[k]);
    if (!want.includes(typeOf(v))) { out.push({ level: "error", path: k, msg: `should be ${want.join(" or ")}, is ${typeOf(v)}` }); continue; }
    if (SUB[k] && typeOf(v) === "object") {
      for (const [sk, sv] of Object.entries(v)) {
        if (!(sk in SUB[k])) { const s = suggest(sk, Object.keys(SUB[k])); out.push({ level: "warn", path: `${k}.${sk}`, msg: `unknown setting${s ? ` (did you mean "${s}"?)` : ""}, ignored` }); continue; }
        if (typeOf(sv) !== SUB[k][sk]) out.push({ level: "error", path: `${k}.${sk}`, msg: `should be ${SUB[k][sk]}, is ${typeOf(sv)}` });
      }
    }
  }
  // Profiles: argv must be a non-empty list of strings; the program must exist.
  const profiles = { ...DEFAULT_CONFIG.profiles, ...(raw.profiles || {}) };
  for (const [n, p] of Object.entries(raw.profiles || {})) {
    if (typeOf(p) !== "object" || !Array.isArray(p.argv) || !p.argv.length || p.argv.some((a) => typeof a !== "string")) { out.push({ level: "error", path: `profiles.${n}`, msg: 'needs "argv": ["program", "args…"]' }); continue; }
    if (!onPath(p.argv[0])) out.push({ level: "warn", path: `profiles.${n}`, msg: `${p.argv[0]} not found on PATH` });
  }
  if (raw.defaultProfile && !profiles[raw.defaultProfile]) out.push({ level: "error", path: "defaultProfile", msg: `no profile "${raw.defaultProfile}" (have: ${Object.keys(profiles).join(", ")})` });
  // Key bindings: known actions; parseable key names.
  for (const [where, map] of [["bindings", raw.bindings], ["keys", raw.keys]]) {
    for (const [key, act] of Object.entries(map || {})) {
      if (typeof act !== "string") { out.push({ level: "error", path: `${where}.${key}`, msg: "action must be a string" }); continue; }
      if (!act || act.startsWith("select:")) continue;
      if (!ACTIONS.has(act)) { const s = suggest(act, ACTIONS); out.push({ level: "warn", path: `${where}.${key}`, msg: `unknown action "${act}"${s ? ` (did you mean "${s}"?)` : ""}` }); }
    }
  }
  for (const p of [].concat(raw.prefix || [])) { try { if (!keySeq(p)) throw new Error(); } catch { out.push({ level: "error", path: "prefix", msg: `can't read key "${p}"` }); } }
  // Sounds: a system sound name or a file.
  for (const k of ["done", "request"]) {
    const v = raw.sound?.[k];
    if (typeof v !== "string" || !v) continue;
    const found = v.includes("/") ? existsSync(v.replace(/^~(?=\/)/, process.env.HOME || "")) : ["/System/Library/Sounds", join(process.env.HOME || "", "Library/Sounds")].some((d) => [".aiff", ".mp3", ".wav", ".m4a", ""].some((e) => existsSync(join(d, v + e))));
    if (!found) out.push({ level: "warn", path: `sound.${k}`, msg: `no sound "${v}" (system sounds: Glass, Ping, Hero, Funk, …)` });
  }
  const BORDERS = ["line", "double", "heavy", "space", "none"];
  if (raw.border && !BORDERS.includes(raw.border)) out.push({ level: "error", path: "border", msg: `should be one of ${BORDERS.join(", ")}` });
  if (raw.gap != null && !(Number.isInteger(raw.gap) && raw.gap >= 0 && raw.gap <= 4)) out.push({ level: "error", path: "gap", msg: "should be a whole number from 0 to 4" });
  if (raw.images && !["inline", "open", "marker", "off"].includes(raw.images)) out.push({ level: "error", path: "images", msg: 'should be "marker", "inline", "open" or "off"' });
  if (raw.mobileBelow != null && !(Number.isInteger(raw.mobileBelow) && raw.mobileBelow >= 0)) out.push({ level: "error", path: "mobileBelow", msg: "should be a whole number of columns (0 = off)" });
  if (raw.sidebar?.position && !["left", "right"].includes(raw.sidebar.position)) out.push({ level: "error", path: "sidebar.position", msg: 'should be "left" or "right"' });
  if (raw.sidebar?.agents && !["all", "space"].includes(raw.sidebar.agents)) out.push({ level: "error", path: "sidebar.agents", msg: 'should be "all" or "space"' });
  if (raw.sidebar?.sort && !["state", "manual"].includes(raw.sidebar.sort)) out.push({ level: "error", path: "sidebar.sort", msg: 'should be "state" or "manual"' });
  if (raw.colors && !["ta", "own"].includes(raw.colors)) out.push({ level: "error", path: "colors", msg: 'should be "ta" or "own"' });
  return out;
}

/** Tools tsm calls, with what breaks without them. */
export function checkTools() {
  const mac = process.platform === "darwin";
  // Mac-only helpers are only checked on a Mac; elsewhere copying works through
  // the terminal (OSC 52), and sounds / notifications play on the Mac you attach from.
  const t = [
    ...(mac ? [["afplay", "sounds", process.env.TSM_SOUND_PLAYER || "afplay"]] : []),
    ["git", "git status in the sidebar"],
    ...(IS_WIN ? [] : [["lsof", "new panes following cd (for shells that don't send OSC 7)"]]),
    ...(mac ? [["osascript", "desktop notifications"], ["open", "Ctrl-click on links"], ["pbcopy", "copy to the clipboard (besides OSC 52)"]] : []),
  ];
  const out = t.map(([name, what, cmd]) => ({ name: cmd || name, what, ok: !!onPath(cmd || name) }));
  const ed = (process.env.VISUAL || process.env.EDITOR || (IS_WIN ? "notepad" : "vi")).split(/\s+/)[0];
  out.push({ name: ed, what: "C-\\ e (scrollback in $EDITOR)", ok: !!onPath(ed) });
  return out;
}
