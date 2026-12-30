// Pictures pinned to their text (vt.pin, herdr/Ghostty model), checked on the server's view
// (tsm.images) through what used to break:
//  1. alternate screen (pi-tui): the program scrolls its region -> picture moves with the line
//  2. the program clears the screen (ED 2) -> picture gone, as in Ghostty
//  3. normal screen: output scrolls -> picture moves up, then off the buffer -> dropped
//  4. a resize (reflow) -> picture still on its line
//  5. leaving the alternate screen -> its pictures gone; normal-screen ones come back
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import net from "node:net";
import zlib from "node:zlib";

const T = mkdtempSync(join(tmpdir(), "tsm-pins-"));
function png(W, H) {
  const raw = Buffer.alloc((W * 3 + 1) * H, 0x80); for (let y = 0; y < H; y++) raw[y * (W * 3 + 1)] = 0;
  const tab = []; for (let k = 0; k < 256; k++) { let c = k; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; tab[k] = c >>> 0; }
  const crc = (b) => { let c = 0xffffffff; for (const v of b) c = tab[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const ch = (ty, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(ty), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8] = 8; ih[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ch("IHDR", ih), ch("IDAT", zlib.deflateSync(raw)), ch("IEND", Buffer.alloc(0))]).toString("base64");
}
const b64 = png(40, 40);
// The program reads one command per line on stdin, so each step is driven from here.
writeFileSync(join(T, "p.mjs"), `
const o = (s) => process.stdout.write(s), g = (s) => o("\\u001b_G" + s + "\\u001b\\\\");
const B64 = ${JSON.stringify(b64)};
process.stdin.setEncoding("utf8");
process.stdin.setRawMode(true); // no tty echo: only the program's own output moves the text
let buf = "", n = 0;
process.stdin.on("data", (d) => { buf += d; let i; while ((i = buf.search(/[\\r\\n]/)) >= 0) { const c = buf.slice(0, i).trim(); buf = buf.slice(i + 1); run(c); } });
function run(c) {
  if (c === "normal-pic") { o("\\u001b[2J\\u001b[1;1Htop\\r\\n"); g("a=T,f=100,q=2,C=1,c=4,r=2,i=1;" + B64); o("\\r\\nunder\\r\\n"); }
  if (c === "lines") { for (let k = 0; k < 5; k++) o("line " + k + "\\r\\n"); }
  if (c === "flood") { for (let k = 0; k < 400; k++) o("flood " + k + "\\r\\n"); }
  if (c === "alt") { o("\\u001b[?1049h\\u001b[2J\\u001b[5;1H"); g("a=T,f=100,q=2,C=1,c=4,r=2,i=2;" + B64); }
  if (c === "alt-scroll") { o("\\u001b[1;10r\\u001b[10;1H\\n\\n\\u001b[r"); } // region scroll up 2 (pi-tui style)
  if (c === "alt-clear") { o("\\u001b[2J"); }
  if (c === "alt-pic") { o("\\u001b[3;1H"); g("a=p,q=2,C=1,c=4,r=2,i=2"); }
  if (c === "alt-leave") { o("\\u001b[?1049l"); }
  o("\\u001b]0;" + c + "#" + (++n) + "\\u0007"); // title = step done (output parsed in order); #n: repeated steps differ
}
setInterval(() => {}, 1e6);
`);
writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false, images: "inline" }));
const env = { ...process.env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_HERDR_SOCKET: "/tmp/no-herdr.sock", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "" };
const tsm = new URL("../bin/tsm.mjs", import.meta.url).pathname;
const t = (...a) => spawnSync(process.execPath, [tsm, ...a], { env, encoding: "utf8", timeout: 30000 });
const rpc = (method, params) => new Promise((res, rej) => {
  const s = net.createConnection(env.TSM_SOCKET); let b = "";
  s.on("data", (d) => { b += d; if (b.includes("\n")) { s.destroy(); const j = JSON.parse(b); j.error ? rej(new Error(j.error.message || j.error)) : res(j.result); } });
  s.on("error", rej);
  s.write(JSON.stringify({ id: 1, method, params }) + "\n");
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let p, failed = 0;
// Each step's title is "<step>#<n>": a repeated step ("lines" twice) must not match the
// previous one's title (that read the rows before the output was parsed, on a slow runner).
let stepNo = 0;
const step = async (c) => { const want = `${c}#${++stepNo}`; t("send", p, c); for (let k = 0; k < 80; k++) { await sleep(60); const l = await rpc("tsm.list", {}); if (l.panes.find((x) => x.id === p)?.title === want) break; } await sleep(80); };
const rows = async () => Object.fromEntries((await rpc("tsm.images", { pane: p })).placements.map((x) => [x.id, x.row]));
const check = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(got)}${ok ? "" : " want " + JSON.stringify(want)}`); };
try {
  p = t("new", "-d", "-C", T, "--", process.execPath, join(T, "p.mjs")).stdout.trim();
  await sleep(500);
  await step("normal-pic"); check("normal screen: picture at its line", await rows(), { 1: 1 });
  // Output after the picture until the screen scrolls: the picture moves up with its line.
  let got = await rows(), k = 0;
  while (got[1] === 1 && k++ < 10) { await step("lines"); got = await rows(); }
  check("screen scrolled: picture moved up with its line (never stays put)", got[1] < 1 && got[1] > -6 ? "moved" : got, "moved");
  await sleep(300);
  const at = (await rows())[1];
  await step("alt"); check("alternate screen: its picture only (normal one hidden, not lost)", await rows(), { 2: 4 });
  await step("alt-scroll"); check("program scrolled its region up 2: picture moved with its line", await rows(), { 2: 2 });
  await step("alt-clear"); check("program cleared the screen: picture gone (as in Ghostty)", await rows(), {});
  await step("alt-pic"); check("placed again", await rows(), { 2: 2 });
  await step("alt-leave");
  if (process.env.DBG) console.log(t("capture", p).stdout.split("\n").map((l, i) => i + ": " + l.trimEnd()).join("\n")); check("left the alternate screen: its picture gone, the normal one back", await rows(), { 1: at });
  // Reflow: the window shrinks the pane (fewer columns, more wrapping above it).
  t("split", p, "-h"); await sleep(600);
  const after = (await rows())[1];
  check("pane narrowed (split): picture still there, on its line", after != null && after <= at ? "ok" : after, "ok");
  await step("flood"); check("400 lines later: its line left the buffer -> dropped", await rows(), {});
} finally { t("stop"); rmSync(T, { recursive: true, force: true }); }
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
