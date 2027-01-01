// tsm msg: a message to another pane is labelled with its sender, kept in the inbox,
// toasted to windows, and reaches a plain program as typed text.
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import net from "node:net";

const T = mkdtempSync(join(tmpdir(), "tsm-msg-"));
// Target program: logs every line it receives on stdin to a file.
const got = join(T, "got.txt");
writeFileSync(join(T, "rx.mjs"), `const fs=require("fs");process.stdin.setEncoding("utf8");process.stdin.on("data",(d)=>fs.appendFileSync(${JSON.stringify(got)},d));setInterval(()=>{},1e6);`.replace('const fs=require("fs")', 'import fs from "node:fs"; const _=0'));
writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false, hostName: "testhost" }));
const env = { ...process.env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_HERDR_SOCKET: "/tmp/no-herdr.sock", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "" };
const tsm = new URL("../bin/tsm.mjs", import.meta.url).pathname;
const t = (args, extra = {}) => spawnSync(process.execPath, [tsm, ...args], { env: { ...env, ...extra }, encoding: "utf8", timeout: 30000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ": " + detail}`); };
// A window (binary client) to catch the toast.
const toasts = [];
function watchToasts() {
  const s = net.createConnection(env.TSM_SOCKET);
  let buf = Buffer.alloc(0);
  s.on("connect", () => s.write(JSON.stringify({ id: 1, method: "tsm.attach", params: { cols: 100, rows: 30, binary: true } }) + "\n"));
  s.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    const str = buf.toString("utf8");
    for (const m of str.matchAll(/\{"type":"toast"[^\n\u0000]*?\}(?=[\s\S])/g)) { try { const j = JSON.parse(m[0]); if (!toasts.some((x) => x.title === j.title && x.body === j.body)) toasts.push(j); } catch { } }
  });
  s.on("error", () => { });
  return s;
}
let win;
try {
  // Each in its own named space: the alert must say who asks whom by space name.
  const wRx = t(["ws", "new", "mobile app", "--no-pane", "-C", T]).stdout.trim();
  const wTx = t(["ws", "new", "server work", "--no-pane", "-C", T]).stdout.trim();
  const rx = t(["new", "-w", wRx, "-d", "-n", "receiver", "-C", T, "--", process.execPath, join(T, "rx.mjs")]).stdout.trim();
  const tx = t(["new", "-w", wTx, "-d", "-n", "sender", "-C", T, "--", "sleep", "300"]).stdout.trim();
  await sleep(800);
  win = watchToasts();
  await sleep(500);
  // Sent from inside the "sender" pane (TSM_PANE set, own socket given so the nested guard allows it).
  const r = t(["msg", rx, "pictures on the other machine look fine"], { TSM_PANE: tx });
  check("msg exits 0", r.status === 0, r.stderr);
  check("says where it went", /→ p\d+: sent/.test(r.stdout), r.stdout);
  await sleep(700);
  const text = existsSync(got) ? readFileSync(got, "utf8") : "";
  check("typed into the target, labelled with machine, sending space and pane", text.includes(`[message from testhost server work (${tx})]`) && text.includes("pictures on the other machine look fine"), JSON.stringify(text));
  const inbox = JSON.parse(t(["inbox", rx, "--json"]).stdout || "[]");
  check("kept in the target's inbox", inbox.length === 1 && inbox[0].from === `testhost server work (${tx})` && inbox[0].text === "pictures on the other machine look fine", JSON.stringify(inbox));
  // Same machine: space names only, sender → receiver; no pane ids, no machine name.
  check("the alert says who asks whom by space name: ✉ server work → mobile app", toasts.some((x) => x.title === "✉ server work → mobile app" && x.pane === rx), JSON.stringify(toasts));
  // From another machine (as `tsm msg machine:pane` sends it): the machine goes first.
  const sock = net.createConnection(env.TSM_SOCKET);
  await new Promise((r) => sock.on("connect", r));
  sock.write(JSON.stringify({ id: 9, method: "tsm.msg", params: { pane: rx, text: "from far away", from: "otherbox build (p7)", fromHost: "otherbox", fromPane: "p7", fromSpace: "build", sound: false } }) + "\n");
  await sleep(700); sock.destroy();
  check("from another machine: ✉ otherbox build → mobile app", toasts.some((x) => x.title === "✉ otherbox build → mobile app"), JSON.stringify(toasts.map((x) => x.title)));
  // An older sender (only the label, no parts): the alert still names the receiver's space.
  const s3 = net.createConnection(env.TSM_SOCKET);
  await new Promise((r) => s3.on("connect", r));
  s3.write(JSON.stringify({ id: 10, method: "tsm.msg", params: { pane: rx, text: "old client", from: "oldbox p3 (x)", sound: false } }) + "\n");
  await sleep(700); s3.destroy();
  check("older sender: its label → receiver space", toasts.some((x) => x.title === "✉ oldbox p3 (x) → mobile app"), JSON.stringify(toasts.map((x) => x.title)));
  // From stdin, and from outside tsm (no pane: just the machine name).
  const s2 = spawnSync(process.execPath, [tsm, "msg", rx], { env, input: "multi\nline note\n", encoding: "utf8", timeout: 30000 });
  check("text from stdin", s2.status === 0, s2.stderr);
  await sleep(500);
  const inbox2 = JSON.parse(t(["inbox", rx, "--json"]).stdout || "[]");
  check("sender outside tsm = machine name only", inbox2.at(-1)?.from === "testhost" && inbox2.at(-1)?.text === "multi\nline note", JSON.stringify(inbox2.at(-1)));
  // Addressed by space name (ids change when a pane is reopened): reaches that space's pane.
  const ws = JSON.parse(t(["ls", "--json"]).stdout).find((x) => x.id === rx)?.ws;
  t(["ws", "rename", ws, "inboxspace"]);
  const bySpace = t(["msg", "inboxspace", "to the space"]);
  check("space name as address", bySpace.status === 0 && new RegExp(`→ ${rx}:`).test(bySpace.stdout), bySpace.stdout + bySpace.stderr);
  const bad = t(["msg", "p999", "x"]);
  check("unknown pane: error, exit 1", bad.status !== 0 && /no pane or space p999/.test(bad.stderr), bad.stderr);
} finally { try { win?.destroy(); } catch { } t(["stop"]); rmSync(T, { recursive: true, force: true }); }
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
