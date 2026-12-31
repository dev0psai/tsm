// End-to-end: real tim-agent in a throwaway tsm pane, fake model; the phone's path over tsm's socket.
import { createServer } from "node:http";
import net from "node:net";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// TSM_TEST_TA=/path/to/tim-agent/dist/cli.js (default ~/tim-agent/dist/cli.js); skipped when absent.
const TA = process.env.TSM_TEST_TA || join(process.env.HOME, "tim-agent/dist/cli.js");
import { existsSync } from "node:fs";
if (!existsSync(TA)) { console.log("SKIP agent-e2e: no tim-agent at", TA); process.exit(0); }
const TSM = new URL("../bin/tsm.mjs", import.meta.url).pathname;
const T = mkdtempSync(join(tmpdir(), "tsm-agent-e2e-"));
let calls = 0;
const asked = []; // every user message the model was asked about
const model = createServer((req, res) => {
  let raw = ""; req.on("data", (c) => (raw += c));
  req.on("end", () => {
    calls++;
    const body = JSON.parse(raw);
    const last = body.messages.at(-1);
    asked.push(typeof last.content === "string" ? last.content : last.content.map((c) => c.text || "").join(""));
    const q = typeof last.content === "string" ? last.content : last.content.map((c) => c.text || "").join("");
    const answer = /times/.test(q) ? "391" : `echo: ${q.slice(0, 40)}`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    // "run a command": a bash tool call first, then (after the tool result) a short answer.
    if (/run a command/.test(q) && last.role !== "tool") {
      chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo TOOL-OUT-$((6*7))" }) } }] }, finish_reason: null }] });
      chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      return res.end("data: [DONE]\n\n");
    }
    // "be slow": stream for 30 s unless the client goes away (Stop).
    if (/be slow/.test(q)) {
      let i = 0;
      const iv = setInterval(() => { if (i++ > 300) { clearInterval(iv); res.end("data: [DONE]\n\n"); return; } chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "." }, finish_reason: null }] }); }, 100);
      req.on("close", () => clearInterval(iv)); res.on("close", () => clearInterval(iv));
      return;
    }
    for (const part of [answer.slice(0, 2), answer.slice(2)]) chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: part }, finish_reason: null }] });
    chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => model.listen(0, "127.0.0.1", r));
const port = model.address().port;
const agentDir = join(T, "agent"); mkdirSync(agentDir);
writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "small", contextWindow: 100000, maxTokens: 1000, reasoning: false }] } } }));
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultModel: "small", defaultProvider: "litellm" }));
const env = { ...process.env, TSM_DIR: T, TSM_SOCKET: join(T, "s.sock"), TSM_CONFIG: join(T, "c.json"), TSM_HERDR_SOCKET: "/tmp/no-herdr.sock", TSM_SOUND_PLAYER: "true", TSM_UPDATE_CHECK: "0", TSM_PANE: "", TSM_SESSIONS: join(T, "sessions") };
writeFileSync(join(T, "c.json"), JSON.stringify({ autoStart: false, git: false }));
const t = (...a) => spawnSync(process.execPath, [TSM, ...a], { env, encoding: "utf8", timeout: 30000 });
const paneEnv = ["env", "-u", "TA_AGENT_DIR", "-u", "TA_PI_DIR", "-u", "TIM_AGENT_PI_DIR", "-u", "PI_CODING_AGENT_DIR", "-u", "TIM_AGENT_MODELS", `TA_AGENT_DIR=${agentDir}`, `TIM_AGENT_PI_DIR=${agentDir}`, "TIM_AGENT_HINDSIGHT=0", "TIM_AGENT_PLUGINS=", "TIM_AGENT_UPDATE_CHECK=0", "TIM_AGENT_MCP=0", "PI_SKIP_VERSION_CHECK=1"];
const pane = t("new", "-d", "-C", T, "--", ...paneEnv, process.execPath, TA, "--model", "small").stdout.trim();

const call = (method, params) => new Promise((res, rej) => {
  const s = net.createConnection(env.TSM_SOCKET); let b = "";
  s.on("data", (d) => { b += d; if (b.includes("\n")) { s.destroy(); const m = JSON.parse(b); m.error ? rej(new Error(m.error.message || m.error)) : res(m.result); } });
  s.on("error", rej); s.write(JSON.stringify({ id: 1, method, params }) + "\n");
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {};
let ok = true;
const check = (name, cond, extra = "") => { results[name] = !!cond; if (!cond) ok = false; console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? "  " + extra : ""}`); };

try {
  // 1. ta attaches its channel and says hello.
  let list = [];
  for (let i = 0; i < 60 && !list.find((a) => a.pane === pane && a.sessionId); i++) { await sleep(250); list = (await call("tsm.agent.list", {})).agents; }
  const me = list.find((a) => a.pane === pane);
  check("ta attaches an agent channel with its session", me?.sessionId && me?.model, JSON.stringify(me || list).slice(0, 160));

  // 2. A stream reader (the phone's relay) gets the run as structured events.
  const events = [];
  const s = net.createConnection(env.TSM_SOCKET); let b = "";
  s.on("data", (d) => { b += d; let nl; while ((nl = b.indexOf("\n")) >= 0) { const l = b.slice(0, nl); b = b.slice(nl + 1); if (l.trim()) events.push(JSON.parse(l)); } });
  await new Promise((r) => s.on("connect", r));
  s.write(JSON.stringify({ id: "st", method: "tsm.agent.stream", params: { pane } }) + "\n");
  await sleep(300);
  check("stream starts with state + backlog", events[0]?.result?.type === "agent_stream_started" && events[1]?.type === "backlog");

  // 3. A prompt from the phone runs in the pane (the terminal shows it too).
  await call("tsm.agent.command", { pane, command: { type: "prompt", message: "What is 17 times 23?" } });
  for (let i = 0; i < 80 && !events.some((e) => e.event?.type === "agent_end"); i++) await sleep(150);
  const types = events.filter((e) => e.type === "event").map((e) => e.event.type);
  check("run streamed: agent_start … message_update … agent_end", types.includes("agent_start") && types.includes("message_update") && types.includes("agent_end"), [...new Set(types)].join(","));
  const userMsg = events.find((e) => e.event?.type === "message_end" && e.event.message?.role === "user");
  check("the user's prompt arrives as a message", /17 times 23/.test(JSON.stringify(userMsg?.event?.message?.content ?? "")));
  const answer = events.filter((e) => e.event?.type === "message_end" && e.event.message?.role === "assistant").map((e) => JSON.stringify(e.event.message.content)).join("");
  check("the answer arrives as a message", answer.includes("391"), answer.slice(0, 80));
  await sleep(500);
  const screen = t("capture", pane).stdout;
  check("the terminal shows the phone's prompt and the answer", /17 times 23/.test(screen) && /391/.test(screen));

  // 3b. Tool calls reach the phone with their command and output.
  await call("tsm.agent.command", { pane, command: { type: "prompt", message: "run a command please" } });
  const before = events.length;
  for (let i = 0; i < 80 && !events.slice(before).some((e) => e.event?.type === "agent_end"); i++) await sleep(150);
  const te = events.slice(before).filter((e) => e.event?.type?.startsWith("tool_execution"));
  const start = te.find((e) => e.event.type === "tool_execution_start"), end = te.find((e) => e.event.type === "tool_execution_end");
  check("tool call: start has the command", /TOOL-OUT/.test(JSON.stringify(start?.event?.args ?? {})), JSON.stringify(start?.event?.args ?? {}).slice(0, 80));
  check("tool call: end has the output", /TOOL-OUT-42/.test(JSON.stringify(end?.event?.result ?? {})));

  // 3c. Stop from the phone interrupts a running turn.
  await call("tsm.agent.command", { pane, command: { type: "prompt", message: "be slow now" } });
  const b2 = events.length;
  for (let i = 0; i < 40 && !events.slice(b2).some((e) => e.event?.type === "message_update"); i++) await sleep(100);
  const t0 = Date.now();
  await call("tsm.agent.command", { pane, command: { type: "abort" } });
  for (let i = 0; i < 60 && !events.slice(b2).some((e) => e.event?.type === "agent_end"); i++) await sleep(100);
  const stopped = events.slice(b2).find((e) => e.event?.type === "message_end" && e.event.message?.role === "assistant");
  check("Stop ends the run within 3 s, as aborted", Date.now() - t0 < 3000 && stopped?.event?.message?.stopReason === "aborted", `${Date.now() - t0} ms, ${stopped?.event?.message?.stopReason}`);

  // 3d. Steering while working: queued, delivered.
  await call("tsm.agent.command", { pane, command: { type: "prompt", message: "be slow again" } });
  await sleep(600);
  const st = await call("tsm.agent.command", { pane, command: { type: "steer", message: "What is 2 times 3?" } }).then(() => "ok", (e) => e.message);
  check("steer accepted while working", st === "ok", st);
  await call("tsm.agent.command", { pane, command: { type: "abort" } });
  await sleep(800);

  // 4. A late reader gets the turn from the backlog.
  const late = await new Promise((res) => {
    const l = net.createConnection(env.TSM_SOCKET); let lb = ""; const got = [];
    l.on("data", (d) => { lb += d; let nl; while ((nl = lb.indexOf("\n")) >= 0) { const x = lb.slice(0, nl); lb = lb.slice(nl + 1); if (x.trim()) got.push(JSON.parse(x)); } if (got.length >= 2) { l.destroy(); res(got); } });
    l.on("connect", () => l.write(JSON.stringify({ id: "l", method: "tsm.agent.stream", params: { pane } }) + "\n"));
  });
  const bl = late[1]?.events?.map((x) => x.event.type) || [];
  check("late reader: backlog has the turn (no per-token deltas)", bl.includes("agent_start") && bl.includes("message_end") && !bl.includes("message_update"), bl.join(","));

  // 4b. tsm live restart: ta reconnects its channel; a prompt still works afterwards.
  s.destroy();
  const r = t("restart");
  check("live restart kept the pane", /1 of 1 panes kept running/.test(r.stdout), r.stdout.trim());
  let back = null;
  for (let i = 0; i < 80 && !back; i++) { await sleep(250); back = (await call("tsm.agent.list", {}).catch(() => ({ agents: [] }))).agents.find((a) => a.pane === pane && a.sessionId); }
  check("ta reattached its channel after the restart", !!back, back ? `after ~${0}s` : "");
  const ans2 = await (async () => {
    const got = []; const s2 = net.createConnection(env.TSM_SOCKET); let b2 = "";
    s2.on("data", (d) => { b2 += d; let nl; while ((nl = b2.indexOf("\n")) >= 0) { const l = b2.slice(0, nl); b2 = b2.slice(nl + 1); if (l.trim()) got.push(JSON.parse(l)); } });
    await new Promise((r2) => s2.on("connect", r2));
    s2.write(JSON.stringify({ id: "s2", method: "tsm.agent.stream", params: { pane } }) + "\n");
    await sleep(200);
    await call("tsm.agent.command", { pane, command: { type: "prompt", message: "What is 17 times 23 again?" } });
    for (let i = 0; i < 80 && !got.some((e) => e.event?.type === "agent_end"); i++) await sleep(150);
    s2.destroy();
    return got.filter((e) => e.event?.type === "message_end" && e.event.message?.role === "assistant").map((e) => JSON.stringify(e.event.message.content)).join("");
  })();
  check("prompt + answer through the new server", ans2.includes("391"), ans2.slice(0, 60));

  // 4b. A cold ta with a first prompt (`tsm new -p`, the phone's "new" with a prompt): the
  // prompt goes through the agent channel and reaches the model. ta answers "not ready"
  // for a moment after it attaches (2026-12-31: the fallback typed it, unsubmitted).
  const cold = t("new", "-d", "-C", T, "-p", "cold start prompt 7391", "--", ...paneEnv, process.execPath, TA, "--model", "small").stdout.trim();
  let coldAsked = false;
  for (let i = 0; i < 80 && !coldAsked; i++) { await sleep(250); coldAsked = asked.some((q) => /cold start prompt 7391/.test(q)); }
  const coldScreen = t("capture", cold).stdout;
  check("cold ta: the first prompt (-p) is submitted, not left in the box", coldAsked && !/cold start prompt 7391\s*$/.test(coldScreen.split("\n").filter((l) => l.trim()).at(-1) || ""), `asked: ${coldAsked}`);
  t("kill", cold);

  // 5. Bad token is refused; unknown command type refused.
  const bad = await new Promise((res) => { const x = net.createConnection(env.TSM_SOCKET); let xb = ""; x.on("data", (d) => { xb += d; if (xb.includes("\n")) { x.destroy(); res(JSON.parse(xb)); } }); x.on("connect", () => x.write(JSON.stringify({ id: "b", method: "tsm.agent.attach", params: { pane, token: "nope" } }) + "\n")); });
  check("attach with a wrong token is refused", !!bad.error);
  const unk = await call("tsm.agent.command", { pane, command: { type: "rm-rf" } }).then(() => null, (e) => e.message);
  check("unknown command type refused", /unknown command/.test(unk || ""));
} catch (e) { console.log("ERROR", e.stack); ok = false; }
finally {
  t("stop", "--force"); model.close();
  if (!process.env.TSM_KEEP_TEST_DIR) rmSync(T, { recursive: true, force: true });
  console.log(ok ? "ALL PASS" : "SOME FAILED", `(model calls: ${calls}) dir ${T}`);
  process.exit(ok ? 0 : 1);
}
