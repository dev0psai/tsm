// Compact pane history (0.4.0). The live terminal (xterm-headless) keeps only
// the screen plus `liveScrollback` lines. Lines older than that move here as
// serialized text with their colours (SGR), so a line costs about what it
// says, not cols × 12 bytes (xterm's cell array: 2,400 bytes for a
// 200-column line that reads "123"). Measured on 20 panes × 3000 lines
// at 200 columns: ~140 MB of cell arrays → ~2 MB here.
//
// Lines are captured when xterm drops them (lines.onTrim fires before the
// slot is reused), so nothing is copied while output streams through the
// visible part. Soft-wrapped rows are stored as one line with a wrap flag, so
// reading them back reflows correctly. The store is a ring of at most
// `maxLines` entries.

import { rowToSgr } from "./vt.mjs";

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

export class History {
  constructor(maxLines) {
    this.max = Math.max(0, maxLines | 0);
    this.ring = new Array(Math.min(this.max, 1024));
    this.start = 0; this.n = 0;
    this.bytes = 0;
    this.dropped = 0; // lines that fell off the front since creation (for stable positions)
  }
  /** Append one row: text with SGR, wrapped = continues the previous row. */
  push(sgr, wrapped) {
    if (!this.max) return;
    const e = wrapped ? "\u0001" + sgr : sgr;
    if (this.n < this.max) {
      if (this.n === this.ring.length) this._grow();
      this.ring[(this.start + this.n) % this.ring.length] = e; this.n++;
    } else {
      const i = this.start; this.bytes -= this.ring[i].length; this.ring[i] = e;
      this.start = (this.start + 1) % this.ring.length; this.dropped++;
    }
    this.bytes += e.length;
  }
  _grow() {
    const size = Math.min(this.max, this.ring.length * 2);
    const next = new Array(size);
    for (let i = 0; i < this.n; i++) next[i] = this.ring[(this.start + i) % this.ring.length];
    this.ring = next; this.start = 0;
  }
  get length() { return this.n; }
  /** Row i (0 = oldest): { sgr, wrapped }. */
  row(i) {
    const e = this.ring[(this.start + i) % this.ring.length];
    return e.charCodeAt(0) === 1 ? { sgr: e.slice(1), wrapped: true } : { sgr: e, wrapped: false };
  }
  /** Plain text of rows [from, to). */
  text(from = 0, to = this.n) {
    const out = [];
    for (let i = Math.max(0, from); i < Math.min(this.n, to); i++) out.push(strip(this.row(i).sgr));
    return out;
  }
  /** Rows [from, to) as terminal output (SGR kept, wraps joined), for a snapshot. */
  ansi(from = 0, to = this.n) {
    let s = "";
    for (let i = Math.max(0, from); i < Math.min(this.n, to); i++) {
      const r = this.row(i);
      s += (i > from && !r.wrapped ? "\r\n" : "") + r.sgr;
    }
    return s;
  }
  /** Keep only the newest n rows (idle trim). */
  keepLast(n) {
    if (this.n <= n) return;
    const drop = this.n - n;
    for (let i = 0; i < drop; i++) this.bytes -= this.ring[(this.start + i) % this.ring.length].length;
    this.start = (this.start + drop) % this.ring.length; this.n = n; this.dropped += drop;
  }
  clear() { this.ring = new Array(Math.min(this.max, 1024)); this.start = 0; this.n = 0; this.bytes = 0; }
}

/**
 * Attach a History to a VT (src/vt.mjs): every row that leaves the normal
 * screen's live scrollback is appended. The alternate screen (full-screen
 * apps) has no scrollback, so it never adds rows.
 */
export function attachHistory(vt, hist) {
  // row.sgr(): the engine's fast path (no cell objects); rowToSgr(cells) otherwise.
  const d = vt.onScrolledOff((row) => hist.push(row.sgr ? row.sgr() : rowToSgr(row.cells()), row.wrapped));
  return () => d.dispose();
}
