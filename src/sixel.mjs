// PNG -> Sixel, for drawing pane pictures in terminals without Kitty graphics
// (Windows Terminal 1.22+). No dependencies: Node's zlib inflates the PNG,
// a per-image median-cut palette (256 colours, dithered) quantizes it, and the
// bitmap is written as one DCS Sixel string.
//
// Supported PNGs: 8-bit greyscale, grey+alpha, RGB, RGBA and palette (bit
// depth 8, plus 1/2/4-bit palette and grey); non-interlaced. tim-agent's
// transcoder (photon) writes 8-bit RGBA, so that path is the one that matters.
import { inflateSync } from "node:zlib";

/** PNG bytes -> { w, h, rgba: Uint8Array } or null when unsupported. */
export function decodePng(buf) {
  if (!buf || buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let off = 8, w = 0, h = 0, depth = 0, ctype = 0, interlace = 0, palette = null, trns = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString("latin1", off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; interlace = data[12]; }
    else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (!w || !h || interlace || w * h > 40_000_000) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  if (!channels || ![1, 2, 4, 8].includes(depth) || (depth < 8 && ctype !== 0 && ctype !== 3)) return null;
  let raw;
  try { raw = inflateSync(Buffer.concat(idat)); } catch { return null; }
  const bpp = Math.max(1, (channels * depth) >> 3); // bytes per pixel for filtering
  const stride = Math.ceil((w * channels * depth) / 8);
  if (raw.length < (stride + 1) * h) return null;
  const cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let x = line[i];
      if (f === 1) x += a; else if (f === 2) x += b; else if (f === 3) x += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); x += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = x & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const sample = (k) => {
        if (depth === 8) return cur[x * channels + k];
        const bit = x * depth, v = (cur[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
        return ctype === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
      };
      if (ctype === 3) {
        const idx = sample(0);
        rgba[o] = palette?.[idx * 3] ?? 0; rgba[o + 1] = palette?.[idx * 3 + 1] ?? 0; rgba[o + 2] = palette?.[idx * 3 + 2] ?? 0;
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (ctype === 0 || ctype === 4) {
        const g = sample(0); rgba[o] = rgba[o + 1] = rgba[o + 2] = g; rgba[o + 3] = ctype === 4 ? cur[x * 2 + 1] : 255;
      } else {
        rgba[o] = cur[x * channels]; rgba[o + 1] = cur[x * channels + 1]; rgba[o + 2] = cur[x * channels + 2];
        rgba[o + 3] = ctype === 6 ? cur[x * 4 + 3] : 255;
      }
    }
    prev.set(cur);
  }
  return { w, h, rgba };
}

/**
 * Crop+scale of an RGBA image: source rect -> tw x th. Downscaling averages
 * every source pixel under a target pixel (box filter, alpha-weighted) so
 * text and screenshots stay legible; upscaling is nearest-neighbour.
 */
export function scale(img, tw, th, sx = 0, sy = 0, sw = img.w, sh = img.h) {
  const out = new Uint8Array(tw * th * 4);
  const fx = sw / tw, fy = sh / th;
  for (let y = 0; y < th; y++) {
    const y0 = sy + Math.floor(y * fy), y1 = Math.max(y0 + 1, Math.min(img.h, sy + Math.floor((y + 1) * fy)));
    for (let x = 0; x < tw; x++) {
      const x0 = sx + Math.floor(x * fx), x1 = Math.max(x0 + 1, Math.min(img.w, sx + Math.floor((x + 1) * fx)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = Math.min(y0, img.h - 1); yy < y1; yy++) for (let xx = Math.min(x0, img.w - 1); xx < x1; xx++) {
        const o = (yy * img.w + xx) * 4, al = img.rgba[o + 3];
        r += img.rgba[o] * al; g += img.rgba[o + 1] * al; b += img.rgba[o + 2] * al; a += al; n++;
      }
      const o = (y * tw + x) * 4;
      if (a) { out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a); }
      out[o + 3] = Math.round(a / n);
    }
  }
  return { w: tw, h: th, rgba: out };
}

/**
 * Per-image palette of up to `max` colours (median cut over a 5-bit-per-channel
 * histogram of the opaque pixels). Images with few colours keep them exactly.
 */
export function buildPalette(img, max = 256) {
  const { w, h, rgba } = img;
  const hist = new Uint32Array(32768), sums = new Float64Array(32768 * 3);
  const exact = new Map();
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (rgba[o + 3] < 128) continue;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    if (exact.size <= max) { const k = (r << 16) | (g << 8) | b; exact.set(k, 1); }
    const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    hist[k]++; sums[k * 3] += r; sums[k * 3 + 1] += g; sums[k * 3 + 2] += b;
  }
  if (exact.size <= max) return Object.assign([...exact.keys()].map((k) => [k >> 16, (k >> 8) & 255, k & 255]), { exact: true });
  const bins = [];
  for (let k = 0; k < 32768; k++) if (hist[k]) bins.push(k);
  const comp = (k, c) => sums[k * 3 + c] / hist[k];
  const boxes = [bins];
  while (boxes.length < max) {
    // Split the box with the largest (count x range) along its widest channel.
    let best = -1, bestScore = 0, bestCh = 0;
    for (let i = 0; i < boxes.length; i++) {
      const bx = boxes[i];
      if (bx.length < 2) continue;
      let n = 0; const lo = [255, 255, 255], hi = [0, 0, 0];
      for (const k of bx) { n += hist[k]; for (let c = 0; c < 3; c++) { const v = comp(k, c); if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; } }
      const ranges = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]], ch = ranges.indexOf(Math.max(...ranges));
      const score = ranges[ch] * Math.sqrt(n);
      if (score > bestScore) { bestScore = score; best = i; bestCh = ch; }
    }
    if (best < 0) break;
    const bx = boxes[best].sort((p, q) => comp(p, bestCh) - comp(q, bestCh));
    let total = 0; for (const k of bx) total += hist[k];
    let acc = 0, cut = 1;
    for (let i = 0; i < bx.length - 1; i++) { acc += hist[bx[i]]; if (acc >= total / 2) { cut = i + 1; break; } }
    boxes.splice(best, 1, bx.slice(0, cut), bx.slice(cut));
  }
  return boxes.map((bx) => {
    let n = 0, r = 0, g = 0, b = 0;
    for (const k of bx) { n += hist[k]; r += sums[k * 3]; g += sums[k * 3 + 1]; b += sums[k * 3 + 2]; }
    return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
  });
}

/**
 * RGBA image -> Sixel DCS string, with a per-image 256-colour palette and
 * Floyd-Steinberg dithering (skipped when the palette holds every colour).
 * Transparent pixels (alpha < 128) are left unpainted (P2=1: the background
 * shows through).
 */
export function toSixel(img) {
  const { w, h, rgba } = img;
  const palette = buildPalette(img, 256);
  const idx = new Int16Array(w * h).fill(-1);
  if (palette.length) {
    const cache = new Int16Array(1 << 18).fill(-1); // 6 bits per channel
    const nearest = (r, g, b) => {
      const k = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
      if (cache[k] >= 0) return cache[k];
      let bi = 0, bd = Infinity;
      for (let i = 0; i < palette.length; i++) {
        const p = palette[i], d = 2 * (p[0] - r) ** 2 + 4 * (p[1] - g) ** 2 + 3 * (p[2] - b) ** 2;
        if (d < bd) { bd = d; bi = i; }
      }
      return (cache[k] = bi);
    };
    const exactMap = !!palette.exact;
    const lookup = new Map();
    if (exactMap) palette.forEach((p, i) => lookup.set((p[0] << 16) | (p[1] << 8) | p[2], i));
    // Error rows for dithering (current and next), 3 channels.
    let err = new Float32Array((w + 2) * 3), nextErr = new Float32Array((w + 2) * 3);
    const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        if (rgba[o + 3] < 128) continue;
        if (exactMap) { idx[y * w + x] = lookup.get((rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2]) ?? nearest(rgba[o], rgba[o + 1], rgba[o + 2]); continue; }
        const e = (x + 1) * 3;
        const r = clamp(rgba[o] + err[e]), g = clamp(rgba[o + 1] + err[e + 1]), b = clamp(rgba[o + 2] + err[e + 2]);
        const c = nearest(r | 0, g | 0, b | 0), p = palette[c];
        idx[y * w + x] = c;
        const dr = r - p[0], dg = g - p[1], db = b - p[2];
        err[e + 3] += dr * 7 / 16; err[e + 4] += dg * 7 / 16; err[e + 5] += db * 7 / 16;
        nextErr[e - 3] += dr * 3 / 16; nextErr[e - 2] += dg * 3 / 16; nextErr[e - 1] += db * 3 / 16;
        nextErr[e] += dr * 5 / 16; nextErr[e + 1] += dg * 5 / 16; nextErr[e + 2] += db * 5 / 16;
        nextErr[e + 3] += dr / 16; nextErr[e + 4] += dg / 16; nextErr[e + 5] += db / 16;
      }
      [err, nextErr] = [nextErr, err]; nextErr.fill(0);
    }
  }
  const parts = [`\x1bP0;1;0q"1;1;${w};${h}`];
  palette.forEach(([r, g, b], c) => parts.push(`#${c};2;${Math.round((r * 100) / 255)};${Math.round((g * 100) / 255)};${Math.round((b * 100) / 255)}`));
  const run = (ch, n) => (n > 3 ? `!${n}${String.fromCharCode(ch)}` : String.fromCharCode(ch).repeat(n));
  const bits = new Map(); // colour -> { row: Uint8Array(w), lo, hi } for the current band
  for (let band = 0; band < h; band += 6) {
    bits.clear();
    for (let k = 0; k < 6 && band + k < h; k++) {
      const base = (band + k) * w;
      for (let x = 0; x < w; x++) {
        const c = idx[base + x];
        if (c < 0) continue;
        let e = bits.get(c);
        if (!e) bits.set(c, (e = { row: new Uint8Array(w), lo: x, hi: x }));
        e.row[x] |= 1 << k; if (x < e.lo) e.lo = x; if (x > e.hi) e.hi = x;
      }
    }
    let first = true;
    for (const [c, { row, lo, hi }] of bits) {
      let s = first ? `#${c}` : `$#${c}`; // "$": carriage return, same band, next colour
      first = false;
      if (lo > 0) s += run(63, lo);
      let runCh = 0, runLen = 0;
      for (let x = lo; x <= hi; x++) {
        const ch = 63 + row[x];
        if (ch === runCh) runLen++;
        else { if (runLen) s += run(runCh, runLen); runCh = ch; runLen = 1; }
      }
      if (runLen) s += run(runCh, runLen);
      parts.push(s);
    }
    parts.push("-"); // next band
  }
  parts.push("\x1b\\");
  return parts.join("");
}

/**
 * Base64 PNG, a cell box and an optional source rect (px) -> Sixel string
 * sized to the box (cell size in px from the terminal), or null.
 */
export function pngToSixel(b64, { cols, rows, cellW = 9, cellH = 18, x, y, w, h }) {
  const img = decodePng(Buffer.from(b64, "base64"));
  if (!img || cols <= 0 || rows <= 0) return null;
  const sx = Math.max(0, x | 0), sy = Math.max(0, y | 0);
  const sw = Math.max(1, Math.min(img.w - sx, w || img.w - sx)), sh = Math.max(1, Math.min(img.h - sy, h || img.h - sy));
  const tw = Math.max(1, Math.round(cols * cellW)), th = Math.max(1, Math.round(rows * cellH));
  return toSixel(scale(img, tw, th, sx, sy, sw, sh));
}
