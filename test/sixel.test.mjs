// Sixel encoder (Windows Terminal pictures): scaling, palette, dithering, output format.
import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { scale, buildPalette, toSixel, pngToSixel, decodePng } from "../src/sixel.mjs";

const img = (w, h, fn) => { const rgba = new Uint8Array(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set(fn(x, y), (y * w + x) * 4); return { w, h, rgba }; };

// Minimal Sixel decoder: palette (#n;2;r;g;b in %), colour select, runs, $ and -.
function decodeSixel(s, w, h) {
  assert.ok(s.startsWith("\x1bP0;1;0q"), "DCS header P0;1;0 q (P2=1: transparent background)");
  assert.ok(s.endsWith("\x1b\\"), "ends with ST");
  const body = s.slice(s.indexOf("q") + 1, -2);
  const pal = new Map(), px = new Int16Array(w * h * 3).fill(-1);
  let c = 0, x = 0, band = 0, i = 0;
  const m = /^"(\d+);(\d+);(\d+);(\d+)/.exec(body); assert.ok(m, "raster attributes"); assert.deepEqual([+m[3], +m[4]], [w, h], "raster size");
  i = m[0].length;
  const num = () => { let n = ""; while (/\d/.test(body[i])) n += body[i++]; return Number(n); };
  const paint = (ch, n) => { const v = ch.charCodeAt(0) - 63; for (let k = 0; k < n; k++, x++) for (let b = 0; b < 6; b++) if (v & (1 << b)) { const y = band * 6 + b; if (y < h && x < w) { const o = (y * w + x) * 3, p = pal.get(c); px[o] = p[0]; px[o + 1] = p[1]; px[o + 2] = p[2]; } } };
  while (i < body.length) {
    const ch = body[i];
    if (ch === "#") { i++; c = num(); if (body[i] === ";") { i++; num(); i++; const r = num(); i++; const g = num(); i++; const b = num(); pal.set(c, [r, g, b].map((v) => Math.round((v * 255) / 100))); } }
    else if (ch === "!") { i++; const n = num(); paint(body[i++], n); }
    else if (ch === "$") { i++; x = 0; }
    else if (ch === "-") { i++; x = 0; band++; }
    else { paint(ch, 1); i++; }
  }
  return { px, colours: pal.size };
}
const psnr = (a, rgba) => { let se = 0, n = 0; for (let p = 0; p < a.length / 3; p++) for (let k = 0; k < 3; k++) { se += (a[p * 3 + k] - rgba[p * 4 + k]) ** 2; n++; } return 10 * Math.log10((255 * 255) / (se / n)); };

test("sixel: scale() averages when shrinking (a 2x2 checker becomes its mean colour), nearest when enlarging", () => {
  const checker = img(2, 2, (x, y) => ((x + y) % 2 ? [0, 0, 0, 255] : [200, 100, 50, 255]));
  assert.deepEqual([...scale(checker, 1, 1).rgba], [100, 50, 25, 255]);
  const up = scale(checker, 4, 4);
  assert.deepEqual([...up.rgba.slice(0, 4)], [200, 100, 50, 255]);
  assert.deepEqual([...up.rgba.slice((0 * 4 + 2) * 4, (0 * 4 + 2) * 4 + 4)], [0, 0, 0, 255]);
  // Transparent pixels do not darken the average (alpha-weighted).
  const half = img(2, 1, (x) => (x ? [255, 0, 0, 255] : [0, 0, 0, 0]));
  assert.deepEqual([...scale(half, 1, 1).rgba], [255, 0, 0, 128]);
});

test("sixel: a picture with few colours keeps them exactly, undithered, and round-trips without loss", () => {
  const two = img(30, 13, (x, y) => ((x >> 2) % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const pal = buildPalette(two);
  assert.equal(pal.exact, true); assert.equal(pal.length, 2);
  const { px, colours } = decodeSixel(toSixel(two), 30, 13);
  assert.equal(colours, 2);
  for (let p = 0; p < 30 * 13; p++) assert.equal(px[p * 3], two.rgba[p * 4], `pixel ${p} exact`);
});

test("sixel: a full-colour gradient gets an adaptive 256-colour palette, dithered, close to the source (PSNR > 30 dB)", () => {
  const grad = img(96, 60, (x, y) => [Math.round((x * 255) / 95), Math.round((y * 255) / 59), Math.round(((x + y) * 255) / 154), 255]);
  const pal = buildPalette(grad);
  assert.ok(!pal.exact && pal.length > 200 && pal.length <= 256, `palette ${pal.length}`);
  const { px } = decodeSixel(toSixel(grad), 96, 60);
  assert.ok([...px].every((v) => v >= 0), "every opaque pixel painted");
  const q = psnr(px, grad.rgba);
  assert.ok(q > 30, `PSNR ${q.toFixed(1)} dB`);
});

test("sixel: transparent pixels stay unpainted (background shows through)", () => {
  const hole = img(12, 12, (x, y) => (x >= 4 && x < 8 && y >= 4 && y < 8 ? [0, 0, 0, 0] : [10, 200, 30, 255]));
  const { px } = decodeSixel(toSixel(hole), 12, 12);
  for (let y = 0; y < 12; y++) for (let x = 0; x < 12; x++) {
    const inside = x >= 4 && x < 8 && y >= 4 && y < 8;
    assert.equal(px[(y * 12 + x) * 3] < 0, inside, `(${x},${y}) ${inside ? "unpainted" : "painted"}`);
  }
});

test("sixel: pngToSixel sizes to the cell box and crops to the source rect", () => {
  // 8-bit RGB PNG, left half red, right half blue.
  const W = 40, H = 20, raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) raw.set(x < 20 ? [255, 0, 0] : [0, 0, 255], y * (W * 3 + 1) + 1 + x * 3);
  const crc = (b) => { let c = ~0; for (const v of b) { c ^= v; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return ~c >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8] = 8; ih[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  assert.equal(decodePng(png).w, W);
  const full = pngToSixel(png.toString("base64"), { cols: 4, rows: 2, cellW: 10, cellH: 20 });
  assert.match(full, /"1;1;40;40/, "4x2 cells of 10x20 px");
  const right = decodeSixel(pngToSixel(png.toString("base64"), { cols: 1, rows: 1, cellW: 10, cellH: 20, x: 20, y: 0, w: 20, h: 20 }), 10, 20);
  assert.equal(right.colours, 1, "crop of the blue half only");
  assert.deepEqual([...right.px.slice(0, 3)], [0, 0, 255]);
  assert.equal(pngToSixel("bm90IGEgcG5n", { cols: 2, rows: 2 }), null, "not a PNG -> null");
});
