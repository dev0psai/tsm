// No LLM calls: a fake agent speaks the same herdr socket protocol and OSC
// sequences tim-agent uses. Each run uses its own TSM_DIR / socket.
import { test, before, after } from "node:test";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import assert from "node:assert/strict";
import { mkdtempSync as mkdtempSyncFs, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync, statSync as statSyncFs, existsSync as existsSyncFs, cpSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash as createHashT } from "node:crypto";

const root = fileURLToPath(new URL("..", import.meta.url));
// Throwaway dirs made by THIS process (mkdtempSync below is wrapped): removed at the end,
// after stopping a server a failed test left running in one. 27 per run were left behind (7,755 dirs, 6.2 GB by 2026-12-25).
// Only our own: a second test run sharing /tmp (the ci and release jobs on one runner)
// lost its dir mid-test when this matched every new "tsm-*" folder.
const madeDirs = [];
const mkdtempSync = (prefix) => { const d = mkdtempSyncFs(prefix); madeDirs.push(d); return d; };
const dir = mkdtempSync(join(tmpdir(), "tsm-test-"));
const sessions = join(dir, "sessions");
const env = { ...process.env, TSM_TAP: "", TSM_PANE: "", TSM_SOUND_PLAYER: "true", TSM_DIR: dir, TSM_SOCKET: join(dir, "s.sock"), TSM_SESSIONS: sessions, TSM_CONFIG: join(dir, "config.json"), TSM_HERDR_SOCKET: join(dir, "no-herdr.sock") };
const tsm = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env, encoding: "utf8", timeout: 30000 });

// Fake agent: reports session + states over HERDR_SOCKET_PATH, like HerdrReporter.
const fake = join(dir, "fake-agent.mjs");
writeFileSync(fake, `import net from "node:net";
const send = (method, params) => new Promise((r) => { const s = net.createConnection(process.env.HERDR_SOCKET_PATH);
  s.on("connect", () => s.write(JSON.stringify({ id: "x", method, params: { pane_id: process.env.HERDR_PANE_ID, agent: "fake", ...params } }) + "\\n"));
  s.on("data", () => { s.destroy(); r(); }); s.on("error", r); });
process.stdout.write("\\x1b[?2004hfake> ");
await send("pane.report_agent_session", { agent_session_path: process.env.FAKE_SESSION });
await send("pane.report_agent", { state: "idle", resume_argv: ["fake", "--session", "abc"] });
process.stdin.setRawMode?.(true);
let line = "";
process.stdin.on("data", async (d) => {
  for (const ch of d.toString()) {
    if (ch !== "\\r") { line += ch; continue; }
    const cmd = line.replace(/\\x1b\\[20[01]~/g, ""); line = "";
    process.stdout.write("\\r\\ngot: " + cmd + "\\r\\n");
    await send("pane.report_agent", { state: "working" });
    if (cmd === "ask") { process.stdout.write("\\x1b]7501;state=blocked:app=fake:msg=" + Buffer.from("Allow it?").toString("base64") + "\\x1b\\\\"); continue; }
    if (cmd === "y" || cmd === "quit") { if (cmd === "quit") process.exit(0); }
    await new Promise((r) => setTimeout(r, 300));
    process.stdout.write("answer: " + cmd.toUpperCase() + "\\r\\nfake> ");
    await send("pane.report_agent", { state: "idle" });
  }
});
`);

before(() => {
  mkdirSync(join(sessions, "--tmp-proj--"), { recursive: true });
  const s = (id, cwd, lines) => writeFileSync(join(sessions, "--tmp-proj--", `2026-12-01T00-00-00-000Z_${id}.jsonl`), lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
  s("aaaa1111-0000-0000-0000-000000000001", "/tmp/proj", [
    { type: "session", version: 3, id: "aaaa1111-0000-0000-0000-000000000001", timestamp: "2026-12-01T00:00:00Z", cwd: "/tmp/proj" },
    { type: "message", message: { role: "user", content: "<memories>skip me</memories>" } },
    { type: "message", message: { role: "user", content: "fix the kubernetes ingress" } },
    { type: "message", message: { role: "assistant", model: "main", content: [{ type: "text", text: "ok" }], usage: { input: 10, output: 5, cacheRead: 1000, cacheWrite: 0 } } },
    { type: "session_info", name: "ingress work" },
  ]);
  s("bbbb2222-0000-0000-0000-000000000002", "/tmp/other", [
    { type: "session", version: 3, id: "bbbb2222-0000-0000-0000-000000000002", timestamp: "2026-12-02T00:00:00Z", cwd: "/tmp/other" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "write a terraform module" }] } },
  ]);
  writeFileSync(env.TSM_CONFIG, JSON.stringify({ profiles: { fake: { argv: [process.execPath, fake], env: { FAKE_SESSION: join(sessions, "--tmp-proj--", "2026-12-01T00-00-00-000Z_aaaa1111-0000-0000-0000-000000000001.jsonl") } } }, defaultProfile: "fake", answers: { fake: { approve: ["y", "\r"], deny: ["n", "\r"] } }, sidebar: { sort: "manual" } })); // UI tests click rows by position (manual order); the sorted order has its own test
});

after(() => {
  if (process.env.TSM_KEEP_TEST_DIR) return;
  for (const d of madeDirs) {
    if (d === dir) continue; // the shared one: the next after()
    try {
      if (!existsSyncFs(d)) continue;
      // The instance's folder is the throwaway dir or one inside it (e.g. tsm-reexec-*/state).
      for (const t of [d, ...readdirSync(d, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => join(d, x.name))]) {
        const sock = ["s.sock", "tsm.sock"].map((f) => join(t, f)).find((f) => existsSyncFs(f));
        if (sock) spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), "stop"], { env: { ...env, TSM_DIR: t, TSM_SOCKET: sock, TSM_PANE: "" }, timeout: 10000 });
      }
      rmSync(d, { recursive: true, force: true });
    } catch { }
  }
});
after(() => { tsm("stop"); if (process.env.TSM_KEEP_TEST_DIR) console.error("kept", dir); else rmSync(dir, { recursive: true, force: true }); });

test("keySeq encodes prefix keys", async () => {
  const { keySeq } = await import("../src/common.mjs");
  assert.equal(keySeq("ctrl+]"), "\x1d");
  assert.equal(keySeq("ctrl+a"), "\x01");
  assert.equal(keySeq("alt+1"), "\x1b1");
});

test("fit pads and truncates by display width", async () => {
  const { fit, strWidth } = await import("../src/common.mjs");
  assert.equal(fit("abc", 5), "abc  ");
  assert.equal(strWidth(fit("abcdefgh", 5)), 5);
  assert.equal(strWidth(fit("日本語テキスト", 6)), 6);
});

test("session index: name, first prompt (skips injected context), tokens, search", () => {
  const r = tsm("sessions", "--json");
  assert.equal(r.status, 0, r.stderr);
  const all = JSON.parse(r.stdout);
  assert.equal(all.length, 2);
  const a = all.find((e) => e.id.startsWith("aaaa"));
  assert.equal(a.name, "ingress work");
  assert.equal(a.first, "fix the kubernetes ingress");
  assert.equal(a.tokens, 1015);
  assert.equal(a.model, "main");
  const hit = JSON.parse(tsm("sessions", "terraform", "--json").stdout);
  assert.deepEqual(hit.map((e) => e.id.slice(0, 4)), ["bbbb"]);
  assert.equal(JSON.parse(tsm("sessions", "kubernetes proj", "--json").stdout).length, 1);
});

test("pane lifecycle: herdr reports, prompt, wait, capture, OSC blocked, answer", () => {
  const id = tsm("new", "-d", "-n", "f1", "-p", "hello").stdout.trim();
  assert.match(id, /^p\d+$/);
  let w = tsm("wait", id, "--for", "working", "--timeout", "10");
  assert.equal(w.stdout.trim(), "working");
  w = tsm("wait", id, "--for", "done,idle", "--timeout", "10");
  assert.equal(w.status, 0, w.stdout);
  assert.match(tsm("capture", id).stdout, /answer: HELLO/);
  const ls = JSON.parse(tsm("ls", "--json").stdout).find((p) => p.id === id);
  assert.equal(ls.agent, "fake");
  assert.equal(ls.sessionId, "aaaa1111-0000-0000-0000-000000000001");
  assert.equal(ls.name, "f1");
  assert.deepEqual(ls.resume, ["fake", "--session", "abc"]);
  assert.equal(ls.tokens, 1015);

  tsm("send", id, "ask");
  w = tsm("wait", id, "--for", "blocked", "--timeout", "10");
  assert.equal(w.stdout.trim(), "blocked: Allow it?");
  assert.equal(tsm("approve").stdout.trim(), `approved ${id}`);
  w = tsm("wait", id, "--for", "done,idle", "--timeout", "10");
  assert.equal(w.status, 0);
  assert.match(tsm("capture", id).stdout, /answer: Y/);
});

test("keyBytes: named keys, ctrl/alt combos, literal fallback", async () => {
  const { keyBytes } = await import("../src/common.mjs");
  assert.equal(keyBytes("Enter"), "\r");
  assert.equal(keyBytes("down"), "\x1b[B");
  assert.equal(keyBytes("ctrl+c"), "\x03");
  assert.equal(keyBytes("alt+x"), "\x1bx");
  assert.equal(keyBytes("f5"), "\x1b[15~");
  assert.equal(keyBytes("q"), "q");
});

test("get, keys, wait-output, capture --lines", () => {
  const id = tsm("new", "-d", "-n", "k1").stdout.trim();
  let r = tsm("wait-output", id, "fake>", "--timeout", "10");
  assert.equal(r.status, 0, r.stderr);
  const g = JSON.parse(tsm("get", id, "--json").stdout);
  assert.equal(g.id, id);
  assert.equal(g.agent, "fake");
  // keys: type "hi" as keys, then Enter as a named key
  assert.equal(tsm("keys", id, "h", "i", "enter").status, 0);
  r = tsm("wait-output", id, "answer: HI", "--timeout", "10");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "answer: HI");
  const last = tsm("capture", id, "--lines", "1").stdout.trim().split("\n");
  assert.equal(last.length, 1);
  assert.match(last[0], /fake>/);
  r = tsm("wait-output", id, "never-appears", "--timeout", "1");
  assert.equal(r.status, 124);
  assert.equal(tsm("keys", id).status, 1, "usage error without keys");
  tsm("kill", id);
});

test("mouse: drag the sidebar border and the spaces split; saved in ui.json", async () => {
  const { readFileSync, existsSync } = await import("node:fs");
  const m = (c, x, y, r) => `\x1b[<${c};${x};${y}${r ? "m" : "M"}`;
  const steps = [{ sleep: 800 },
    { keys: m(0, 31, 10, 0), sleep: 150 }, { keys: m(32, 50, 10, 0), sleep: 150 }, { keys: m(0, 50, 10, 1), sleep: 500 },
    { keys: m(0, 49, 10, 0), sleep: 150 }, { keys: m(32, 49, 10, 0), sleep: 150 }, { keys: m(0, 49, 10, 1), sleep: 500, show: "s" }];
  const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a"], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "140", ROWS: "30" }, encoding: "utf8", timeout: 30000 });
  const ui = join(dir, "ui.json");
  assert.ok(existsSync(ui), r.stdout + r.stderr);
  assert.equal(JSON.parse(readFileSync(ui, "utf8")).sidebarWidth, 49);
  // The │ is drawn at the new column on every pane row.
  const line = r.stdout.split("\n").find((l) => l.includes("│"));
  assert.equal([...line].indexOf("│"), 49, line);
});

test("layout tree: split, remove, neighbours, resize, sanitize", async () => {
  const L = await import("../src/layout.mjs");
  let t = L.split("p1", "p1", "p2", "h");
  t = L.split(t, "p2", "p3", "v");
  assert.deepEqual(L.leaves(t), ["p1", "p2", "p3"]);
  const r = L.compute(t, { x: 0, y: 0, w: 101, h: 29 });
  const at = Object.fromEntries(r.panes.map((p) => [p.id, p]));
  assert.equal(at.p1.w + 1 + at.p2.w, 101, "one │ column between");
  assert.equal(at.p2.h + 1 + at.p3.h, 29, "one ─ row between");
  assert.equal(L.neighbor(t, "p1", "right", { x: 0, y: 0, w: 100, h: 30 }), "p2");
  assert.equal(L.neighbor(t, "p3", "up", { x: 0, y: 0, w: 100, h: 30 }), "p2");
  assert.equal(L.neighbor(t, "p3", "left", { x: 0, y: 0, w: 100, h: 30 }), "p1");
  assert.deepEqual(L.remove(t, "p2"), { dir: "h", ratio: 0.5, a: "p1", b: "p3" });
  const w = L.compute(L.resizeBy(t, "p1", "h", 10, { x: 0, y: 0, w: 101, h: 30 }), { x: 0, y: 0, w: 101, h: 30 }).panes[0].w;
  assert.equal(w, 60);
  assert.equal(L.sanitize({ dir: "x" }), null);
  assert.equal(L.sanitize({ dir: "h", a: "p1", b: { dir: "v", a: null, b: "p2" } }).b, "p2");
});

test("split CLI: split, layout, swap, resize, unsplit; kill closes the gap", () => {
  const a = tsm("new", "-d", "-n", "s-left", "--", "sleep", "60").stdout.trim();
  const b = tsm("split", a, "-n", "s-right", "--", "sleep", "60").stdout.trim();
  const c = tsm("split", b, "-v", "-n", "s-low", "--", "sleep", "60").stdout.trim();
  let L = JSON.parse(tsm("layout", a, "--json").stdout);
  assert.deepEqual(L.tree, { dir: "h", ratio: 0.5, a, b: { dir: "v", ratio: 0.5, a: b, b: c } });
  assert.equal(tsm("swap", a, c).status, 0);
  L = JSON.parse(tsm("layout", a, "--json").stdout);
  assert.equal(L.tree.a, c);
  assert.equal(tsm("resize-pane", c, "-x", "-10").status, 0);
  assert.ok(JSON.parse(tsm("layout", a, "--json").stdout).tree.ratio < 0.5);
  tsm("kill", b);
  L = JSON.parse(tsm("layout", a, "--json").stdout);
  assert.deepEqual([L.tree.a, L.tree.b], [c, a], "killed pane's sibling takes its place");
  tsm("unsplit", c);
  assert.equal(JSON.parse(tsm("layout", a, "--json").stdout).tree, null, "single pane = no split");
  assert.equal(tsm("split", a, "--with", a).status, 1);
  tsm("kill", a); tsm("kill", c);
});

test("split view: attached client draws both panes; click focuses; typing goes there", () => {
  const a = tsm("new", "-d", "-n", "v-left", "--", "/bin/sh").stdout.trim();
  const b = tsm("split", a, "-n", "v-right", "--", "/bin/sh").stdout.trim();
  tsm("send", a, "echo LEFT-MARK"); tsm("send", b, "echo RIGHT-MARK");
  // Both shells printed their mark before the window draws (a busy CI runner was slower than 1.2 s).
  assert.equal(tsm("wait-output", a, "^LEFT-MARK$", "--timeout", "15").status, 0, "left shell up");
  assert.equal(tsm("wait-output", b, "^RIGHT-MARK$", "--timeout", "15").status, 0, "right shell up");
  const m = (c, x, y, r) => `\x1b[<${c};${x};${y}${r ? "m" : "M"}`;
  // Sidebar 30 + │ => pane area starts at col 32 (1-based). Right pane: past the middle.
  const steps = [{ sleep: 1200, show: "both" }, { keys: m(0, 110, 10, 0) + m(0, 110, 10, 1), sleep: 600 }, { keys: "echo TYPED-RIGHT\r", sleep: 800 }];
  const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "140", ROWS: "30" }, encoding: "utf8", timeout: 30000 });
  const row = r.stdout.split("\n").find((l) => l.includes("LEFT-MARK") && !l.includes("echo"));
  assert.ok(row && /RIGHT-MARK/.test(row), "one screen row shows both panes:\n" + r.stdout);
  assert.match(tsm("capture", b, "--all").stdout, /^TYPED-RIGHT$/m);
  assert.doesNotMatch(tsm("capture", a, "--all").stdout, /^TYPED-RIGHT$/m);
  tsm("kill", a); tsm("kill", b);
});

test("split view: an unfocused pane's new output and its wheel scroll show up (its painted rows are cached)", () => {
  // Three panes, focus on the left one throughout. The top-right pane has a few lines only, so
  // new output lands without scrolling it: its scroll position stays, and only dropping the
  // cached rows on output shows the new line. The bottom-right pane is full, for the wheel.
  const a = tsm("new", "-d", "-n", "c-left", "--", "/bin/sh").stdout.trim();
  const b = tsm("split", a, "-n", "c-short", "--", "/bin/sh").stdout.trim();
  const c = tsm("split", b, "-v", "-n", "c-long", "--", "/bin/sh").stdout.trim();
  tsm("send", b, "clear; echo SHORT-START");
  tsm("send", c, "for i in $(seq 1 60); do echo SCROLL-$i; done; echo LONG-DONE");
  assert.equal(tsm("wait-output", b, "^SHORT-START$", "--timeout", "15").status, 0, "short pane up");
  assert.equal(tsm("wait-output", c, "^LONG-DONE$", "--timeout", "15").status, 0, "long pane up");
  const m = (k, x, y, r) => `\x1b[<${k};${x};${y}${r ? "m" : "M"}`;
  const send = (p, cmd) => `"${process.execPath}" "${join(root, "bin/tsm.mjs")}" send ${p} '${cmd}'`;
  // drive.mjs prints each run command into its output; the marks are put together by the
  // shell, so only the pane's real output contains them.
  const steps = [
    { sleep: 1200, show: "before" },
    { run: send(b, 'X=SECOND; echo "$X-MARK"'), sleep: 1200, show: "after-output" },
    // Output printed with a delay, landing between frames caused by typing in the left pane.
    { run: send(b, 'sleep 0.4; X=THIRD; echo "$X-MARK"'), keys: "a", sleep: 150 },
    { keys: "b", sleep: 150 }, { keys: "c", sleep: 150 }, { keys: "d", sleep: 150 }, { keys: "\x7f\x7f\x7f\x7f", sleep: 900, show: "between-frames" },
    // Wheel up over the long pane (bottom right): 4 x 3 lines.
    { keys: m(64, 110, 24, 0).repeat(4), sleep: 800, show: "wheeled" },
  ];
  const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "140", ROWS: "30" }, encoding: "utf8", timeout: 40000 });
  const [before, afterOut, between, wheeled] = r.stdout.split(/^---- /m).slice(1);
  assert.ok(before && afterOut && between && wheeled, "four screens:\n" + r.stdout.slice(0, 1500));
  assert.match(before, /│SHORT-START/, "short pane drawn:\n" + before);
  assert.doesNotMatch(before, /│SECOND-MARK/);
  assert.match(afterOut, /│SECOND-MARK/, "new output in the unfocused pane reached the screen:\n" + afterOut);
  assert.match(between, /│THIRD-MARK/, "output that arrived between frames reached the screen:\n" + between);
  const last = (s) => Math.max(...[...s.matchAll(/SCROLL-(\d+)/g)].map((x) => +x[1]));
  assert.ok(last(wheeled) < last(between), `wheel scrolled the unfocused pane (last visible ${last(between)} -> ${last(wheeled)})`);
  tsm("kill", a); tsm("kill", b); tsm("kill", c);
});

test("synchronized output: the client does not paint a pane mid-frame (?2026h ... ?2026l), like herdr", () => {
  // A TUI that clears the screen inside its synchronized bracket and takes a while to draw the
  // new frame: the window must keep the old screen until ?2026l (no half-drawn frame).
  const prog = join(dir, "sync-prog.mjs");
  writeFileSync(prog, `process.stdout.write("BEFORE-FRAME\\n");
setTimeout(() => { process.stdout.write("\\x1b[?2026h\\x1b[2J\\x1b[H\\x1b[31mHALF-FRAME\\n"); setTimeout(() => { process.stdout.write("\\x1b[H\\x1b[0mAFTER-FRAME\\n\\x1b[?2026l"); }, 4000); }, 1200);
setTimeout(() => process.exit(0), 9000);
`);
  const a = tsm("new", "-d", "-n", "sync-a", "--", process.execPath, prog).stdout.trim();
  assert.equal(tsm("wait-output", a, "^BEFORE-FRAME$", "--timeout", "15").status, 0, "first frame printed");
  // drive.mjs attaches after 1.5 s; the bracket is open from 1.2 s to 5.2 s after the pane started.
  const steps = [{ until: "BEFORE-FRAME", sleep: 700, show: "mid" }, { sleep: 4000, show: "closed" }];
  const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "120", ROWS: "24" }, encoding: "utf8", timeout: 40000 });
  const [mid, closed] = r.stdout.split(/^---- /m).slice(1);
  assert.ok(mid && closed, "two screens shown:\n" + r.stdout.slice(0, 1500));
  assert.match(mid, /BEFORE-FRAME/, "mid-frame screen still shows the old frame");
  assert.doesNotMatch(mid, /HALF-FRAME|AFTER-FRAME/, "nothing of the open bracket is painted");
  assert.match(closed, /AFTER-FRAME/, "after ?2026l the new frame is shown");
  tsm("kill", a);
});

test("sidebar sorts spaces by state (working, done, older; newest first) unless sidebar.sort is manual", async () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-sort-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, tabBar: false }));
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const call = (method, params) => new Promise((res, rej) => { const s = net.createConnection(e.TSM_SOCKET); let b = ""; s.on("data", (d) => { b += d; if (b.includes("\n")) { s.destroy(); res(JSON.parse(b)); } }); s.on("error", rej); s.write(JSON.stringify({ id: 1, method, params }) + "\n"); });
  // Manual order: aaa-idle, bbb-done, ccc-work, ddd-done2 (created in that order).
  const mk = (name) => { const w = t("ws", "new", name, "--no-pane", "-C", T).stdout.trim(); return t("new", "-w", w, "-d", "-n", name + "-p", "--", "sleep", "300").stdout.trim(); };
  const pa = mk("aaa-idle"), pb = mk("bbb-done"), pc = mk("ccc-work"), pd = mk("ddd-done2");
  const report = (p, state) => call("pane.report_agent", { pane_id: p, agent: "fake", state });
  await report(pa, "idle"); await report(pb, "working"); await report(pd, "working"); await report(pc, "working");
  await new Promise((r) => setTimeout(r, 50));
  await report(pb, "idle");                         // bbb finishes (unseen -> done)
  await new Promise((r) => setTimeout(r, 50));
  await report(pd, "idle");                         // ddd finishes later: newest done
  await new Promise((r) => setTimeout(r, 900));     // working -> idle needs 0.7 s to count
  const shot = () => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", pa], { env: { ...e, STEPS: JSON.stringify([{ sleep: 1500, show: "s" }]), COLS: "120", ROWS: "40" }, encoding: "utf8", timeout: 30000 }).stdout;
  const order = (out) => out.split("\n").map((l) => l.slice(0, 31)).map((l) => (/(WORKING|DONE|OLDER)/.exec(l) || /(aaa-idle|bbb-done|ccc-work|ddd-done2)/.exec(l) || [])[1]).filter(Boolean).slice(0, 8);
  const sorted = order(shot());
  assert.deepEqual(sorted.slice(0, 7), ["WORKING", "ccc-work", "DONE", "ddd-done2", "bbb-done", "OLDER", "aaa-idle"], "sections and newest-first:\n" + sorted.join(" "));
  // Off switch: the manual order, no dividers.
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, tabBar: false, sidebar: { sort: "manual" } }));
  const manual = order(shot());
  assert.deepEqual(manual.slice(0, 4), ["aaa-idle", "bbb-done", "ccc-work", "ddd-done2"], "manual order:\n" + manual.join(" "));
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("sidebar lists agents of every space, grouped; header click switches to current space only", () => {
  const a = mkdtempSync(join(tmpdir(), "tsm-alla-")), b = mkdtempSync(join(tmpdir(), "tsm-allb-"));
  const x = tsm("new", "-d", "-C", a, "-n", "ag-in-a", "--", "sleep", "60").stdout.trim();
  const y = tsm("new", "-d", "-C", b, "-n", "ag-in-b", "--", "sleep", "60").stdout.trim();
  const m = (c, cx, cy, r) => `\x1b[<${c};${cx};${cy}${r ? "m" : "M"}`;
  const ui = join(dir, "ui.json");
  writeFileSync(ui, JSON.stringify({ agents: "all", spacesFrac: 0.1 }));
  const run = (steps) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", x], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "140", ROWS: "40" }, encoding: "utf8", timeout: 30000 }).stdout;
  let out = run([{ sleep: 1200, show: "all" }]);
  assert.match(out, /ag-in-a/, out);
  assert.match(out, /ag-in-b/, "agent of the other space is listed too");
  // Click the "agents" title row: only the current space's agents.
  const titleRow = out.split("\n").findIndex((l) => /^ agents\b/.test(l)); // row index in output = screen row (line 0 is the ---- header)
  out = run([{ sleep: 1200 }, { keys: m(0, 3, titleRow, 0) + m(0, 3, titleRow, 1), sleep: 600, show: "space" }]);
  assert.equal(JSON.parse(require("node:fs").readFileSync(ui, "utf8")).agents, "space");
  const after = out.split("---- space")[1] || "";
  assert.match(after, /ag-in-a/);
  assert.doesNotMatch(after, /ag-in-b/, "other space hidden in current-space mode");
  tsm("kill", x); tsm("kill", y);
});

test("killing the last pane of a space (C-\\ x) keeps the space on screen with a start card; s starts a shell there", () => {
  const a = mkdtempSync(join(tmpdir(), "tsm-ema-")), b = mkdtempSync(join(tmpdir(), "tsm-emb-"));
  const x = tsm("new", "-d", "-C", a, "-n", "lonely", "--", "/bin/sh").stdout.trim();
  const y = tsm("new", "-d", "-C", b, "-n", "elsewhere", "--", "sleep", "60").stdout.trim();
  const wsA = JSON.parse(tsm("get", x, "--json").stdout).ws;
  const steps = [{ sleep: 1200 }, { keys: "\x1cx", sleep: 1500, show: "card" }, { keys: "s", sleep: 1500 }];
  const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", x], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "140", ROWS: "30" }, encoding: "utf8", timeout: 30000 });
  assert.match(r.stdout, /no panes/, r.stdout);
  assert.match(r.stdout, /\[ Enter \]\s+new /);
  const inA = JSON.parse(tsm("ls", "--json").stdout).filter((p) => p.ws === wsA);
  assert.equal(inA.length, 1, "s started a shell in the emptied space");
  tsm("kill", inA[0].id); tsm("kill", y);
});

test("empty-space card is clickable: [ x ] closes the space at once, no yes/no (mouse)", () => {
  const a = mkdtempSync(join(tmpdir(), "tsm-cx-"));
  const keep = tsm("new", "-d", "-C", a, "-n", "keep", "--", "sleep", "60").stdout.trim();
  const ws = tsm("ws", "new", "clickme", "--no-pane").stdout.trim();
  const drive = (steps) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", keep], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "100", ROWS: "40" }, encoding: "utf8", timeout: 30000 }).stdout;
  // Where things are on screen: the space row in the sidebar, then the card's [ x ] line.
  const scr = (out, tag) => out.split(`---- ${tag}`)[1].split("\n").slice(1);
  const first = scr(drive([{ sleep: 1200, show: "s" }]), "s");
  const row = first.findIndex((l) => /^ . clickme/.test(l)) + 1;
  assert.ok(row > 0, first.join("\n"));
  const click = (x, y) => ({ keys: `\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`, sleep: 900 });
  const card = scr(drive([{ sleep: 1200 }, { ...click(5, row), show: "card" }]), "card");
  const xRow = card.findIndex((l) => l.includes("[ x ]")) + 1;
  assert.ok(xRow > 0, card.join("\n"));
  const out = drive([{ sleep: 1200 }, click(5, row), { ...click(50, xRow), show: "after" }]);
  assert.doesNotMatch(out, / yes {3}no/, "no yes/no prompt");
  assert.ok(!JSON.parse(tsm("ws", "ls", "--json").stdout).some((w) => w.id === ws), "clicking [ x ] closed it");
  tsm("kill", keep);
});

test("tsm stop from inside one of the server's own panes refuses without --force", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-guard-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_PANE: "" };
  const run = (extra, ...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: { ...e, ...extra }, encoding: "utf8", timeout: 20000 });
  const p = run({}, "new", "-d", "-C", T, "--", "sleep", "60").stdout.trim();
  const r = run({ TSM_PANE: p }, "stop");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refusing/);
  assert.match(run({}, "status").stdout, /running pid/, "server still up");
  assert.equal(run({ TSM_PANE: p }, "stop", "--force").status, 0);
  assert.match(run({}, "status").stdout, /not running/);
});

test("+ ws: the name box sits at the end of the spaces list, where the new space appears", () => {
  const a = mkdtempSync(join(tmpdir(), "tsm-addws-"));
  const keep = tsm("new", "-d", "-C", a, "-n", "addfirst", "--", "sleep", "60").stdout.trim();
  const drive = (steps) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", keep], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "100", ROWS: "30" }, encoding: "utf8", timeout: 30000 }).stdout;
  const scr = (out, tag) => out.split(`---- ${tag}`)[1].split("\n").slice(1);
  const btn = scr(drive([{ sleep: 1200, show: "s" }]), "s").findIndex((l) => l.startsWith(" + ws")) + 1;
  assert.ok(btn > 0);
  const click = { keys: `\x1b[<0;3;${btn}M\x1b[<0;3;${btn}m`, sleep: 600 };
  const typing = scr(drive([{ sleep: 1200 }, click, { keys: "znewws", sleep: 500, show: "t" }]), "t");
  const box = typing.findIndex((l) => l.startsWith(" + znewws"));
  const names = typing.slice(1, box).filter((l) => /^ . \S/.test(l));
  assert.ok(box > 1, typing.join("\n"));
  assert.ok(names.length > 0, "spaces are listed above the box");
  const ws = JSON.parse(tsm("ws", "ls", "--json").stdout);
  assert.match(names.at(-1), new RegExp(` ${ws.at(-1).name.slice(0, 10).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "the row just above the box is the last space");
  const after = scr(drive([{ sleep: 1200 }, click, { keys: "znewws\r", sleep: 1200, show: "a" }]), "a");
  assert.equal(JSON.parse(tsm("ws", "ls", "--json").stdout).at(-1).name, "znewws", "created last");
  assert.ok(after.some((l) => / znewws/.test(l)));
  for (const p of JSON.parse(tsm("ls", "--json").stdout).filter((p) => p.name === "znewws" || p.id === keep)) tsm("kill", p.id);
});

test("agent quits -> shell; exit in that shell closes the pane and its (now empty) space", async () => {
  const a = mkdtempSync(join(tmpdir(), "tsm-exitws-"));
  const x = tsm("new", "-d", "-C", a, "-n", "exitws", "-P", "fake").stdout.trim();
  const ws = JSON.parse(tsm("get", x, "--json").stdout).ws;
  const keep = tsm("new", "-d", "-C", mkdtempSync(join(tmpdir(), "tsm-exitws-other-")), "-n", "elsewhere", "--", "sleep", "60").stdout.trim();
  assert.notEqual(JSON.parse(tsm("get", keep, "--json").stdout).ws, ws, "other pane is in another space");
  await new Promise((r) => setTimeout(r, 1500));
  tsm("send", x, "quit");
  let shell = false;
  for (let i = 0; i < 40 && !shell; i++) { await new Promise((r) => setTimeout(r, 250)); shell = JSON.parse(tsm("get", x, "--json").stdout || "{}").profile === "shell"; }
  assert.ok(shell, "agent quit left a shell");
  assert.ok(JSON.parse(tsm("ws", "ls", "--json").stdout).some((w) => w.id === ws), "space still there with the shell");
  // The login shell needs a moment before it reads input (zsh startup files).
  tsm("send", x, "echo READY-EXIT");
  assert.equal(tsm("wait-output", x, "^READY-EXIT$", "--timeout", "15").status, 0, "shell is up");
  tsm("send", x, "exit");
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) { await new Promise((r) => setTimeout(r, 250)); gone = !JSON.parse(tsm("ws", "ls", "--json").stdout).some((w) => w.id === ws); }
  assert.ok(gone, "exit in the last pane closed the space");
  tsm("kill", keep);
});

test("herdr API on tsm's socket: ping, lists, create, read, errors with codes", async () => {
  const call = (method, params = {}) => new Promise((res, rej) => {
    const sk = net.createConnection(env.TSM_SOCKET); let b = "";
    sk.on("data", (d) => { b += d; if (b.includes("\n")) { sk.destroy(); res(JSON.parse(b)); } });
    sk.on("error", rej); sk.write(JSON.stringify({ id: "t", method, params }) + "\n");
  });
  const pong = await call("ping");
  assert.equal(pong.result.type, "pong"); assert.equal(pong.result.protocol, 22);
  const cr = await call("workspace.create", { label: "hapi", cwd: tmpdir(), focus: false });
  assert.equal(cr.result.type, "workspace_created");
  const pid = cr.result.root_pane.pane_id, wid = cr.result.workspace.workspace_id;
  for (const [m, t] of [["workspace.list", "workspace_list"], ["pane.list", "pane_list"], ["tab.list", "tab_list"], ["agent.list", "agent_list"], ["session.snapshot", "session_snapshot"]]) assert.equal((await call(m)).result.type, t, m);
  const ws = (await call("workspace.get", { workspace_id: wid })).result.workspace;
  for (const k of ["workspace_id", "label", "number", "focused", "active_tab_id", "pane_count", "tab_count", "agent_status"]) assert.ok(k in ws, k);
  const pi = (await call("pane.get", { pane_id: pid })).result.pane;
  for (const k of ["pane_id", "terminal_id", "workspace_id", "tab_id", "focused", "agent_status", "revision"]) assert.ok(k in pi, k);
  assert.equal((await call("pane.read", { pane_id: pid, source: "recent" })).result.type, "pane_read");
  const nf = await call("pane.get", { pane_id: "p99999" });
  assert.equal(nf.error.code, "pane_not_found");
  assert.equal((await call("plugin.list")).error.code, "unsupported_method");
  await call("workspace.close", { workspace_id: wid });
});

// TSM_TEST_HERDR=/path/to/herdr: run the herdr CLI tests with another build (a preview).
const HERDR_BIN = process.env.TSM_TEST_HERDR || "herdr";
test("herdr CLI drives tsm (HERDR_SOCKET_PATH = tsm socket)", { skip: spawnSync(HERDR_BIN, ["--version"]).status !== 0 && "herdr not installed" }, () => {
  const h = (...a) => spawnSync(HERDR_BIN, a, { env: { ...env, HERDR_SOCKET_PATH: env.TSM_SOCKET }, encoding: "utf8", timeout: 20000 });
  assert.match(h("status", "server").stdout, /protocol_compatible: yes/);
  const cr = JSON.parse(h("workspace", "create", "--cwd", tmpdir(), "--label", "hcli", "--no-focus").stdout);
  const pid = cr.result.root_pane.pane_id;
  assert.equal(h("pane", "run", pid, "echo HCLI-$((6*7))").status, 0);
  const w = h("pane", "wait-output", pid, "--match", "HCLI-42", "--timeout", "10000");
  assert.equal(w.status, 0, w.stderr);
  assert.match(h("pane", "read", pid, "--source", "recent").stdout, /HCLI-42/);
  const bad = h("pane", "get", "p99999");
  assert.notEqual(bad.status, 0); assert.match(bad.stderr + bad.stdout, /pane_not_found/);
  h("workspace", "close", cr.result.workspace.workspace_id);
});

test("state.json: an unreadable file is kept in state-backups/ before it is overwritten", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-bad-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_PANE: "" };
  const run = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 20000 });
  writeFileSync(join(T, "state.json"), "{not json");
  run("new", "-d", "-C", T, "--", "sleep", "30");
  spawnSync("sleep", ["0.8"]);
  const keep = readdirSync(join(T, "state-backups"));
  assert.equal(keep.length, 1);
  assert.equal(readFileSync(join(T, "state-backups", keep[0]), "utf8"), "{not json");
  assert.ok(JSON.parse(readFileSync(join(T, "state.json"), "utf8")).panes.length >= 1, "new state written after the copy");
  run("stop");
});

// PATH for a test that runs `tsm update`: only the sandbox's tsm, no real
// install (update writes into every tsm on PATH, and the real one can sit
// next to node). node and npm come from a private bin with links; git, sh,
// rsync… from the other PATH dirs that have no tsm.
const sandboxPath = (box, ...first) => {
  const nb = join(box, "nodebin"); mkdirSync(nb, { recursive: true });
  for (const x of ["node", "npm", "npx"]) { const f = join(dirname(process.execPath), x); if (existsSyncFs(f) && !existsSyncFs(join(nb, x))) require("node:fs").symlinkSync(require("node:fs").realpathSync(f), join(nb, x)); }
  const keep = (process.env.PATH || "").split(":").filter((d) => d && !existsSyncFs(join(d, "tsm")));
  return [...first, nb, ...keep].join(":");
};
test("release cycle: tsm update installs the newer release (sha256 checked) into the npm install + live restart; pane keeps running", () => {
  // A release install of the working tree as version X, a "GitHub release" X+1 served by a fake gh.
  const W = mkdtempSync(join(tmpdir(), "tsm-rel-"));
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const [a, b, c] = pkg.version.split(".").map(Number);
  const next = `${a}.${b}.${c + 1}`;
  const pack = (version, dest) => {
    const src = join(W, `src-${version}`);
    execFileSync("rsync", ["-a", "--exclude", "node_modules", "--exclude", ".git", "--exclude", "test", `${root}/`, `${src}/`]);
    writeFileSync(join(src, "package.json"), JSON.stringify({ ...pkg, version }, null, 2));
    execFileSync("npm", ["pack", "--silent", "--pack-destination", dest], { cwd: src });
    return join(dest, `tsm-${version}.tgz`);
  };
  const prefix = join(W, "prefix"), rel = join(W, "release");
  mkdirSync(rel, { recursive: true });
  const cur = pack(pkg.version, W);
  execFileSync("npm", ["i", "-g", "--prefix", prefix, "--no-audit", "--no-fund", cur], { stdio: "ignore", timeout: 300000 });
  const tgz = pack(next, rel);
  writeFileSync(`${tgz}.sha256`, `${execFileSync("shasum", ["-a", "256", tgz], { encoding: "utf8" }).split(" ")[0]}  tsm-${next}.tgz\n`);
  // A local "GitHub" (no gh, no login: tsm downloads releases over https): the releases API
  // answers the tag, /<repo>/releases/download/<tag>/<file> serves the files. In a child
  // process: this test blocks in spawnSync. gh on PATH must not be used: a fake one fails.
  const bin = join(W, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'gh must not be used' >&2; exit 1\n", { mode: 0o755 });
  const portFile = join(W, "port");
  const srv = spawn(process.execPath, ["-e", `const h=require("http"),f=require("fs"),p=require("path");const s=h.createServer((q,r)=>{if(q.url.startsWith("/repos/")){r.setHeader("content-type","application/json");return r.end(JSON.stringify([{tag_name:"v${next}"}]))}const m=/\\/releases\\/download\\/[^/]+\\/([^/?]+)$/.exec(q.url);const file=m&&p.join(${JSON.stringify(rel)},m[1]);if(!file||!f.existsSync(file)){r.statusCode=404;return r.end()}r.end(f.readFileSync(file))});s.listen(0,"127.0.0.1",()=>f.writeFileSync(${JSON.stringify(portFile)},String(s.address().port)))`], { stdio: "ignore" });
  srv.unref(); process.once("exit", () => srv.kill()); // gone even when an assertion fails
  for (let i = 0; i < 50 && !existsSyncFs(portFile); i++) spawnSync("sleep", ["0.1"]);
  const gh = `http://127.0.0.1:${readFileSync(portFile, "utf8")}`;
  const T = mkdtempSync(join(tmpdir(), "tsm-relsrv-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_PANE: "", TSM_TAP: "", TSM_GITHUB_URL: gh, TSM_GITHUB_API: gh, XDG_CACHE_HOME: join(W, "cache"), PATH: sandboxPath(W, bin, join(prefix, "bin")) };
  const U = (...x) => spawnSync(join(prefix, "bin", "tsm"), x, { env: e, encoding: "utf8", timeout: 120000 });
  // Guard: the user's real tsm installs must come out of this test untouched.
  const realInstalls = (process.env.PATH || "").split(":").map((d) => join(d, "tsm")).filter((f) => existsSyncFs(f)).map((f) => { try { const r = require("node:fs").realpathSync(f); return [r, readFileSync(join(dirname(dirname(r)), "package.json"), "utf8")]; } catch { return [f, ""]; } });
  assert.equal(U("--version").stdout.trim(), `tsm ${pkg.version}`);
  const nw = U("new", "-d", "-C", T, "--", "sh", "-c", "while true; do echo tick; sleep 0.3; done");
  assert.equal(nw.status, 0, `new failed: ${nw.stderr} ${nw.error || ""}`);
  const p = nw.stdout.trim();
  const g0 = U("get", p, "--json");
  assert.equal(g0.status, 0, `new: ${p} / get: ${g0.stderr}`);
  const pid0 = JSON.parse(g0.stdout).pid;
  assert.match(U("version").stdout, new RegExp(`v${next} is available`));
  const up = U("update");
  assert.equal(up.status, 0, up.stderr);
  assert.match(up.stdout, new RegExp(`updated ${pkg.version} → ${next}`));
  assert.equal(U("--version").stdout.trim(), `tsm ${next}`);
  assert.equal(JSON.parse(U("get", p, "--json").stdout).pid, pid0, "pane kept its process");
  assert.match(U("version").stdout, /up to date/);
  // A tampered tarball is refused.
  writeFileSync(`${tgz}.sha256`, `${"0".repeat(64)}  tsm-${next}.tgz\n`);
  const bad = U("update", "--force");
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /checksum mismatch/);
  for (const [f, pj] of realInstalls) { let now = ""; try { now = readFileSync(join(dirname(dirname(require("node:fs").realpathSync(f))), "package.json"), "utf8"); } catch { } assert.equal(now, pj, `real install ${f} untouched`); }
  U("stop"); srv.kill();
});

test("restart (handoff) twice: exactly one client process stays on the terminal, and typing still reaches the pane", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-ho2-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_PANE: "" };
  const cli = join(root, "bin/tsm.mjs");
  const p = spawnSync(process.execPath, [cli, "new", "-d", "-C", T, "--", "/bin/sh"], { env: e, encoding: "utf8" }).stdout.trim();
  const restart = `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} restart`;
  const steps = [
    { sleep: 1500, procs: true },
    { run: restart, sleep: 2500, procs: true },
    { run: restart, sleep: 2500, procs: true },
    { keys: "echo TYPED-$((20+3))\r", sleep: 1200, show: "after" },
  ];
  const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", p], { env: { ...e, STEPS: JSON.stringify(steps), COLS: "120", ROWS: "30" }, encoding: "utf8", timeout: 60000 });
  const counts = [...r.stdout.matchAll(/^PROCS (\d+)/gm)].map((m) => Number(m[1]));
  assert.equal((r.stdout.match(/restarted: pid/g) || []).length, 2, r.stdout);
  assert.deepEqual(counts, [1, 1, 1], `client processes on the pty after attach, 1st and 2nd restart:\n${r.stdout.slice(0, 2000)}`);
  assert.match(r.stdout.split("---- after")[1] || "", /TYPED-23/, "keys reach the pane after two handoffs");
  spawnSync(process.execPath, [cli, "stop"], { env: e });
});

test("sound settings: defaults, change, per-agent off; kept in sound.json", () => {
  let r = JSON.parse(tsm("sound", "--json").stdout);
  assert.equal(r.enabled, true);
  assert.equal(r.done, "Glass");
  tsm("sound", "off");
  assert.equal(JSON.parse(tsm("sound", "--json").stdout).enabled, false);
  tsm("sound", "on");
  tsm("sound", "volume", "0.3");
  tsm("sound", "agent", "claude", "off");
  r = JSON.parse(tsm("sound", "--json").stdout);
  assert.equal(r.volume, 0.3);
  assert.equal(r.agents.claude, "off");
  const saved = JSON.parse(require("node:fs").readFileSync(join(dir, "sound.json"), "utf8"));
  assert.equal(saved.volume, 0.3);
  assert.equal(tsm("sound", "agent", "claude").status, 1, "usage error");
});

test("screen detection: manifest TOML + regions + gates match herdr's semantics", async () => {
  const d = await import("../src/detect.mjs");
  const m = d.parseToml(`id = "x"\naliases = ["x-cli"]\n[[rules]]\nid = "w"\nstate = "working"\npriority = 900\nregion = "bottom_non_empty_lines(2)"\nany = [\n  { contains = ["Esc to interrupt"] },\n  { line_regex = ['^\\s*\\x{2733} '] },\n]\nnot = [ { contains = ["do you want"] } ]\n[[rules]]\nid = "b"\nstate = "blocked"\npriority = 950\nregex = ['''\n(?imx) do \\s+ you \\s+ want  # verbose\n''']\n`);
  assert.equal(m.rules.length, 2);
  assert.deepEqual(m.aliases, ["x-cli"]);
  assert.equal(d.rustRegex("(?i)\\x{2733}a\\z").test("\u2733A"), true);
  assert.equal(d.rustRegex("abc\\z").test("abc\n"), false);
  assert.equal(d.region({ screen: "a\n\nb\n\nc\n" }, "bottom_non_empty_lines(2)"), "b\n\nc\n");
  assert.equal(d.region({ screen: "x\n───\n> hi\n───\nfoot" }, "prompt_box_body"), "> hi");
  assert.equal(d.region({ screen: "x\n───\n> hi\n───\nfoot" }, "above_prompt_box"), "x");
  assert.equal(d.region({ screen: "", title: "T" }, "osc_title"), "T");
});

test("events.subscribe: herdr envelope, current state on subscribe, created/closed, output match", async () => {
  const net = require("node:net");
  const a = tsm("new", "-d", "-n", "ev-a", "--", "/bin/sh").stdout.trim();
  const got = [];
  const sub = (subs) => new Promise((res) => {
    const s = net.createConnection(env.TSM_SOCKET); let b = "", first = true;
    s.on("connect", () => s.write(JSON.stringify({ id: 7, method: "events.subscribe", params: { subscriptions: subs } }) + "\n"));
    s.on("data", (d) => { b += d; let i; while ((i = b.indexOf("\n")) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); if (first) { first = false; assert.equal(m.result.type, "subscription_started"); res(s); } else got.push(m); } });
  });
  const s = await sub([{ type: "pane.agent_status_changed" }, { type: "pane.created" }, { type: "pane.closed" }, { type: "pane.output_matched", pane_id: a, match: { type: "regex", value: "^EV=\\d+$" } }]);
  const b = tsm("new", "-d", "-n", "ev-b", "--", "sleep", "60").stdout.trim();
  // The shell must be reading input before the command is typed (dash on Linux starts with no prompt delay guarantees).
  tsm("send", a, "echo READY-$((1+1))");
  assert.equal(tsm("wait-output", a, "^READY-2$", "--timeout", "10").status, 0, "shell up");
  tsm("send", a, "echo EV=$((40+2))");
  tsm("kill", b);
  // Wait for the events (up to 10 s) instead of a fixed 1.2 s: a busy CI runner was slower.
  for (let k = 0; k < 100 && !(got.some((e) => e.event === "pane.output_matched") && got.some((e) => e.event === "pane.closed" && e.data.pane_id === b)); k++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 300)); // a duplicate match would arrive in this window
  s.destroy();
  assert.ok(got.some((e) => e.event === "pane.agent_status_changed" && e.data.pane_id === a), "current state sent on subscribe");
  assert.ok(got.some((e) => e.event === "pane.created" && e.data.pane_id === b));
  assert.ok(got.some((e) => e.event === "pane.closed" && e.data.pane_id === b));
  const m = got.filter((e) => e.event === "pane.output_matched");
  assert.deepEqual(m.map((e) => e.data.line), ["EV=42"], "only the output line, once");
  assert.equal(tsm("events", "--type", "nope.event").status, 1);
  tsm("kill", a);
});

test("split extras: swap by direction, ansi read, TERM_PROGRAM, nested guard", () => {
  const a = tsm("new", "-d", "-n", "sx-a", "--", "/bin/sh").stdout.trim();
  const b = tsm("split", a, "-n", "sx-b", "--", "/bin/sh").stdout.trim();
  // swap by direction through the API used by C-\ { / }
  const net = require("node:net");
  const call = (method, params) => new Promise((res) => { const s = net.createConnection(env.TSM_SOCKET); let buf = ""; s.on("connect", () => s.write(JSON.stringify({ id: 1, method, params }) + "\n")); s.on("data", (d) => { buf += d; if (buf.includes("\n")) { s.destroy(); res(JSON.parse(buf)); } }); });
  return call("tsm.swapDir", { pane: a, dir: "right" }).then((r) => {
    assert.equal(r.result.ok, true);
    assert.equal(JSON.parse(tsm("layout", a, "--json").stdout).tree.a, b, "b is now on the left");
    tsm("send", a, "printf '\\033[31mRED\\033[0m %s\\n' \"$TERM_PROGRAM\"");
    spawnSync("sleep", ["0.6"]);
    assert.match(tsm("capture", a, "--ansi").stdout, /\x1b\[[0-9;]*31m.*RED/);
    assert.match(tsm("capture", a).stdout, /^RED tsm$/m, "TERM_PROGRAM=tsm in panes");
    tsm("kill", a); tsm("kill", b);
  });
});

test("copy mode: search, line select, yank to clipboard; drag select; double-click word; mouse apps keep the mouse", { skip: process.platform !== "darwin" && "pbcopy only on macOS" }, () => {
  const pb = () => spawnSync("pbpaste", { encoding: "utf8" }).stdout;
  const saved = pb();
  const a = tsm("new", "-d", "-n", "cpy", "--", "/bin/sh").stdout.trim();
  tsm("send", a, "clear; for i in $(seq 1 40); do echo \"row-$i x\"; done; echo \"word one.two-three end\"");
  spawnSync("sleep", ["1"]);
  const run = (steps) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "120", ROWS: "24" }, encoding: "utf8", timeout: 30000 }).stdout;
  try {
    run([{ sleep: 1200 }, { keys: "\x1c[", sleep: 300 }, { keys: "?row-30\r", sleep: 300 }, { keys: "Vj", sleep: 200 }, { keys: "y", sleep: 500 }]);
    assert.equal(pb(), "row-30 x\nrow-31 x");
    // Find the screen row of the last line, then double-click its middle word.
    const scr = run([{ sleep: 1200, show: "s" }]).split("\n");
    const row = scr.findIndex((l) => l.includes("word one.two-three end")); // index == screen row (line 0 is the header)
    const col = scr[row].indexOf("one.two-three") + 3;
    const m = (c, x, y, r) => `\x1b[<${c};${x};${y}${r ? "m" : "M"}`;
    run([{ sleep: 1200 }, { keys: m(0, col, row, 0) + m(0, col, row, 1), sleep: 100 }, { keys: m(0, col, row, 0) + m(0, col, row, 1), sleep: 500 }]);
    assert.equal(pb(), "one.two-three");
    // Drag across "word" (4 cells) copies just that.
    const w0 = scr[row].indexOf("word") + 1;
    run([{ sleep: 1200 }, { keys: m(0, w0, row, 0), sleep: 60 }, { keys: m(32, w0 + 2, row, 0), sleep: 60 }, { keys: m(32, w0 + 3, row, 0), sleep: 60 }, { keys: m(0, w0 + 3, row, 1), sleep: 500 }]);
    assert.equal(pb(), "word");
  } finally { spawnSync("pbcopy", { input: saved }); tsm("kill", a); }
});

test("tabs: own layout per tab, survive restart, empty tab goes away; screen history restored", () => {
  // Profile panes come back on restart, so this test uses a shell profile.
  const cfg = JSON.parse(require("node:fs").readFileSync(env.TSM_CONFIG, "utf8"));
  cfg.profiles.shx = { argv: ["/bin/sh"] };
  writeFileSync(env.TSM_CONFIG, JSON.stringify(cfg));
  tsm("reload");
  const d = mkdtempSync(join(tmpdir(), "tsm-tab-"));
  const a = tsm("new", "-d", "-P", "shx", "-C", d, "-n", "t-main").stdout.trim();
  const ws = JSON.parse(tsm("get", a, "--json").stdout).ws;
  const b = tsm("split", a, "-P", "shx").stdout.trim();
  const [tab2, c] = tsm("tab", "new", "-w", ws, "-n", "logs", "-P", "shx").stdout.trim().split(" ");
  const e = tsm("split", c, "-v", "-P", "shx").stdout.trim();
  tsm("send", c, "echo HIST-MARK-77");
  spawnSync("sleep", ["0.6"]);
  const tabs = () => JSON.parse(tsm("tab", "ls", "-w", ws, "--json").stdout);
  assert.deepEqual(tabs().map((t) => [t.name, t.panes.length]), [["tab 1", 2], ["logs", 2]]);
  assert.equal(JSON.parse(tsm("layout", a, "--json").stdout).tree.dir, "h");
  assert.equal(JSON.parse(tsm("layout", c, "--json").stdout).tree.dir, "v");
  tsm("stop");
  assert.deepEqual(tabs().map((t) => [t.name, t.panes.length]), [["tab 1", 2], ["logs", 2]], "tabs + panes back after restart");
  assert.equal(JSON.parse(tsm("layout", c, "--json").stdout).tree.dir, "v", "tab layout back");
  spawnSync("sleep", ["0.5"]);
  const hist = tsm("capture", c, "--all").stdout;
  assert.match(hist, /^HIST-MARK-77$/m, "screen history restored");
  assert.match(hist, /restored from before restart/);
  for (const p of JSON.parse(tsm("ls", "--json").stdout).filter((p) => p.tab === tab2)) tsm("kill", p.id);
  assert.deepEqual(tabs().map((t) => t.name), ["tab 1"], "empty tab removed");
  for (const p of JSON.parse(tsm("ls", "--json").stdout).filter((p) => p.ws === ws)) tsm("kill", p.id);
  void b; void e;
});

test("live cwd: cd in a pane is followed (poll + OSC 7); split/tab open there; folder-named space follows, typed name stays", () => {
  const cfg = JSON.parse(require("node:fs").readFileSync(env.TSM_CONFIG, "utf8"));
  cfg.profiles.shx = { argv: ["/bin/sh"] };
  writeFileSync(env.TSM_CONFIG, JSON.stringify(cfg));
  tsm("reload");
  const R = require("node:fs").realpathSync(mkdtempSync(join(tmpdir(), "tsm-cwd-")));
  for (const d of ["start", "repo/sub"]) require("node:fs").mkdirSync(join(R, d), { recursive: true });
  require("node:fs").mkdirSync(join(R, "repo/.git"));
  const a = tsm("new", "-d", "-P", "shx", "-C", join(R, "start")).stdout.trim();
  const get = (id) => JSON.parse(tsm("get", id, "--json").stdout);
  const ws = get(a).ws;
  const spaceName = () => tsm("ls").stdout.split("\n").find((l) => l.startsWith(ws + " "));
  assert.match(spaceName(), /start/);
  tsm("send", a, `cd ${join(R, "repo/sub")}`);
  for (let i = 0; i < 20 && get(a).cwd !== join(R, "repo/sub"); i++) spawnSync("sleep", ["0.25"]);
  assert.equal(get(a).cwd, join(R, "repo/sub"), "poll picked up the cd");
  assert.match(spaceName(), /\brepo\b/, "space named after the git repo it is in now");
  const s = tsm("split", a, "-P", "shx").stdout.trim();
  assert.equal(get(s).cwd, join(R, "repo/sub"), "split opens in the live folder");
  const t = tsm("tab", "new", "-w", ws, "-P", "shx").stdout.trim().split(" ")[1];
  assert.equal(get(t).cwd, join(R, "repo/sub"), "new tab too");
  // OSC 7 (what zsh/fish/pi report) moves it at once.
  tsm("send", a, `printf '\\033]7;file://h${join(R, "start")}\\033\\\\'`);
  for (let i = 0; i < 8 && get(a).cwd !== join(R, "start"); i++) spawnSync("sleep", ["0.1"]);
  assert.equal(get(a).cwd, join(R, "start"), "OSC 7 report");
  tsm("ws", "rename", ws, "typed");
  tsm("send", a, `cd ${join(R, "repo")}`);
  spawnSync("sleep", ["2.5"]);
  assert.match(spaceName(), /typed/, "a name you typed is kept");
  for (const p of JSON.parse(tsm("ls", "--json").stdout).filter((p) => p.ws === ws)) tsm("kill", p.id);
});

test("finder: fuzzy match ranks substring first; tsm find matches name, folder, tab; nothing -> exit 1", async () => {
  const { fuzzy } = await import("../src/common.mjs");
  assert.deepEqual(fuzzy("wtch", "watchface tweaks").idx, [0, 2, 3, 4]);
  assert.ok(fuzzy("face", "watchface").score > fuzzy("wf", "watchface").score, "substring beats scattered letters");
  assert.equal(fuzzy("xyz", "abc"), null);
  const d = mkdtempSync(join(tmpdir(), "tsm-find-"));
  require("node:fs").mkdirSync(join(d, "garmin-face"));
  const a = tsm("new", "-d", "-C", join(d, "garmin-face"), "-n", "watchface tweaks").stdout.trim();
  const ws = JSON.parse(tsm("get", a, "--json").stdout).ws;
  tsm("tab", "new", "-w", ws, "-n", "build logs", "--no-pane");
  const find = (...q) => JSON.parse(tsm("find", ...q, "--json").stdout);
  assert.equal(find("wtch")[0].id, a, "pane by name");
  assert.equal(find("garmin", "tweaks")[0].id, a, "words match different fields");
  assert.equal(find("build")[0].kind, "tab");
  // Something no name or path can contain (temp dir names are random letters, "zzzqqq" could match there).
  assert.equal(tsm("find", "§§§").status, 1);
  for (const p of JSON.parse(tsm("ls", "--json").stdout).filter((p) => p.ws === ws)) tsm("kill", p.id);
});

const rpc = (method, params) => new Promise((res, rej) => { const net = require("node:net");
  const s = net.createConnection(env.TSM_SOCKET); let b = "";
  s.on("connect", () => s.write(JSON.stringify({ id: 1, method, params }) + "\n"));
  s.on("data", (d) => { b += d; if (b.includes("\n")) { s.destroy(); const m = JSON.parse(b); m.error ? rej(new Error(m.error)) : res(m.result); } });
  s.on("error", rej);
});

test("sidebar data: git per space (branch, ahead, changed), working message, report_metadata labels with ttl", async () => {
  const R = require("node:fs").realpathSync(mkdtempSync(join(tmpdir(), "tsm-git-")));
  const g = (...a) => spawnSync("git", ["-C", R, ...a], { encoding: "utf8" });
  g("init", "-q", "-b", "fix/x"); g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "i");
  writeFileSync(join(R, "a.txt"), "1");
  const a = tsm("new", "-d", "-C", R, "-n", "gitpane", "--", "sleep", "60").stdout.trim();
  const ws = JSON.parse(tsm("get", a, "--json").stdout).ws;
  const list = () => rpc("tsm.list", {});
  let git = null;
  for (let i = 0; i < 30 && !git; i++) { git = (await list()).workspaces.find((w) => w.id === ws).git; if (!git) spawnSync("sleep", ["0.2"]); }
  assert.deepEqual([git.branch, git.changed], ["fix/x", 1]);
  await rpc("pane.report_agent", { pane_id: a, agent: "tim-agent", state: "working", message: "running npm test" });
  assert.equal((await list()).panes.find((p) => p.id === a).status, "running npm test");
  await rpc("pane.report_metadata", { pane_id: a, source: "t", state_labels: { working: "deploying" }, display_agent: "claude", ttl_ms: 400 });
  let p = (await list()).panes.find((x) => x.id === a);
  assert.deepEqual([p.status, p.displayAgent], ["deploying", "claude"]);
  spawnSync("sleep", ["0.6"]);
  p = (await list()).panes.find((x) => x.id === a);
  assert.deepEqual([p.status, p.displayAgent], ["running npm test", ""], "label expired");
  tsm("kill", a);
});

test("doctor finds typos and wrong types; config.set keeps the rest of the file; layout save/apply rebuilds tabs + splits", async () => {
  const fs = require("node:fs");
  const { checkConfig } = await import("../src/doctor.mjs");
  const bad = join(mkdtempSync(join(tmpdir(), "tsm-doc-")), "c.json");
  writeFileSync(bad, JSON.stringify({ soundd: {}, sound: { volume: "loud" }, bindings: { q: "detatch" }, profiles: { y: { cmd: "ls" } }, defaultProfile: "nope" }));
  const probs = checkConfig(bad).map((p) => `${p.level} ${p.path}`);
  for (const want of ["warn soundd", "error sound.volume", "warn bindings.q", "error profiles.y", "error defaultProfile"]) assert.ok(probs.includes(want), `${want} in ${probs}`);
  assert.match(checkConfig(bad).find((p) => p.path === "soundd").msg, /did you mean "sound"/);
  assert.deepEqual(checkConfig(env.TSM_CONFIG), [], "test config is clean");
  // config.set: one key written, others (and unknown comment keys) kept.
  const before = JSON.parse(fs.readFileSync(env.TSM_CONFIG, "utf8"));
  await rpc("tsm.config.set", { key: "sidebar.git", value: false });
  const after = JSON.parse(fs.readFileSync(env.TSM_CONFIG, "utf8"));
  assert.equal(after.sidebar.git, false);
  assert.deepEqual(after.profiles, before.profiles);
  await rpc("tsm.config.set", { key: "sidebar.git", value: null });
  assert.equal(JSON.parse(fs.readFileSync(env.TSM_CONFIG, "utf8")).sidebar?.git, undefined, "null removes it");
  // layout save / apply
  const d = mkdtempSync(join(tmpdir(), "tsm-lo-"));
  const a = tsm("new", "-d", "-C", d, "-n", "lo-a", "--", "sleep", "60").stdout.trim();
  const ws = JSON.parse(tsm("get", a, "--json").stdout).ws;
  const b = tsm("split", a, "-n", "lo-b", "--", "sleep", "60").stdout.trim();
  tsm("split", b, "-v", "-n", "lo-c", "--", "sleep", "60");
  const file = join(d, "lo.json");
  tsm("layout", "save", file, "-w", ws);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.tabs[0].tree.dir, "h");
  assert.equal(saved.tabs[0].tree.b.dir, "v");
  const [ws2, ...made] = tsm("layout", "apply", file, "-n", "lo copy").stdout.trim().split(" ");
  assert.equal(made.length, 3);
  const lay = JSON.parse(tsm("layout", "-w", ws2, "--json").stdout).tree;
  assert.equal(lay.dir, "h"); assert.equal(lay.b.dir, "v");
  assert.deepEqual(made.map((id) => JSON.parse(tsm("get", id, "--json").stdout).name), ["lo-a", "lo-b", "lo-c"]);
  for (const p of JSON.parse(tsm("ls", "--json").stdout).filter((p) => p.ws === ws || p.ws === ws2)) tsm("kill", p.id);
});

test("worktrees: create (new + existing branch) under the repo space, list, open by path, dirty remove refused, remove keeps branch", () => {
  const fs = require("node:fs");
  const R = fs.realpathSync(mkdtempSync(join(tmpdir(), "tsm-wt-")));
  const g = (cwd, ...a) => spawnSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" });
  g(R, "init", "-q", "-b", "main", "app"); g(join(R, "app"), "commit", "-q", "--allow-empty", "-m", "i"); g(join(R, "app"), "branch", "old");
  const cfg = JSON.parse(fs.readFileSync(env.TSM_CONFIG, "utf8"));
  cfg.worktrees = { directory: join(R, "wt") };
  writeFileSync(env.TSM_CONFIG, JSON.stringify(cfg)); tsm("reload");
  const a = tsm("new", "-d", "-C", join(R, "app"), "-n", "app", "--", "sleep", "60").stdout.trim();
  const ws = JSON.parse(tsm("get", a, "--json").stdout).ws;
  const mk = (...x) => { const r = tsm("worktree", "create", "-w", ws, ...x, "--no-pane", "--json"); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const n1 = mk("-b", "fix/one"), n2 = mk("-b", "old");
  assert.equal(n1.path, join(R, "wt", "app", "fix-one"));
  assert.equal(g(n2.path, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim(), "old", "existing branch checked out");
  const order = JSON.parse(tsm("ws", "ls", "--json").stdout).map((w) => w.id);
  assert.deepEqual(order.slice(order.indexOf(ws), order.indexOf(ws) + 3), [ws, n1.workspace.id, n2.workspace.id], "right after the repo space");
  const l = JSON.parse(tsm("worktree", "ls", "-C", join(R, "app"), "--json").stdout).worktrees;
  assert.equal(l.find((w) => w.branch === "fix/one").workspace, n1.workspace.id);
  g(join(R, "app"), "worktree", "add", "-q", join(R, "out"), "-b", "feat/x");
  const o = JSON.parse(tsm("worktree", "open", "--path", join(R, "out"), "--no-pane", "--json").stdout);
  assert.equal(o.workspace.name, "app:feat/x");
  assert.equal(o.workspace.worktree.parent, ws);
  writeFileSync(join(n1.path, "dirty.txt"), "x");
  assert.equal(tsm("worktree", "remove", "-w", n1.workspace.id).status, 1, "dirty refused");
  assert.equal(tsm("worktree", "remove", "-w", n1.workspace.id, "--force").status, 0);
  assert.ok(!fs.existsSync(n1.path));
  assert.match(g(join(R, "app"), "branch", "--list", "fix/one").stdout, /fix\/one/, "branch kept");
  for (const id of [n2.workspace.id, o.workspace.id]) tsm("worktree", "remove", "-w", id);
  tsm("kill", a);
});

test("remote machines: --machine runs commands through ssh + tsm bridge (fake ssh); bad target fails clearly", () => {
  const fs = require("node:fs");
  const d = mkdtempSync(join(tmpdir(), "tsm-rm-"));
  // Fake ssh: ignores options and host, runs the remote command locally against this test's server.
  const fakeSsh = join(d, "ssh");
  writeFileSync(fakeSsh, `#!/bin/sh
while [ $# -gt 1 ]; do case "$1" in -o) shift 2;; -*) shift;; *) host=$1; shift; break;; esac; done
[ "$host" = "nohost" ] && { echo "ssh: Could not resolve hostname nohost" >&2; exit 255; }
exec ${process.execPath} ${join(process.cwd(), "bin", "tsm.mjs")} bridge
`);
  fs.chmodSync(fakeSsh, 0o755);
  const renv = { ...env, PATH: `${d}:${process.env.PATH}`, TSM_DIR: join(d, "local"), TSM_SOCKET: join(d, "local.sock") };
  // The bridge runs with the remote env (this test's server); the client side has its own empty dir.
  writeFileSync(fakeSsh, fs.readFileSync(fakeSsh, "utf8").replace("exec ", `TSM_DIR=${env.TSM_DIR} TSM_SOCKET=${env.TSM_SOCKET} exec `));
  const run = (...a) => spawnSync(process.execPath, [join(process.cwd(), "bin", "tsm.mjs"), ...a], { env: renv, encoding: "utf8", timeout: 30000 });
  const id = run("--machine", "box", "new", "-d", "-n", "via-ssh", "--", "sleep", "60").stdout.trim();
  assert.match(id, /^p\d+$/);
  assert.ok(JSON.parse(tsm("ls", "--json").stdout).some((p) => p.id === id && p.name === "via-ssh"), "pane made on the 'remote' server");
  assert.ok(JSON.parse(run("--machine", "box", "ls", "--json").stdout).some((p) => p.id === id));
  const bad = run("--remote", "nohost", "ls");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /nohost|resolve/);
  tsm("kill", id);
});

test("parity: named sessions, capped logs, move_block + reordered event, observe stream, input-source helper", async () => {
  const fs = require("node:fs");
  // Named sessions: a separate server under HOME/.tsm/sessions/<name>.
  const home = mkdtempSync(join(tmpdir(), "tsm-home-"));
  fs.mkdirSync(join(home, ".config", "tsm"), { recursive: true });
  writeFileSync(join(home, ".config", "tsm", "config.json"), JSON.stringify({ autoStart: false, profiles: { sh: { argv: ["/bin/sh"] } }, defaultProfile: "sh" }));
  const henv = { ...env, HOME: home }; delete henv.TSM_DIR; delete henv.TSM_SOCKET; delete henv.TSM_CONFIG;
  const h = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: henv, encoding: "utf8", timeout: 20000 });
  assert.equal(h("--session", "work", "new", "-d", "-P", "sh", "-n", "w").status, 0);
  const ls = JSON.parse(h("session", "ls", "--json").stdout);
  assert.ok(ls.find((x) => x.name === "work" && x.running && x.panes === 1), JSON.stringify(ls));
  assert.ok(!ls.find((x) => x.name === "default").running, "default untouched");
  assert.match(h("session", "delete", "work").stdout, /deleted work/);
  assert.ok(!fs.existsSync(join(home, ".tsm", "sessions", "work")));
  // Capped logs roll over.
  const { logTo } = await import("../src/common.mjs");
  const lf = join(home, "x.log");
  const oldMax = process.env.TSM_LOG_MAX;
  process.env.TSM_LOG_MAX = "200";
  for (let i = 0; i < 20; i++) logTo(lf, "line " + "x".repeat(30));
  // Back: later tests' servers inherit this env (a 200-byte log rolls on every line).
  if (oldMax === undefined) delete process.env.TSM_LOG_MAX; else process.env.TSM_LOG_MAX = oldMax;
  assert.ok(fs.existsSync(lf + ".1"), "rolled to .1");
  // move_block + workspace.reordered
  const ids = [];
  for (const n of ["mb1", "mb2", "mb3"]) { const d = join(home, n); fs.mkdirSync(d); ids.push(JSON.parse(tsm("get", tsm("new", "-d", "-C", d, "-n", n, "--", "sleep", "60").stdout.trim(), "--json").stdout).ws); }
  const r = await rpc("workspace.move_block", { workspace_ids: [ids[2]], before_workspace_id: ids[0] });
  const ord = r.order.filter((x) => ids.includes(x));
  assert.deepEqual(ord, [ids[2], ids[0], ids[1]]);
  // observe: snapshot then live output
  const pane = JSON.parse(tsm("ls", "--json").stdout).find((p) => p.name === "mb1").id;
  const net = require("node:net");
  const got = await new Promise((res) => {
    const s = net.createConnection(env.TSM_SOCKET); let b = ""; const lines = [];
    s.on("connect", () => s.write(JSON.stringify({ id: 1, method: "tsm.observe", params: { pane } }) + "\n"));
    s.on("data", (d) => { b += d; let i; while ((i = b.indexOf("\n")) >= 0) { lines.push(JSON.parse(b.slice(0, i))); b = b.slice(i + 1); } if (lines.length >= 2) { s.destroy(); res(lines); } });
  });
  assert.equal(got[0].result.type, "observe_started");
  assert.equal(got[1].type, "snapshot");
  for (const p of JSON.parse(tsm("ls", "--json").stdout).filter((p) => /^mb\d$/.test(p.name))) tsm("kill", p.id);
  // macOS input-source helper builds and reads the current source.
  if (process.platform === "darwin" && fs.existsSync(join(root, "native", "tsm-input"))) {
    assert.match(spawnSync(join(root, "native", "tsm-input"), ["get"], { encoding: "utf8" }).stdout, /^com\.apple\./);
  }
});

test("tsm restart: live handoff keeps processes (same pid), screen, state; new server answers", () => {
  const a = tsm("new", "-d", "-n", "ho-count", "--", "sh", "-c", "i=0; while true; do i=$((i+1)); echo tick $i; sleep 0.3; done").stdout.trim();
  const b = tsm("new", "-d", "-n", "ho-sh", "--", "/bin/sh").stdout.trim();
  tsm("send", b, "HOVAR=kept; echo ok");
  spawnSync("sleep", ["1"]);
  const get = (id) => JSON.parse(tsm("get", id, "--json").stdout);
  const pidA = get(a).pid;
  const r = tsm("restart");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /restarted: pid \d+ → \d+/);
  spawnSync("sleep", ["1"]);
  assert.equal(get(a).pid, pidA, "same process");
  const ticks = () => Number((tsm("capture", a).stdout.match(/tick (\d+)/g) || ["tick 0"]).pop().split(" ")[1]);
  const t1 = ticks(); spawnSync("sleep", ["1"]); assert.ok(ticks() > t1, "still running and its output still arrives");
  tsm("send", b, "echo v=$HOVAR");
  spawnSync("sleep", ["0.5"]);
  assert.match(tsm("capture", b).stdout, /v=kept/, "shell state kept");
  for (const id of [a, b]) tsm("kill", id);
});

test("integrations install/uninstall swap herdr's hooks, keep settings; completion scripts parse and complete", () => {
  const fs = require("node:fs");
  const H = mkdtempSync(join(tmpdir(), "tsm-int-"));
  fs.mkdirSync(join(H, ".pi", "agent", "extensions"), { recursive: true }); fs.mkdirSync(join(H, ".claude", "hooks"), { recursive: true });
  writeFileSync(join(H, ".pi", "agent", "extensions", "herdr-agent-state.ts"), "// herdr");
  writeFileSync(join(H, ".claude", "settings.json"), JSON.stringify({ model: "x", hooks: { SessionStart: [{ matcher: "m", hooks: [{ type: "command", command: "bash '/h/herdr-agent-state.sh' session" }] }, { hooks: [{ type: "command", command: "other" }] }] } }));
  const ienv = { ...env, HOME: H, PI_CODING_AGENT_DIR: join(H, ".pi", "agent"), CLAUDE_CONFIG_DIR: join(H, ".claude") };
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: ienv, encoding: "utf8" });
  assert.equal(t("integration", "install").status, 0);
  assert.ok(fs.existsSync(join(H, ".pi", "agent", "extensions", "tsm-agent-state.ts")));
  assert.ok(!fs.existsSync(join(H, ".pi", "agent", "extensions", "herdr-agent-state.ts")), "herdr's pi hook moved aside");
  const st = JSON.parse(fs.readFileSync(join(H, ".claude", "settings.json"), "utf8"));
  assert.equal(st.model, "x", "other settings kept");
  const cmds = st.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(cmds.some((c) => /tsm-agent-state\.sh/.test(c)) && !cmds.some((c) => /herdr-agent-state/.test(c)) && cmds.includes("other"));
  assert.match(t("integration", "status").stdout, /✓ pi .*\n.*\n✓ claude/);
  t("integration", "uninstall", "pi");
  assert.ok(fs.existsSync(join(H, ".pi", "agent", "extensions", "herdr-agent-state.ts")), "herdr's put back");
  // completion
  const z = t("completion", "zsh").stdout;
  assert.match(z, /^#compdef tsm/);
  assert.equal(spawnSync("zsh", ["-n"], { input: z }).status, 0, "zsh parses");
  assert.equal(spawnSync("bash", ["-n"], { input: t("completion", "bash").stdout }).status, 0, "bash parses");
  assert.match(tsm("__complete", "panes").stdout + "x", /^(p\d+:.*\n)*x$/);
});

test("open: resuming a session already live focuses its pane, no duplicate", () => {
  // Earlier tests restart the server; make sure the session is live in a pane first.
  if (!JSON.parse(tsm("ls", "--json").stdout).some((p) => p.sessionId?.startsWith("aaaa1111"))) {
    const id = tsm("new", "-d", "-n", "f1").stdout.trim();
    tsm("wait-output", id, "fake>", "--timeout", "10");
  }
  const before = JSON.parse(tsm("ls", "--json").stdout).length;
  const r = tsm("open", "-d", "aaaa1111");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(tsm("ls", "--json").stdout).length, before);
});

test("pane refs: position, name, session prefix", () => {
  assert.match(tsm("capture", "1").stdout, /fake>/);
  assert.match(tsm("capture", "f1").stdout, /fake>/);
  assert.match(tsm("capture", "aaaa1111").stdout, /fake>/);
  assert.equal(tsm("capture", "nope").status, 1);
});

test("restore: restart brings panes back via resume argv only for agents", () => {
  tsm("new", "-d", "-n", "adhoc", "--", "sleep", "60");
  const state = () => JSON.parse(tsm("ls", "--json").stdout).map((p) => p.name).sort();
  assert.ok(state().includes("adhoc") && state().includes("f1"), String(state()));
  // The fake's resume argv ("fake ...") is not a real binary: restore must
  // log the failure and keep going, not crash the server.
  tsm("stop");
  const r = tsm("ls", "--json");
  assert.equal(r.status, 0, r.stderr);
  const names = JSON.parse(r.stdout).map((p) => p.name);
  assert.ok(!names.includes("adhoc"), "ad-hoc commands are not re-run");
});

test("an agent that quits leaves a shell in its pane (same folder); the shell's exit closes it; tsm kill closes at once", () => {
  const d = mkdtempSync(join(tmpdir(), "tsm-quit-"));
  const id = tsm("new", "-d", "-C", d, "-n", "q", "-p", "quit").stdout.trim();
  // The fake agent exits on "quit": the pane must stay, now running a shell.
  let p;
  for (let i = 0; i < 40; i++) { spawnSync("sleep", ["0.25"]); p = JSON.parse(tsm("ls", "--json").stdout).find((x) => x.id === id); if (p && !/fake-agent/.test(p.argv.join(" "))) break; }
  assert.ok(p, "pane still there after the agent quit");
  assert.doesNotMatch(p.argv.join(" "), /fake-agent/, "now a shell");
  assert.equal(p.agent, "");
  assert.equal(p.sessionId, "", "no longer bound to the agent's session");
  // A login shell takes a moment to show its prompt.
  tsm("send", id, "pwd; echo SHELL-OK");
  const wo = tsm("wait-output", id, "\\nSHELL-OK", "--timeout", "15");
  assert.equal(wo.status, 0, "SCREEN:\n" + tsm("capture", id, "--all").stdout + "\nLS:" + JSON.stringify(JSON.parse(tsm("ls", "--json").stdout).find((x) => x.id === id)));
  const out = tsm("capture", id).stdout;
  assert.match(out, /exited · shell in/);
  assert.match(out, /^SHELL-OK$/m);
  assert.ok(out.includes(require("node:fs").realpathSync(d)) || out.includes(d), "shell started in the pane's folder");
  // Typing exit in the shell closes the pane.
  tsm("send", id, "exit");
  for (let i = 0; i < 20 && JSON.parse(tsm("ls", "--json").stdout).some((x) => x.id === id); i++) spawnSync("sleep", ["0.25"]);
  assert.ok(!JSON.parse(tsm("ls", "--json").stdout).some((x) => x.id === id), "shell exit closed the pane");
  // tsm kill on an agent closes it, no shell left behind.
  const k = tsm("new", "-d", "-n", "k2", "--", "sleep", "60").stdout.trim();
  tsm("kill", k);
  spawnSync("sleep", ["0.4"]);
  assert.ok(!JSON.parse(tsm("ls", "--json").stdout).some((x) => x.id === k));
});

test("theme follows ta's setting, and setting it here writes ta's file", { skip: !process.env.PATH.split(":").some((d) => { try { return require("node:fs").existsSync(d + "/ta") || require("node:fs").existsSync(d + "/tim-agent"); } catch { return false; } }) && "tim-agent not installed" }, async () => {
  const settings = join(dir, "ta-settings.json");
  const env0 = { ...process.env, TA_SETTINGS: settings, TIM_AGENT_SETTINGS: settings }; // ta 0.9 reads TA_SETTINGS; older ta, TIM_AGENT_SETTINGS
  const t = await import("../src/theme.mjs");
  writeFileSync(settings, JSON.stringify({ theme: "light" }));
  const light = await t.taTheme(env0);
  assert.equal(light.name, "light");
  assert.match(light.colors.accent, /^#[0-9a-f]{6}$/);
  assert.equal(light.colors.barBg, "");
  await t.setTaTheme("dark", env0);
  assert.equal(JSON.parse(require("node:fs").readFileSync(settings, "utf8")).theme, "dark");
  assert.notEqual((await t.taTheme(env0)).colors.accent, light.colors.accent);
  await t.setTaTheme("ta", env0);
  assert.equal(JSON.parse(require("node:fs").readFileSync(settings, "utf8")).theme, undefined); // ta = default, key removed
  assert.equal((await t.currentSetting(env0)).name, "ta");
  // "tim" (ta's palette before ta 0.8.78) is still read and written as ta's default.
  writeFileSync(settings, JSON.stringify({ theme: "tim" }));
  assert.equal((await t.currentSetting(env0)).name, "ta");
  await t.setTaTheme("dark", env0); await t.setTaTheme("tim", env0);
  assert.equal(JSON.parse(require("node:fs").readFileSync(settings, "utf8")).theme, undefined);
  await assert.rejects(t.setTaTheme("nope", env0), /unknown theme/);
});

test("workspaces: grouped by folder, named spaces, rename, close", () => {
  const a = mkdtempSync(join(tmpdir(), "tsm-wsa-")), b = mkdtempSync(join(tmpdir(), "tsm-wsb-"));
  const n = (...x) => tsm("new", "-d", "-P", "fake", ...x).stdout.trim();
  n("-C", a, "-n", "x1"); n("-C", a, "-n", "x2"); n("-C", b, "-n", "y1");
  let ws = JSON.parse(tsm("ws", "--json").stdout);
  const wa = ws.find((w) => w.cwd === a || w.cwd.endsWith(a.split("/").pop()));
  assert.ok(wa, "workspace for folder a");
  assert.equal(wa.panes.length, 2, "same folder -> same workspace");
  const id = tsm("ws", "new", "named one", "-C", b).stdout.trim();
  ws = JSON.parse(tsm("ws", "--json").stdout);
  assert.equal(ws.find((w) => w.id === id).name, "named one");
  tsm("ws", "rename", id, "renamed");
  assert.equal(JSON.parse(tsm("ws", "--json").stdout).find((w) => w.id === id).name, "renamed");
  tsm("ws", "close", id);
  assert.ok(!JSON.parse(tsm("ws", "--json").stdout).some((w) => w.id === id));
});

test("import-herdr: dry run changes nothing; import parks panes; second import is a no-op", async () => {
  // The fake herdr runs in its own process: spawnSync below blocks this one.
  const hs = join(dir, "herdr.sock");
  const fake = join(dir, "fake-herdr.mjs");
  writeFileSync(fake, `
import net from "node:net";
const snap = { workspaces: [{ workspace_id: "wA", label: "video", number: 1 }], panes: [
  { pane_id: "wA:p1", workspace_id: "wA", agent: "tim-agent", tokens: { session: "cccccccc-0000-0000-0000-000000000003" }, cwd: ${JSON.stringify(tmpdir())} },
  { pane_id: "wA:p3", workspace_id: "wA", agent: "ta", tokens: { session: "cccccccc-0000-0000-0000-000000000004" }, cwd: ${JSON.stringify(tmpdir())} },
  { pane_id: "wA:p2", workspace_id: "wA", agent: null, cwd: ${JSON.stringify(tmpdir())} } ] };
net.createServer((c) => c.on("data", (d) => {
  const m = JSON.parse(String(d).split("\\n")[0]);
  const result = m.method === "session.snapshot" ? { snapshot: snap } : { agents: [] };
  c.end(JSON.stringify({ id: m.id, result }) + "\\n");
})).listen(${JSON.stringify(hs)}, () => process.stdout.write("ready\\n"));
`);
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [fake], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => child.stdout.once("data", r));
  try {
    const before = JSON.parse(tsm("ls", "--json").stdout).length;
    const dry = tsm("import-herdr", "--dry-run", "--socket", hs);
    // An agent reported as "tim-agent" (ta before the rename) and one as "ta": both are ta.
    assert.match(dry.stdout, /would create 1 workspaces, 2 panes/, dry.stderr);
    assert.equal(JSON.parse(tsm("ls", "--json").stdout).length, before);
    assert.match(tsm("import-herdr", "--socket", hs).stdout, /imported 1 workspaces, 2 panes/);
    const all = JSON.parse(tsm("ls", "--json").stdout);
    const p = all.find((x) => x.sessionId === "cccccccc-0000-0000-0000-000000000003");
    assert.equal(p.state, "parked");
    assert.equal(p.pid, null, "nothing started");
    const q = all.find((x) => x.sessionId === "cccccccc-0000-0000-0000-000000000004");
    assert.ok(q, "an agent reported as ta is imported too");
    assert.deepEqual(q.argv.slice(1), ["--session", "cccccccc-0000-0000-0000-000000000004"]);
    assert.match(tsm("import-herdr", "--socket", hs).stdout, /imported 0 workspaces, 0 panes/);
  } finally { child.kill(); }
});

test("takeover: parked pane held by herdr is refused, moved only when idle, herdr pane closed", async () => {
  // Fake herdr holding session dddd...: agent.list reports it until pane.close.
  const hs = join(dir, "herdr2.sock");
  const fake = join(dir, "fake-herdr2.mjs");
  writeFileSync(fake, `
import net from "node:net";
import { appendFileSync } from "node:fs";
let status = process.env.H_STATUS || "idle", open = true;
net.createServer((c) => c.on("data", (d) => {
  const m = JSON.parse(String(d).split("\\n")[0]);
  appendFileSync(${JSON.stringify(join(dir, "herdr2.log"))}, m.method + " " + JSON.stringify(m.params || {}) + "\\n");
  let result = {};
  if (m.method === "agent.list") result = { agents: open ? [{ pane_id: "wZ:p1", agent: "fake", agent_status: status, tokens: { session: "dddddddd-0000-0000-0000-000000000004" } }] : [] };
  if (m.method === "pane.close") open = false;
  if (m.method === "test.busy") status = "working";
  if (m.method === "test.idle") status = "idle";
  c.end(JSON.stringify({ id: m.id, result }) + "\\n");
})).listen(${JSON.stringify(hs)}, () => process.stdout.write("ready\\n"));
`);
  const { spawn } = await import("node:child_process");
  // The server reads TSM_HERDR_SOCKET at start: restart it pointed at this fake.
  tsm("stop");
  const child = spawn(process.execPath, [fake], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => child.stdout.once("data", r));
  const env2 = { ...env, TSM_HERDR_SOCKET: hs };
  const t2 = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: env2, encoding: "utf8", timeout: 30000 });
  const hcall = (method) => new Promise((r) => { const s = require("node:net").createConnection(hs); s.on("connect", () => s.write(JSON.stringify({ id: 1, method }) + "\n")); s.on("data", () => { s.destroy(); r(); }); });
  try {
    // A parked pane for that session, the way import-herdr leaves it: put it
    // in the state file and let the server restore it.
    const fakeAgent = join(dir, "fake-agent.mjs");
    const stateFile = join(dir, "state.json");
    const st = JSON.parse(require("node:fs").readFileSync(stateFile, "utf8"));
    st.workspaces.push({ id: "w90", name: "held-ws", cwd: tmpdir(), created: 1 });
    st.panes.push({ id: "p90", ws: "w90", name: "held", cwd: tmpdir(), profile: "", argv: [process.execPath, fakeAgent, "--session", "dddddddd-0000-0000-0000-000000000004"], lazy: true, agent: "fake", created: 1 });
    writeFileSync(stateFile, JSON.stringify(st));
    const id = JSON.parse(t2("ls", "--json").stdout).find((p) => p.name === "held")?.id;
    assert.equal(id, "p90", "restored as parked");
    // Plain start is refused and says where it is.
    let r = t2("start", id);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /open in herdr pane wZ:p1 \(idle\)/);
    // Busy in herdr: takeover refuses, herdr pane not closed.
    await hcall("test.busy");
    r = t2("takeover", id);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /working in herdr pane wZ:p1/);
    assert.doesNotMatch(require("node:fs").readFileSync(join(dir, "herdr2.log"), "utf8"), /pane\.close/);
    // --all skips it while busy (other parked panes that herdr does not hold just start).
    const all = t2("takeover", "--all");
    assert.match(all.stdout, new RegExp(`skip  ${id}: working in herdr wZ:p1`));
    assert.match(all.stderr, /1 busy \(skipped\), 0 failed/);
    // Idle: takeover closes the herdr pane and starts here.
    await hcall("test.idle");
    r = t2("takeover", id);
    assert.equal(r.status, 0, r.stderr);
    assert.match(require("node:fs").readFileSync(join(dir, "herdr2.log"), "utf8"), /pane\.close \{"pane_id":"wZ:p1"\}/);
    const p = JSON.parse(t2("ls", "--json").stdout).find((x) => x.id === id);
    assert.notEqual(p.state, "parked");
    assert.ok(p.pid, "process running");
    t2("kill", id);
  } finally { t2("stop"); child.kill(); }
});

test("session index: a big first build runs in a child process and gives the same index", () => {
  const sdir = mkdtempSync(join(tmpdir(), "tsm-idx-"));
  const sub = join(sdir, "--tmp-proj--");
  mkdirSync(sub, { recursive: true });
  for (let i = 0; i < 40; i++) {
    const id = `0000000${i}`.slice(-8) + "-aaaa-bbbb-cccc-000000000000";
    const lines = [
      { type: "session", id, cwd: "/tmp/proj", timestamp: new Date(1e12 + i * 1000).toISOString() },
      { type: "message", message: { role: "user", content: `prompt number ${i}` } },
      { type: "message", message: { role: "assistant", model: "m1", usage: { input: 10, output: i } , content: "ok" } },
    ];
    writeFileSync(join(sub, `2026-01-01T00-00-${String(i).padStart(2, "0")}_${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  }
  const build = (above) => {
    const d = mkdtempSync(join(tmpdir(), "tsm-idxd-"));
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `import("${join(root, "src", "index.mjs").replace(/\\/g, "/")}").then(async (m) => { const l = await m.refresh(); console.log(JSON.stringify(l.map((e) => [e.id, e.first, e.tokens]).sort())); })`], {
      env: { ...process.env, TSM_DIR: d, TSM_SESSIONS: sdir, TSM_INDEX_CHILD_ABOVE: String(above) }, encoding: "utf8", timeout: 30000,
    });
    rmSync(d, { recursive: true, force: true });
    return r;
  };
  const inChild = build(5), inProc = build(100000);
  assert.equal(inChild.status, 0, inChild.stderr);
  assert.equal(inProc.status, 0, inProc.stderr);
  assert.equal(JSON.parse(inChild.stdout).length, 40);
  assert.equal(inChild.stdout, inProc.stdout);
  rmSync(sdir, { recursive: true, force: true });
});

test("compact history (0.4.0): old rows leave xterm, capture --all and live restart keep them, the client scrolls into them", () => {
  const a = tsm("new", "-d", "-n", "hist", "--", "/bin/sh").stdout.trim();
  try {
    tsm("send", a, "clear; seq 1 3000 | sed 's/^/R-/'; echo HIST-END");
    let txt = "";
    for (let i = 0; i < 50 && !/^HIST-END$/m.test(txt); i++) { spawnSync("sleep", ["0.2"]); txt = tsm("capture", a, "--all").stdout; }
    const rows = txt.split("\n").filter((l) => /^R-\d+$/.test(l));
    assert.equal(rows.length, 3000, "capture --all has every row");
    assert.equal(rows[0], "R-1"); assert.equal(rows[2999], "R-3000");
    assert.match(tsm("capture", a, "--all", "--ansi").stdout, /R-1\r?\n/, "ansi capture includes the old rows");
    // The client scrolls to the very top (copy mode g) and sees the first row.
    const run = (steps) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...env, STEPS: JSON.stringify(steps), COLS: "100", ROWS: "24" }, encoding: "utf8", timeout: 30000 }).stdout;
    const top = run([{ sleep: 1200 }, { keys: "\x1c[", sleep: 300 }, { keys: "g", sleep: 1500, show: "top" }]);
    assert.match(top, /R-1\b/, "scrolled into the compact history");
    // Live restart keeps the old rows too.
    tsm("restart");
    spawnSync("sleep", ["1"]);
    const after = tsm("capture", a, "--all").stdout.split("\n").filter((l) => /^R-\d+$/.test(l));
    assert.equal(after.length, 3000, "rows after live restart");
  } finally { tsm("kill", a); }
});

test("terminal-agnostic: engine behind src/vt.mjs; colours follow the outer terminal (truecolor / 256 / 16)", () => {
  // Only vt-xterm.mjs may touch the engine.
  const srcDir = join(root, "src");
  for (const f of readdirSync(srcDir).filter((f) => f.endsWith(".mjs") && f !== "vt-xterm.mjs")) {
    const t = readFileSync(join(srcDir, f), "utf8");
    assert.doesNotMatch(t, /@xterm\/|\._core\b|\.buffer\.active|registerOscHandler/, `${f} uses the engine directly`);
  }
  const a = tsm("new", "-d", "-n", "colr", "--", "/bin/sh").stdout.trim();
  try {
    tsm("send", a, "clear; printf '\\033[38;2;255;0;0mTRUE-RED\\033[0m\\n'");
    spawnSync("sleep", ["0.8"]);
    const raw = (depth) => {
      const cfg = JSON.parse(readFileSync(env.TSM_CONFIG, "utf8"));
      cfg.colorDepth = depth; writeFileSync(env.TSM_CONFIG, JSON.stringify(cfg));
      const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...env, RAW: "1", STEPS: JSON.stringify([{ sleep: 1500 }]), COLS: "100", ROWS: "20" }, encoding: "utf8", timeout: 30000 });
      return r.stdout;
    };
    const tc = raw("truecolor"), c256 = raw("256"), c16 = raw("16");
    assert.match(tc, /\x1b\[[0-9;]*38;2;255;0;0[;m][^\n]*TRUE-RED/, "24-bit kept on a truecolor terminal");
    assert.doesNotMatch(c256, /38;2;/, "no 24-bit escapes on a 256-colour terminal");
    assert.match(c256, /38;5;196[;m]/, "pure red -> 196");
    assert.doesNotMatch(c16, /38;[25];/, "no extended colours on a 16-colour terminal");
  } finally {
    const cfg = JSON.parse(readFileSync(env.TSM_CONFIG, "utf8")); delete cfg.colorDepth; writeFileSync(env.TSM_CONFIG, JSON.stringify(cfg));
    tsm("kill", a);
  }
});

test("Windows report: new -d from a pane opens a visible tab; sessions flags; prefix shown; wheel on alt screen = arrows; Windows prefix + restart wording", async () => {
  // (2) tsm new -d from inside a pane: a new tab in that pane's space, not a hidden second pane.
  const a = tsm("new", "-d", "-n", "host", "--", "/bin/sh").stdout.trim();
  const ws = JSON.parse(tsm("get", a, "--json").stdout).ws;
  const inPane = (...args) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...args], { env: { ...env, TSM_PANE: a }, encoding: "utf8", timeout: 30000 });
  const b = inPane("new", "-d", "-n", "child", "--", "/bin/sh").stdout.trim();
  const pb = JSON.parse(tsm("get", b, "--json").stdout), pa = JSON.parse(tsm("get", a, "--json").stdout);
  assert.equal(pb.ws, ws, "same space as the caller");
  assert.notEqual(pb.tab, pa.tab, "its own tab");
  assert.ok(JSON.parse(tsm("tab", "ls", "-w", ws, "--json").stdout).some((t) => t.id === pb.tab), "the tab exists");
  // (3) sessions: an unknown flag must not swallow the query.
  const bad = tsm("sessions", "-n", "abc");
  assert.equal(bad.status, 1); assert.match(bad.stderr, /unknown option --n \(took "abc"\)/);
  assert.equal(tsm("sessions", "--query", "zzzz-no-such-thing").stderr.trim().split(" ")[0], "0");
  // (1) prefix in the status bar; (4) wheel on the alternate screen goes in as arrows.
  const k = tsm("new", "-d", "-n", "alt", "--", process.execPath, join(root, "test/keyecho.mjs")).stdout.trim();
  spawnSync("sleep", ["1"]);
  const out = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", k], { env: { ...env, STEPS: JSON.stringify([{ sleep: 1500, show: "bar" }, { keys: "\x1b[<64;60;8M", sleep: 800 }]), COLS: "120", ROWS: "24" }, encoding: "utf8", timeout: 30000 }).stdout;
  assert.match(out.split("\n").filter((l) => l.trim()).slice(-1)[0] || out, /C-\\ \?/, "active prefix shown in the status bar");
  const seen = tsm("capture", k).stdout;
  assert.match(seen, /IN 1b 5b 41 1b 5b 41 1b 5b 41/, "wheel-up reached the program as ↑ (3 lines)");
  // (1, 5) Windows defaults: Ctrl+Q added; the menu says restart restarts agents there.
  const win = spawnSync(process.execPath, ["--input-type=module", "-e", `Object.defineProperty(process, "platform", { value: "win32" }); const c = await import("${join(root, "src/common.mjs").replace(/\\/g, "/")}"); console.log(JSON.stringify(c.DEFAULT_CONFIG.prefix));`], { env: { ...env, USERPROFILE: tmpdir() }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(win.stdout), ["ctrl+\\", "ctrl+q"]);
  assert.match(readFileSync(join(root, "src/client.mjs"), "utf8"), /restart tsm \(restarts every agent\)/);
  for (const id of [a, b, k]) tsm("kill", id);
});

test("server running but closed to us (EPERM / EACCES, e.g. started elevated over SSH): clear error, no second server", async () => {
  const { probeServer, ensureServerWith, deniedMessage } = await import(join(root, "src/platform.mjs"));
  const { EventEmitter } = await import("node:events");
  // A fake net whose connect fails with the given code (or connects).
  const fakeNet = (code) => ({ createConnection: () => { const s = new EventEmitter(); s.destroy = () => { }; setImmediate(() => code ? s.emit("error", Object.assign(new Error(code), { code })) : s.emit("connect")); return s; } });
  for (const [code, state] of [["EPERM", "denied"], ["EACCES", "denied"], ["ENOENT", "down"], ["ECONNREFUSED", "down"], [null, "up"]]) {
    assert.equal((await probeServer("x", { net: fakeNet(code) })).state, state, `${code} -> ${state}`);
  }
  let started = 0;
  const start = async () => { started++; };
  await assert.rejects(ensureServerWith("\\\\.\\pipe\\tsm-x", { net: fakeNet("EPERM"), start }), /running, but this (shell|user) can't open/);
  await assert.rejects(ensureServerWith("s", { net: fakeNet("EACCES"), start }), /stop --force/);
  assert.equal(started, 0, "no second server for a denied one");
  assert.equal(await ensureServerWith("s", { net: fakeNet("ENOENT"), start }), "started");
  assert.equal(await ensureServerWith("s", { net: fakeNet(null), start }), "up");
  assert.equal(started, 1);
  assert.match(deniedMessage("s", "EPERM"), /EPERM/);
  // End to end (Unix): a socket we may not connect to (mode 000) answers EACCES.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const d = mkdtempSync(join(tmpdir(), "tsm-deny-"));
    const sock = join(d, "s.sock");
    const srv = net.createServer(() => { }); await new Promise((r) => srv.listen(sock, r));
    require("node:fs").chmodSync(sock, 0);
    const r = spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), "ls"], { env: { ...env, TSM_SOCKET: sock, TSM_DIR: d }, encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /server is running, but this user can't open its socket \(EACCES/);
    assert.doesNotMatch(r.stderr, /did not start/);
    assert.ok(existsSyncFs(sock), "the other server's socket was not deleted");
    srv.close(); rmSync(d, { recursive: true, force: true });
  }
});

test("handoff: a pane whose pty size differs from its slot ends up with pty == slot (input box borders / status line in ta)", () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-hosz-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_PANE: "" };
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const p = t("new", "-d", "-C", T, "--", "/bin/sh").stdout.trim();
  const ptySize = () => { spawnSync("sleep", ["0.4"]); const tt = execFileSync("ps", ["-o", "tty=", "-p", String(JSON.parse(t("get", p, "--json").stdout).pid)], { encoding: "utf8" }).trim(); return execFileSync("sh", ["-c", `stty size < /dev/${tt}`], { encoding: "utf8" }).trim(); };
  // Window 120x30: tab bar + status bar leave the pane a slot; attach once to learn it.
  const view = { sleep: 1500, procs: false };
  const drive = (steps) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", p], { env: { ...e, STEPS: JSON.stringify(steps), COLS: "120", ROWS: "30" }, encoding: "utf8", timeout: 60000 });
  drive([view]);
  const slot = ptySize();
  const info = JSON.parse(t("get", p, "--json").stdout);
  assert.equal(`${info.size.rows} ${info.size.cols}`, slot, "mirror == pty before");
  // Something changes the pty behind tsm's back (as an earlier buggy handoff left 5 panes at 48 rows).
  const [rows, cols] = slot.split(" ").map(Number);
  t("send", p, `stty rows ${rows + 2} cols ${cols}`);
  assert.equal(ptySize(), `${rows + 2} ${cols}`, "pty off by 2 rows");
  // Live handoff, then show the pane at the same window size: the pty is brought back to its slot.
  drive([{ run: `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} restart`, sleep: 2500 }]);
  assert.equal(ptySize(), slot, "pty == slot after handoff + attach");
  const after = JSON.parse(t("get", p, "--json").stdout).size;
  assert.deepEqual([after.rows, after.cols, after.ptyRows, after.ptyCols], [rows, cols, rows, cols]);
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("history lines are flat strings (a per-character rope kept ~200 MB for 32 panes x 3000 lines)", async () => {
  const { rowToSgr } = await import(join(root, "src/vt.mjs"));
  const v8 = await import("node:v8");
  const cell = (ch, fg) => ({ ch, w: 1, attrs: 0, fg: fg ? { p: fg } : 0, bg: 0 });
  const row = Array.from({ length: 150 }, (_, i) => cell(String.fromCharCode(97 + (i % 26)), i < 10 ? 2 : 0));
  assert.equal(rowToSgr(row), "\x1b[0;32m" + "abcdefghij" + "\x1b[0m" + row.slice(10).map((c) => c.ch).join(""));
  // 20k rows kept like History does: heap growth must be close to the text size.
  globalThis.gc?.();
  const before = v8.getHeapStatistics().used_heap_size;
  const keep = []; for (let i = 0; i < 20000; i++) keep.push(rowToSgr(row));
  globalThis.gc?.();
  const perRow = (v8.getHeapStatistics().used_heap_size - before) / keep.length;
  assert.ok(perRow < 600, `~${Math.round(perRow)} bytes of heap per 160-char row (a rope is ~5000)`);
});

test("history fast path (row.sgr) = rowToSgr(row.cells()) on colours, wide chars, emoji, combining, fuzz; flat strings", async () => {
  const { loadEngine, createVT, rowToSgr } = await import(join(root, "src/vt.mjs"));
  const v8 = await import("node:v8");
  await loadEngine();
  const check = (cols, text) => new Promise((done) => {
    const vt = createVT({ cols, rows: 4, scrollback: 0 });
    const fast = [], slow = [];
    vt.onScrolledOff((row) => { assert.ok(row.sgr, "the xterm engine offers row.sgr()"); fast.push(row.sgr()); slow.push(rowToSgr(row.cells())); });
    vt.write(text + "\r\n".repeat(8), () => { vt.dispose?.(); done({ fast, slow }); });
  });
  const samples = ["plain", "\x1b[31mred\x1b[0m and \x1b[1;32mbold green\x1b[0m end   ", "\x1b[38;5;200m256\x1b[48;2;10;20;30m rgb bg\x1b[0m",
    "wide 日本語テキスト ok", "emoji 👍🏽 👨‍👩‍👧 🇺🇦", "combining e\u0301 a\u0308", "\x1b[4:3mcurly\x1b[0m \x1b[58;2;255;0;0;4mcoloured ul\x1b[0m",
    "\x1b[7minv\x1b[27m \x1b[9mstrike\x1b[29m \x1b[3mital\x1b[23m \x1b[2mdim\x1b[22m \x1b[5mblink\x1b[25m \x1b[8mhid\x1b[28m",
    "\x1b[44m   bg spaces   \x1b[0m", "x".repeat(75), "\x1b]8;;https://e.com\x1b\\link\x1b]8;;\x1b\\ after", "", "tab\tsep\tcols",
    "\x1b[31mred to the end\x1b[K", "\x1b[90mbright\x1b[97;104mbright fg/bg\x1b[0m", "日本語".repeat(12)];
  let r = await check(60, samples.join("\r\n"));
  assert.ok(r.fast.length >= samples.length);
  assert.deepEqual(r.fast, r.slow);
  // Fuzz: SGR changes anywhere (also between a wide char's halves), cursor moves, erase, several scripts.
  const chars = ["a", "Z", " ", "日", "語", "👍", "é", "e\u0301", "\t", "ß", "—", "🇺🇦"];
  const sgrs = ["\x1b[0m", "\x1b[31m", "\x1b[1m", "\x1b[4m", "\x1b[4:3m", "\x1b[58;5;9m", "\x1b[38;2;1;2;3m", "\x1b[48;5;100m", "\x1b[7m", "\x1b[22;24m", "\x1b[39;49m", "\x1b[2m", "\x1b[9m", "\x1b[K", "\x1b[3D", "\x1b[5C"];
  let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  let s = ""; for (let i = 0; i < 40000; i++) { const k = rnd(10); s += k < 2 ? sgrs[rnd(sgrs.length)] : k === 2 && rnd(5) === 0 ? "\r\n" : chars[rnd(chars.length)]; }
  r = await check(47, s);
  assert.ok(r.fast.length > 1000);
  const bad = r.fast.findIndex((f, i) => f !== r.slow[i]);
  assert.equal(bad, -1, bad < 0 ? "" : `row ${bad}:\n${JSON.stringify(r.slow[bad])}\n${JSON.stringify(r.fast[bad])}`);
  // Kept rows are flat strings (not ropes / slices of a big buffer): heap per row close to its text.
  // In a child with --expose-gc: without a forced GC the heap still holds xterm's parse garbage.
  const code = `
    const { loadEngine, createVT } = await import(${JSON.stringify(pathToFileURL(join(root, "src/vt.mjs")).href)});
    const v8 = await import("node:v8");
    await loadEngine();
    const vt = createVT({ cols: 160, rows: 4, scrollback: 0 });
    const keep = []; vt.onScrolledOff((row) => keep.push(row.sgr()));
    const line = "\\x1b[32m" + "abcdefghij" + "\\x1b[0m" + "k".repeat(140) + "\\r\\n";
    gc(); const before = v8.getHeapStatistics().used_heap_size;
    await new Promise((done) => vt.write(line.repeat(20000), done));
    vt.dispose?.(); gc();
    console.log(JSON.stringify({ rows: keep.length, perRow: (v8.getHeapStatistics().used_heap_size - before) / keep.length }));`;
  const out = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", code], { encoding: "utf8", timeout: 60000 });
  const m = JSON.parse(out.stdout.trim().split("\n").pop() || "{}");
  assert.ok(m.rows > 19000 && m.perRow < 700, `${m.rows} rows, ~${Math.round(m.perRow)} bytes of heap per row ${out.stderr.slice(0, 300)}`);
});

test("layout gap: extra blank cells around each divider, panes still fill the area", async () => {
  const L = await import("../src/layout.mjs");
  const t = L.split(L.split("p1", "p1", "p2", "h"), "p2", "p3", "v");
  const g = 1;
  const r = L.compute(t, { x: 0, y: 0, w: 103, h: 31 }, "", { panes: [], borders: [] }, g);
  const at = Object.fromEntries(r.panes.map((p) => [p.id, p]));
  // line (1) + gap on each side (2) between side-by-side panes.
  assert.equal(at.p1.w + (1 + 2 * g) + at.p2.w, 103);
  assert.equal(at.p2.h + (1 + 2 * g) + at.p3.h, 31);
  assert.equal(at.p2.x, at.p1.x + at.p1.w + 1 + 2 * g, "gap before the right pane");
  assert.ok(r.borders.every((b) => b.gap === g && b.w + b.h === (b.dir === "h" ? 1 + 2 * g + 31 : 1 + 2 * g + at.p2.w + at.p3.w > 0 ? b.w + b.h : b.w + b.h)));
  // gap 0 is exactly the old geometry.
  const z = L.compute(t, { x: 0, y: 0, w: 101, h: 29 });
  const zAt = Object.fromEntries(z.panes.map((p) => [p.id, p]));
  assert.equal(zAt.p1.w + 1 + zAt.p2.w, 101);
});

test("narrow terminal: one pane, a switcher row, no sidebar; wide terminal unchanged", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-narrow-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, mobileBelow: 60 }));
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "-n", "alpha", "--", "sh", "-c", "echo PANE-ALPHA; sleep 100000").stdout.trim();
  const b = t("new", "-d", "-C", T, "-n", "beta", "--", "sh", "-c", "echo PANE-BETA; sleep 100000").stdout.trim();
  const drive = (cols, rows) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...e, STEPS: JSON.stringify([{ sleep: 1500, show: "s" }]), COLS: String(cols), ROWS: String(rows) }, encoding: "utf8", timeout: 60000 });
  const screen = (cols) => drive(cols, 20).stdout.split("---- s")[1] || "";
  const narrow = screen(40);
  assert.match(narrow, /PANE-ALPHA/, "the focused pane is shown");
  assert.doesNotMatch(narrow, /PANE-BETA/, "the other pane is not shown beside it");
  assert.match(narrow.split("\n")[1] || "", /alpha/, "switcher row names the panes");
  assert.match(narrow.split("\n")[1] || "", /beta/);
  const wide = screen(120);
  assert.match(wide, /PANE-ALPHA/);
  assert.doesNotMatch(wide.split("\n")[1] || "", /\b1 alpha\b/, "no switcher row when wide");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("border and gap settings: doctor rejects bad values, a double border with a gap is drawn", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-border-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, border: "zigzag" }));
  assert.match(t("doctor").stderr + t("doctor").stdout, /border/, "bad border reported");
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, border: "double", gap: 1 }));
  const a = t("new", "-d", "-C", T, "--", "sh", "-c", "echo LEFT-PANE; sleep 100000").stdout.trim();
  const b = t("split", a, "--", "sh", "-c", "echo RIGHT-PANE; sleep 100000");
  assert.equal(b.status, 0, b.stderr);
  t("focus", b.stdout.trim());
  const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...e, STEPS: JSON.stringify([{ sleep: 1800, show: "s" }]), COLS: "100", ROWS: "16" }, encoding: "utf8", timeout: 60000 });
  const rows = (r.stdout.split("---- s")[1] || "").split("\n").slice(2);
  assert.ok(rows.some((l) => l.includes("LEFT-PANE")) && rows.some((l) => l.includes("RIGHT-PANE")), r.stdout.slice(0, 400));
  assert.ok(rows.some((l) => /║/.test(l)), "double border drawn");
  // The gap: a blank cell sits between the pane text area and the ║.
  const line = rows.find((l) => /║/.test(l) && /LEFT-PANE|RIGHT-PANE|\s/.test(l)) || "";
  assert.match(line.replace(/\x1b\[[0-9;]*m/g, ""), / ║/, "a blank cell before the border line");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("scratch terminal: a floating shell, not part of the layout, closed with the same key", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-scratch-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  // A plain shell for the scratch box: the login shell's prompt differs per machine.
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, scratchProfile: "plain", profiles: { plain: { argv: ["sh"] } } }));
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "--", "sh", "-c", "echo MAIN-PANE; sleep 100000").stdout.trim();
  const before = JSON.parse(t("layout", a, "--json").stdout).tree;
  const drive = (steps) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...e, STEPS: JSON.stringify(steps), COLS: "100", ROWS: "30" }, encoding: "utf8", timeout: 60000 });
  const plain = (x) => x.replace(/\x1b\[[0-9;]*m/g, "");
  // One session: open, type, capture while open, then close with the same key.
  const cap = join(T, "cap.txt");
  const out = plain(drive([
    { sleep: 1200 }, { keys: "\x1cf", sleep: 300 },
    { until: "prefix f", keys: "echo SCRATCH-OK\r", sleep: 900, show: "open" },
    { run: process.execPath + " " + JSON.stringify(cli) + " capture p2 > " + JSON.stringify(cap), sleep: 300 },
    { keys: "\x1cf", sleep: 600, show: "closed" },
  ]).stdout);
  const opened = out.split("---- closed")[0], after = out.split("---- closed")[1] || "";
  assert.match(opened, /prefix f/, "the scratch box is drawn");
  assert.match(opened, /MAIN-PANE/, "the pane underneath stays");
  assert.match(require("node:fs").readFileSync(cap, "utf8"), /SCRATCH-OK/, "typing reached the scratch pane");
  assert.equal(/prefix f/.test(after), false, "closed: the box is gone");
  assert.match(after, /MAIN-PANE/);
  assert.equal(JSON.stringify(JSON.parse(t("layout", a, "--json").stdout).tree), JSON.stringify(before), "layout unchanged");
  assert.equal(t("ls").stdout.split("\n").filter((l) => /^\s+\d+ p/.test(l)).length, 1, "scratch pane is not in the pane list");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

// What the outer terminal (Ghostty) has placed, replayed from the window's raw output:
// a=d,d=a|A clears all, a=d,d=i,i=N(,p=P) removes one, a=p,i=N(,p=P) places or moves one.
// Returns the placement set after every change: [Map gid -> { row, col, c, r, y, h }].
function kittyStates(raw) {
  const cur = new Map(), states = [];
  for (const m of raw.matchAll(/(?:\x1b\[(\d+);(\d+)H)?\x1b_G([^;\x1b]*)(?:;[^\x1b]*)?\x1b\\/g)) {
    const kv = Object.fromEntries(m[3].split(",").map((x) => x.split("=")));
    if (kv.a === "d") { if (kv.d === "i" || kv.d === "I") cur.delete(Number(kv.i)); else cur.clear(); }
    else if (kv.a === "p") cur.set(Number(kv.i), { row: Number(m[1]), col: Number(m[2]), c: Number(kv.c), r: Number(kv.r), y: kv.y != null ? Number(kv.y) : null, h: kv.h != null ? Number(kv.h) : null });
    else continue;
    states.push(new Map(cur));
  }
  return states;
}

test("kitty graphics: an image payload is kept, written to a file, and a delete payload removes it", async () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-img-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, images: "marker" }));
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  // The program prints the image sequence itself. Typing it (tsm.keys) would only
  // echo it, and a shell echoes ESC as the two characters "^[".
  const a = t("new", "-d", "-C", T, "--", "sh", "-c", "printf '\\033_Ga=T,f=100,i=7,s=1,v=1\\n" + png + "\\033\\\\'; sleep 3; printf '\\033_Ga=d,d=I,i=7\\033\\\\'; sleep 100000").stdout.trim();
  const rpc = (method, params) => new Promise((res) => { const c = net.createConnection(e.TSM_SOCKET); c.on("connect", () => c.write(JSON.stringify({ id: 1, method, params }) + "\n")); let b = ""; c.on("data", (d) => { b += d; if (b.includes("\n")) { c.end(); res(JSON.parse(b.split("\n")[0]).result); } }); });
  spawnSync("sleep", ["0.6"]);
  const imgs = (await rpc("tsm.images", { pane: a })).images;
  assert.equal(imgs.length, 1, "the image was captured");
  // ta (pi-tui) separates the control block with ";" and may omit the data.
  const b = t("new", "-d", "-C", T, "--", "sh", "-c", "printf '\\033_Gf=100,a=T,i=9,s=1,v=1;" + png + "\\033\\\\'; sleep 100000").stdout.trim();
  spawnSync("sleep", ["0.6"]);
  const semi = (await rpc("tsm.images", { pane: b })).images;
  assert.equal(semi.length, 1, "semicolon form captured");
  assert.equal(semi[0].h, 1, "height parsed");
  assert.equal(imgs[0].id, "7");
  assert.equal(imgs[0].w, 1);
  const opened = await rpc("tsm.image.open", { pane: a, id: "7" });
  assert.ok(opened.file.endsWith(".png"), opened.file);
  assert.ok(require("node:fs").statSync(opened.file).size > 50, "png written");
  spawnSync("sleep", ["4"]);
  assert.equal((await rpc("tsm.images", { pane: a })).images.length, 0, "a=d,d=I removed the image (d=i only hides its placements)");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("plugins: a script in the plugins dir hears pane events; a broken one is skipped", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-plug-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "", HOME: T };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  mkdirSync(join(T, ".config", "tsm", "plugins"), { recursive: true });
  writeFileSync(join(T, ".config", "tsm", "plugins", "a.mjs"), `export default { "pane.created": (ctx, d) => ctx.log("created " + d.pane_id), "server.started": (ctx) => ctx.log("started " + ctx.version) };\n`);
  writeFileSync(join(T, ".config", "tsm", "plugins", "bad.mjs"), `throw new Error("nope");\nexport default {};\n`);
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "--", "sleep", "100000").stdout.trim();
  spawnSync("sleep", ["0.5"]);
  const log = require("node:fs").readFileSync(join(T, "server.log"), "utf8");
  assert.match(log, /plugin loaded: a\.mjs/);
  assert.match(log, /plugin bad\.mjs failed: nope/);
  assert.match(log, new RegExp(`plugin: created ${a}`), "plugin heard the new pane");
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.ok(log.split("\n").some((l) => l.endsWith(`plugin: started ${version}`)), log);
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("native CLI: ls, ls --json and capture match the Node CLI exactly", () => {
  if (process.platform === "win32") return;
  const cand = [join(root, "native", "bin", `tsm-${process.platform}-${process.arch}`), join(root, "native", "target", "release", "tsm")];
  const bin = cand.find((f) => existsSyncFs(f));
  if (!bin) return; // not built in this checkout
  const T = mkdtempSync(join(tmpdir(), "tsm-native-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "-n", "one", "--", "sh", "-c", "echo NATIVE-OK; sleep 100000").stdout.trim();
  spawnSync("sleep", ["0.5"]);
  const nat = (...args) => spawnSync(bin, args, { env: e, encoding: "utf8", timeout: 30000 });
  // ls --json: byte for byte.
  assert.equal(nat("ls", "--json").stdout, t("ls", "--json").stdout.replace(/\n$/, "\n"), "ls --json");
  // capture: byte for byte.
  assert.equal(nat("capture", a).stdout, t("capture", a).stdout, "capture");
  // ls: the relative-time column moves with the clock; mask it.
  const mask = (s) => s.replace(/\d+[smhd](?= {2})/g, "AGO");
  assert.equal(mask(nat("ls").stdout), mask(t("ls").stdout), "ls text");
  // An unknown command is handed to Node unchanged.
  assert.equal(nat("get", a, "--json").status, 0);
  assert.equal(JSON.parse(nat("get", a, "--json").stdout).id, a, "fallback get");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("kitty graphics: chunked image (pi-tui style) is assembled whole, size from c/r, PNG written intact", async () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-img2-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, images: "marker" }));
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  // First chunk carries a=T,f=100,q=2,C=1,c=50,r=30,i=5,m=1; the rest only m=…;data.
  const script = `const png=${JSON.stringify(png)};
const esc=(s)=>process.stdout.write("\\u001b_G"+s+"\\u001b\\\\");
esc("a=T,f=100,q=2,C=1,c=50,r=30,i=5,m=1;"+png.slice(0,30));
esc("m=1;"+png.slice(30,60));
esc("m=0;"+png.slice(60));
setInterval(()=>{},100000);`;
  writeFileSync(join(T, "img.mjs"), script);
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "--", "node", join(T, "img.mjs")).stdout.trim();
  const rpc = (method, params) => new Promise((res) => { const c = net.createConnection(e.TSM_SOCKET); c.on("connect", () => c.write(JSON.stringify({ id: 1, method, params }) + "\n")); let b = ""; c.on("data", (d) => { b += d; if (b.includes("\n")) { c.end(); res(JSON.parse(b.split("\n")[0]).result); } }); });
  await new Promise((r) => setTimeout(r, 800));
  const imgs = (await rpc("tsm.images", { pane: a })).images;
  assert.equal(imgs.length, 1, "one assembled image");
  assert.deepEqual([imgs[0].id, imgs[0].w, imgs[0].h], ["5", 50, 30], "id and c/r size");
  const full = await rpc("tsm.image.get", { pane: a, id: "5" });
  assert.equal(full.data, png, "all chunks joined, none lost");
  assert.equal(Buffer.from(full.data, "base64").toString("latin1").includes("IEND"), true, "PNG ends with IEND");
  const opened = await rpc("tsm.image.open", { pane: a, id: "5" });
  const fs = require("node:fs");
  assert.equal(fs.readFileSync(opened.file).toString("base64"), png, "written file == the image");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("APC split across pty reads: a trailing ESC is held for the next chunk (chunks were lost)", async () => {
  const { loadEngine, createVT } = await import("../src/vt.mjs");
  await loadEngine("xterm");
  const vt = createVT({ cols: 40, rows: 10 });
  const seen = [];
  vt.onApc((p) => seen.push(p));
  const w = (s) => new Promise((r) => vt.write(s, r));
  // One chunk ends with the ESC of the next APC ("\x1b_"), the next starts with "_G…".
  await w("A\x1b_Ga=T,f=100,i=1;AAAA\x1b\\\x1b");
  await w("_Gm=1;BBBB\x1b\\");
  await w("x\x1b_Gm=0;CCCC\x1b\\");
  assert.deepEqual(seen, ["Ga=T,f=100,i=1;AAAA", "Gm=1;BBBB", "Gm=0;CCCC"], "all three APCs intact");
  assert.equal(vt.line(0).text(true).includes("_G"), false, "no APC text leaked to the screen");
});

test("tsm open: a session a live agent holds (lock file has its pid) is refused, no pane created", () => {
  const id = "cccc3333-0000-0000-0000-000000000003";
  const f = join(sessions, "--tmp-proj--", `2026-12-03T00-00-00-000Z_${id}.jsonl`);
  writeFileSync(f, [
    { type: "session", version: 3, id, timestamp: "2026-12-03T00:00:00Z", cwd: "/tmp/proj" },
    { type: "message", message: { role: "user", content: "locked session test" } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  writeFileSync(f + ".lock", `${process.pid}\n`); // a live pid owns it
  const before = tsm("ls", "--json").stdout.split("\n").filter(Boolean).length;
  const r = tsm("open", id);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /open in another process \(pid \d+\); close it there first/, r.stderr);
  assert.equal(tsm("ls", "--json").stdout.split("\n").filter(Boolean).length, before, "no pane was created");
  // A stale lock (dead pid) does not block.
  writeFileSync(f + ".lock", "999999\n");
  const r2 = tsm("open", id);
  assert.equal(r2.status, 0, r2.stderr);
  tsm("kill", r2.stdout.trim());
  rmSync(f + ".lock", { force: true });
});

test("handoff with newer client code installed: the window reloads itself into it (same process, same terminal)", () => {
  if (process.platform === "win32") return;
  const W = mkdtempSync(join(tmpdir(), "tsm-reexec-"));
  for (const d of ["bin", "src", "integrations", "skills"]) cpSync(join(root, d), join(W, d), { recursive: true });
  cpSync(join(root, "package.json"), join(W, "package.json"));
  symlinkSync(join(root, "node_modules"), join(W, "node_modules"));
  const pj = join(W, "package.json");
  const VER = JSON.parse(readFileSync(pj, "utf8")).version;
  const T = join(W, "state");
  mkdirSync(T, { recursive: true });
  writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false }));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_PANE: "", TSM_NO_CLIENT_RELOAD: "" }; // the reload is what this tests, whatever the caller set
  const cli = join(W, "bin/tsm.mjs");
  const a = spawnSync(process.execPath, [cli, "new", "-d", "-C", T, "--", "sh", "-c", "echo REEXEC-PANE; sleep 100000"], { env: e, encoding: "utf8" }).stdout.trim();
  const bump = `node -e 'const fs=require("fs");const p=${JSON.stringify(pj)};const j=JSON.parse(fs.readFileSync(p,"utf8"));j.version="99.0.0";fs.writeFileSync(p,JSON.stringify(j))'`;
  const restart = `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} restart`;
  const steps = [
    { sleep: 1500, procs: true },
    { run: `${bump} && ${restart}`, sleep: 3500, procs: true, show: "after" },
    { run: `${restart}`, sleep: 3500, procs: true, show: "after2" },
  ];
  // drive.mjs runs ../bin/tsm.mjs next to itself: give the copy its own.
  mkdirSync(join(W, "test"), { recursive: true });
  cpSync(join(root, "test/drive.mjs"), join(W, "test/drive.mjs"));
  const r = spawnSync(process.execPath, [join(W, "test/drive.mjs"), "a", a], { env: { ...e, STEPS: JSON.stringify(steps), COLS: "100", ROWS: "24" }, encoding: "utf8", timeout: 60000 });
  const counts = [...r.stdout.matchAll(/^PROCS (\d+)/gm)].map((m) => Number(m[1]));
  assert.deepEqual(counts, [1, 1, 1], `the same one client stays on the terminal:\n${r.stdout.slice(0, 1500)}`);
  const after = r.stdout.split("---- after")[1] || "";
  assert.match(after, /REEXEC-PANE/, "pane still shown after the handoff");
  assert.doesNotMatch(after, /installed/, "no 'reattach' notice: it reloaded itself");
  const log = readFileSync(join(T, "client.log"), "utf8");
  assert.match(log, new RegExp(`reload: client ${VER.replace(/\./g, "\\.")} -> 99\\.0\\.0`), log.slice(-800));
  assert.equal((log.match(/reload: client/g) || []).length, 1, "reloaded once: the second handoff is to the same version");
  const pids = new Set([...log.matchAll(/attach pid (\d+)/g)].map((m) => m[1]));
  assert.equal(pids.size, 1, "the same process (execve keeps the pid): no second client");
  spawnSync(process.execPath, [cli, "stop"], { env: e });
  rmSync(W, { recursive: true, force: true });
});

test("inline images (images: inline, Ghostty): placements stay inside their pane, follow focus, scroll and resize, never stack", () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-inl-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, images: "inline" }));
  // 40x40 px PNG.
  const png = require("node:zlib") && (() => {
    const zlib = require("node:zlib");
    const W = 40, H = 40, raw = Buffer.alloc((W * 3 + 1) * H, 0x80);
    for (let y = 0; y < H; y++) raw[y * (W * 3 + 1)] = 0;
    const crc = (b) => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } c = 0xffffffff; for (const x of b) c = t[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (ty, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(ty), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
    const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8] = 8; ih[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
  })();
  // Like pi-tui: some text, upload+show at the cursor (a=T), later every
  // redraw is "delete all placements" then "place what is visible".
  const prog = (id, label) => `const png=${JSON.stringify(png)};
const esc=(s)=>process.stdout.write("\\u001b_G"+s+"\\u001b\\\\");
process.stdout.write("${label} top\\r\\n  ");
esc("a=T,f=100,q=2,C=1,c=10,r=4,i=${id},m=1;"+png.slice(0,40));
esc("m=0;"+png.slice(40));
process.stdout.write("\\r\\n\\r\\n\\r\\n\\r\\n${label} below\\r\\n");
setTimeout(()=>{ esc("a=d,d=a,q=2"); process.stdout.write("\\u001b[2;3H"); esc("a=p,q=2,C=1,c=10,r=4,i=${id}"); }, 300);
setInterval(()=>{},100000);`;
  writeFileSync(join(T, "a.mjs"), prog(11, "AAA"));
  writeFileSync(join(T, "b.mjs"), prog(22, "BBB"));
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "-n", "pa", "--", "node", join(T, "a.mjs")).stdout.trim();
  const ws2 = t("ws", "new", "other", "-C", T, "--no-pane").stdout.trim();
  const b = t("new", "-d", "-w", ws2, "-C", T, "-n", "pb", "--", "node", join(T, "b.mjs")).stdout.trim();
  assert.match(b, /^p\d+$/, b);
  spawnSync("sleep", ["1"]);
  const steps = [
    { sleep: 1800, show: "A" },
    { keys: "\x1b[1;3B", sleep: 1500, show: "B" },   // alt+down: next space (pane b)
    { keys: "\x1b[1;3A", sleep: 1500, show: "A2" },  // back
    { keys: "\x1cd", sleep: 800 },                     // prefix d: detach
  ];
  const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...e, COLS: "100", ROWS: "30", RAW: "1", TERM_PROGRAM: "ghostty", STEPS: JSON.stringify(steps) }, encoding: "utf8", timeout: 60000 });
  const raw = r.stdout;
  // Every upload is a=t (no display); displays are a=p with a fixed placement id, sent only on change.
  assert.doesNotMatch(raw, /_Ga=T/, "no upload-and-show from the client");
  assert.match(raw, /_Ga=t,f=100,q=2,i=\d+;/, "images uploaded");
  const places = [...raw.matchAll(/_Ga=p,i=\d+,p=1,/g)].length;
  assert.ok(places >= 2 && places < 20, `placements sent only on change (${places} times)`);
  const frames = kittyStates(raw).map((m) => [...m].map(([gid, x]) => [x.row, x.col, gid, x.c, x.r]));
  for (const f of frames) {
    assert.ok(f.length <= 1, `one pane on screen, at most one placement per frame: ${JSON.stringify(f)}`);
    for (const [row, col, gid, c, rws] of f) {
      // Pane area: right of the sidebar (31 cols), below the tab bar (row 1), above the status row.
      assert.ok(col >= 32 && col + c - 1 <= 100, `inside the pane horizontally: col ${col} c ${c}`);
      assert.ok(row >= 2 && row + rws - 1 <= 29, `inside the pane vertically: row ${row} r ${rws}`);
    }
  }
  const gids = frames.filter((f) => f.length).map((f) => f[0][2]);
  assert.ok(new Set(gids).size === 2, `both panes' images shown, one at a time: ${gids}`);
  // Detach clears everything of ours.
  assert.match(raw.slice(-4000), /_Ga=d,d=A,q=2/, "all images deleted on detach");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("inline images: a scrolled (cropped) placement keeps its y/h source rect; a smaller window clips to the pane", () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-inl2-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, images: "inline" }));
  const zlib = require("node:zlib");
  const W = 90, H = 180, raw = Buffer.alloc((W * 3 + 1) * H, 0x40);
  for (let y = 0; y < H; y++) raw[y * (W * 3 + 1)] = 0;
  const crc = (b) => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } c = 0xffffffff; for (const x of b) c = t[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (ty, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(ty), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8] = 8; ih[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
  // Upload + show 10x10 cells at row 3, then (like pi after PgDn) redraw with
  // the image scrolled 4 rows up: placed at row 1, cropped y=72,h=108,r=6.
  writeFileSync(join(T, "a.mjs"), `const png=${JSON.stringify(png)};
const esc=(s)=>process.stdout.write("\\u001b_G"+s+"\\u001b\\\\");
process.stdout.write("\\u001b[3;5H");
esc("a=T,f=100,q=2,C=1,c=10,r=10,i=7;"+png);
setTimeout(()=>{ esc("a=d,d=a,q=2"); process.stdout.write("\\u001b[1;5H"); esc("a=p,q=2,C=1,c=10,i=7,y=72,h=108,r=6"); }, 1200);
setInterval(()=>{},100000);`);
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "--", "node", join(T, "a.mjs")).stdout.trim();
  const drive = (cols, rows, steps) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...e, COLS: String(cols), ROWS: String(rows), RAW: "1", TERM_PROGRAM: "ghostty", STEPS: JSON.stringify(steps) }, encoding: "utf8", timeout: 60000 }).stdout;
  const places = (s) => [...s.matchAll(/\x1b\[(\d+);(\d+)H\x1b_Ga=p,i=\d+(?:,p=\d+)?,c=(\d+),r=(\d+)(?:,x=(\d+),y=(\d+),w=(\d+),h=(\d+))?/g)].map((m) => m.slice(1).map((v) => (v === undefined ? null : Number(v))));
  // Wide window: first the full image at pane row 3, then the cropped one at pane row 1.
  const wide = places(drive(100, 30, [{ sleep: 3000 }]));
  const last = wide[wide.length - 1];
  assert.ok(last, "placed");
  const [row, col, c, r, , y, , h] = last;
  // Window rows are 1-based; row 1 is the tab bar, so pane row 0 is window row 2.
  assert.equal(row, 2, `cropped image at the pane's first row: ${JSON.stringify(wide)}`);
  assert.deepEqual([c, r, y, h], [10, 6, 72, 108], "pi's crop kept: 6 rows, source y=72 h=108");
  assert.ok(wide.some((p) => p[0] === 2 + 2 && p[3] === 10), "the first, uncropped placement at pane row 2 (cursor row 3)");
  // Small window: the pane is 8 rows tall; the 10-row image placed at row 3
  // must be cut at the pane's bottom edge, never below it.
  const small = places(drive(60, 10, [{ sleep: 900 }]));
  for (const [rw, cl, cc, rr] of small) {
    assert.ok(rw >= 2 && rw + rr - 1 <= 9, `inside the 8-row pane: row ${rw} r ${rr}`);
    assert.ok(cl >= 32 && cl + cc - 1 <= 60, `inside the pane width: col ${cl} c ${cc}`);
  }
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("live handoff keeps a pane's images (pi never re-sends an uploaded image)", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-imgho-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  writeFileSync(join(T, "img.mjs"), `process.stdout.write("\\u001b_Ga=T,f=100,q=2,C=1,c=10,r=4,i=9;${png}\\u001b\\\\"); setInterval(()=>{},100000);`);
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "--", "node", join(T, "img.mjs")).stdout.trim();
  const rpc = (method, params) => new Promise((res) => { const c = net.createConnection(e.TSM_SOCKET); c.on("connect", () => c.write(JSON.stringify({ id: 1, method, params }) + "\n")); let b = ""; c.on("data", (d) => { b += d; if (b.includes("\n")) { c.end(); res(JSON.parse(b.split("\n")[0]).result); } }); });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal((await rpc("tsm.images", { pane: a })).images.length, 1, "image before restart");
  assert.equal(t("restart").status, 0);
  await new Promise((r) => setTimeout(r, 1500));
  const after = await rpc("tsm.images", { pane: a });
  assert.equal(after.images.length, 1, "image kept across the live handoff");
  assert.equal(after.placements.length, 1, "placement kept");
  assert.equal((await rpc("tsm.image.get", { pane: a, id: "9" })).data, png, "data intact");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("images inline: panes get TA_TSM_IMAGES=1 and TIM_AGENT_TSM_IMAGES=1 (ta, old and new names); marker: not set", () => {
  for (const [mode, want] of [["inline", "1"], ["marker", ""]]) {
    const T = mkdtempSync(join(tmpdir(), "tsm-imgenv-"));
    const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
    delete e.TIM_AGENT_TSM_IMAGES; delete e.TA_TSM_IMAGES;
    writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, images: mode }));
    const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
    const p = t("new", "-d", "-C", T, "--", "sh", "-c", 'echo "IMG=[$TIM_AGENT_TSM_IMAGES] NEW=[$TA_TSM_IMAGES]"; sleep 100000').stdout.trim();
    spawnSync("sleep", ["0.5"]);
    assert.match(t("capture", p).stdout, new RegExp(`IMG=\\[${want}\\] NEW=\\[${want}\\]`), `images ${mode}`);
    t("stop"); rmSync(T, { recursive: true, force: true });
  }
});

test("herdr gaps: pane.edges, pane.process_info (real fg processes), workspace.report_metadata (TTL, kept across restart)", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-gaps-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "--", "sh", "-c", "sleep 100000").stdout.trim();
  const b = t("split", a, "--", "sleep", "100001").stdout.trim();
  const rpc = (method, params) => new Promise((res) => { const c = net.createConnection(e.TSM_SOCKET); c.on("connect", () => c.write(JSON.stringify({ id: 1, method, params }) + "\n")); let s = ""; c.on("data", (d) => { s += d; if (s.includes("\n")) { c.end(); res(JSON.parse(s.split("\n")[0])); } }); });
  // edges: a is left of b.
  const ea = (await rpc("pane.edges", { pane_id: a })).result;
  assert.equal(ea.type, "pane_edges");
  assert.deepEqual([ea.edges.left, ea.edges.right, ea.edges.up, ea.edges.down], [false, true, false, false], JSON.stringify(ea));
  assert.ok(ea.edges.layout, "layout included");
  assert.match(t("edges", b).stdout, /left/);
  // process_info: the foreground process is the sleep, with its cwd.
  const pi = (await rpc("pane.process_info", { pane_id: b })).result.process_info;
  assert.equal(pi.pane_id, b);
  assert.ok(pi.shell_pid > 0 && /^\/dev\//.test(pi.tty || ""), JSON.stringify(pi));
  assert.ok(pi.foreground_processes.some((q) => q.name === "sleep" && /100001/.test(q.cmdline)), JSON.stringify(pi.foreground_processes));
  assert.match(t("process-info", b).stdout, /sleep/);
  // workspace.report_metadata: tokens show on the workspace, TTL expires them.
  const ws = JSON.parse(t("get", a, "--json").stdout).ws;
  assert.equal((await rpc("workspace.report_metadata", { workspace_id: ws, source: "ci", tokens: { build: "green" } })).result.type, "ok");
  assert.equal((await rpc("workspace.report_metadata", { workspace_id: ws, source: "tmp", tokens: { note: "soon gone" }, ttl_ms: 300 })).result.type, "ok");
  let w = (await rpc("workspace.get", { workspace_id: ws })).result.workspace;
  const list = JSON.parse(t("ws", "ls", "--json").stdout || "null") || (await rpc("tsm.ws.list", {})).result.workspaces;
  const mine = (list.workspaces || list).find((x) => x.id === ws);
  assert.deepEqual(mine.metadata, { build: "green", note: "soon gone" }, JSON.stringify(mine));
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual((await rpc("tsm.ws.list", {})).result.workspaces.find((x) => x.id === ws).metadata, { build: "green" }, "TTL expired");
  assert.equal((await rpc("workspace.report_metadata", { workspace_id: ws, source: "x", tokens: { "bad key!": "1" } })).error?.message ? 1 : 0, 1, "bad token key refused");
  // kept across a restart
  t("restart");
  await new Promise((r) => setTimeout(r, 1200));
  assert.deepEqual((await rpc("tsm.ws.list", {})).result.workspaces.find((x) => x.id === ws).metadata, { build: "green" }, "kept across restart");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("tab renumber: a space's tabs go back to t1, t2… with their panes, layouts and names", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-renum-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "--", "sleep", "100000").stdout.trim();
  const ws = JSON.parse(t("get", a, "--json").stdout).ws;
  // tabs t2 (named, split) and t3; then t1 goes away with its pane.
  const b = t("tab", "new", "-w", ws, "-n", "second", "--", "sleep", "100001").stdout.trim().split(/\s+/).pop();
  const bPane = JSON.parse(t("ls", "--json").stdout).find((p) => p.tab === `${ws}:t2`).id;
  const c = t("split", bPane, "--", "sleep", "100002").stdout.trim();
  t("tab", "new", "-w", ws, "--", "sleep", "100003");
  t("kill", a);
  const before = JSON.parse(t("tab", "ls", "-w", ws, "--json").stdout || "null") || null;
  assert.match(t("tab", "renumber").stdout, new RegExp(`${ws}:t2 -> ${ws}:t1`));
  const panes = JSON.parse(t("ls", "--json").stdout);
  assert.equal(panes.find((p) => p.id === bPane).tab, `${ws}:t1`, "pane follows its tab");
  assert.equal(panes.find((p) => p.id === c).tab, `${ws}:t1`);
  const L = JSON.parse(t("layout", bPane, "--json").stdout);
  assert.ok(L.tree && L.tree.dir === "h", "split layout kept");
  assert.match(t("tab", "ls", "-w", ws).stdout, new RegExp(`${ws}:t1 .*second`), "name kept");
  assert.match(t("tab", "ls", "-w", ws).stdout, new RegExp(`${ws}:t2 `));
  assert.match(t("tab", "renumber").stdout, /already numbered/);
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("windows pictures: OSC 7578;k wraps Kitty (ConPTY drops APC), stored like Kitty; Windows Terminal gets Sixel", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-osc7578-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, images: "inline" }));
  // 16x16 RGB PNG, half red half blue.
  const zlib = require("node:zlib");
  const W = 16, H = 16, raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) { raw[y * (W * 3 + 1)] = 0; for (let x = 0; x < W; x++) { const o = y * (W * 3 + 1) + 1 + x * 3; raw[o] = y < 8 ? 255 : 0; raw[o + 2] = y < 8 ? 0 : 255; } }
  const crc = (b) => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } c = 0xffffffff; for (const x of b) c = t[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (ty, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(ty), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8] = 8; ih[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
  // What tim-agent sends on Windows: each Kitty APC body as OSC 7578;k;base64 (two chunks, like pi-tui).
  const wrap = (body) => `\x1b]7578;k;${Buffer.from(body, "latin1").toString("base64")}\x07`;
  writeFileSync(join(T, "img.mjs"), `process.stdout.write("pic:\\r\\n  " + ${JSON.stringify(wrap("Ga=T,f=100,q=2,C=1,c=6,r=3,i=31,m=1;" + png.slice(0, 40)))} + ${JSON.stringify(wrap("Gm=0;" + png.slice(40)))} + "\\r\\n\\r\\n\\r\\n\\r\\nafter\\r\\n"); setInterval(()=>{},100000);`);
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "--", "node", join(T, "img.mjs")).stdout.trim();
  await new Promise((r) => setTimeout(r, 800));
  const rpc = (method, params) => new Promise((res) => { const c = net.createConnection(e.TSM_SOCKET); c.on("connect", () => c.write(JSON.stringify({ id: 1, method, params }) + "\n")); let s = ""; c.on("data", (d) => { s += d; if (s.includes("\n")) { c.end(); res(JSON.parse(s.split("\n")[0]).result); } }); });
  const im = await rpc("tsm.images", { pane: a });
  assert.equal(im.images.length, 1, "image stored from OSC 7578");
  assert.deepEqual([im.images[0].id, im.images[0].w, im.images[0].h, im.images[0].pxW], ["31", 6, 3, 16]);
  assert.equal(im.placements.length, 1, "shown at the cursor like Kitty a=T");
  assert.equal((await rpc("tsm.image.get", { pane: a, id: "31" })).data, png, "PNG intact");
  assert.doesNotMatch(t("capture", a).stdout, /7578|Ga=T/, "the OSC is not printed as text");
  // OSC 7578;k@row,col: the picture goes to that cell, wherever the cursor is
  // (ConPTY may deliver the cursor move after the OSC).
  const b = t("new", "-d", "-C", T, "--", "node", "-e", `process.stdout.write("\\x1b[20;1Hcursor here" + ${JSON.stringify(wrap("Ga=T,f=100,q=2,C=1,c=6,r=3,i=32;" + png).replace("7578;k;", "7578;k@5,9;"))}); setInterval(()=>{},100000)`).stdout.trim();
  await new Promise((r) => setTimeout(r, 800));
  const pb = (await rpc("tsm.images", { pane: b })).placements;
  assert.deepEqual([pb[0].row, pb[0].col], [4, 8], "placed at row 5, col 9 (1-based) from the OSC, not at the cursor");
  // Client in Windows Terminal (WT_SESSION set): Sixel at the placement, no Kitty.
  const raw2 = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...e, COLS: "100", ROWS: "30", RAW: "1", TERM_PROGRAM: "", WT_SESSION: "x", STEPS: JSON.stringify([{ sleep: 2000 }, { keys: "\x1cd", sleep: 500 }]) }, encoding: "utf8", timeout: 40000 }).stdout;
  assert.doesNotMatch(raw2, /\x1b_G/, "no Kitty graphics to Windows Terminal");
  const m = /\x1b\[(\d+);(\d+)H\x1bP0;1;0q"1;1;(\d+);(\d+)/.exec(raw2);
  assert.ok(m, "a Sixel picture is drawn");
  assert.deepEqual([Number(m[3]), Number(m[4])], [6 * 9, 3 * 18], "sized to its 6x3 cells (9x18 px default)");
  assert.ok(Number(m[2]) >= 32, "inside the pane, right of the sidebar");
  assert.match(raw2, /#\d+;2;100;0;0/, "red in the palette");
  assert.match(raw2, /#\d+;2;0;0;100/, "blue in the palette");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("live handoff while other tsm commands run: no second server, every pane keeps its process", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-horace-"));
  // The handoff holds its socket-free gap open for 2 s (test hook), and a
  // `tsm ls` - which starts a server when it finds none - runs inside it.
  // Without the guard that ls started a plain server, the handoff server
  // exited "already running", and the panes were lost (2026-12-24 10:24).
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "", TSM_TEST_HANDOFF_GAP_MS: "2000" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  for (let i = 0; i < 3; i++) t("new", "-d", "-C", T, "--", "sleep", String(200000 + i));
  const pids = () => Object.fromEntries(JSON.parse(t("ls", "--json").stdout).map((p) => [p.id, p.pid]));
  const before = pids();
  const { spawn } = require("node:child_process");
  const restart = new Promise((r) => { let out = ""; const c = spawn(process.execPath, [cli, "restart"], { env: e }); c.stdout.on("data", (d) => { out += d; }); c.on("exit", () => r(out)); });
  // Wait until the old server has let go of the socket (the gap), then race it.
  for (let i = 0; i < 50 && existsSyncFs(join(T, "s.sock")); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(existsSyncFs(join(T, "s.sock")), false, "the handoff gap opened");
  const racer = spawnSync(process.execPath, [cli, "ls"], { env: e, encoding: "utf8", timeout: 30000 });
  assert.equal(racer.status, 0, racer.stderr);
  // It waited for the handoff server: it sees the 3 panes, not an empty new server.
  assert.doesNotMatch(racer.stdout, /no panes/, "the racing command did not start an empty server");
  assert.equal((racer.stdout.match(/^\s+\d+ p\d+ /gm) || []).length, 3, racer.stdout);
  const out = await restart;
  assert.match(out, /restarted: pid \d+ → \d+, 3 of 3 panes kept running/, out);
  assert.deepEqual(pids(), before, "same process in every pane");
  const log = readFileSync(join(T, "server.log"), "utf8");
  assert.match(log, /handoff: adopted 3 of 3/);
  assert.doesNotMatch(log, /tsm server already running/, "the handoff server did not lose the socket");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("tsm redraw: a program that repaints on resize gets a resize, its stale screen is replaced", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-redraw-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  // Draws "STALE" once; on every resize clears and draws "FRESH <rows>".
  writeFileSync(join(T, "tui.mjs"), `process.stdout.write("\\x1b[2J\\x1b[HSTALE STATUS");
process.stdout.on("resize", () => process.stdout.write("\\x1b[2J\\x1b[HFRESH " + process.stdout.rows));
setInterval(()=>{},1e6);`);
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const a = t("new", "-d", "-C", T, "--", "node", join(T, "tui.mjs")).stdout.trim();
  await new Promise((r) => setTimeout(r, 600));
  assert.match(t("capture", a).stdout, /STALE STATUS/);
  const rows = JSON.parse(t("get", a, "--json").stdout).size.rows;
  assert.match(t("redraw", a).stdout, new RegExp(`redrawn: ${a}`));
  await new Promise((r) => setTimeout(r, 600));
  const after = t("capture", a).stdout;
  assert.doesNotMatch(after, /STALE/, "stale screen gone");
  assert.match(after, new RegExp(`FRESH ${rows}(\\D|$)`), "repainted at its own size again");
  assert.equal(JSON.parse(t("get", a, "--json").stdout).size.ptyRows, rows, "size put back");
  assert.match(t("redraw", "--all").stdout, new RegExp(`redrawn: .*${a}`));
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("auto redraw: after a live handoff, imported panes are repainted once right at the first attach (not when each is shown, like herdr)", () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-autoredraw-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  // Counts the resizes it sees; draws "PAINT n" on each, "STALE" at start.
  writeFileSync(join(T, "tui.mjs"), `let n = 0; process.stdout.write("\\x1b[2J\\x1b[HSTALE");
process.stdout.on("resize", () => process.stdout.write("\\x1b[2J\\x1b[HPAINT " + (++n)));
setInterval(()=>{},1e6);`);
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const p = t("new", "-d", "-C", T, "--", "node", join(T, "tui.mjs")).stdout.trim();
  const drive = (steps) => spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", p], { env: { ...e, STEPS: JSON.stringify(steps), COLS: "120", ROWS: "30" }, encoding: "utf8", timeout: 60000 });
  drive([{ sleep: 2500, procs: false }]);
  const shown = t("capture", p).stdout;
  // Live handoff while the window is attached, then show it again: repainted once by tsm.
  drive([{ run: `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} restart`, sleep: 3500 }]);
  const log = readFileSync(join(T, "server.log"), "utf8");
  assert.match(log, /handoff nudge 1 panes/, log.slice(-1500));
  assert.doesNotMatch(log, /redraw on show/, "nothing is nudged when a pane is shown");
  const n0 = Number(/PAINT (\d+)/.exec(shown)?.[1] || 0), n1 = Number(/PAINT (\d+)/.exec(t("capture", p).stdout)?.[1] || 0);
  assert.ok(n1 > n0, `repainted after the handoff (${n0} -> ${n1})`);
  // Only once: attaching and showing it again does not repaint it.
  const before = t("capture", p).stdout;
  drive([{ sleep: 2500, procs: false }]);
  assert.equal(t("capture", p).stdout, before, "no repaint when the pane is shown again");
  const size = JSON.parse(t("get", p, "--json").stdout).size;
  assert.deepEqual([size.ptyRows, size.ptyCols], [size.rows, size.cols], "pty back at its slot size");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("herdr pane.neighbor / pane.resize / pane.swap / pane.focus_direction / pane.current with no window", async () => {
  const call = (method, params = {}) => new Promise((res, rej) => {
    const sk = net.createConnection(env.TSM_SOCKET); let b = "";
    sk.on("data", (d) => { b += d; if (b.includes("\n")) { sk.destroy(); res(JSON.parse(b)); } });
    sk.on("error", rej); sk.write(JSON.stringify({ id: "t", method, params }) + "\n");
  });
  const cr = await call("workspace.create", { label: "hlay", cwd: tmpdir(), focus: false });
  const a = cr.result.root_pane.pane_id;
  const b = (await call("pane.split", { target_pane_id: a, direction: "right", focus: false })).result.pane.pane_id;
  assert.ok(b && b !== a);
  // a | b
  let r = await call("pane.neighbor", { pane_id: a, direction: "right" });
  assert.equal(r.result.type, "pane_neighbor"); assert.equal(r.result.neighbor.neighbor_pane_id, b);
  assert.equal((await call("pane.neighbor", { pane_id: a, direction: "left" })).result.neighbor.neighbor_pane_id, null);
  assert.equal((await call("pane.neighbor", { pane_id: a, direction: "sideways" })).error.code, "invalid_params");
  // resize: a grows right by 0.1, then shrinks back by default 0.05 twice.
  r = await call("pane.resize", { pane_id: a, direction: "right", amount: 0.1 });
  assert.equal(r.result.type, "pane_resize"); assert.equal(r.result.resize.changed, true);
  const tree = () => call("pane.layout", { pane_id: a }).then((x) => JSON.stringify(x.result.layout));
  assert.match(await tree(), /"ratio":0\.6\b/);
  await call("pane.resize", { pane_id: a, direction: "left" }); await call("pane.resize", { pane_id: b, direction: "left" });
  assert.match(await tree(), /"ratio":0\.5\b/, "b's left border is the same split");
  // swap by direction, then by ids
  r = await call("pane.swap", { pane_id: a, direction: "right" });
  assert.equal(r.result.swap.changed, true); assert.equal(r.result.swap.target_pane_id, b);
  assert.equal((await call("pane.neighbor", { pane_id: b, direction: "right" })).result.neighbor.neighbor_pane_id, a, "now b | a");
  assert.equal((await call("pane.swap", { source_pane_id: a, target_pane_id: a })).result.swap.reason, "same_pane");
  assert.equal((await call("pane.swap", { pane_id: a, direction: "right" })).result.swap.reason, "no_neighbor");
  // focus by direction, and pane.current without a window falls back to the last focused pane
  r = await call("pane.focus_direction", { pane_id: a, direction: "left" });
  assert.equal(r.result.type, "pane_focus_direction"); assert.equal(r.result.focus.focused_pane_id, b);
  r = await call("pane.current", {});
  assert.equal(r.result?.type, "pane_current", JSON.stringify(r));
  await call("workspace.close", { workspace_id: cr.result.workspace.workspace_id });
});

test("herdr worktree.list / create / open / remove map onto tsm worktree spaces", async () => {
  const call = (method, params = {}) => new Promise((res, rej) => {
    const sk = net.createConnection(env.TSM_SOCKET); let b = "";
    sk.on("data", (d) => { b += d; if (b.includes("\n")) { sk.destroy(); res(JSON.parse(b)); } });
    sk.on("error", rej); sk.write(JSON.stringify({ id: "t", method, params }) + "\n");
  });
  const R = mkdtempSync(join(tmpdir(), "tsm-hwt-"));
  spawnSync("git", ["-C", R, "init", "-q"]);
  spawnSync("git", ["-C", R, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init"]);
  let r = await call("worktree.list", { cwd: R });
  assert.equal(r.result.type, "worktree_list", JSON.stringify(r)); assert.equal(r.result.worktrees.length, 1);
  assert.equal(r.result.worktrees[0].is_linked_worktree, false);
  r = await call("worktree.create", { cwd: R, branch: "feat-y", path: join(R, "..", `${R.split("/").pop()}-y`) });
  assert.equal(r.result.type, "worktree_created", JSON.stringify(r));
  const wid = r.result.workspace.workspace_id;
  assert.equal(r.result.worktree.branch, "feat-y"); assert.equal(r.result.worktree.is_linked_worktree, true);
  r = await call("worktree.list", { cwd: R });
  const y = r.result.worktrees.find((w) => w.branch === "feat-y");
  assert.equal(y?.open_workspace_id, wid);
  r = await call("worktree.open", { cwd: R, branch: "feat-y" });
  assert.equal(r.result.type, "worktree_opened"); assert.equal(r.result.already_open, true);
  r = await call("worktree.remove", { workspace_id: wid });
  assert.equal(r.result.type, "worktree_removed", JSON.stringify(r));
  assert.equal(existsSyncFs(y.path), false);
  rmSync(R, { recursive: true, force: true });
});

test("first prompt of a new pane: ta says 'not ready' right after attaching; tsm retries the channel instead of typing (a typed prompt sat unsubmitted)", { skip: process.platform === "win32" && "unix socket test" }, async () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-notready-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_PANE: "" };
  writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false }));
  const t = (...a) => { const r = spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 }); return r.stdout; };
  // The "agent": prints the pane token where the test can read it, then waits for typed input (a typed prompt would land here).
  const fake = join(T, "fake.js");
  writeFileSync(fake, `require("fs").writeFileSync(${JSON.stringify(join(T, "tok"))}, process.env.OSC7577_TOKEN || ""); process.stdin.setRawMode?.(true); process.stdin.on("data", (d) => require("fs").appendFileSync(${JSON.stringify(join(T, "typed"))}, d)); setInterval(() => {}, 1e6);`);
  try {
    const p = t("new", "-d", "-C", T, "-p", "first prompt", "--", process.execPath, fake).trim();
    for (let i = 0; i < 50 && !existsSyncFs(join(T, "tok")); i++) await new Promise((r) => setTimeout(r, 100));
    const token = readFileSync(join(T, "tok"), "utf8");
    // Attach a channel that answers "not ready" for 700 ms, then takes the prompt.
    const ch = net.createConnection(join(T, "s.sock"));
    let buf = "", attempts = 0, took = null; const t0 = Date.now();
    ch.on("data", (d) => {
      buf += d; let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
        if (m.type !== "command") continue;
        attempts++;
        if (Date.now() - t0 < 700) ch.write(JSON.stringify({ type: "command_result", id: m.id, ok: false, error: "not ready" }) + "\n");
        else { took = m.command.message; ch.write(JSON.stringify({ type: "command_result", id: m.id, ok: true }) + "\n"); }
      }
    });
    ch.write(JSON.stringify({ id: 1, method: "tsm.agent.attach", params: { pane: p, token } }) + "\n");
    // The channel needs a session id before tsm sends the prompt: a hello like ta's.
    await new Promise((r) => setTimeout(r, 100));
    ch.write(JSON.stringify({ type: "hello", sessionId: "s-notready", cwd: T, model: "m", version: "0.9.32" }) + "\n");
    for (let i = 0; i < 60 && took == null; i++) await new Promise((r) => setTimeout(r, 100));
    ch.destroy();
    writeFileSync(join(T, "took"), took ?? "");
    assert.equal(existsSyncFs(join(T, "took")) && readFileSync(join(T, "took"), "utf8"), "first prompt", "the prompt reached the agent through the channel");
    assert.ok(attempts >= 3, `retried (${attempts} attempts)`);
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(!existsSyncFs(join(T, "typed")) || !readFileSync(join(T, "typed"), "utf8").includes("first prompt"), "nothing typed into the pane");
  } finally { try { t("stop", "--force"); } catch { } rmSync(T, { recursive: true, force: true }); }
});

test("agent channel end to end: real tim-agent in a pane, prompts/tool calls/Stop/steer from the socket, survives a live restart", { skip: process.platform === "win32" && "unix socket test" }, () => {
  const r = spawnSync(process.execPath, [join(root, "test/agent-e2e.mjs")], { encoding: "utf8", timeout: 240000, env: { ...process.env, TSM_PANE: "" } });
  if (/^SKIP/m.test(r.stdout)) return;
  assert.equal(r.status, 0, r.stdout.slice(-3000) + r.stderr.slice(-1000));
  assert.match(r.stdout, /ALL PASS/);
});

test("phone relay end to end: pair, sealed requests, stream, history, new session, forged key, restart, unpair (needs RELAY or wrangler dev)", () => {
  const r = spawnSync(process.execPath, [join(root, "test/remote-e2e.mjs")], { encoding: "utf8", timeout: 240000, env: { ...process.env, TSM_PANE: "" } });
  if (/^SKIP/m.test(r.stdout)) return;
  assert.equal(r.status, 0, r.stdout.slice(-3000) + r.stderr.slice(-1000));
  assert.match(r.stdout, /ALL PASS/);
});
test("add-on terminal engines: loaded from <TSM_DIR>/engines/<name>; missing, broken, wrong API or failing self-test fall back to xterm; a pane runs on the add-on", async () => {
  const E = mkdtempSync(join(tmpdir(), "tsm-engines-"));
  const xtermUrl = pathToFileURL(join(root, "src/vt-xterm.mjs")).href;
  const addon = (name, body, main = "index.mjs") => { mkdirSync(join(E, name), { recursive: true }); writeFileSync(join(E, name, "package.json"), JSON.stringify({ name, main })); writeFileSync(join(E, name, main), body); };
  // A working add-on: xterm under another name, marking its terminals so the test can tell.
  addon("fake", `import { createVT as x } from ${JSON.stringify(xtermUrl)}; export const TSM_ENGINE_API = 1; export function createVT(o) { const vt = x(o); vt.engine = "fake"; return vt; }`, "engine.mjs");
  addon("oldapi", `export const TSM_ENGINE_API = 0; export function createVT() {}`);
  addon("throws", `throw new Error("native module did not load");`);
  addon("liar", `export const TSM_ENGINE_API = 1; export function createVT() { return { write() {}, line: () => ({ text: () => "garbage" }), resize() {}, dispose() {}, cols: 1, rows: 1 }; }`);
  const probe = (name) => spawnSync(process.execPath, ["--input-type=module", "-e", `import { loadEngine, engineStatus, engines, createVT } from ${JSON.stringify(pathToFileURL(join(root, "src/vt.mjs")).href)}; await loadEngine(${JSON.stringify(name)}, { dir: ${JSON.stringify(E)} }); console.log(JSON.stringify({ ...engineStatus(), list: engines({ dir: ${JSON.stringify(E)} }), vt: createVT({ cols: 10, rows: 3 }).engine }));`], { encoding: "utf8" });
  const j = (name) => { const r = probe(name); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.trim()); };
  let r = j("fake");
  assert.deepEqual([r.running, r.error, r.vt], ["fake", null, "fake"], "the add-on is used");
  assert.deepEqual(r.list.sort(), ["fake", "liar", "oldapi", "throws", "xterm"]);
  for (const [name, why] of [["missing", /not installed/], ["oldapi", /engine API 0/], ["throws", /did not load/], ["liar", /self-test/], ["../etc", /bad engine name/]]) {
    r = j(name);
    assert.equal(r.running, "xterm", `${name}: falls back to xterm`);
    assert.match(r.error || "", why, `${name}: ${r.error}`);
  }
  // A real server with config engine = the add-on: its panes run on it; doctor shows it.
  const T = mkdtempSync(join(tmpdir(), "tsm-engine-srv-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_ENGINES_DIR: E, TSM_PANE: "" };
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  try {
    for (const [engine, ok] of [["fake", true], ["throws", false]]) {
      writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false, engine }));
      const p = t("new", "-d", "-C", T, "--", "sh", "-c", "echo ENGINE-PANE-OK; sleep 30").stdout.trim();
      assert.equal(t("wait-output", p, "ENGINE-PANE-OK", "--timeout", "10").status, 0, `${engine}: the pane works`);
      const doc = t("doctor").stdout;
      if (ok) assert.match(doc, /✓ engine fake/); else assert.match(doc, /! engine "throws" not used \(native module did not load\); running on xterm/);
      assert.match(readFileSync(join(T, "server.log"), "utf8"), ok ? /engine fake/ : /engine "throws" not used/);
      t("stop", "--force");
    }
  } finally { t("stop", "--force"); rmSync(T, { recursive: true, force: true }); rmSync(E, { recursive: true, force: true }); }
});

test("tsm engine install/rm: downloads the add-on for this platform from its release (sha256 checked), unpacks it, the loader uses it; a bad checksum leaves the old one", { skip: process.platform === "win32" && "tar.gz packing in the test" }, async () => {
  const W = mkdtempSync(join(tmpdir(), "tsm-enginst-"));
  const { platformTag } = await import(join(root, "src/engines.mjs"));
  const ver = "0.1.0", file = `tsm-engine-ghostty-${ver}-${platformTag()}.tar.gz`;
  const src = join(W, "src"); mkdirSync(src);
  const xtermUrl = pathToFileURL(join(root, "src/vt-xterm.mjs")).href;
  writeFileSync(join(src, "package.json"), JSON.stringify({ name: "tsm-engine-ghostty", version: ver, main: "index.mjs" }));
  writeFileSync(join(src, "index.mjs"), `import { createVT as x } from ${JSON.stringify(xtermUrl)}; export const TSM_ENGINE_API = 1; export function createVT(o) { const vt = x(o); vt.engine = "ghostty-stand-in"; return vt; }`);
  const rel = join(W, "rel"); mkdirSync(rel);
  execFileSync("tar", ["-czf", join(rel, file), "-C", src, "."]);
  const sum = () => createHashT("sha256").update(readFileSync(join(rel, file))).digest("hex");
  writeFileSync(join(rel, file + ".sha256"), `${sum()}  ${file}\n`);
  const portFile = join(W, "port");
  const srv = spawn(process.execPath, ["-e", `const h=require("http"),f=require("fs"),p=require("path");const s=h.createServer((q,r)=>{if(q.url.endsWith("/releases/latest")){r.setHeader("content-type","application/json");return r.end(JSON.stringify({tag_name:"v${ver}"}))}const m=/\\/releases\\/download\\/[^/]+\\/([^/?]+)$/.exec(q.url);const fl=m&&p.join(${JSON.stringify(rel)},m[1]);if(!fl||!f.existsSync(fl)){r.statusCode=404;return r.end()}r.end(f.readFileSync(fl))});s.listen(0,"127.0.0.1",()=>f.writeFileSync(${JSON.stringify(portFile)},String(s.address().port)))`], { stdio: "ignore" });
  srv.unref(); process.once("exit", () => srv.kill());
  for (let i = 0; i < 50 && !existsSyncFs(portFile); i++) await new Promise((r) => setTimeout(r, 100));
  const gh = `http://127.0.0.1:${readFileSync(portFile, "utf8")}`;
  const T = join(W, "tsm"); mkdirSync(T);
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_GITHUB_URL: gh, TSM_GITHUB_API: gh, TSM_PANE: "" };
  writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false }));
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  try {
    const inst = t("engine", "install", "ghostty");
    assert.equal(inst.status, 0, inst.stderr);
    assert.match(inst.stdout, new RegExp(`installed ghostty ${ver}`));
    assert.ok(existsSyncFs(join(T, "engines", "ghostty", "index.mjs")), "unpacked into <TSM_DIR>/engines/ghostty");
    assert.match(t("engine", "ls").stdout, /  ghostty\n/);
    assert.ok(!existsSyncFs(join(T, "s.sock")), "engine install and ls do not start a server");
    const probe = spawnSync(process.execPath, ["--input-type=module", "-e", `import { loadEngine, engineStatus, createVT } from ${JSON.stringify(pathToFileURL(join(root, "src/vt.mjs")).href)}; await loadEngine("ghostty", { dir: ${JSON.stringify(join(T, "engines"))} }); console.log(engineStatus().running, createVT({ cols: 5, rows: 2 }).engine);`], { encoding: "utf8" });
    assert.equal(probe.stdout.trim(), "ghostty ghostty-stand-in", probe.stderr);
    // A tampered download is refused and the installed one stays.
    writeFileSync(join(rel, file + ".sha256"), `${"0".repeat(64)}  ${file}\n`);
    const bad = t("engine", "install", "ghostty");
    assert.notEqual(bad.status, 0); assert.match(bad.stderr, /checksum mismatch/);
    assert.ok(existsSyncFs(join(T, "engines", "ghostty", "index.mjs")), "the old install is kept");
    assert.match(t("engine", "rm", "ghostty").stdout, /removed/);
    assert.ok(!existsSyncFs(join(T, "engines", "ghostty")));
    // A server that started before the install: ls says to restart, not "not installed".
    writeFileSync(join(rel, file + ".sha256"), `${sum()}  ${file}\n`);
    writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false, engine: "ghostty" }));
    assert.equal(t("start-server").status, 0);
    assert.match(t("engine", "ls").stdout, /! "ghostty" not used: not installed/);
    assert.equal(t("engine", "install", "ghostty").status, 0);
    assert.match(t("engine", "ls").stdout, /! "ghostty" was installed after the server started: tsm restart/);
    assert.equal(t("restart").status, 0);
    const ls = t("engine", "ls").stdout;
    assert.match(ls, /\* ghostty  running/); assert.doesNotMatch(ls, /^!/m);
    assert.match(t("engine", "rm", "xterm").stderr, /built in/);
  } finally { t("stop", "--force"); srv.kill(); rmSync(W, { recursive: true, force: true }); }
});

test("macOS login session: a server started from ssh (Background) is started through launchd in gui/<uid>; not from Aqua or without a GUI session", async () => {
  const { loginSessionPlan } = await import(join(root, "src/platform.mjs"));
  const base = { uid: 501, node: "/opt/node", flags: ["--max-semi-space-size=1"], server: "/x/src/server.mjs", log: "/h/.tsm/server.log", home: "/h", env: { PATH: "/bin", HOME: "/h", TSM_DIR: "/h/.tsm", SSH_AUTH_SOCK: "/tmp/agent", SSH_CONNECTION: "1 2 3 4", LANG: "en_US.UTF-8" } };
  assert.equal(loginSessionPlan({ ...base, session: "Aqua", gui: true }), null, "already in the login session");
  assert.equal(loginSessionPlan({ ...base, session: "Background", gui: false }), null, "nobody logged in at the screen");
  assert.equal(loginSessionPlan({ ...base, session: "", gui: true }), null, "unknown session");
  const p = loginSessionPlan({ ...base, session: "Background", gui: true });
  assert.equal(p.domain, "gui/501");
  assert.match(p.plist, /<string>\/bin\/sh<\/string><string>-c<\/string><string>"\$@" &lt;\/dev\/null &amp;<\/string><string>tsm-server<\/string><string>\/opt\/node<\/string><string>--max-semi-space-size=1<\/string><string>\/x\/src\/server.mjs<\/string>/, "the shell backgrounds the server and exits");
  assert.match(p.plist, /<key>AbandonProcessGroup<\/key><true\/>/);
  assert.match(p.plist, /<key>TSM_DIR<\/key><string>\/h\/.tsm<\/string>/, "tsm's env goes along");
  assert.doesNotMatch(p.plist, /SSH_/, "nothing from the ssh session");
  assert.doesNotMatch(p.plist, /KeepAlive/, "one shot: launchd doesn't restart it");
  if (process.platform === "darwin") assert.equal(spawnSync("plutil", ["-lint", "-"], { input: p.plist, encoding: "utf8" }).status, 0, "a valid plist");
});

test("phone folders skip temp folders (macOS /var/folders, /tmp, Windows %TEMP%), keep real ones", async () => {
  const { isTempDir } = await import(join(root, "src/remote.mjs"));
  const { tmpdir: td } = await import("node:os");
  for (const d of ["/tmp", "/tmp/x", "/private/tmp/ta-herdr", "/var/folders/ng/z2/T/tsm-x", "/private/var/folders/ng/T", join(td(), "a")]) assert.equal(isTempDir(d), true, d);
  for (const d of ["/Users/me/git/tsm", "/Users/me/tmpstuff", "/tmpfoo", "/home/me", "/"]) assert.equal(isTempDir(d), false, d);
  const win = { TEMP: "C:\\Users\\u\\AppData\\Local\\Temp" }, wtmp = win.TEMP;
  assert.equal(isTempDir("C:\\Users\\u\\AppData\\Local\\Temp\\tsm-x", win, wtmp), true);
  assert.equal(isTempDir("c:\\users\\u\\appdata\\local\\temp", win, wtmp), true, "case-insensitive");
  assert.equal(isTempDir("C:\\Users\\u\\git\\proj", win, wtmp), false);
});

test("remote boxes: seal/open round trip, tamper and wrong key rejected", async () => {
  const { seal, open } = await import(join(root, "src/remote.mjs"));
  const { randomBytes } = await import("node:crypto");
  const k = randomBytes(32), box = seal(k, { a: 1, s: "x".repeat(100) });
  assert.deepEqual(open(k, box), { a: 1, s: "x".repeat(100) });
  const raw = Buffer.from(box, "base64url"); raw[20] ^= 1;
  assert.throws(() => open(k, raw.toString("base64url")));
  assert.throws(() => open(randomBytes(32), box));
});
test("config: a byte-order mark is skipped; a relay set while running is used at once (no restart)", async () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-bomcfg-"));
  const cfgFile = join(T, "config.json");
  // A config with a BOM, as Windows editors / PowerShell write it.
  writeFileSync(cfgFile, "\uFEFF" + JSON.stringify({ autoStart: false, git: false, hostName: "bom-host" }));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: cfgFile, TSM_PANE: "" };
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  const call = (method, params) => new Promise((res, rej) => { const s = net.createConnection(e.TSM_SOCKET); let b = ""; s.on("data", (d) => { b += d; if (b.includes("\n")) { s.destroy(); const m = JSON.parse(b); m.error ? rej(new Error(m.error.message || m.error)) : res(m.result); } }); s.on("error", rej); s.write(JSON.stringify({ id: 1, method, params }) + "\n"); });
  t("new", "-d", "--", "sleep", "60");
  const r = t("doctor");
  assert.doesNotMatch(r.stdout + r.stderr, /bad config|not valid JSON/, "BOM config parses");
  // No relay yet: pair fails; set one through tsm.config.set; the running server now knows it.
  await assert.rejects(call("tsm.remote.pair", {}), /no relay configured/);
  await call("tsm.config.set", { key: "relay", value: "http://127.0.0.1:9" });
  const st = await call("tsm.remote.status", {});
  assert.match(JSON.stringify(st), /127\.0\.0\.1:9/, "status shows the relay set at runtime: " + JSON.stringify(st));
  await assert.rejects(call("tsm.remote.pair", {}), /not reachable/, "pair now tries that relay (unreachable here), not 'no relay configured'");
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("status line keeps the pane's state when the pane holds a picture (no picture hint)", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-imgstatus-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, images: "marker" }));
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  // A 1x1 PNG over the Kitty graphics protocol, then a marker line.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  writeFileSync(join(T, "pic.mjs"), `process.stdout.write("\\u001b_Ga=T,f=100,q=2,c=2,r=1;${png}\\u001b\\\\\\r\\nPIC-DONE\\r\\n"); setInterval(() => {}, 1e6);`);
  const a = t("new", "-d", "-C", T, "--", process.execPath, join(T, "pic.mjs")).stdout.trim();
  assert.equal(t("wait-output", a, "PIC-DONE", "--timeout", "15").status, 0);
  const out = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...e, STEPS: JSON.stringify([{ sleep: 1500, show: "s" }]), COLS: "120", ROWS: "20" }, encoding: "utf8", timeout: 30000 }).stdout;
  const status = out.split("\n").filter(Boolean).at(-1) || "";
  assert.match(status, new RegExp(`(idle|done)\\s+${a}`), "the pane's state and id are on the status line: " + status);
  assert.doesNotMatch(status, /🖼|image \d|prefix i opens it/, "no picture hint: " + status);
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("two windows of different sizes on one pane: the one you type in decides its size (herdr foreground client), no fight", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-twowin-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
  // Counts the size changes it sees.
  writeFileSync(join(T, "sz.mjs"), `let n = 0; process.stdout.on("resize", () => { n++; process.stdout.write("RESIZE " + n + " " + process.stdout.columns + "x" + process.stdout.rows + "\\r\\n"); }); setInterval(() => {}, 1e6);`);
  const a = t("new", "-d", "-C", T, "--", process.execPath, join(T, "sz.mjs")).stdout.trim();
  const size = () => { const s = JSON.parse(t("get", a, "--json").stdout).size; return `${s.ptyCols}x${s.ptyRows}`; };
  // Window A: 160x40, attached first and kept open; window B: 120x30 attached later; then A types.
  const { spawn } = require("node:child_process");
  const big = spawn(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...e, STEPS: JSON.stringify([{ sleep: 6000 }, { keys: "x", sleep: 2500 }]), COLS: "160", ROWS: "40" } });
  spawnSync("sleep", ["2"]);
  const sBig = size();
  const small = spawn(process.execPath, [join(root, "test/drive.mjs"), "a", a], { env: { ...e, STEPS: JSON.stringify([{ sleep: 4000 }]), COLS: "120", ROWS: "30" } });
  spawnSync("sleep", ["2.5"]);
  const afterSmall = size(); // measured while window B is open (it closes after 4 s)
  spawnSync("sleep", ["4"]);                 // A types at ~6 s (B is closed by then)
  const afterType = size();
  big.kill(); small.kill();
  const cap = t("capture", a, "--all").stdout;
  const n = Math.max(0, ...[...cap.matchAll(/RESIZE (\d+)/g)].map((m) => Number(m[1])));
  const sizes = [...cap.matchAll(/RESIZE \d+ (\d+x\d+)/g)].map((m) => m[1]);
  // sidebar 30 + border 1: pane area = cols - 31, rows - 1 (status) - 1 (tab bar)
  assert.equal(sBig, "129x38", "window A sizes the pane");
  assert.equal(afterSmall, "89x28", "window B attached: it is the foreground one now");
  assert.equal(afterType, "129x38", "typing in window A makes it the foreground one again");
  assert.ok(n <= 6, `a few size changes, not a fight: ${n} (${sizes.join(" ")})`);
  t("stop"); rmSync(T, { recursive: true, force: true });
});

test("renaming a one-pane space also renames its pane when the pane carried the space's old name", () => {
  const w = tsm("ws", "new", "harness-x", "--no-pane").stdout.trim();
  const a = tsm("new", "-w", w, "-d", "-n", "harness-x", "--", "sleep", "60").stdout.trim();
  tsm("ws", "rename", w, "ta-x");
  assert.equal(JSON.parse(tsm("get", a, "--json").stdout).name, "", "the pane's old name is dropped: it goes by the space (ta-x)");
  // A pane named something of its own keeps it.
  tsm("rename", a, "my own");
  tsm("ws", "rename", w, "ta-y");
  assert.equal(JSON.parse(tsm("get", a, "--json").stdout).name, "my own");
  tsm("kill", a); tsm("ws", "close", w);
});

test("OSC 7577 relaunch=: the agent exits and tsm starts the given command in the same pane (env passed, same token); a bad MAC is ignored", () => {
  const T = mkdtempSync(join(tmpdir(), "tsm-relaunch-"));
  // First run: asks tsm to start "second" (this file with an argument), then exits 0.
  writeFileSync(join(T, "agent.mjs"), `
const { createHash } = await import("node:crypto");
const b = (x) => Buffer.from(x).toString("base64");
if (process.argv[2] === "second") {
  process.stdout.write("SECOND-RUN token-same=" + (process.env.OSC7577_TOKEN === process.env.FIRST_TOKEN) + " from=" + process.env.TA_UPDATED_FROM + "\\r\\n");
  setInterval(() => {}, 1e6);
} else {
  const argv = [process.execPath, process.argv[1], "second"].map(b).join(",");
  const env = b(JSON.stringify({ TA_UPDATED_FROM: "0.9.0", FIRST_TOKEN: process.env.OSC7577_TOKEN }));
  const body = process.argv[2] === "bad" ? "relaunch=" + argv : "relaunch=" + argv + ":env=" + env;
  const mac = process.argv[2] === "bad" ? "0".repeat(64) : createHash("sha256").update(body + ":" + process.env.OSC7577_TOKEN).digest("hex");
  process.stdout.write("\\u001b]7577;" + body + ":mac=" + mac + "\\u0007FIRST-RUN\\r\\n");
  setTimeout(() => process.exit(0), 300);
}
`);
  const a = tsm("new", "-d", "-C", T, "--", process.execPath, join(T, "agent.mjs")).stdout.trim();
  assert.equal(tsm("wait-output", a, "SECOND-RUN", "--timeout", "15").status, 0, "the relaunched command runs in the pane:\n" + tsm("capture", a).stdout);
  const out = tsm("capture", a).stdout;
  assert.match(out, /SECOND-RUN token-same=true from=0\.9\.0/, "passed env and the same pane token");
  assert.doesNotMatch(out, /exited · shell in/, "no shell in between");
  assert.equal(JSON.parse(tsm("get", a, "--json").stdout).argv.at(-1), "second");
  // A bad MAC: ignored, the pane falls back to a shell as before.
  const b = tsm("new", "-d", "-C", T, "--", process.execPath, join(T, "agent.mjs"), "bad").stdout.trim();
  assert.equal(tsm("wait-output", b, "shell in", "--timeout", "15").status, 0, "bad MAC: normal shell after the agent:\n" + tsm("capture", b).stdout);
  assert.doesNotMatch(tsm("capture", b).stdout, /SECOND-RUN/);
  tsm("kill", a); tsm("kill", b);
});

test("finished card: no agent name by default; toasts.agent adds it", () => {
  for (const [cfg, want] of [[{}, false], [{ toasts: { agent: true } }, true]]) {
    const T = mkdtempSync(join(tmpdir(), "tsm-card-"));
    const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
    writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, ...cfg }));
    const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
    const w1 = t("ws", "new", "front", "--no-pane", "-C", T).stdout.trim(), w2 = t("ws", "new", "backroom", "--no-pane", "-C", T).stdout.trim();
    const seen = t("new", "-w", w1, "-d", "-n", "front", "--", "sleep", "300").stdout.trim();
    const bg = t("new", "-w", w2, "-d", "-n", "bgjob", "--", "sleep", "300").stdout.trim();
    const sock = join(T, "s.sock");
    const report = (state) => `${JSON.stringify(process.execPath)} -e 'const s=require("net").createConnection(${JSON.stringify(sock)});s.on("connect",()=>{s.write(JSON.stringify({id:1,method:"pane.report_agent",params:{pane_id:${JSON.stringify(bg)},agent:"ta",state:${JSON.stringify(state)}}})+"\\n");setTimeout(()=>process.exit(0),200)})'`;
    const steps = [{ sleep: 1200 }, { run: report("working"), sleep: 300 }, { run: report("idle"), sleep: 1600, show: "card" }];
    const out = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", seen], { env: { ...e, STEPS: JSON.stringify(steps), COLS: "140", ROWS: "30" }, encoding: "utf8", timeout: 40000 }).stdout;
    const card = out.split("---- card")[1] || "";
    assert.match(card, /bgjob finished/, "the card is shown:\n" + card.slice(0, 1500));
    assert.equal(/backroom · ta\b/.test(card), want, (want ? "agent name on the card" : "no agent name") + ":\n" + card.slice(0, 1500));
    t("stop"); rmSync(T, { recursive: true, force: true });
  }
});

test("tsm.seen: a finished turn seen elsewhere (the phone opened its chat) turns done -> idle; no-op otherwise", async () => {
  const a = tsm("new", "-d", "-n", "seen-a", "--", "sleep", "120").stdout.trim();
  await rpc("pane.report_agent", { pane_id: a, agent: "fake", state: "working" });
  await rpc("pane.report_agent", { pane_id: a, agent: "fake", state: "idle" });
  let st = "";
  for (let k = 0; k < 30 && st !== "done"; k++) { await new Promise((r) => setTimeout(r, 100)); st = JSON.parse(tsm("get", a, "--json").stdout).state; }
  assert.equal(st, "done", "finished unseen");
  const before = JSON.parse(tsm("get", a, "--json").stdout).changed;
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await rpc("tsm.seen", { pane: a }), { seen: true, state: "idle" });
  const after = JSON.parse(tsm("get", a, "--json").stdout);
  assert.equal(after.state, "idle");
  assert.ok(after.changed > before, "changed moves to now (sorted sidebar: top of OLDER)");
  assert.deepEqual(await rpc("tsm.seen", { pane: a }), { seen: false, state: "idle" }, "not done: no-op");
  await assert.rejects(rpc("tsm.seen", { pane: "p99999" }));
  tsm("kill", a);
});

test("agent history: injected context blocks are not shown as the user's text", async () => {
  const s = readFileSync(join(root, "src/server.mjs"), "utf8");
  const m = /function stripInjected\(t\) \{([\s\S]*?)\n\}/.exec(s);
  const f = new Function("t", m[1]);
  assert.equal(f("Run uname\n<hindsight_memories>\nRelevant\n</hindsight_memories>"), "Run uname");
  assert.equal(f("hi <system-reminder>x</system-reminder> there"), "hi  there");
  assert.equal(f("cut <hindsight_memories> never closed"), "cut");
});

test("adopted pane that never reads its input: the server keeps answering (no blocking write)", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-nowrite-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 8000 });
  const pids = new Set();
  try {
    // Reads nothing, ever: raw mode, so the pty keeps every byte and its input buffer fills (cooked mode drops them).
    const p = t("new", "-d", "-C", T, "--", "/bin/sh", "-c", "stty raw -echo; sleep 300000").stdout.trim();
    await new Promise((r) => setTimeout(r, 500));
    const pane = JSON.parse(t("ls", "--json").stdout)[0];
    if (pane?.pid) pids.add(pane.pid);
    const r = t("restart");
    assert.match(r.stdout, /1 of 1 panes kept running/, r.stdout + r.stderr);
    const m = /→ (\d+)/.exec(r.stdout); if (m) pids.add(Number(m[1]));
    // 1 MB of input, far past the pty buffer: with a blocking write the server stops answering here.
    const t0 = Date.now();
    for (let i = 0; i < 100 && Date.now() - t0 < 20000; i++) {
      const s = t("send", p, "x".repeat(10000));
      assert.equal(s.status, 0, `send ${i} failed or hung (server frozen?): ${s.stderr || s.error?.message}`);
    }
    const st = t("status");
    assert.match(st.stdout, /running pid/, `server stopped answering: ${st.stdout}${st.stderr}`);
    assert.equal(JSON.parse(t("ls", "--json").stdout).length, 1);
  } finally {
    // Never leave a (possibly frozen) test server behind: stop it, then kill what is left.
    t("stop");
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { } }
    rmSync(T, { recursive: true, force: true });
  }
});

test("stop from inside one of the server's own panes: --force alone is refused, explicit TSM_SOCKET allowed", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-selfstop-"));
  // The default socket of TSM_DIR: without TSM_SOCKET the CLI finds this server through TSM_DIR alone.
  const sock = join(T, "tsm.sock");
  const base = { ...env, TSM_DIR: T, TSM_CONFIG: join(T, "config.json") };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const cli = join(root, "bin/tsm.mjs");
  const t = (e2, ...a) => spawnSync(process.execPath, [cli, ...a], { env: e2, encoding: "utf8", timeout: 15000 });
  try {
    const p = t({ ...base, TSM_SOCKET: sock, TSM_PANE: "" }, "new", "-d", "-C", T, "--", "sleep", "300000").stdout.trim();
    // As in the 2026-12-25 accident: inside pane p (TSM_PANE set), TSM_SOCKET not set, TSM_DIR pointing at the server.
    const inPane = { ...base, TSM_PANE: p }; delete inPane.TSM_SOCKET;
    const r1 = t(inPane, "stop", "--force");
    assert.notEqual(r1.status, 0, r1.stdout);
    assert.match(r1.stderr, /refusing: this shell is pane/);
    assert.match(t({ ...base, TSM_SOCKET: sock, TSM_PANE: "" }, "status").stdout, /running pid/, "still running");
    // Explicit socket + --force: allowed.
    const r2 = t({ ...inPane, TSM_SOCKET: sock }, "stop", "--force");
    assert.equal(r2.status, 0, r2.stderr);
    assert.match(r2.stdout, /stopped/);
  } finally {
    t({ ...base, TSM_SOCKET: sock, TSM_PANE: "" }, "stop");
    rmSync(T, { recursive: true, force: true });
  }
});

test("hung server (accepts, never answers): status says HUNG, stop needs --force and kills it by its pid file", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-hung-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 20000 });
  let pid = 0, panePid = 0;
  try {
    t("new", "-d", "-C", T, "--", "sleep", "300000");
    panePid = JSON.parse(t("ls", "--json").stdout)[0]?.pid || 0;
    pid = Number(readFileSync(join(T, "server.pid"), "utf8"));
    assert.ok(pid > 0, "server.pid written");
    process.kill(pid, "SIGSTOP"); // like a blocked event loop: the socket still accepts, nothing answers
    const st = t("status");
    assert.match(st.stdout, new RegExp(`HUNG: the server \\(pid ${pid}\\)`), st.stdout + st.stderr);
    assert.notEqual(st.status, 0);
    const s1 = t("stop");
    assert.match(s1.stderr, /hung\. `tsm stop --force` ends it/);
    const s2 = t("stop", "--force");
    assert.match(s2.stdout, new RegExp(`hung server ${pid} killed`), s2.stdout + s2.stderr);
    // SIGKILL is delivered asynchronously; and a child of this test process stays a zombie
    // (kill(pid, 0) succeeds) until it is reaped. Wait up to 3 s for it to be gone or a zombie.
    const deadOrZombie = () => { try { process.kill(pid, 0); } catch { return true; } const s = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim(); return !s || s.startsWith("Z"); };
    let gone = false; for (let i = 0; i < 30 && !(gone = deadOrZombie()); i++) spawnSync("sleep", ["0.1"]);
    assert.ok(gone, "the hung server is gone");
    assert.match(t("status").stdout, /not running/);
  } finally {
    if (pid) { try { process.kill(pid, "SIGCONT"); process.kill(pid, "SIGKILL"); } catch { } }
    if (panePid) { try { process.kill(panePid, "SIGKILL"); } catch { } } // only this test's pane
    rmSync(T, { recursive: true, force: true });
  }
});

test("client watchdog: a hung server shows a warning on the status line", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-wdog-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 20000 });
  let pid = 0, panePid = 0;
  try {
    const p = t("new", "-d", "-C", T, "--", "sleep", "300000").stdout.trim();
    panePid = JSON.parse(t("ls", "--json").stdout)[0]?.pid || 0;
    pid = Number(readFileSync(join(T, "server.pid"), "utf8"));
    const stop = `kill -STOP ${pid}`;
    const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", p], {
      env: { ...e, COLS: "120", ROWS: "30", STEPS: JSON.stringify([{ sleep: 1500 }, { run: stop, sleep: 22000 }, { show: true }]) },
      encoding: "utf8", timeout: 60000,
    });
    assert.match(r.stdout, /tsm server not answering/, r.stdout.slice(-2500));
  } finally {
    if (pid) { try { process.kill(pid, "SIGCONT"); process.kill(pid, "SIGKILL"); } catch { } }
    if (panePid) { try { process.kill(panePid, "SIGKILL"); } catch { } }
    rmSync(T, { recursive: true, force: true });
  }
});

test("native CLI prints the same as the Node CLI for every command it handles (new/split/send/keys/wait/wait-output/rename/kill/capture/get/ls)", () => {
  const r = spawnSync(process.execPath, [join(root, "test/native-parity.mjs")], { encoding: "utf8", timeout: 240000, env: { ...process.env, TSM_PANE: "" } });
  if (/^SKIP/m.test(r.stdout)) return;
  assert.equal(r.status, 0, r.stdout.slice(-3000) + r.stderr.slice(-1000));
});

test("inline images move with their text: output scrolls the picture up (cropped at the top), scrolling back shows it lower, never outside the pane", () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-imgscroll-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, images: "inline" }));
  const zlib = require("node:zlib");
  const W = 40, H = 80, raw = Buffer.alloc((W * 3 + 1) * H, 0x80); // portrait 40x80 px
  for (let y = 0; y < H; y++) raw[y * (W * 3 + 1)] = 0;
  const crc = (b) => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } c = 0xffffffff; for (const x of b) c = t[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (ty, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(ty), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8] = 8; ih[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
  // Shows the picture (6 cols x 6 rows) on row 2, then prints 10 lines every second: the screen scrolls.
  writeFileSync(join(T, "p.mjs"), `const esc=(s)=>process.stdout.write("\\u001b_G"+s+"\\u001b\\\\");
process.stdout.write("\\u001b[2J\\u001b[Hpicture below\\r\\n");
esc("a=T,f=100,q=2,C=1,c=6,r=6,i=5;"+${JSON.stringify(png)});
process.stdout.write("\\r\\n\\r\\n\\r\\n\\r\\n\\r\\n\\r\\nunder the picture\\r\\n");
let n=0; process.stdin.setRawMode?.(true); process.stdin.on("data",(d)=>{ if(String(d).includes("g")){ for(let i=0;i<8;i++) process.stdout.write("line "+(n++)+"\\r\\n"); } });
setInterval(()=>{},100000);`);
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  try {
    const p = t("new", "-d", "-C", T, "--", "node", join(T, "p.mjs")).stdout.trim();
    spawnSync("sleep", ["1"]);
    const steps = [
      { sleep: 1800, show: "start" },
      { run: `${process.execPath} ${cli} send ${p} g --no-enter`, sleep: 900, show: "after 8 lines" },   // picture moves up 8 rows... (screen 28 rows: no scroll yet)
      { run: `${process.execPath} ${cli} send ${p} g --no-enter; ${process.execPath} ${cli} send ${p} g --no-enter; ${process.execPath} ${cli} send ${p} g --no-enter`, sleep: 1200, show: "after 32 lines" },
      // prefix [ (copy mode); the first PageUp moves the cursor to the top of the screen, the second scrolls a page back.
      { keys: "\x1c[", sleep: 600 }, { keys: "\x1b[5~", sleep: 500 }, { keys: "\x1b[5~", sleep: 900, show: "scrolled back" },
      { keys: "q", sleep: 600 }, { keys: "\x1cd", sleep: 600 },
    ];
    const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", p], { env: { ...e, COLS: "100", ROWS: "30", RAW: "1", TERM_PROGRAM: "ghostty", STEPS: JSON.stringify(steps) }, encoding: "utf8", timeout: 60000 });
    const out = r.stdout;
    const phase = (name) => { const i = out.indexOf(`\u0000MARK ${name}\u0000`); return i < 0 ? "" : out.slice(0, i); };
    // The one picture placed in the outer terminal at the end of a phase (null: none).
    const shownAt = (name) => { const st = kittyStates(phase(name)).at(-1); return st && st.size ? [...st.values()][0] : null; };
    const a0 = shownAt("start"), a1 = shownAt("after 32 lines"), a2 = shownAt("scrolled back");
    assert.ok(a0, `picture shown at start: ${JSON.stringify(a0)}`);
    // 32 lines of output on a ~27-row pane: the picture's text scrolled off (fully or partly) — it must not stay where it was.
    assert.ok(!a1 || a1.row < a0.row, `moved up with its text (start row ${a0.row}, now ${JSON.stringify(a1)})`);
    if (a1) {
      assert.ok(a1.row >= 2, `never drawn above the pane: ${JSON.stringify(a1)}`);
      if (a1.r < 6) assert.ok(a1.y > 0 && a1.h < 80, `cropped from the top as it scrolls off, not squeezed: ${JSON.stringify(a1)}`);
    }
    // Scrolled back a page: the picture comes back into view (it was gone before 0.5.32).
    assert.ok(a2 && (!a1 || a2.row > a1.row), `visible again, lower, in scroll mode: ${JSON.stringify(a2)} vs ${JSON.stringify(a1)}`);
    assert.ok(a2.row >= 2 && a2.row + a2.r - 1 <= 29, `inside the pane in scroll mode: ${JSON.stringify(a2)}`);
  } finally { t("stop"); rmSync(T, { recursive: true, force: true }); }
});

test("CSI 16 t / 14 t from a pane: answered with the attached terminal's cell size (pi-tui sizes pictures with it)", () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-cell-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, images: "inline" }));
  // Asks 16 t and 14 t every 400 ms, prints the replies as text.
  writeFileSync(join(T, "ask.mjs"), `process.stdin.setRawMode(true); let buf="";
process.stdin.on("data",(d)=>{ buf+=d; const m=[...buf.matchAll(/\\x1b\\[([46]);(\\d+);(\\d+)t/g)]; if(m.length){ for(const x of m) process.stdout.write("REPLY "+x[1]+" "+x[2]+" "+x[3]+"\\r\\n"); buf=""; } });
setInterval(()=>process.stdout.write("\\x1b[16t\\x1b[14t"),400);`);
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  try {
    const p = t("new", "-d", "-C", T, "--", "node", join(T, "ask.mjs")).stdout.trim();
    spawnSync("sleep", ["1"]);
    assert.match(t("capture", p).stdout, /REPLY 6 18 9/, "no window yet: pi-tui's default cell 9x18");
    // A window whose terminal says its cell is 10x20 (Windows Terminal at font 10): drive.mjs answers CSI 16 t.
    const r = spawnSync(process.execPath, [join(root, "test/drive.mjs"), "a", p], { env: { ...e, COLS: "100", ROWS: "30", CELL: "20x10", STEPS: JSON.stringify([{ sleep: 2500 }, { keys: "\x1cd", sleep: 500 }]) }, encoding: "utf8", timeout: 60000 });
    spawnSync("sleep", ["1"]);
    const cap = t("capture", p).stdout;
    assert.match(cap, /REPLY 6 20 10/, cap.slice(-400));
    const size = JSON.parse(t("get", p, "--json").stdout).size;
    assert.match(cap, new RegExp(`REPLY 4 ${20 * size.rows} ${10 * size.cols}`), "14 t: text area = cells x cell size");
  } finally { t("stop"); rmSync(T, { recursive: true, force: true }); }
});

test("label and file: tag a pane (kept in get), copy a file to the pane's machine and back", async () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-xfer-"));
  const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "" };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false, defaultProfile: "sh", profiles: { sh: { argv: ["/bin/sh"] } } }));
  const cli = join(root, "bin/tsm.mjs");
  const t = (...a) => spawnSync(process.execPath, [cli, ...a], { env: e, encoding: "utf8", timeout: 30000 });
  try {
    const p = t("new", "-d", "-C", T, "--", "/bin/sh").stdout.trim();
    spawnSync("sleep", ["0.4"]);
    assert.match(t("label", p, "env=prod", "owner=tim").stdout, /env=prod owner=tim/);
    assert.match(t("label", p, "env=").stdout, /^owner=tim\n$/);
    assert.deepEqual(JSON.parse(t("get", p, "--json").stdout).labels, { owner: "tim" });
    const body = "hello from tsm file\nline 2\n";
    const w = spawnSync(process.execPath, [cli, "file", "write", p, join(T, "sub", "note.txt")], { env: e, input: body, encoding: "utf8", timeout: 30000 });
    assert.equal(w.status, 0, w.stderr);
    assert.equal(t("file", "read", p, join(T, "sub", "note.txt")).stdout, body);
    assert.notEqual(t("file", "read", p, join(T, "no-such.txt")).status, 0);
    // survives a restart
    t("restart"); spawnSync("sleep", ["1"]);
    assert.deepEqual(JSON.parse(t("get", p, "--json").stdout).labels, { owner: "tim" });
  } finally { t("stop"); rmSync(T, { recursive: true, force: true }); }
});

test("closing your own space, tab or pane from inside it is refused (--self overrides); others close as before", () => {
  if (process.platform === "win32") return;
  const T = mkdtempSync(join(tmpdir(), "tsm-selfclose-"));
  const base = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json") };
  writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
  const cli = join(root, "bin/tsm.mjs");
  const run = (e2, ...a) => spawnSync(process.execPath, [cli, ...a], { env: e2, encoding: "utf8", timeout: 20000 });
  const out = { ...base, TSM_PANE: "" };
  try {
    const me = run(out, "new", "-d", "-C", T, "--", "sleep", "300000").stdout.trim();
    const meWs = JSON.parse(run(out, "get", me, "--json").stdout).ws;
    const inMe = { ...base, TSM_PANE: me };
    // As on 2026-12-27: from inside "me", a new pane lands in my space; closing that space ends me.
    const twin = run(inMe, "new", "-d", "-C", T, "--", "sleep", "300001").stdout.trim();
    assert.equal(JSON.parse(run(out, "get", twin, "--json").stdout).ws, meWs, "new pane joins the caller's space");
    const r = run(inMe, "ws", "close", meWs);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /refusing: this command runs in pane/);
    assert.equal(run(out, "get", me, "--json").status, 0, "caller still alive");
    const myTab = JSON.parse(run(out, "get", me, "--json").stdout).tab;
    assert.match(run(inMe, "tab", "close", myTab).stderr, /refusing/);
    assert.match(run(inMe, "kill", me).stderr, /refusing/);
    // Closing someone else's pane from inside is fine; a separate space too.
    assert.equal(run(inMe, "kill", twin).status, 0);
    const otherWs = run(out, "ws", "new", "other", "-C", T, "--no-pane").stdout.trim();
    run(out, "new", "-d", "-w", otherWs, "-C", T, "--", "sleep", "300002");
    assert.notEqual(otherWs, meWs);
    assert.equal(run(inMe, "ws", "close", otherWs).status, 0, "a different space closes");
    // On purpose: --self.
    assert.equal(run(inMe, "kill", me, "--self").status, 0);
    assert.notEqual(run(out, "get", me, "--json").status, 0, "gone with --self");
  } finally { run(out, "stop"); rmSync(T, { recursive: true, force: true }); }
});

test("a picture first uploaded cropped keeps its real height (rows from pixels), so later full placements are not squashed", () => {
  if (process.platform === "win32") return;
  const r = spawnSync(process.execPath, [join(root, "test/image-height.mjs")], { encoding: "utf8", timeout: 60000, env: { ...process.env, TSM_PANE: "" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("pictures are pinned to their text line (herdr/Ghostty model): move with scrolling and reflow, die with a cleared screen or a line leaving the buffer, alternate screen kept apart", () => {
  if (process.platform === "win32") return;
  const r = spawnSync(process.execPath, [join(root, "test/image-pins.mjs")], { encoding: "utf8", timeout: 90000, env: { ...process.env, TSM_PANE: "" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("a picture too large to keep (over 9 MB) leaves no placement behind (no blank gap)", () => {
  if (process.platform === "win32") return;
  const r = spawnSync(process.execPath, [join(root, "test/image-too-large.mjs")], { encoding: "utf8", timeout: 90000, env: { ...process.env, TSM_PANE: "" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("tsm msg: labelled with the sender, kept in the inbox, toasted to windows; stdin text; unknown pane fails", () => {
  if (process.platform === "win32") return;
  const r = spawnSync(process.execPath, [join(root, "test/msg.mjs")], { encoding: "utf8", timeout: 90000, env: { ...process.env, TSM_PANE: "" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("server start refreshes installed integrations older than this release (the skill learned tsm msg); not-installed ones stay off", () => {
  const r = spawnSync(process.execPath, [join(root, "test/integration-refresh.mjs")], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("live restart works when the server's own node binary no longer starts (Homebrew removed a library it links)", () => {
  if (process.platform === "win32") return;
  const r = spawnSync(process.execPath, [join(root, "test/broken-node.mjs")], { encoding: "utf8", timeout: 150000, env: { ...process.env, TSM_PANE: "" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("install kinds: brew keg, Windows installer, npm prefix, checkout; brew server path; latest version read from the public tap's formula", async () => {
  const U = await import("../src/update.mjs");
  assert.equal(U.installKind("/opt/homebrew/Cellar/tsm/0.5.48/libexec/lib/node_modules/tsm", false), "brew");
  assert.equal(U.installKind("/usr/local/Cellar/tsm/1.0.0_1/libexec/lib/node_modules/tsm", false), "brew");
  assert.equal(U.installKind("C:\\Users\\t\\AppData\\Local\\Programs\\tsm\\node_modules\\tsm", true), "winget");
  assert.equal(U.installKind("C:\\Users\\t\\AppData\\Roaming\\npm\\node_modules\\tsm", true), "npm");
  assert.equal(U.installKind("/Users/x/.local/node/lib/node_modules/tsm", false), "npm");
  assert.equal(U.installKind("/Users/x/git/tsm", false), "checkout");
  assert.equal(U.brewServer("/opt/homebrew/Cellar/tsm/0.5.48/libexec/lib/node_modules/tsm"), "/opt/homebrew/opt/tsm/libexec/lib/node_modules/tsm/src/server.mjs");
  assert.equal(U.prefixOf("C:\\Users\\t\\AppData\\Local\\Programs\\tsm\\node_modules\\tsm", true), "C:\\Users\\t\\AppData\\Local\\Programs\\tsm", "the Windows installer folder is an npm prefix too");
  // The release check: the tap's formula url names the version; no GitHub login needed.
  const tag = await U.latestRelease({ env: { XDG_CACHE_HOME: mkdtempSync(join(tmpdir(), "tsm-cache-")) }, force: true, fetchers: [async () => { const f = "  url \"https://raw.githubusercontent.com/dev0psai/homebrew-tsm/main/tsm-9.8.7.tgz\""; const m = /url "[^"]*\/tsm-(\d+\.\d+\.\d+[^"]*)\.tgz"/.exec(f); return m ? `v${m[1]}` : undefined; }] });
  assert.equal(tag, "v9.8.7");
});

test("ta (renamed from tim-agent in ta 0.8.75): default profile starts ta, or tim-agent on a machine that only has the old name", () => {
  if (process.platform === "win32") return;
  for (const [have, want] of [[["ta", "tim-agent"], "ta"], [["tim-agent"], "tim-agent"]]) {
    const T = mkdtempSync(join(tmpdir(), "tsm-taname-"));
    const bin = join(T, "bin"); mkdirSync(bin);
    // Fake ta commands: print which name was run.
    for (const n of have) writeFileSync(join(bin, n), `#!/bin/sh\necho "RAN=${n} $*"; sleep 100000\n`, { mode: 0o755 });
    const e = { ...env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "config.json"), TSM_PANE: "", PATH: `${bin}:/usr/bin:/bin` };
    writeFileSync(join(T, "config.json"), JSON.stringify({ autoStart: false, git: false }));
    const t = (...a) => spawnSync(process.execPath, [join(root, "bin/tsm.mjs"), ...a], { env: e, encoding: "utf8", timeout: 30000 });
    try {
      const p = t("new", "-d", "-C", T).stdout.trim();
      let out = ""; for (let k = 0; k < 30 && !/RAN=/.test(out); k++) { spawnSync("sleep", ["0.1"]); out = t("capture", p).stdout; }
      assert.match(out, new RegExp(`RAN=${want}\\b`), `with ${have.join(" + ")} on PATH the default profile runs ${want}`);
    } finally { t("stop"); rmSync(T, { recursive: true, force: true }); }
  }
});

test("reboot: an agent killed from outside keeps its pane and resume command (comes back on the next start); one that quits still becomes a shell", () => {
  if (process.platform === "win32") return;
  const r = spawnSync(process.execPath, [join(root, "test/reboot-resume.mjs")], { encoding: "utf8", timeout: 120000, env: { ...process.env, TSM_PANE: "" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
