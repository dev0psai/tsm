// A server whose own node binary stops starting while it runs (Homebrew upgrade removed a
// library it links: "Library not loaded … libllhttp", 2026-12-28) must still live-restart:
// the code check and the new server use a node that does start.
// The server runs from a copy of node; once it is up, the copy is replaced with a script
// that exits 134 like that dyld abort. Then `tsm restart` (live handoff).
import { mkdtempSync, writeFileSync, rmSync, copyFileSync, chmodSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import net from "node:net";

if (process.platform === "win32") { console.log("SKIP on Windows"); process.exit(0); }
const T = mkdtempSync(join(tmpdir(), "tsm-bnode-"));
const nodeCopy = join(T, "node-copy", "node");
spawnSync("mkdir", ["-p", dirname(nodeCopy)]);
copyFileSync(process.execPath, nodeCopy); chmodSync(nodeCopy, 0o755);
writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false }));
const env = { ...process.env, TSM_LOG_MAX: "", TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_HERDR_SOCKET: "/tmp/no-herdr.sock", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "" };
const root = new URL("..", import.meta.url).pathname;
const tsm = join(root, "bin", "tsm.mjs");
const t = (...a) => spawnSync(process.execPath, [tsm, ...a], { env, encoding: "utf8", timeout: 60000 });
const rpc = (method, params = {}) => new Promise((res, rej) => { const s = net.createConnection(env.TSM_SOCKET); let b = ""; s.on("data", (d) => { b += d; if (b.includes("\n")) { s.destroy(); const j = JSON.parse(b); j.error ? rej(new Error(j.error.message)) : res(j.result); } }); s.on("error", rej); s.write(JSON.stringify({ id: 1, method, params }) + "\n"); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, good, detail = "") => { if (!good) ok = false; console.log(`${good ? "ok  " : "FAIL"} ${name}${good ? "" : ": " + detail}`); };
try {
  // Server started by the copied node (process.execPath of the server = nodeCopy).
  const srv = spawn(nodeCopy, [join(root, "src", "server.mjs")], { env, detached: true, stdio: "ignore" });
  srv.unref();
  for (let i = 0; i < 50; i++) { await sleep(100); try { await rpc("tsm.ping"); break; } catch { } }
  const p = t("new", "-d", "--", "sleep", "300").stdout.trim();
  const before = await rpc("tsm.ping");
  // Break that node: the running server keeps going, new processes from that path die.
  renameSync(nodeCopy, nodeCopy + ".real");
  writeFileSync(nodeCopy, "#!/bin/sh\necho 'dyld: Library not loaded: libllhttp.9.4.dylib' >&2\nexit 134\n"); chmodSync(nodeCopy, 0o755);
  const r = t("restart");
  check("live restart succeeds", r.status === 0, r.stdout + r.stderr);
  let after = null;
  for (let i = 0; i < 80; i++) { await sleep(150); try { after = await rpc("tsm.ping"); if (after.pid !== before.pid) break; } catch { } }
  check("a new server took over", after && after.pid !== before.pid, JSON.stringify({ before: before.pid, after: after?.pid }));
  const ls = JSON.parse(t("ls", "--json").stdout || "[]");
  check("the pane was kept", ls.some((x) => x.id === p), JSON.stringify(ls.map((x) => x.id)));
  // Both files: the suite runs with a small TSM_LOG_MAX, so the line may have rolled to .1.
  const log = ["server.log.1", "server.log"].map((f) => { try { return readFileSync(join(T, f), "utf8"); } catch { return ""; } }).join("");
  check("the log says which node it used and why", /node for new processes: .*does not start/.test(log), log.split("\n").slice(-8).join(" | "));
} finally { t("stop"); spawnSync("pkill", ["-f", T]); rmSync(T, { recursive: true, force: true }); }
console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);
