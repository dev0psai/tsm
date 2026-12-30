// xterm.js (headless) backend for src/vt.mjs. Every use of xterm's API, public
// or private, is in this file.
import xterm from "@xterm/headless";
import serialize from "@xterm/addon-serialize";
import { A } from "./vt.mjs";

const MOUSE = { none: "none", x10: "x10", vt200: "vt200", drag: "drag", any: "any" };

// APC (ESC _ ... ST) payloads, per terminal. xterm has no APC handler.
const apcBuf = new WeakMap();
const apcFns = new WeakMap();
// Split data into text and APC pieces. A trailing ESC is kept back: it may be
// the first half of "\x1b_" in the next chunk.
function apcPieces(term, data) {
  const out = [];
  let rest = (apcBuf.get(term) || "") + data;
  for (;;) {
    const start = rest.indexOf("\x1b_");
    if (start < 0) {
      if (rest.endsWith("\x1b")) { apcBuf.set(term, "\x1b"); if (rest.length > 1) out.push(rest.slice(0, -1)); }
      else { apcBuf.delete(term); if (rest) out.push(rest); }
      return out;
    }
    if (start > 0) out.push(rest.slice(0, start));
    const st = rest.indexOf("\x1b\\", start + 2);
    if (st < 0) { apcBuf.set(term, rest.slice(start)); return out; }
    out.push({ apc: rest.slice(start + 2, st) });
    apcBuf.delete(term);
    rest = rest.slice(st + 2);
  }
}

export function createVT({ cols, rows, scrollback = 200 }) {
  // windowOptions: without them xterm drops CSI t window reports before any handler sees them,
  // so tsm could not answer CSI 16 t (cell size) for pictures. The answers come from server.mjs.
  const term = new xterm.Terminal({ cols, rows, scrollback, allowProposedApi: true, windowOptions: { getCellSizePixels: true, getWinSizePixels: true, getWinSizeChars: true } });
  // Text is written to xterm first and the APC handlers run after it has been
  // parsed: then vt.cursor is the cell the image is being placed at. One queue
  // for all writes to this terminal: a later chunk's APC waits for earlier text.
  const wq = []; // queued pieces: string (text) | { apc } | { done }
  let wbusy = false;
  const pump = () => {
    if (wbusy) return;
    wbusy = true;
    const step = () => {
      while (wq.length) {
        const it = wq.shift();
        if (typeof it === "string") { term.write(it, step); return; }
        if (it.done) { it.done(); continue; }
        for (const fn of apcFns.get(term) || []) { try { fn(it.apc); } catch { } }
      }
      wbusy = false;
    };
    step();
  };
  const write = (d, cb) => {
    for (const p of apcPieces(term, d)) wq.push(p);
    if (cb) wq.push({ done: cb });
    pump();
  };
  const ser = new serialize.SerializeAddon();
  term.loadAddon(ser);
  const cell = term.buffer.active.getNullCell();
  const active = () => term.buffer.active;

  const cellsOf = (line, cols) => {
    const out = new Array(cols);
    for (let x = 0; x < cols; x++) {
      const c = line.getCell(x, cell);
      if (!c) { out[x] = { ch: "", w: 1, fg: null, bg: null, attrs: 0 }; continue; }
      out[x] = {
        ch: c.getChars(), w: c.getWidth(),
        fg: c.isFgRGB() ? { rgb: c.getFgColor() } : c.isFgPalette() ? { p: c.getFgColor() } : null,
        bg: c.isBgRGB() ? { rgb: c.getBgColor() } : c.isBgPalette() ? { p: c.getBgColor() } : null,
        attrs: (c.isBold() ? A.bold : 0) | (c.isDim() ? A.dim : 0) | (c.isItalic() ? A.italic : 0) | (c.isUnderline() ? A.underline : 0)
          | (c.isBlink() ? A.blink : 0) | (c.isInverse() ? A.inverse : 0) | (c.isInvisible() ? A.invisible : 0) | (c.isStrikethrough() ? A.strike : 0),
      };
    }
    return out;
  };
  const lineView = (line) => line && {
    text: (trimRight = true) => line.translateToString(trimRight),
    cells: () => cellsOf(line, term.cols),
    wrapped: line.isWrapped,
    // Fast path for renderers: one cell at a time without allocating a row.
    cell: (x) => { const c = line.getCell(x, cell); return c; },
  };

  // Rows that fell off the front of the live scrollback (xterm trims them), so
  // "absolute line" stays stable: pictures are pinned to text, not to the screen.
  let scrolled = 0;
  try { term._core.buffers.normal.lines.onTrim((n) => { scrolled += n; }); } catch { }
  const vt = {
    engine: "xterm",
    get cols() { return term.cols; },
    get rows() { return term.rows; },
    write,
    resize(c, r) { term.resize(c, r); },
    dispose() { term.dispose(); },
    setScrollback(n) { term.options.scrollback = n; },
    get scrollback() { return term.options.scrollback; },
    onParsed(fn) { return term.onWriteParsed(fn); },
    onTitle(fn) { return term.onTitleChange(fn); },
    /** Bytes the terminal sends back to the program (DSR / DA replies). */
    onReply(fn) { return term.onData(fn); },
    onOsc(code, fn) { return term.parser.registerOscHandler(code, fn); },
    onApc(fn) { const l = apcFns.get(term) || []; l.push(fn); apcFns.set(term, l); },
    onCsi(id, fn) { return term.parser.registerCsiHandler(id, fn); },
    get modes() {
      const m = term.modes, core = term._core;
      return {
        bracketedPaste: m.bracketedPasteMode, appCursorKeys: m.applicationCursorKeysMode, appKeypad: m.applicationKeypadMode,
        mouse: MOUSE[m.mouseTrackingMode] || "none", mouseSgr: core?.coreMouseService?.activeEncoding === "SGR",
        mouseEncoding: core?.coreMouseService?.activeEncoding || "DEFAULT",
        focusEvents: m.sendFocusMode, cursorHidden: !!core?.coreService?.isCursorHidden,
        altScreen: term.buffer.active === term.buffer.alternate,
        synchronizedOutput: !!m.synchronizedOutputMode, // DEC 2026: ?2026h until ?2026l
      };
    },
    get cursor() { const b = active(); return { x: b.cursorX, y: b.cursorY }; },
    get length() { return active().length; },
    get viewTop() { return active().viewportY; },
    get baseTop() { return active().baseY; },
    /** Absolute line of screen row 0: rows ever scrolled off the screen (trimmed ones included). 0 on the alternate screen. */
    get screenLine() { return active() === term.buffer.normal ? scrolled + active().baseY : 0; },
    line(y) { return lineView(active().getLine(y)); },
    /**
     * Pin to screen row y of the active buffer (a picture's top line). The pin moves with
     * the text: scrolling, reflow on resize, trimming; it dies when that line is erased
     * (ED 2, RIS), falls off the scrollback, or the screen it is on is left (alternate
     * screen). That is what Ghostty does with Kitty placements, so tsm draws pictures
     * where the program's terminal would. row: screen row now (negative = scrolled up),
     * null once dead or while the other screen is active.
     */
    pin(y) {
      const buf = term._core?.buffer; if (!buf?.addMarker) return null;
      const alt = active() === term.buffer.alternate;
      const m = buf.addMarker(buf.ybase + y);
      return {
        get row() { if (m.isDisposed || (active() === term.buffer.alternate) !== alt) return null; return m.line - term._core.buffer.ybase; },
        get alive() { return !m.isDisposed; },
        dispose() { m.dispose(); },
      };
    },
    scroll(n) { term.scrollLines(n); },
    scrollTop() { term.scrollToTop(); },
    scrollBottom() { term.scrollToBottom(); },
    serialize({ scrollback = 0 } = {}) { return ser.serialize({ scrollback }); },
    linkAt(x, y) {
      try {
        const c = active().getLine(y)?.getCell(x);
        const id = c?.extended?._urlId ?? c?.extended?.urlId;
        const d = id && term._core?._oscLinkService?.getLinkData?.(id);
        return d?.uri || null;
      } catch { return null; }
    },
    /** Rows leaving the normal screen's live scrollback, oldest first. */
    onScrolledOff(fn) {
      const lines = term._core?.buffers?.normal?.lines;
      if (!lines?.onTrim) return { dispose() { } };
      // onTrim(amount) fires after the ring advanced: the dropped rows are the
      // `amount` entries just before the new start, still intact (xterm
      // reuses the slot right after), so read them synchronously.
      return lines.onTrim((amount) => {
        const arr = lines._array, max = lines._maxLength;
        for (let k = amount; k >= 1; k--) {
          const raw = arr[((lines._startIndex - k) % max + max) % max];
          if (!raw) continue;
          fn({ wrapped: !!raw.isWrapped, cells: () => cellsOfRaw(raw, term.cols, cell) });
        }
      });
    },
    /** Escape hatch for the xterm-only client renderer fast path; null on other engines. */
    get xterm() { return term; },
  };
  return vt;
}

// Internal BufferLine (not the public IBufferLine): load each cell into `cell`.
function cellsOfRaw(raw, cols, cell) {
  const out = new Array(cols);
  const c = cell._cell ?? cell;
  for (let x = 0; x < cols; x++) {
    if (x >= raw.length) { out[x] = { ch: "", w: 1, fg: null, bg: null, attrs: 0 }; continue; }
    raw.loadCell(x, c);
    out[x] = {
      ch: cell.getChars(), w: cell.getWidth(),
      fg: cell.isFgRGB() ? { rgb: cell.getFgColor() } : cell.isFgPalette() ? { p: cell.getFgColor() } : null,
      bg: cell.isBgRGB() ? { rgb: cell.getBgColor() } : cell.isBgPalette() ? { p: cell.getBgColor() } : null,
      attrs: (cell.isBold() ? A.bold : 0) | (cell.isDim() ? A.dim : 0) | (cell.isItalic() ? A.italic : 0) | (cell.isUnderline() ? A.underline : 0)
        | (cell.isBlink() ? A.blink : 0) | (cell.isInverse() ? A.inverse : 0) | (cell.isInvisible() ? A.invisible : 0) | (cell.isStrikethrough() ? A.strike : 0),
    };
  }
  return out;
}
