// Upload over the 12M base64 limit with a=T: the placement must not stay.
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import net from "node:net";
const T = mkdtempSync(join(tmpdir(), "tsm-big-"));
writeFileSync(join(T, "p.mjs"), `const g=(s)=>process.stdout.write("\\u001b_G"+s+"\\u001b\\\\");
const chunk="A".repeat(4096); let n=0;
g("a=T,f=100,q=2,C=1,c=10,r=5,i=9,m=1;"+chunk);
const t=setInterval(()=>{ for(let k=0;k<400;k++) g("m=1;"+chunk); if((n+=400)>3200){ clearInterval(t); g("m=0;"+chunk); process.stdout.write("\\u001b]0;sent\\u0007"); } }, 5);
setInterval(()=>{},1e6);`);
writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false, images: "inline" }));
const env = { ...process.env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_HERDR_SOCKET: "/tmp/no-herdr.sock", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "" };
const t = (...a) => spawnSync(process.execPath, [new URL("../bin/tsm.mjs", import.meta.url).pathname, ...a], { env, encoding: "utf8", timeout: 30000 });
const rpc = (method, params) => new Promise((res) => { const s = net.createConnection(env.TSM_SOCKET); let b = ""; s.on("data", (d) => { b += d; if (b.includes("\n")) { s.destroy(); res(JSON.parse(b).result); } }); s.write(JSON.stringify({ id: 1, method, params }) + "\n"); });
let code = 1;
try {
  const p = t("new", "-d", "-C", T, "--", process.execPath, join(T, "p.mjs")).stdout.trim();
  for (let k = 0; k < 100; k++) { await new Promise((r) => setTimeout(r, 100)); if ((await rpc("tsm.list", {})).panes.find((x) => x.id === p)?.title === "sent") break; }
  await new Promise((r) => setTimeout(r, 300));
  const r = await rpc("tsm.images", { pane: p });
  console.log("images", r.images.length, "placements", r.placements.length);
  code = r.images.length === 0 && r.placements.length === 0 ? 0 : 1;
} finally { t("stop"); rmSync(T, { recursive: true, force: true }); }
console.log(code ? "FAIL: an oversized picture left a placement (blank gap)" : "ALL PASS");
process.exit(code);
