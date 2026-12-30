// End-to-end: throwaway tsm (host) <-> relay <-> a fake phone, with a real tim-agent pane.
// RELAY=http://127.0.0.1:8787 (wrangler dev in ../ta-relay). Skipped without a relay or tim-agent.
import { createServer } from "node:http";
import net from "node:net";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { seal, open } from "../src/remote.mjs";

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
  profiles: { phone: { argv: ["env", "-u", "TA_AGENT_DIR", "-u", "TA_PI_DIR", "-u", "TIM_AGENT_PI_DIR", "-u", "PI_CODING_AGENT_DIR", "-u", "TIM_AGENT_MODELS", `TA_AGENT_DIR=${agentDir}`, `TIM_AGENT_PI_DIR=${agentDir}`, "TIM_AGENT_HINDSIGHT=0", "TIM_AGENT_PLUGINS=", "TIM_AGENT_UPDATE_CHECK=0", "TIM_AGENT_MCP=0", process.execPath, TA, "--model", "small"], env: {} } },
  phoneProfile: "phone" }));
const t = (...a) => spawnSync(process.execPath, [TSM, ...a], { env, encoding: "utf8", timeout: 30000 });
const paneEnv = ["env", "-u", "TA_AGENT_DIR", "-u", "TA_PI_DIR", "-u", "TIM_AGENT_PI_DIR", "-u", "PI_CODING_AGENT_DIR", "-u", "TIM_AGENT_MODELS", `TA_AGENT_DIR=${agentDir}`, `TIM_AGENT_PI_DIR=${agentDir}`, "TIM_AGENT_HINDSIGHT=0", "TIM_AGENT_PLUGINS=", "TIM_AGENT_UPDATE_CHECK=0", "TIM_AGENT_MCP=0"];
const pane = t("new", "-d", "-n", "remote test", "-C", T, "--", ...paneEnv, process.execPath, TA, "--model", "small").stdout.trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name, cond, extra = "") => { if (!cond) ok = false; console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? "  " + extra : ""}`); };

/** A phone: parses the QR payload, talks through the relay with sealed boxes. */
function phone(uri) {
  const u = new URL(uri.replace(/^tsmpair:1\?/, "http://x/?"));
  const relay = u.searchParams.get("r"), hostId = u.searchParams.get("h"), phoneId = u.searchParams.get("p"), key = Buffer.from(u.searchParams.get("k"), "base64url");
  const ws = new WebSocket(`${relay.replace(/^http/, "ws")}/v1/phone/${hostId}`);
  const pushes = [], waiting = new Map(); let n = 0, ready = null, closed = null;
  const opened = new Promise((res, rej) => {
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", phoneId, key: u.searchParams.get("k") }));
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
  const req = (method, params = {}) => new Promise((res, rej) => {
    const id = `r${++n}`;
    const tm = setTimeout(() => { waiting.delete(id); rej(new Error(`${method}: no answer`)); }, 15000);
    waiting.set(id, (x) => { clearTimeout(tm); x.error ? rej(new Error(x.error)) : res(x.result); });
    ws.send(JSON.stringify({ type: "box", box: seal(key, { id, method, params }) }));
  });
  return { opened, req, pushes, ws, phoneId, key, hostId, relay, closedCode: () => closed, readyMsg: () => ready };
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

  // 3. A new session from the phone, with a first prompt.
  const nw = await ph.req("new", { name: "from phone", prompt: "say hi" });
  let seen = false;
  for (let i = 0; i < 60 && !seen; i++) { await sleep(250); seen = /hello from the pane/.test(t("capture", nw.pane).stdout); }
  check("new session from the phone runs its first prompt", seen, nw.pane);

  // 4. The relay cannot read anything: what crosses it is ciphertext.
  check("boxes are opaque (no plaintext in a box)", !Buffer.from(seal(ph.key, { secret: "391-plain" }), "base64url").toString("latin1").includes("391-plain"));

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
