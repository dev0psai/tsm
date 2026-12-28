// Replay what pi-tui sends while scrolling: the picture once cropped, once full, alternately.
// tsm must keep the picture's real height (30 rows) and pass the crop through, never 13.
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import net from "node:net";
import zlib from "node:zlib";
const T = mkdtempSync(join(tmpdir(), "tsm-hchk-"));
function png(W, H) { const raw = Buffer.alloc((W * 3 + 1) * H, 0x80); for (let y = 0; y < H; y++) raw[y * (W * 3 + 1)] = 0;
  const crc = (b) => { let c, t = []; for (let k = 0; k < 256; k++) { c = k; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[k] = c >>> 0; } c = 0xffffffff; for (const v of b) c = t[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const ch = (ty, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(ty), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8] = 8; ih[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ch("IHDR", ih), ch("IDAT", zlib.deflateSync(raw)), ch("IEND", Buffer.alloc(0))]).toString("base64"); }
const b64 = png(300, 600);
// The program: first upload is already cropped (pi-tui draws a picture scrolled partly off).
// Each frame waits for a line on stdin, so the test reads each one before the next is drawn
// (fixed sleeps raced on a slow CI runner: the third frame was already up when the second was read).
writeFileSync(join(T, "p.mjs"), `const g=(s)=>process.stdout.write("\\u001b_G"+s+"\\u001b\\\\");
process.stdout.write("\\u001b[2J\\u001b[H");
g("a=d,d=a,q=2"); g("a=T,f=100,q=2,C=1,c=30,i=7,y=280,h=320,r=16;${b64}");
let step=0; process.stdin.on("data",()=>{ step++;
  if(step===1){ process.stdout.write("\\u001b[7;1H"); g("a=d,d=a,q=2"); g("a=p,q=2,C=1,c=30,r=30,i=7"); }
  if(step===2){ process.stdout.write("\\u001b[1;1H"); g("a=d,d=a,q=2"); g("a=p,q=2,C=1,c=30,i=7,y=340,h=260,r=13"); }
});
setInterval(()=>{},1e6);`);
writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false, images: "inline" }));
const env = { ...process.env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_HERDR_SOCKET: "/tmp/no-herdr.sock", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "" };
const t = (...a) => spawnSync(process.execPath, [new URL("../bin/tsm.mjs", import.meta.url).pathname, ...a], { env, encoding: "utf8", timeout: 30000 });
const images = (p) => new Promise((res) => { const s = net.createConnection(env.TSM_SOCKET); let b = ""; s.on("data", (d) => { b += d; if (b.includes("\n")) { s.destroy(); res(JSON.parse(b).result); } }); s.write(JSON.stringify({ id: 1, method: "tsm.images", params: { pane: p } }) + "\n"); });
let ok = true;
try {
  const p = t("new", "-d", "-C", T, "--", "node", join(T, "p.mjs")).stdout.trim();
  // Wait until tsm has the state the program drew (up to 10 s), instead of a fixed sleep.
  const until = async (ok) => { let r; for (let k = 0; k < 100; k++) { r = await images(p); if (ok(r)) return r; await new Promise((x) => setTimeout(x, 100)); } return r; };
  let r = await until((x) => x.images[0]?.pxH && x.placements[0]); console.log("cropped upload:", JSON.stringify(r.images[0]), JSON.stringify(r.placements[0]));
  if (r.images[0]?.h !== 30) { ok = false; console.log("FAIL picture height should be 30 rows (600 px / (320 px / 16 rows)), got", r.images[0]?.h); }
  t("send", p, "1");
  r = await until((x) => x.placements[0]?.r === 30); console.log("full placement:", JSON.stringify(r.placements[0]));
  if (r.placements[0]?.r !== 30 || r.placements[0]?.h != null) { ok = false; console.log("FAIL full placement"); }
  t("send", p, "2");
  r = await until((x) => x.placements[0]?.r === 13); console.log("cropped again:", JSON.stringify(r.placements[0]));
  if (r.placements[0]?.r !== 13 || r.placements[0]?.y !== 340) { ok = false; console.log("FAIL crop"); }
} finally { t("stop"); rmSync(T, { recursive: true, force: true }); }
console.log(ok ? "ALL PASS" : "SOME FAILED"); process.exit(ok ? 0 : 1);
