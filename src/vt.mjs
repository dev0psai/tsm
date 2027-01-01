// Terminal-engine interface. tsm talks to a terminal emulator ("VT engine")
// only through this module; nothing else imports an engine directly. The
// engine is picked by config.engine / TSM_ENGINE (default "xterm"), so a
// different one (libghostty-vt, alacritty_terminal, …) can be added as one
// more backend file without touching the server or the client.
//
// What tsm needs from an engine (the whole contract):
//
//   const vt = createVT({ cols, rows, scrollback })
//   vt.write(data, cb?)            feed pty output (cb when parsed)
//   vt.resize(cols, rows)          vt.dispose()
//   vt.cols / vt.rows
//   vt.setScrollback(n)            live scrollback rows (screen excluded)
//   vt.onParsed(fn)                after each write is parsed (redraw)
//   vt.onTitle(fn)                 OSC 0/2 title
//   vt.onReply(fn)                 bytes the terminal answers the program with (DSR, DA)
//   vt.onOsc(code, fn)             fn(data) -> true = consumed
//   vt.onApc(fn)                   fn(data) for APC sequences (ESC _ ... ST): kitty graphics
//   vt.onCsi({prefix, final}, fn)  fn(params[]) -> true = consumed (kitty keyboard)
//   vt.onScrolledOff(fn)           fn(row) for each row leaving the live scrollback
//                                  of the normal screen (row = { cells(), wrapped, sgr()? })
//                                  sgr(): optional, = rowToSgr(cells()) but faster
//   vt.modes                       { bracketedPaste, appCursorKeys, appKeypad,
//                                    mouse: "none"|"x10"|"vt200"|"drag"|"any",
//                                    mouseSgr, focusEvents, cursorHidden, altScreen,
//                                    synchronizedOutput (DEC 2026: ?2026h ... ?2026l) }
//   vt.cursor                      { x, y }   (on screen)
//   vt.length / vt.viewTop / vt.baseTop       buffer rows, first shown row, first screen row
//   vt.line(y)                     row y of the active buffer: { text(trimRight), cells(), wrapped }
//                                  cells(): [{ ch, w, fg, bg, attrs }] fg/bg: null | {p:n} | {rgb:n}
//   vt.scroll(n) / vt.scrollTop() / vt.scrollBottom()
//   vt.serialize({ scrollback })   screen (+ n rows of scrollback) as terminal output, colours kept
//   vt.linkAt(x, y)                OSC 8 URI at a cell of the active buffer, or null
//
// Backends: src/vt-xterm.mjs (xterm.js headless; the default, built in). Others are
// optional add-ons in <TSM_DIR>/engines/<name>/, picked with config "engine": "<name>".

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

// Built in: xterm only. Other engines are optional add-ons installed outside tsm, in
// <TSM_DIR>/engines/<name>/ (a folder with package.json whose "main" module exports
// TSM_ENGINE_API = 1 and createVT, the contract above). tsm never ships them.
const BUILTIN = {
  xterm: () => import("./vt-xterm.mjs"),
};
export const ENGINE_API = 1;

let impl = null, implName = "", wanted = "", loadError = null;
/**
 * Load the engine once (async: add-ons may be native modules). An add-on that is missing,
 * has the wrong API version, throws, or fails a quick self-test is not used: tsm runs on
 * xterm and keeps the reason (engineStatus) for the log and `tsm doctor`. Never throws for
 * an add-on: a broken engine must not keep the server (and every agent) from starting.
 */
export async function loadEngine(name = process.env.TSM_ENGINE || "xterm", { dir = engineDir() } = {}) {
  name = String(name || "xterm");
  if (impl && wanted === name) return impl;
  wanted = name; loadError = null;
  if (BUILTIN[name]) { impl = await BUILTIN[name](); implName = name; return impl; }
  try {
    const mod = await importAddon(name, dir);
    if (mod.TSM_ENGINE_API !== ENGINE_API) throw new Error(`speaks engine API ${mod.TSM_ENGINE_API ?? "none"}, tsm needs ${ENGINE_API}`);
    if (typeof mod.createVT !== "function") throw new Error("has no createVT");
    selfTest(mod);
    impl = mod; implName = name;
  } catch (e) {
    loadError = String(e?.message || e).split("\n")[0];
    impl = await BUILTIN.xterm(); implName = "xterm";
  }
  return impl;
}
/** Where add-on engines live: TSM_ENGINES_DIR, else <TSM_DIR or ~/.tsm>/engines. */
export function engineDir(env = process.env) {
  if (env.TSM_ENGINES_DIR) return env.TSM_ENGINES_DIR;
  const base = env.TSM_DIR || join(homedir(), ".tsm");
  return join(base, "engines");
}
async function importAddon(name, dir) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error(`bad engine name "${name}"`);
  const root = join(dir, name);
  if (!existsSync(root)) throw new Error(`not installed (no ${root})`);
  let main = "index.mjs";
  try { main = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).main || main; } catch { }
  const file = join(root, main);
  if (!existsSync(file)) throw new Error(`${file} is missing`);
  return await import(pathToFileURL(file).href);
}
/** The least an engine must do: write text, read it back, resize, dispose. */
function selfTest(mod) {
  const vt = mod.createVT({ cols: 20, rows: 4, scrollback: 10 });
  try {
    vt.write("tsm \x1b[1mok\x1b[0m\r\n");
    const text = vt.line(0)?.text?.();
    // Engines may parse asynchronously (xterm does); accept either the text now or an empty line.
    if (text !== undefined && text !== "" && !/^tsm ok/.test(text)) throw new Error(`self-test read back ${JSON.stringify(text)}`);
    vt.resize(30, 5);
    if (vt.cols !== 30 || vt.rows !== 5) throw new Error("self-test: resize did not apply");
  } finally { try { vt.dispose(); } catch { } }
}
export const engineName = () => implName;
/** { wanted, running, error }: error = why an add-on engine was not used. */
export const engineStatus = () => ({ wanted: wanted || implName, running: implName, error: loadError });
/** Built-in engines plus installed add-ons. */
export function engines({ dir = engineDir() } = {}) {
  let addons = [];
  try { addons = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { }
  return [...Object.keys(BUILTIN), ...addons.filter((n) => !BUILTIN[n])];
}

/** A new terminal from the loaded engine (call loadEngine first). */
export function createVT(opts) {
  if (!impl) throw new Error("terminal engine not loaded (loadEngine)");
  return impl.createVT(opts);
}

/** SGR for one cell (as returned by line(y).cells()), "" = default. Shared by every backend. */
export function sgrOf(c) {
  let s = "";
  const a = c.attrs || 0;
  if (a & A.bold) s += ";1";
  if (a & A.dim) s += ";2";
  if (a & A.italic) s += ";3";
  if (a & A.underline) s += ";4";
  if (a & A.blink) s += ";5";
  if (a & A.inverse) s += ";7";
  if (a & A.invisible) s += ";8";
  if (a & A.strike) s += ";9";
  s += colourSgr(c.fg, 38, 30, 90);
  s += colourSgr(c.bg, 48, 40, 100);
  return s;
}
// How 24-bit cell colours are written: the window sets this to the outer
// terminal's depth (src/common.mjs colourParams); history and capture keep 24-bit.
let rgbOut = null;
export function setRgbWriter(fn) { rgbOut = fn; }
function colourSgr(c, ext, base, bright) {
  if (!c) return "";
  if (c.rgb !== undefined) {
    const r = (c.rgb >> 16) & 255, g = (c.rgb >> 8) & 255, b = c.rgb & 255;
    return rgbOut ? ";" + rgbOut(r, g, b, ext) : `;${ext};2;${r};${g};${b}`;
  }
  const v = c.p;
  return v < 8 ? `;${base + v}` : v < 16 ? `;${bright + v - 8}` : `;${ext};5;${v}`;
}
/** Cell attribute bits. */
export const A = { bold: 1, dim: 2, italic: 4, underline: 8, blink: 16, inverse: 32, invisible: 64, strike: 128 };

/** A row's cells as terminal output with colours, trailing never-written cells dropped. */
export function rowToSgr(cells) {
  let end = cells.length;
  while (end > 0) { const c = cells[end - 1]; if (c.ch || c.w !== 1 || c.attrs || c.fg || c.bg) break; end--; }
  // Parts joined once: `out += ch` per cell leaves V8 a rope (one node per
  // character, ~30 bytes each) that stays a rope while it sits in History.
  // 32 panes x 3000 lines held ~200 MB of heap that way; join() gives a flat string.
  const out = []; let prev = "";
  for (let x = 0; x < end; x++) {
    const c = cells[x];
    if (c.w === 0) continue;
    const sgr = sgrOf(c);
    if (sgr !== prev) { out.push(`\x1b[0${sgr}m`); prev = sgr; }
    out.push(c.ch || " ");
  }
  if (prev) out.push("\x1b[0m");
  return out.join("");
}
