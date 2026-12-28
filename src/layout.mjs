// Split layouts: one tree per space.
//   leaf  = "p3"                       (a pane id)
//   split = { dir: "h"|"v", ratio, a, b }
//     h: a | b side by side (a on the left), one │ column between them
//     v: a above b, one ─ row between them
// Pure functions: the server owns the trees, the client only draws them.

export const isLeaf = (n) => typeof n === "string";

export function leaves(n) {
  if (n == null) return [];
  return isLeaf(n) ? [n] : [...leaves(n.a), ...leaves(n.b)];
}

export function has(n, id) { return leaves(n).includes(id); }

/** Replace leaf `id` with a split of it and `newId` (new one goes right / below). */
export function split(n, id, newId, dir, ratio = 0.5) {
  if (n == null) return newId;
  if (isLeaf(n)) return n === id ? { dir, ratio, a: id, b: newId } : n;
  return { ...n, a: split(n.a, id, newId, dir, ratio), b: split(n.b, id, newId, dir, ratio) };
}

/** Drop leaf `id`; its sibling takes the parent's place. null when nothing is left. */
export function remove(n, id) {
  if (n == null) return null;
  if (isLeaf(n)) return n === id ? null : n;
  const a = remove(n.a, id), b = remove(n.b, id);
  if (a == null) return b;
  if (b == null) return a;
  return { ...n, a, b };
}

/** Swap two leaves in place. */
export function swap(n, x, y) {
  if (n == null) return n;
  if (isLeaf(n)) return n === x ? y : n === y ? x : n;
  return { ...n, a: swap(n.a, x, y), b: swap(n.b, x, y) };
}

/** Replace leaf `from` with `to` (show a different pane in that slot). */
export function replace(n, from, to) {
  if (n == null) return n;
  if (isLeaf(n)) return n === from ? to : n;
  return { ...n, a: replace(n.a, from, to), b: replace(n.b, from, to) };
}

const MIN = 4; // smallest pane side, in cells

/**
 * Cell rectangles for a tree inside { x, y, w, h }.
 * Returns { panes: [{ id, x, y, w, h }], borders: [{ path, dir, x, y, w, h, at, span }] }
 * where a border is the divider row/column of a split (path = "" root, "a"/"b"
 * children), `at` its position and `span` the full extent along the split axis
 * (used to turn a drag position into a ratio).
 */
export function compute(n, rect, path = "", out = { panes: [], borders: [] }, gap = 0) {
  if (n == null) return out;
  if (isLeaf(n)) { out.panes.push({ id: n, ...rect }); return out; }
  const { x, y, w, h } = rect;
  // gap: extra blank cells on each side of the divider line (config.gap).
  const g = Math.max(0, gap | 0);
  if (n.dir === "h") {
    const avail = w - 1 - 2 * g;
    const aw = clamp(Math.round(Math.max(0, avail) * n.ratio), Math.min(MIN, Math.max(0, avail)), Math.max(avail - MIN, 0));
    compute(n.a, { x, y, w: aw, h }, path + "a", out, g);
    out.borders.push({ path, dir: "h", x: x + aw, y, w: 1 + 2 * g, h, at: x + aw + g, start: x, span: w, gap: g });
    compute(n.b, { x: x + aw + 1 + 2 * g, y, w: Math.max(0, avail - aw), h }, path + "b", out, g);
  } else {
    const avail = h - 1 - 2 * g;
    const ah = clamp(Math.round(Math.max(0, avail) * n.ratio), Math.min(MIN, Math.max(0, avail)), Math.max(avail - MIN, 0));
    compute(n.a, { x, y, w, h: ah }, path + "a", out, g);
    out.borders.push({ path, dir: "v", x, y: y + ah, w, h: 1 + 2 * g, at: y + ah + g, start: y, span: h, gap: g });
    compute(n.b, { x, y: y + ah + 1 + 2 * g, w, h: Math.max(0, avail - ah) }, path + "b", out, g);
  }
  return out;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Set the ratio of the split at `path`. */
export function setRatio(n, path, ratio) {
  if (n == null || isLeaf(n)) return n;
  const r = Math.round(clamp(ratio, 0.05, 0.95) * 1e6) / 1e6; // no 0.49999999999999994 after +0.1 -0.05 -0.05
  if (path === "") return { ...n, ratio: r };
  return path[0] === "a" ? { ...n, a: setRatio(n.a, path.slice(1), ratio) } : { ...n, b: setRatio(n.b, path.slice(1), ratio) };
}

/** Grow/shrink pane `id` by `delta` cells along `dir` (the nearest enclosing split of that dir). */
export function resizeBy(n, id, dir, delta, rect) {
  const lay = compute(n, rect);
  // Walk from the leaf up: the deepest split of `dir` that contains it.
  const p = pathOf(n, id);
  if (p == null) return n;
  for (let i = p.length; i > 0; i--) {
    const sp = p.slice(0, i - 1);
    const node = at(n, sp);
    if (!node || isLeaf(node) || node.dir !== dir) continue;
    const b = lay.borders.find((x) => x.path === sp);
    if (!b) continue;
    const inA = p[i - 1] === "a";
    const avail = b.span - 1;
    const pos = b.at - b.start + (inA ? delta : -delta);
    return setRatio(n, sp, pos / Math.max(1, avail));
  }
  return n;
}

export function pathOf(n, id, path = "") {
  if (n == null) return null;
  if (isLeaf(n)) return n === id ? path : null;
  return pathOf(n.a, id, path + "a") ?? pathOf(n.b, id, path + "b");
}

export function at(n, path) {
  for (const c of path) { if (n == null || isLeaf(n)) return null; n = c === "a" ? n.a : n.b; }
  return n;
}

/**
 * herdr pane.resize: move the nearest split border of pane `id` toward
 * `dirName` ("left"|"right"|"up"|"down") by `amount` (a ratio, herdr's default
 * 0.05, at most 0.5). The border on that side of the pane is used, else the
 * one on the other side; right/down raise the split's ratio, left/up lower it.
 */
export function resizeDir(n, id, dirName, amount = 0.05) {
  const p = pathOf(n, id);
  if (p == null) return n;
  const dir = dirName === "left" || dirName === "right" ? "h" : "v";
  const far = dirName === "right" || dirName === "down"; // border after the pane: the pane is in the split's a side
  const enclosing = [];
  for (let i = p.length; i > 0; i--) {
    const sp = p.slice(0, i - 1), node = at(n, sp);
    if (node && !isLeaf(node) && node.dir === dir) enclosing.push({ sp, inA: p[i - 1] === "a", node });
  }
  const s = enclosing.find((e) => e.inA === far) || enclosing[0];
  if (!s) return n;
  const d = Math.min(0.5, Math.abs(Number.isFinite(amount) ? amount : 0.05));
  return setRatio(n, s.sp, (s.node.ratio ?? 0.5) + (far ? d : -d));
}

/** Neighbour of `id` in a direction ("left"|"right"|"up"|"down"), by geometry. */
export function neighbor(n, id, dirName, rect) {
  const { panes } = compute(n, rect);
  const me = panes.find((p) => p.id === id);
  if (!me) return null;
  const cx = me.x + me.w / 2, cy = me.y + me.h / 2;
  let best = null, bestD = Infinity;
  for (const p of panes) {
    if (p.id === id) continue;
    const ok =
      dirName === "left" ? p.x + p.w <= me.x && overlap(p.y, p.h, me.y, me.h) :
      dirName === "right" ? p.x >= me.x + me.w && overlap(p.y, p.h, me.y, me.h) :
      dirName === "up" ? p.y + p.h <= me.y && overlap(p.x, p.w, me.x, me.w) :
      dirName === "down" ? p.y >= me.y + me.h && overlap(p.x, p.w, me.x, me.w) : false;
    if (!ok) continue;
    const d = Math.abs(p.x + p.w / 2 - cx) + Math.abs(p.y + p.h / 2 - cy);
    if (d < bestD) { bestD = d; best = p.id; }
  }
  return best;
}
const overlap = (a, al, b, bl) => a < b + bl && b < a + al;

/** Keep only leaves that still exist; null if none left. */
export function prune(n, alive) {
  if (n == null) return null;
  if (isLeaf(n)) return alive(n) ? n : null;
  const a = prune(n.a, alive), b = prune(n.b, alive);
  if (a == null) return b;
  if (b == null) return a;
  return { ...n, a, b };
}

/** Valid tree from untrusted JSON (state file / API), else null. */
export function sanitize(n) {
  if (typeof n === "string") return n;
  if (!n || typeof n !== "object" || (n.dir !== "h" && n.dir !== "v")) return null;
  const a = sanitize(n.a), b = sanitize(n.b);
  if (a == null) return b;
  if (b == null) return a;
  const ratio = Number(n.ratio);
  return { dir: n.dir, ratio: Number.isFinite(ratio) ? clamp(ratio, 0.05, 0.95) : 0.5, a, b };
}
