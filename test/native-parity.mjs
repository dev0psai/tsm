// The native CLI must print the same as the Node CLI, with the same exit code, for
// every command it handles. Throwaway tsm. Skipped when the binary isn't built.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync, symlinkSync, copyFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const NATIVE = process.env.TSM_NATIVE || join(root, "native/target/release/tsm");
if (!existsSync(NATIVE)) { console.log("SKIP native-parity: no", NATIVE); process.exit(0); }
const T = mkdtempSync(join(tmpdir(), "tsm-native-"));
writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false, defaultProfile: "sh", profiles: { sh: { argv: ["/bin/sh"] } } }));
const env = { ...process.env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_HERDR_SOCKET: "/tmp/no-herdr.sock", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "" };
const node = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env, encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
const nat = (...a) => spawnSync(NATIVE, a, { env: { ...env, TSM_NODE: process.execPath }, encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
let ok = true;
const ms = (f) => { const t = performance.now(); const r = f(); return [r, performance.now() - t]; };
const same = (label, a, b, norm = (s) => s) => {
  const good = a.status === b.status && norm(a.stdout) === norm(b.stdout) && norm(a.stderr) === norm(b.stderr);
  if (!good) ok = false;
  console.log(`${good ? "PASS" : "FAIL"} ${label}${good ? "" : `\n  node   [${a.status}] ${JSON.stringify(a.stdout)} ${JSON.stringify(a.stderr)}\n  native [${b.status}] ${JSON.stringify(b.stdout)} ${JSON.stringify(b.stderr)}`}`);
};
try {
  node("status");
  const p = node("new", "-d", "-C", T, "-n", "parity").stdout.trim();
  // Commands that change state: run each with both, compare what they print and how they exit.
  const pN = node("new", "-d", "-C", T, "-n", "made by node", "--", "sleep", "300000"), pX = nat("new", "-d", "-C", T, "-n", "made by native", "--", "sleep", "300000");
  same("new -d prints a pane id", { ...pN, stdout: pN.stdout.replace(/p\d+/, "P") }, { ...pX, stdout: pX.stdout.replace(/p\d+/, "P") });
  const gx = JSON.parse(node("get", pX.stdout.trim(), "--json").stdout);
  if (gx.name !== "made by native" || gx.cwd !== T || gx.argv.join(" ") !== "sleep 300000") { ok = false; console.log("FAIL new: native-made pane", JSON.stringify({ name: gx.name, cwd: gx.cwd, argv: gx.argv })); } else console.log("PASS new: name, cwd, argv as given");
  const sN = node("split", p), sX = nat("split", p, "-v");
  same("split prints a pane id", { ...sN, stdout: sN.stdout.replace(/p\d+/, "P") }, { ...sX, stdout: sX.stdout.replace(/p\d+/, "P") });
  same("send", node("send", p, "echo", "NODE-SENT"), nat("send", p, "echo", "NATIVE-SENT"));
  same("send --no-enter", node("send", p, "x", "--no-enter"), nat("send", p, "y", "--no-enter"));
  same("keys", node("keys", p, "ctrl+u"), nat("keys", p, "ctrl+u"));
  same("keys usage error", node("keys", p), nat("keys", p));
  same("wait-output match", node("wait-output", p, "NATIVE-SENT$", "--timeout", "5"), nat("wait-output", p, "NATIVE-SENT$", "--timeout", "5"));
  same("wait-output timeout (124)", node("wait-output", p, "NEVER-APPEARS", "--timeout", "1"), nat("wait-output", p, "NEVER-APPEARS", "--timeout", "1"));
  same("wait-output -i", node("wait-output", p, "native-sent$", "-i", "--timeout", "5"), nat("wait-output", p, "native-sent$", "-i", "--timeout", "5"));
  same("wait-output usage", node("wait-output", p), nat("wait-output", p));
  same("wait --for idle", node("wait", p, "--for", "idle", "--timeout", "2"), nat("wait", p, "--for", "idle", "--timeout", "2"));
  same("rename", node("rename", p, "renamed", "once"), nat("rename", p, "renamed", "twice"));
  same("capture", node("capture", p, "--lines", "3"), nat("capture", p, "--lines", "3"));
  same("get --json", node("get", p, "--json"), nat("get", p, "--json"), (s) => s.replace(/"(activity|changed)": \d+/g, ""));
  same("ls", node("ls"), nat("ls"), (s) => s.replace(/\s+\d+[smhd]\s+/g, " T "));
  same("ls --json", node("ls", "--json"), nat("ls", "--json"), (s) => s.replace(/"(activity|changed)": \d+/g, ""));
  same("bad pane error", node("send", "p999", "x"), nat("send", "p999", "x"));
  same("kill", node("kill", pN.stdout.trim()), nat("kill", pX.stdout.trim()));
  // Speed: what an agent pays per call
  const t = (f) => { const v = []; for (let i = 0; i < 9; i++) v.push(ms(f)[1]); v.sort((a, b) => a - b); return v[4].toFixed(1); };
  console.log(`speed (median of 9): send node ${t(() => node("send", p, "x", "--no-enter"))} ms, native ${t(() => nat("send", p, "x", "--no-enter"))} ms; ` +
    `wait-output node ${t(() => node("wait-output", p, "x", "--timeout", "2"))} ms, native ${t(() => nat("wait-output", p, "x", "--timeout", "2"))} ms`);
  // Installed layout, no node on PATH (a non-interactive ssh shell, tsm msg from another
  // machine): the native tsm falls back to the Node CLI with the node next to the package.
  if (process.platform !== "win32") {
    const I = join(T, "prefix"), pkg = join(I, "lib", "node_modules", "tsm");
    mkdirSync(join(pkg, "native", "target", "release"), { recursive: true }); mkdirSync(join(I, "bin"), { recursive: true });
    for (const d of ["bin", "src", "package.json", "node_modules"]) symlinkSync(join(root, d), join(pkg, d));
    copyFileSync(NATIVE, join(pkg, "native", "target", "release", "tsm")); chmodSync(join(pkg, "native", "target", "release", "tsm"), 0o755);
    symlinkSync(process.execPath, join(I, "bin", "node"));
    const r = spawnSync(join(pkg, "native", "target", "release", "tsm"), ["--version"], { env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 20000 });
    const good = r.status === 0 && /^tsm \d/.test(r.stdout);
    if (!good) ok = false;
    console.log(`${good ? "PASS" : "FAIL"} no node on PATH: uses the prefix's node${good ? "" : ` [${r.status}] ${r.stdout} ${r.stderr}`}`);
  }
} catch (e) { ok = false; console.log("ERROR", e.stack); }
finally { node("stop"); rmSync(T, { recursive: true, force: true }); }
console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);
