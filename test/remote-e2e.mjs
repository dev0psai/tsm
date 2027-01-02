// End-to-end: throwaway tsm (host) <-> relay <-> a fake phone, with a real tim-agent pane.
// RELAY=http://127.0.0.1:8787 (wrangler dev in ../ta-relay). Skipped without a relay or tim-agent.
import { createServer } from "node:http";
import net from "node:net";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync, statSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { seal, open, isTempDir, phoneAuth } from "../src/remote.mjs";

const RELAY = process.env.RELAY || "http://127.0.0.1:8787";
const TA = process.env.TSM_TEST_TA || join(process.env.HOME, "tim-agent/dist/cli.js");
const TSM = new URL("../bin/tsm.mjs", import.meta.url).pathname;
const up = await fetch(`${RELAY}/health`).then((r) => r.ok, () => false);
if (!up || !existsSync(TA)) { console.log(`SKIP remote-e2e: ${up ? "" : `no relay at ${RELAY} `}${existsSync(TA) ? "" : "no tim-agent"}`); process.exit(0); }

const T = mkdtempSync(join(tmpdir(), "tsm-remote-e2e-"));
const model = createServer((req, res) => {
  let raw = ""; req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw), last = body.messages.at(-1);
    const q = typeof last.content === "string" ? last.content : last.content.map((c) => c.text || "").join("");
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: /times/.test(q) ? "391" : "hello from the pane" }, finish_reason: null }] });
    chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => model.listen(0, "127.0.0.1", r));
const agentDir = join(T, "agent"); mkdirSync(agentDir);
writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, api: "openai-completions", apiKey: "test", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "small", contextWindow: 100000, maxTokens: 1000, reasoning: false }] } } }));
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultModel: "small", defaultProvider: "litellm" }));
const env = { ...process.env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_HERDR_SOCKET: "/tmp/no-herdr.sock", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "", TSM_SESSIONS: join(T, "sessions") };
writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false, relay: RELAY, hostName: "test-host",
  profiles: { shellish: { argv: ["sh", "-c", "echo SHELLISH-READY; sleep 300"] }, phone: { argv: ["env", "-u", "TA_AGENT_DIR", "-u", "TA_PI_DIR", "-u", "TIM_AGENT_PI_DIR", "-u", "PI_CODING_AGENT_DIR", "-u", "TIM_AGENT_MODELS", `TA_AGENT_DIR=${agentDir}`, `TIM_AGENT_PI_DIR=${agentDir}`, "TIM_AGENT_HINDSIGHT=0", "TIM_AGENT_PLUGINS=", "TIM_AGENT_UPDATE_CHECK=0", "TIM_AGENT_MCP=0", process.execPath, TA, "--model", "small"], env: {} } },
  phoneProfile: "phone", phoneProfiles: ["phone", "shellish", "undefined-one"] }));
const t = (...a) => spawnSync(process.execPath, [TSM, ...a], { env, encoding: "utf8", timeout: 30000 });
const paneEnv = ["env", "-u", "TA_AGENT_DIR", "-u", "TA_PI_DIR", "-u", "TIM_AGENT_PI_DIR", "-u", "PI_CODING_AGENT_DIR", "-u", "TIM_AGENT_MODELS", `TA_AGENT_DIR=${agentDir}`, `TIM_AGENT_PI_DIR=${agentDir}`, "TIM_AGENT_HINDSIGHT=0", "TIM_AGENT_PLUGINS=", "TIM_AGENT_UPDATE_CHECK=0", "TIM_AGENT_MCP=0"];
const pane = t("new", "-d", "-n", "remote test", "-C", T, "--", ...paneEnv, process.execPath, TA, "--model", "small").stdout.trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, cond, extra = "") => { if (!cond) ok = false; console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? "  " + extra : ""}`); };

/** A phone: parses the QR payload, talks through the relay with sealed boxes. */
function phone(uri, { legacy = false } = {}) {
  const u = new URL(uri.replace(/^tsmpair:1\?/, "http://x/?"));
  const relay = u.searchParams.get("r"), hostId = u.searchParams.get("h"), phoneId = u.searchParams.get("p"), key = Buffer.from(u.searchParams.get("k"), "base64url");
  const ws = new WebSocket(`${relay.replace(/^http/, "ws")}/v1/phone/${hostId}`);
  const pushes = [], waiting = new Map(); let n = 0, ready = null, closed = null;
  const opened = new Promise((res, rej) => {
    // App 0.8.21+: a token derived from the key; legacy: an older app that sends the key itself.
    ws.onopen = () => ws.send(JSON.stringify(legacy ? { type: "auth", phoneId, key: u.searchParams.get("k") } : { type: "auth", phoneId, auth: phoneAuth(key) }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.type === "ready") { ready = m; res(m); }
      else if (m.type === "box") {
        const x = open(key, m.box);
        if (x.id && waiting.has(x.id)) { waiting.get(x.id)(x); waiting.delete(x.id); } else pushes.push(x);
      }
    };
    ws.onclose = (e) => { closed = e.code; rej(new Error(`closed ${e.code} ${e.reason}`)); };
  });
  let lastBox = null;
  const req = (method, params = {}, extra = legacy ? {} : { ts: Date.now(), rid: randomUUID() }) => new Promise((res, rej) => {
    const id = `r${++n}`;
    const tm = setTimeout(() => { waiting.delete(id); rej(new Error(`${method}: no answer`)); }, extra.ts && Date.now() - extra.ts > 60_000 || !extra.ts && !legacy ? 3000 : 15000);
    waiting.set(id, (x) => { clearTimeout(tm); x.error ? rej(new Error(x.error)) : res(x.result); });
    lastBox = seal(key, { id, method, params, ...extra });
    ws.send(JSON.stringify({ type: "box", box: lastBox }));
  });
  /** Send a box again as it was (what someone holding relay traffic could do). */
  const resend = (box) => ws.send(JSON.stringify({ type: "box", box }));
  return { opened, req, resend, lastBox: () => lastBox, pushes, ws, phoneId, key, hostId, relay, closedCode: () => closed, readyMsg: () => ready };
}

try {
  // 1. Pairing: a QR payload, the relay knows the phone.
  for (let i = 0; i < 40; i++) { if ((await callJ("tsm.agent.list")).agents.some((a) => a.pane === pane)) break; await sleep(250); }
  const pr = JSON.parse(t("pair", "my phone", "--json").stdout || "{}");
  check("tsm pair gives a QR payload", /^tsmpair:1\?r=/.test(pr.uri || ""), (pr.uri || t("pair", "--json").stderr).slice(0, 60));
  const st = JSON.parse(t("pair", "ls", "--json").stdout);
  check("tsm pair ls: connected, 1 phone", st.connected && st.phones.length === 1 && st.phones[0].name === "my phone");
  const remoteFile = readFileSync(join(T, "remote.json"), "utf8");
  check("remote.json is private (0600)", (statSync(join(T, "remote.json")).mode & 0o777) === 0o600);

  // 2. The phone connects, lists sessions, streams a run, sends a prompt.
  const ph = phone(pr.uri);
  const r = await ph.opened;
  check("phone connects; host online", r.hostOnline === true);
  const hello = await ph.req("hello");
  check("hello answered through the relay", hello.host === "test-host" && !!hello.version, JSON.stringify(hello));
  check("hello lists methods and ta commands", ["rename", "close", "folders", "profiles", "new", "command"].every((x) => hello.methods?.includes(x)) && ["get_state", "set_model", "compact", "set_name"].every((x) => hello.commands?.includes(x)), JSON.stringify(hello.methods));
  const pf = await ph.req("profiles");
  check("profiles: the allow-list and the default", JSON.stringify(pf) === '{"profiles":["phone","shellish"],"defaultProfile":"phone"}', JSON.stringify(pf));
  check("hello: platform and the phone's profiles (defined ones only)", hello.platform === process.platform && JSON.stringify(hello.profiles) === '["phone","shellish"]' && hello.defaultProfile === "phone", JSON.stringify(hello));
  const ses = await ph.req("sessions");
  const mine = ses.sessions.find((s) => s.pane === pane);
  check("sessions lists the agent pane (live channel)", mine?.live === true && mine.space, JSON.stringify(mine || ses).slice(0, 120));
  await ph.req("stream", { pane });
  await ph.req("command", { pane, command: { type: "prompt", message: "What is 17 times 23?" } });
  for (let i = 0; i < 80 && !ph.pushes.some((x) => x.push === "event" && x.event.type === "agent_end"); i++) await sleep(150);
  const ans = ph.pushes.filter((x) => x.push === "event" && x.event.type === "message_end" && x.event.message?.role === "assistant").map((x) => JSON.stringify(x.event.message.content)).join("");
  check("the answer streams back to the phone", ans.includes("391"));
  const hist = await ph.req("history", { pane });
  check("history: the turn from the session file", hist.turns.some((x) => x.role === "user" && /17 times 23/.test(x.text)) && hist.turns.some((x) => x.role === "assistant" && /391/.test(x.text)), `${hist.turns.length} turns`);

  // 2b. Notifications: a finished turn reaches the phone as a sealed "notify" push.
  const note = ph.pushes.find((x) => x.push === "notify" && x.pane === pane && x.kind === "done");
  check("a finished turn notifies the phone (done)", !!note && note.host === "test-host", JSON.stringify(note || {}).slice(0, 120));

  // 2c. seen: the phone opened the chat -> done turns idle on the computer too.
  await ph.req("seen", { pane });
  check("seen from the phone: done -> idle", JSON.parse(t("get", pane, "--json").stdout).state === "idle", JSON.parse(t("get", pane, "--json").stdout).state);
  // 2d. answer: refused when the agent is not blocked (the dialog is gone or was answered).
  const notBlocked = await ph.req("answer", { pane, approve: true }).then(() => "answered", (e) => String(e.message || e));
  check("answer from the phone: refused when not blocked", /not blocked/.test(notBlocked), notBlocked);

  // 2e. Send only after checking seen: a new message can start another agent turn.
  const message = "hello from another session " + "x".repeat(300);
  t("msg", pane, message);
  let mnote = null;
  for (let i = 0; i < 40 && !mnote; i++) {
    await sleep(250);
    mnote = ph.pushes.find((x) => x.push === "notify" && x.kind === "message" && x.pane === pane);
  }
  check("a message between sessions notifies the phone", mnote?.from === "test-host" && mnote.space === mine?.space && mnote.msg === message.slice(0, 297) + "…", JSON.stringify(mnote || {}).slice(0, 160));

  // 3. A new session from the phone, with a first prompt.
  const nw = await ph.req("new", { name: "from phone", prompt: "say hi" });
  let seen = false;
  for (let i = 0; i < 60 && !seen; i++) { await sleep(250); seen = /hello from the pane/.test(t("capture", nw.pane).stdout); }
  check("new session from the phone runs its first prompt", seen, nw.pane);

  // 3b. Profiles, folders, rename, close.
  const refused = await ph.req("new", { profile: "shell" }).then(() => "started", (e) => String(e.message || e));
  check("new: a profile outside phoneProfiles is refused", /not allowed/.test(refused), refused);
  const sh = await ph.req("new", { profile: "shellish", name: "shellish one", cwd: T });
  let shOk = false;
  for (let i = 0; i < 40 && !shOk; i++) { await sleep(150); shOk = /SHELLISH-READY/.test(t("capture", sh.pane).stdout); }
  check("new with profile runs that profile, returns the space", shOk && /^w/.test(sh.space || ""), JSON.stringify(sh));
  const fo = await ph.req("folders");
  // The test's space is in a temp folder: left out, like every temp folder; real ones are kept.
  check("folders: existing folders, no temp folders (this test's own space is one)", !fo.folders.some((f) => realpathSync(f.path) === realpathSync(T)) && fo.folders.every((f) => existsSync(f.path) && !isTempDir(f.path)), JSON.stringify(fo.folders.slice(0, 3)));
  const rn = await ph.req("rename", { pane: sh.pane, name: "renamed from phone" });
  const wsl = JSON.parse(t("ws", "ls", "--json").stdout || "{}");
  const wsArr = wsl.workspaces || wsl;
  check("rename: a pane alone in its space renames the space", rn.renamed === "space" && wsArr.some((w) => w.id === sh.space && w.name === "renamed from phone"), JSON.stringify(rn));
  const cl = await ph.req("close", { pane: sh.pane });
  const lsNow = JSON.parse(t("ls", "--json").stdout || "[]");
  const gone = !(lsNow.panes || lsNow).some((x) => x.id === sh.pane);
  const wsNow = JSON.parse(t("ws", "ls", "--json").stdout || "[]");
  const wsGone = !(wsNow.workspaces || wsNow).some((w) => w.id === sh.space);
  check("close: pane closed, its emptied space too", cl.spaceClosed === true && gone && wsGone, JSON.stringify(cl));

  // 3c. ta's newer commands pass through with ta's result: a fake ta channel on a pane.
  const fake = t("new", "-d", "-n", "fake ta", "-C", T, "--", "sh", "-c", 'printf "%s" "$OSC7577_TOKEN" > tok.txt; sleep 300').stdout.trim();
  let tok = ""; for (let i = 0; i < 40 && !tok; i++) { await sleep(100); try { tok = readFileSync(join(T, "tok.txt"), "utf8"); } catch { } }
  const got = [];
  const fs_ = net.createConnection(env.TSM_SOCKET);
  await new Promise((res) => fs_.on("connect", res));
  fs_.write(JSON.stringify({ id: 1, method: "tsm.agent.attach", params: { pane: fake, token: tok } }) + "\n");
  let fb = "";
  fs_.on("data", (d) => {
    fb += d; let nl;
    while ((nl = fb.indexOf("\n")) >= 0) {
      const m = JSON.parse(fb.slice(0, nl)); fb = fb.slice(nl + 1);
      if (m.type !== "command") continue;
      got.push(m.command);
      const c = m.command;
      const reply = c.type === "get_state" ? { ok: true, result: { model: "small", thinking: "low", name: "x", contextPercent: 12 } }
        : c.type === "set_model" && c.model === "nope" ? { ok: false, error: "no model nope" } : { ok: true };
      fs_.write(JSON.stringify({ type: "command_result", id: m.id, ...reply }) + "\n");
    }
  });
  await sleep(300);
  const gs = await ph.req("command", { pane: fake, command: { type: "get_state" } });
  check("command get_state: ta's result reaches the phone", gs.ok && gs.result?.model === "small" && gs.result?.contextPercent === 12, JSON.stringify(gs));
  const sm = await ph.req("command", { pane: fake, command: { type: "set_model", model: "small", junk: "dropped" } });
  const st2 = await ph.req("command", { pane: fake, command: { type: "set_thinking", level: "high" } });
  const sn = await ph.req("command", { pane: fake, command: { type: "set_name", name: "phone name" } });
  const cp = await ph.req("command", { pane: fake, command: { type: "compact" } });
  const ns = await ph.req("command", { pane: fake, command: { type: "new_session" } });
  check("set_model / set_thinking / set_name / compact / new_session pass through", [sm, st2, sn, cp, ns].every((x) => x.ok && !("result" in x)), JSON.stringify(got));
  check("only each command's own fields reach ta", JSON.stringify(got.find((c) => c.type === "set_model")) === '{"type":"set_model","model":"small"}' && got.find((c) => c.type === "set_thinking")?.level === "high" && got.find((c) => c.type === "set_name")?.name === "phone name");
  const bad1 = await ph.req("command", { pane: fake, command: { type: "set_model", model: "nope" } }).then(() => "ok", (e) => String(e.message || e));
  const bad2 = await ph.req("command", { pane: fake, command: { type: "rm_rf" } }).then(() => "ok", (e) => String(e.message || e));
  check("ta's error and an unknown command come back as errors", /no model nope/.test(bad1) && /unknown command rm_rf/.test(bad2), `${bad1} | ${bad2}`);
  fs_.destroy();

  // 3d. The real ta in the test pane (0.9.31+ answers these; older ta: unknown command).
  const real = await ph.req("command", { pane, command: { type: "get_state" } }).catch((e) => ({ error: String(e.message || e) }));
  if (real.error && /unknown command/.test(real.error)) console.log("SKIP real ta commands: this ta predates them");
  else {
    check("real ta: get_state returns its state", real.ok && real.result && typeof real.result === "object", JSON.stringify(real).slice(0, 200));
    const lv = (real.result.thinkingLevels || real.result.levels || []).find((x) => x !== real.result.thinking) || "off";
    const th = await ph.req("command", { pane, command: { type: "set_thinking", level: lv } }).catch((e) => ({ error: String(e.message || e) }));
    const nm = await ph.req("command", { pane, command: { type: "set_name", name: "named from phone" } }).catch((e) => ({ error: String(e.message || e) }));
    check("real ta: set_thinking and set_name answer with the new state", th.ok && nm.ok && nm.result?.sessionName === "named from phone", JSON.stringify({ th, nm }).slice(0, 300));
    const badM = await ph.req("command", { pane, command: { type: "set_model", model: "no-such-model" } }).then(() => "ok", (e) => String(e.message || e));
    check("real ta: an unknown model is an error", /unknown model/.test(badM), badM);
  }

  // 4. The relay cannot read anything: what crosses it is ciphertext.
  check("boxes are opaque (no plaintext in a box)", !Buffer.from(seal(ph.key, { secret: "391-plain" }), "base64url").toString("latin1").includes("391-plain"));

  // 4b. Login and replay: the key never goes to the relay; an old box sent again is not acted on.
  const legacyRes = await phone(pr.uri, { legacy: true }).opened.then(() => "connected", (e) => e.message);
  check("new pairing: the key itself is not a relay login", /4003/.test(legacyRes), legacyRes);
  await ph.req("hello");
  const replay = ph.lastBox();
  const count = () => (readFileSync(join(T, "server.log"), "utf8").match(/replayed or stale request/g) || []).length;
  const n0 = count();
  ph.resend(replay); // the same sealed box again: tsm ignores it
  await sleep(800);
  check("a box sent twice is ignored the second time", count() === n0 + 1, `log lines ${n0} -> ${count()}`);
  const late = await ph.req("hello", {}, { ts: Date.now() - 11 * 60_000, rid: randomUUID() }).then(() => "answered", (e) => e.message);
  check("a request older than 10 minutes is ignored", /no answer/.test(late) && count() === n0 + 2, late);
  const bare = await ph.req("hello", {}, {}).then(() => "answered", (e) => e.message);
  check("once a phone has sent stamped requests, an unstamped one is ignored", /no answer/.test(bare), bare);

  // 5. A forged phone (right id, wrong key) is refused by the relay.
  const forged = new URL(pr.uri.replace(/^tsmpair:1\?/, "http://x/?")); forged.searchParams.set("k", Buffer.alloc(32, 7).toString("base64url"));
  const bad = phone(`tsmpair:1?${forged.searchParams}`);
  const badRes = await bad.opened.then(() => "connected", (e) => e.message);
  check("wrong phone key refused by the relay", /4003/.test(badRes), badRes);

  // 6. Live restart: the host reconnects, the phone is still paired and works.
  t("restart");
  let back = false;
  for (let i = 0; i < 60 && !back; i++) { await sleep(500); back = JSON.parse(t("pair", "ls", "--json").stdout || "{}").connected; }
  check("after a live restart tsm is back on the relay", back);
  const h2 = await ph.req("hello").catch((e) => e.message);
  check("the same phone works after the restart", !!h2?.host, typeof h2 === "string" ? h2 : "");

  // 6b. A phone paired by tsm before 0.5.91 (the relay knows only sha256(key)) on an app before
  //     0.8.21: it still logs in with its key. Once it sends one stamped request (the app was
  //     updated), tsm withdraws the key login, and only the derived token works.
  const old = JSON.parse(t("pair", "old phone", "--json").stdout || "{}");
  const rj = JSON.parse(readFileSync(join(T, "remote.json"), "utf8"));
  delete rj.phones[old.phoneId].v2; writeFileSync(join(T, "remote.json"), JSON.stringify(rj, null, 2));
  t("restart"); // re-registers every phone: the old one gets its key login back
  for (let i = 0, c = false; i < 60 && !c; i++) { await sleep(500); c = JSON.parse(t("pair", "ls", "--json").stdout || "{}").connected; }
  await sleep(1000);
  const op = phone(old.uri, { legacy: true });
  const opRes = await op.opened.then(() => "connected", (e) => e.message);
  const opHello = opRes === "connected" ? await op.req("hello").catch((e) => e.message) : opRes;
  check("a pre-0.8.21 app still logs in with its key and works", !!opHello?.host, typeof opHello === "string" ? opHello : "");
  op.ws.close();
  const np = phone(old.uri);
  await np.opened;
  const npHello = await np.req("hello").catch((e) => e.message);
  check("the same phone on a new app (derived token, stamped request) works", !!npHello?.host, typeof npHello === "string" ? npHello : "");
  await sleep(800);
  const op2 = await phone(old.uri, { legacy: true }).opened.then(() => "connected", (e) => e.message);
  check("after that the key is no longer a relay login", /4003/.test(op2), op2);
  check("remote.json marks the phone as moved (v2)", JSON.parse(readFileSync(join(T, "remote.json"), "utf8")).phones[old.phoneId].v2 === true);
  np.ws.close();
  t("pair", "rm", old.phoneId);

  // 6c. A box from before a restart, sent again after it: still refused (the ids are on disk).
  const keep = phone(pr.uri);
  await keep.opened;
  await keep.req("hello");
  const boxBefore = keep.lastBox();
  await sleep(1500); // written a second after the request
  t("restart");
  for (let i = 0, c = false; i < 60 && !c; i++) { await sleep(500); c = JSON.parse(t("pair", "ls", "--json").stdout || "{}").connected; }
  const k2 = phone(pr.uri);
  await k2.opened;
  const nBefore = (readFileSync(join(T, "server.log"), "utf8").match(/replayed or stale request/g) || []).length;
  k2.resend(boxBefore);
  await sleep(1000);
  const nAfter = (readFileSync(join(T, "server.log"), "utf8").match(/replayed or stale request/g) || []).length;
  check("a box replayed after a tsm restart is still refused", nAfter === nBefore + 1, `${nBefore} -> ${nAfter}`);
  k2.ws.close(); keep.ws.close();

  // 7. Unpair: the relay drops the phone.
  t("pair", "rm", ph.phoneId);
  for (let i = 0; i < 20 && ph.closedCode() == null; i++) await sleep(200);
  check("unpaired phone is disconnected (4003)", ph.closedCode() === 4003, String(ph.closedCode()));
  const again = await phone(pr.uri).opened.then(() => "connected", (e) => e.message);
  check("unpaired phone cannot reconnect", /4003/.test(again), again);
} catch (e) { console.log("ERROR", e.stack); ok = false; }
finally {
  t("stop", "--force"); model.close();
  if (!process.env.TSM_KEEP_TEST_DIR) rmSync(T, { recursive: true, force: true });
  console.log(ok ? "ALL PASS" : "SOME FAILED", T);
  process.exit(ok ? 0 : 1);
}

function callJ(method, params = {}) {
  return new Promise((res, rej) => {
    const s = net.createConnection(env.TSM_SOCKET); let b = "";
    s.on("data", (d) => { b += d; if (b.includes("\n")) { s.destroy(); const m = JSON.parse(b); m.error ? rej(new Error(m.error.message)) : res(m.result); } });
    s.on("error", rej); s.write(JSON.stringify({ id: 1, method, params }) + "\n");
  });
}
