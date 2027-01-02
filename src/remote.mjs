// Phone access through a relay (ta-relay, a Cloudflare Worker), end-to-end encrypted.
//
// tsm keeps one outgoing WebSocket to wss://<relay>/v1/host/<hostId>. Phones
// pair by scanning a QR code (`tsm pair`) that carries the relay, the host id
// and a fresh 32-byte phone key; nothing else ever leaves this machine in the
// clear. Every phone<->host message is an AES-256-GCM box sealed with that
// phone's key, so the relay routes bytes it cannot read.
//
// Inside a box (JSON):
//   phone -> host  {id, method, params}        method: hello | sessions | stream | unstream |
//                                              command | history | new | spaces | seen | answer |
//                                              rename | close | folders (0.5.84) | profiles (0.5.85)
//   hello's `methods` lists what this tsm answers and `commands` what it passes to ta:
//   the phone shows an option only when it is listed.
//   host -> phone  {id, result} | {id, error} | {push:"event", pane, seq, event}
//                  {push:"backlog", pane, events} | {push:"state", ...} | {push:"sessions", list}
//
// State (~/.tsm/remote.json, 0600): relay, hostId, hostSecret, phones {id: {name, key, added}}.

import { randomBytes, createHash, createCipheriv, createDecipheriv, hkdfSync } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { writeFileAtomic } from "./atomic.mjs";
import net from "node:net";
import { join } from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const b64u = (b) => Buffer.from(b).toString("base64url");
const unb64u = (s) => Buffer.from(String(s), "base64url");

/** AES-256-GCM: base64url(iv[12] | ciphertext | tag[16]). */
export function seal(key, obj) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
  return b64u(Buffer.concat([iv, body, c.getAuthTag()]));
}
export function open(key, box) {
  const raw = unb64u(box);
  if (raw.length < 29) throw new Error("short box");
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8"));
}
export const keyHash = (key) => createHash("sha256").update(b64u(key)).digest("hex");

/**
 * What a phone shows the relay to log in: a token derived from its box key (HKDF-SHA256), so the
 * key that decrypts the traffic is never sent to the relay (a phone did that before tsm 0.5.91 /
 * app 0.8.21). The relay stores sha256(token) only.
 */
export function phoneAuth(key) {
  return b64u(hkdfSync("sha256", key, Buffer.from("tsm-relay"), Buffer.from("tsm phone auth v2"), 32));
}
export const authHash = (key) => createHash("sha256").update(phoneAuth(key)).digest("hex");

/** The relay drops any box over this (Cloudflare caps a WebSocket message at 1 MiB). */
export const MAX_BOX = 900_000;

/**
 * Keep as many of the newest events as fit one sealed box. A long run (big tool outputs)
 * can make the backlog bigger than a box, and it would then be dropped whole: the phone
 * would never learn the turn ended and its working line would keep going.
 */
export function fitEvents(key, make, events, limit = MAX_BOX - 50_000) {
  const fits = (list) => seal(key, make(list)).length <= limit;
  if (fits(events)) return events;
  let lo = 0, hi = events.length - 1, best = events.slice(-1);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fits(events.slice(mid))) { best = events.slice(mid); hi = mid - 1; } else lo = mid + 1;
  }
  return best;
}

/** How long a sealed request stays acceptable (the phone's and tsm's clocks may differ). */
const REPLAY_WINDOW_MS = 10 * 60_000;

/** What the QR code says. The phone keeps all of it; the relay only ever sees hostId + phoneId. */
export function pairUri({ relay, hostId, phoneId, key, name }) {
  return `tsmpair:1?r=${encodeURIComponent(relay)}&h=${hostId}&p=${phoneId}&k=${b64u(key)}&n=${encodeURIComponent(name)}`;
}

/** A readable machine name: config "hostName", the macOS LocalHostName, else hostname. */
function defaultHostName(config) {
  if (config.hostName) return String(config.hostName);
  if (process.platform === "darwin") {
    try { const n = execFileSync("scutil", ["--get", "LocalHostName"], { encoding: "utf8", timeout: 2000 }).trim(); if (n) return n; } catch { }
  }
  return os.hostname().replace(/\.local$/, "");
}

/**
 * A temporary folder (and anything under it): os.tmpdir(), /tmp, /private/tmp, /var/folders,
 * /private/var/folders, %TEMP% / %TMP%. "folders" skips them: test runs and scratch shells
 * filled the phone's list with them and pushed real projects out of the limit.
 */
export function isTempDir(dir, env = process.env, tmp = os.tmpdir()) {
  const norm = (x) => String(x).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const d = norm(dir);
  const roots = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", "/var/folders", "/private/var/folders", tmp, env.TEMP, env.TMP, env.TMPDIR]
    .filter(Boolean).map(norm).filter((r) => r && r !== "/" && !/^[a-z]:$/.test(r));
  return roots.some((r) => d === r || d.startsWith(r + "/"));
}

/** Methods a phone may call (hello.methods), and the commands passed to ta (hello.commands). */
export const METHODS = ["hello", "sessions", "spaces", "folders", "profiles", "stream", "unstream", "history", "command", "new", "rename", "close", "seen", "answer"];
export { AGENT_COMMANDS } from "./agents.mjs";
import { AGENT_COMMANDS } from "./agents.mjs";

export function makeRemote({ log, sock, dir, config: config0, getConfig, version, hostName: hostName0, timing = {} }) {
  // The live config (getConfig): a relay set after the server started (tsm.config.set, an edited
  // config.json + tsm reload) is used without a restart. Before, the object from startup was kept,
  // so "tsm pair" kept saying "no relay configured" (a Windows machine, 2026-12-31).
  const cfg = () => (getConfig ? getConfig() : config0) || {};
  const hostNameOf = () => hostName0 || defaultHostName(cfg());
  const file = join(dir, "remote.json");
  /** Where an unreadable remote.json was kept (null: fine or missing), and what was wrong with it. */
  let unreadable = null, unreadableWhy = "";
  let st = load();
  let ws = null, up = false, backoff = 1000, timer = null, stopped = false;
  /** phoneId -> Map(pane -> tsm stream socket) */
  const streams = new Map();
  const phonesOnline = new Set();

  function load() {
    let raw = null;
    try {
      try { raw = readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; } // not there yet
      if (!raw.trim()) throw new Error("empty file"); // a torn write often leaves length 0
      const v = JSON.parse(raw);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not a JSON object");
      return v;
    } catch (e) {
      // Never replace it silently: it holds the host id, the host secret and every phone's key.
      // A new identity would mean every phone has to pair again (stability run 2027-01-02).
      // Blocked first, whether or not the copy works; an existing copy of it is enough and never removed.
      if (unreadable) return null;
      unreadable = file; unreadableWhy = e.message;
      const bad = `${file}.bad-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      if (raw?.trim()) try { writeFileSync(bad, raw, { mode: 0o600, flag: "wx" }); unreadable = bad; } catch { }
      log("remote: remote.json is unreadable (" + e.message + "); kept as", unreadable);
      return null;
    }
  }
  function save() {
    if (unreadable) throw new Error(`remote.json was unreadable and is kept as ${unreadable}: restore it (your phones stay paired) or remove it to start over`);
    writeFileAtomic(file, JSON.stringify(st, null, 2), 0o600);
  }
  const relayUrl = () => cfg().relay || st?.relay || "";

  function ensureIdentity() {
    if (!st) st = {};
    if (!st.hostId) st.hostId = b64u(randomBytes(16));
    if (!st.hostSecret) st.hostSecret = b64u(randomBytes(32));
    if (!st.phones) st.phones = {};
    if (cfg().relay) st.relay = cfg().relay;
    save();
  }

  /** tsm socket call (the same API every client uses). */
  const call = (method, params = {}) => new Promise((res, rej) => {
    const s = net.createConnection(sock); let b = "";
    const t = setTimeout(() => { s.destroy(); rej(new Error("tsm timeout")); }, 15000);
    s.on("data", (d) => { b += d; if (b.includes("\n")) { clearTimeout(t); s.destroy(); const m = JSON.parse(b); m.error ? rej(new Error(m.error.message || m.error)) : res(m.result); } });
    s.on("error", (e) => { clearTimeout(t); rej(e); });
    s.write(JSON.stringify({ id: 1, method, params }) + "\n");
  });

  // ---- host → relay pacing
  // The relay takes 20 messages a second per socket (burst 60) and drops the rest; a dropped
  // reply, message_end or agent_end leaves the phone waiting (stability run 2027-01-02: at 40
  // tokens/s the final text never arrived, at 200 the relay closed the host with 4029).
  // So everything for a phone goes through one queue at 15 a second: text deltas waiting in it
  // are merged, a tool's partial output keeps only its newest state, nothing else is dropped.
  const RATE = 15, BURST = 30;
  let tokens = BURST, refillAt = Date.now(), outQ = [], flushTimer = null, slowUntil = 0;
  const rate = () => (Date.now() < slowUntil ? 5 : RATE);
  const refill = () => { const now = Date.now(); tokens = Math.min(BURST, tokens + ((now - refillAt) / 1000) * rate()); refillAt = now; };
  /** Few, never delayed (register, push, unregister, liveness); they still count against the budget. */
  function control(msg) { refill(); tokens -= 1; ws.send(JSON.stringify(msg)); }

  const textDelta = (o) => (o?.push === "event" && o.event?.type === "message_update" && o.event.assistantMessageEvent?.type === "text_delta" ? o.event.assistantMessageEvent : null);
  const toolUpdate = (o) => (o?.push === "event" && o.event?.type === "tool_execution_update" && o.event.toolCallId ? o : null);
  /** `note`: the unproven entry this box belongs to (see sendNote). */
  function toPhone(phoneId, obj, note) {
    const ph = st?.phones?.[phoneId];
    if (!ph || !up) return;
    const d = textDelta(obj), t = toolUpdate(obj);
    if (d || t) {
      // Only the newest queued item of this pane can take the merge (its order stays; panes never mix).
      for (let i = outQ.length - 1; i >= 0; i--) {
        const q = outQ[i];
        if (q.phoneId !== phoneId || q.obj.pane !== obj.pane) continue;
        const qd = textDelta(q.obj);
        if (d && qd) { qd.delta = (qd.delta ?? "") + (d.delta ?? ""); q.obj.seq = obj.seq; return; }
        if (t && toolUpdate(q.obj) && q.obj.event.toolCallId === obj.event.toolCallId) { q.obj = obj; return; }
        break;
      }
    }
    if (note) note.left++;
    outQ.push({ phoneId, obj, note });
    flush();
  }
  function flush() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!up || !ws) return;
    while (outQ.length) {
      refill();
      if (tokens < 1) { flushTimer = setTimeout(flush, Math.max(5, Math.ceil((1 - tokens) / rate() * 1000))); flushTimer.unref?.(); return; }
      const it = outQ.shift(); tokens -= 1;
      if (it.note) { it.note.left--; it.note.sentAt = ++sendSeq; proveSoon(); }
      const ph = st?.phones?.[it.phoneId];
      if (!ph) continue;
      const box = seal(unb64u(ph.key), it.obj);
      if (box.length > MAX_BOX) { log("remote: box too big, dropped", it.obj.push || it.obj.id); continue; }
      ws.send(JSON.stringify({ type: "to", phoneId: it.phoneId, box }));
    }
  }

  // ---- requests from a phone
  async function handle(phoneId, m) {
    const reply = (result) => toPhone(phoneId, { id: m.id, result });
    const fail = (e) => toPhone(phoneId, { id: m.id, error: String(e?.message || e) });
    try {
      const p = m.params || {};
      switch (m.method) {
        case "hello":
          // profiles: the agents the phone may start (config phoneProfiles), for its "new" dialog.
          return reply({ host: hostNameOf(), version, platform: process.platform, arch: process.arch, profiles: phoneProfiles(), defaultProfile: phoneDefault(), methods: METHODS, commands: AGENT_COMMANDS });
        case "profiles": return reply({ profiles: phoneProfiles(), defaultProfile: phoneDefault() });
        case "sessions": {
          // Every pane with an agent: name, space, state, session; live channel or not.
          const [ls, ag] = await Promise.all([call("tsm.list"), call("tsm.agent.list")]);
          const chan = new Map(ag.agents.map((a) => [a.pane, a]));
          const wsName = new Map((ls.workspaces || []).map((w) => [w.id, w.name]));
          const list = (ls.panes || []).filter((x) => x.agent || chan.has(x.id) || x.sessionId).map((x) => ({
            pane: x.id, space: wsName.get(x.ws) || x.ws, name: x.name || null, state: x.state, cwd: x.cwd,
            sessionId: chan.get(x.id)?.sessionId || x.sessionId || null, model: chan.get(x.id)?.model || x.model || null,
            live: chan.has(x.id), changed: x.changed || null, msg: x.msg || null, first: x.first || null, last: x.last || null,
          }));
          return reply({ host: hostNameOf(), sessions: list });
        }
        case "stream": return reply(await openStream(phoneId, String(p.pane), Number(p.since) || 0));
        case "unstream": closeStream(phoneId, String(p.pane)); return reply({ ok: true });
        // The phone opened the pane's chat (or a turn ended while it is on screen): seen.
        case "seen": await call("tsm.seen", { pane: String(p.pane), by: "phone" }); return reply({ ok: true });
        // Allow / Deny for a blocked agent (its question is p.msg in sessions and in the note).
        // tsm.answer refuses a pane that is not blocked: the dialog is gone or was answered.
        case "answer": await call("tsm.answer", { pane: String(p.pane), approve: !!p.approve }); return reply({ ok: true });
        // To ta: prompt / steer / follow_up / abort, get_state, set_model, set_thinking, compact,
        // new_session, set_name. The reply carries ta's result (get_state's state) when it sends one.
        case "command": return reply(await call("tsm.agent.command", { pane: p.pane, command: p.command }));
        case "rename": {
          // The phone lists sessions by space name: rename the pane's space when the pane is
          // alone in it (what the user sees), else the pane. {pane, name}; name "" = back to automatic.
          const ls = await call("tsm.list");
          const x = (ls.panes || []).find((q) => q.id === String(p.pane));
          if (!x) throw new Error(`no pane ${p.pane}`);
          const name = String(p.name ?? "").trim().slice(0, 80);
          const alone = !(ls.panes || []).some((q) => q.ws === x.ws && q.id !== x.id);
          if (alone || p.space) await call("tsm.ws.rename", { ws: x.ws, name });
          else await call("tsm.rename", { pane: x.id, name });
          return reply({ ok: true, renamed: alone || p.space ? "space" : "pane", space: x.ws });
        }
        case "close": {
          // Close the pane (ends its agent) and its space when that leaves it empty.
          const ls = await call("tsm.list");
          const x = (ls.panes || []).find((q) => q.id === String(p.pane));
          if (!x) throw new Error(`no pane ${p.pane}`);
          await call("tsm.kill", { pane: x.id });
          const left = (await call("tsm.list")).panes?.some((q) => q.ws === x.ws);
          if (!left) { try { await call("tsm.ws.close", { ws: x.ws }); } catch { } }
          return reply({ ok: true, spaceClosed: !left });
        }
        case "folders": {
          // Folders for "new session": open spaces' folders first, then recent sessions' folders
          // (session index), newest first, existing folders only.
          return reply({ folders: await folders(Number(p.limit) || 30) });
        }
        case "history": {
          // The transcript (older turns than the stream's backlog), from the session file.
          return reply(await call("tsm.agent.history", { pane: p.pane, limit: p.limit || 60 }));
        }
        case "spaces": {
          const ls = await call("tsm.list");
          return reply({ spaces: (ls.workspaces || []).map((w) => ({ id: w.id, name: w.name, cwd: w.cwd })) });
        }
        case "new": {
          // A new agent pane in its own space (or an existing one), optionally with a first prompt.
          // profile: one of hello's profiles (config phoneProfiles); default phoneProfile/defaultProfile.
          const profile = p.profile ? String(p.profile) : phoneDefault();
          if (!phoneProfiles().includes(profile)) throw new Error(`profile ${profile} is not allowed from the phone (config phoneProfiles)`);
          const r = await call("tsm.new", { profile, cwd: p.cwd || undefined, name: p.name || undefined, ws: p.space || undefined, newWs: !p.space, wsName: p.name || undefined, focus: false, prompt: p.prompt || undefined });
          return reply({ pane: r.pane.id, space: r.pane.ws ?? r.pane.workspace ?? null });
        }
        default: throw new Error(`unknown method ${m.method}`);
      }
    } catch (e) { fail(e); }
  }

  /** Agent profiles the phone may start: config phoneProfiles (names in config.profiles), else the default one. */
  function phoneDefault() { return String(cfg().phoneProfile || cfg().defaultProfile || "tim"); }
  function phoneProfiles() {
    const all = cfg().profiles || {};
    const want = Array.isArray(cfg().phoneProfiles) ? cfg().phoneProfiles.map(String) : [phoneDefault()];
    // A profile not defined in config is left out, except the default (tsm falls back to ta for it).
    return [...new Set([phoneDefault(), ...want])].filter((n) => n === phoneDefault() || all[n]);
  }
  async function folders(limit) {
    const { existsSync: ex } = await import("node:fs");
    // Every session (the index is cached; ~60 ms for 1,400): the newest 400 were nearly all test
    // runs in temp folders on a dev machine, which left 6 real folders.
    const [ls, ss] = await Promise.all([call("tsm.list"), call("tsm.sessions", { limit: 1e6 }).catch(() => ({ sessions: [] }))]);
    const out = [], seen = new Set();
    const add = (dir, from, at) => { if (!dir || dir === "/" || /^[A-Za-z]:\\?$/.test(dir) || seen.has(dir) || isTempDir(dir) || !ex(dir)) return; seen.add(dir); out.push({ path: dir, from, at: at || null }); };
    for (const w of ls.workspaces || []) add(w.cwd, "space", null);
    for (const e of [...(ss.sessions || [])].sort((a, b) => (b.mtime || 0) - (a.mtime || 0))) add(e.cwd, "session", e.mtime ? Math.round(e.mtime) : null);
    const home = os.homedir();
    return out.slice(0, limit).map((f) => ({ ...f, label: f.path === home ? "~" : f.path.startsWith(home + "/") || f.path.startsWith(home + "\\") ? "~" + f.path.slice(home.length) : f.path }));
  }

  function openStream(phoneId, pane, since) {
    closeStream(phoneId, pane);
    return new Promise((resolve, reject) => {
      const s = net.createConnection(sock); let b = "", first = true;
      if (!streams.has(phoneId)) streams.set(phoneId, new Map());
      streams.get(phoneId).set(pane, s);
      s.on("connect", () => s.write(JSON.stringify({ id: "st", method: "tsm.agent.stream", params: { pane, since } }) + "\n"));
      s.on("data", (d) => {
        b += d; let nl;
        while ((nl = b.indexOf("\n")) >= 0) {
          const l = b.slice(0, nl); b = b.slice(nl + 1);
          if (!l.trim()) continue;
          let m; try { m = JSON.parse(l); } catch { continue; }
          if (first) { first = false; if (m.error) { reject(new Error(m.error.message || m.error)); s.destroy(); } else resolve(m.result); continue; }
          if (m.type === "backlog") {
            const ph = st?.phones?.[phoneId];
            const events = ph ? fitEvents(unb64u(ph.key), (evs) => ({ push: "backlog", pane, events: evs }), m.events || []) : m.events;
            toPhone(phoneId, { push: "backlog", pane, events });
          } else if (m.type === "event") toPhone(phoneId, { push: "event", pane, seq: m.seq, event: m.event });
          else if (m.type === "state") toPhone(phoneId, { push: "state", pane, ...m });
        }
      });
      s.on("error", (e) => { if (first) reject(e); });
      s.on("close", () => { if (streams.get(phoneId)?.get(pane) === s) streams.get(phoneId).delete(pane); });
    });
  }
  function closeStream(phoneId, pane) {
    const s = streams.get(phoneId)?.get(pane);
    if (s) { s.destroy(); streams.get(phoneId).delete(pane); }
  }
  function closeAll(phoneId) {
    for (const s of streams.get(phoneId)?.values() || []) s.destroy();
    streams.delete(phoneId);
  }

  // ---- liveness: a connection that dies without a close (Wi-Fi change, sleep, a NAT that forgot
  // the mapping) is otherwise noticed only by the OS, after 15+ minutes (stability run 2027-01-02:
  // tsm said "connected" for 16 minutes with every packet dropped). The relay answers a host's
  // {type:"phones"} query, so ask every 20 s and expect an answer within 8 s.
  const LIVE_EVERY = timing.liveEveryMs ?? 20_000, LIVE_TIMEOUT = timing.liveTimeoutMs ?? 8_000;
  let liveAskedAt = 0, sendSeq = 0; // order of notes and questions on the wire
  let liveTimer = null, liveDeadline = null, liveAnswers = false, liveMisses = 0, liveOff = false;
  // Ask shortly after a note too: its answer proves the note arrived, so a connection that closes
  // later does not send it a second time.
  const PROVE_AFTER = timing.proveAfterMs ?? 300;
  let proveTimer = null, liveTick = null;
  function proveSoon() {
    if (proveTimer || liveOff || !liveAnswers) return;
    proveTimer = setTimeout(() => { proveTimer = null; liveTick?.(); }, PROVE_AFTER);
    proveTimer.unref?.();
  }
  function liveStop() { liveTick = null; if (proveTimer) { clearTimeout(proveTimer); proveTimer = null; } if (liveTimer) { clearInterval(liveTimer); liveTimer = null; } if (liveDeadline) { clearTimeout(liveDeadline); liveDeadline = null; } }
  function liveStart(sock2) {
    liveStop();
    if (liveOff) return;
    const tick = () => {
      if (ws !== sock2 || !up || liveDeadline) return;
      liveDeadline = setTimeout(() => {
        liveDeadline = null;
        if (ws !== sock2 || !up) return;
        if (!liveAnswers) {
          // An older relay that never answers: three misses and the checks stop (the connection stays).
          if (++liveMisses >= 3) { liveOff = true; liveStop(); log("remote: the relay does not answer liveness checks; they are off"); }
          return;
        }
        log("remote: relay did not answer the liveness check");
        try { sock2.close(); } catch { }
        down(sock2, "liveness check failed");
      }, LIVE_TIMEOUT);
      liveDeadline.unref?.();
      liveAskedAt = ++sendSeq;
      control({ type: "phones" });
    };
    liveTick = tick;
    tick(); // at once, so a relay that does answer is known to answer before anything can go wrong
    liveTimer = setInterval(tick, LIVE_EVERY);
    liveTimer.unref?.();
  }

  /** The relay connection sock2 is gone: clean up and come back after the backoff. */
  function down(sock2, why) {
    if (ws !== sock2) return;
    if (up) log("remote: relay connection lost", why || "");
    up = false; ws = null; liveStop();
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    outQ = []; // the phone re-syncs from its last seq when it reconnects
    // Notes still queued, or written but not known to have arrived: sent again on the next connection.
    // A relay that never answers proves nothing, so there only the queued ones (else each reconnect
    // would repeat the last hour's notes).
    for (const n of unproven.splice(0)) if (n.left > 0 || liveAnswers) hold(n);
    phonesOnline.clear(); // the next "ready" says who is there; a phone that left meanwhile gets a push
    for (const id of [...streams.keys()]) closeAll(id);
    if (stopped) return;
    timer = setTimeout(connect, backoff); timer.unref?.();
    backoff = Math.min(backoff * 2, 60_000);
  }

  // ---- relay connection
  function connect() {
    if (stopped || !relayUrl() || !st?.hostId) return;
    const url = `${relayUrl().replace(/^http/, "ws").replace(/\/$/, "")}/v1/host/${st.hostId}`;
    let sock2;
    try { sock2 = new WebSocket(url); } catch (e) { log("remote: bad relay url", e.message); return; }
    ws = sock2;
    sock2.onopen = () => sock2.send(JSON.stringify({ type: "auth", secret: st.hostSecret }));
    sock2.onmessage = (ev) => {
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.type === "ready") {
        up = true; backoff = 1000; tokens = BURST; refillAt = Date.now();
        log("remote: connected to relay", relayUrl(), `(${Object.keys(st.phones).length} phones)`);
        // Register every phone on each connect: a fresh relay deployment may not know it, and an entry
        // made before tsm 0.5.91 has only the key login (the relay keeps the phone's push token).
        for (const [id, ph] of Object.entries(st.phones)) control(regMsg(id, ph));
        for (const p of m.phones || []) if (p.online) phonesOnline.add(p.phoneId);
        liveStart(sock2);
        // Notes made while the relay was down (see notify), newest hour only.
        for (const n of heldNotes.splice(0)) if (Date.now() - n.held < 3600_000) sendNote(n);
      } else if (m.type === "from") {
        const ph = st.phones[m.phoneId];
        if (!ph) return;
        let req; try { req = open(unb64u(ph.key), m.box); } catch { return log("remote: undecryptable box from", m.phoneId); }
        // Replay guard (new apps seal "ts" and a fresh "rid" into each request; old ones do not).
        if (req.ts !== undefined || ph.v2) {
          const now = Date.now(), seen = seenRid.get(m.phoneId) || new Map();
          if (typeof req.ts !== "number" || typeof req.rid !== "string" || Math.abs(now - req.ts) > REPLAY_WINDOW_MS || seen.has(req.rid)) {
            return log("remote: replayed or stale request from", m.phoneId, "ignored");
          }
          seen.set(req.rid, now);
          for (const [r, t] of seen) if (now - t > 2 * REPLAY_WINDOW_MS) seen.delete(r);
          seenRid.set(m.phoneId, seen);
          saveSeen();
          if (!ph.v2) {
            ph.v2 = true;
            try { save(); } catch (e) { log("remote:", e.message); }
            ws?.send(JSON.stringify(regMsg(m.phoneId, ph)));
            log("remote: phone", ph.name, "logs in with a derived token; its key login is withdrawn");
          }
        }
        ph.seen = Date.now();
        handle(m.phoneId, req);
      } else if (m.type === "phone") {
        if (m.online) phonesOnline.add(m.phoneId); else { phonesOnline.delete(m.phoneId); closeAll(m.phoneId); }
      } else if (m.type === "phones") {
        // The answer to the liveness check, with the current phone list.
        if (liveDeadline) { clearTimeout(liveDeadline); liveDeadline = null; }
        liveAnswers = true; liveMisses = 0;
        unproven = unproven.filter((n) => n.left > 0 || n.sentAt > liveAskedAt); // written before the question: they arrived
        if (unproven.some((n) => n.left === 0)) proveSoon();
        for (const p of m.phones || []) { if (p.online) phonesOnline.add(p.phoneId); else phonesOnline.delete(p.phoneId); }
      } else if (m.type === "slow-down") { slowUntil = Date.now() + 30_000; log("remote: the relay asked to slow down"); }
      else if (m.type === "registered") pendingRegs.get(m.phoneId)?.(), pendingRegs.delete(m.phoneId);
      else if (m.type === "pushed") log("remote: push to", m.phoneId, "->", m.result);
    };
    sock2.onclose = (e) => {
      if (e.code === 4003) { log("remote: relay refused this host (wrong secret); not retrying"); stopped = true; }
      if (e.code === 4029) backoff = Math.max(backoff, 30_000); // rate limit: do not come straight back
      down(sock2, `${e.code} ${e.reason || ""}`);
    };
    sock2.onerror = () => { };
  }

  const pendingRegs = new Map();
  /**
   * The relay's login entry for a phone: the derived token's hash, plus sha256(key) for an app that
   * still logs in with its key (before 0.8.21). A phone that has sent one request from a newer app
   * is marked v2 and loses the key login, so the key no longer opens anything at the relay.
   */
  const regMsg = (id, ph) => ({ type: "register", phoneId: id, authHash: authHash(unb64u(ph.key)), ...(ph.v2 ? {} : { keyHash: keyHash(unb64u(ph.key)) }), name: ph.name });
  /**
   * Request ids seen per phone within the replay window. Kept on disk too (remote-seen.json, written
   * a second after a request), so a box replayed right after a tsm restart is still refused.
   */
  const seenFile = join(dir, "remote-seen.json");
  const seenRid = new Map();
  try {
    const cut = Date.now() - 2 * REPLAY_WINDOW_MS;
    for (const [id, list] of Object.entries(JSON.parse(readFileSync(seenFile, "utf8")))) seenRid.set(id, new Map(list.filter(([, t]) => t > cut)));
  } catch { }
  let seenTimer = null;
  const saveSeen = () => {
    if (seenTimer) return;
    seenTimer = setTimeout(() => {
      seenTimer = null;
      try { writeFileAtomic(seenFile, JSON.stringify(Object.fromEntries([...seenRid].map(([id, m]) => [id, [...m]]))), 0o600); } catch { }
    }, 1000);
    seenTimer.unref?.();
  };
  /** New phone: a key, registered with the relay; returns the QR payload. */
  async function pair(name = "phone") {
    if (unreadable) {
      // Restored or removed by hand since: take it as it is now, without a server restart.
      st = load();
      let gone = false; try { readFileSync(file); } catch (e) { gone = e.code === "ENOENT"; }
      if (st || gone) unreadable = null;
      else {
        throw new Error(`remote.json was unreadable and is kept as ${unreadable} (${unreadableWhy}): restore it from a backup (your phones stay paired) or remove remote.json to start over with a new pairing`);
      }
    }
    ensureIdentity();
    if (!relayUrl()) throw new Error('no relay configured: set "relay" in config.json (e.g. "https://ta-relay.<you>.workers.dev")');
    if (!up) { connect(); for (let i = 0; i < 50 && !up; i++) await new Promise((r) => setTimeout(r, 200)); }
    if (!up) throw new Error(`relay ${relayUrl()} not reachable`);
    const phoneId = b64u(randomBytes(12)), key = randomBytes(32);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => { pendingRegs.delete(phoneId); reject(new Error("relay did not confirm the phone")); }, 8000);
      t.unref?.();
      pendingRegs.set(phoneId, () => { clearTimeout(t); resolve(); });
      // A new pairing gets no key login at all: only an app 0.8.21+ can use it.
      control({ type: "register", phoneId, authHash: authHash(key), name });
    });
    st.phones[phoneId] = { name, key: b64u(key), added: new Date().toISOString(), v2: true };
    save();
    log("remote: paired phone", phoneId, name);
    return { phoneId, uri: pairUri({ relay: relayUrl(), hostId: st.hostId, phoneId, key, name: hostNameOf() }) };
  }

  function unpair(phoneId) {
    if (!st?.phones?.[phoneId]) throw new Error(`no phone ${phoneId}`);
    delete st.phones[phoneId]; save(); closeAll(phoneId);
    if (up) control({ type: "unregister", phoneId });
    return { ok: true };
  }

  /**
   * Agent status or a message between sessions: a sealed note to every paired phone
   * that is connected (the app shows it as a notification). Phones that are offline
   * get it from FCM when that is configured (config "fcm").
   */
  /** Notes made while the relay was down: every message, else the newest per pane and kind. */
  const heldNotes = [];
  /** Notes sent since the relay last answered: written into a dead connection, they are sent again. */
  let unproven = [];
  function hold(n) {
    // A newer state replaces the older one; messages are each their own text, all are kept.
    const i = n.kind === "message" ? -1 : heldNotes.findIndex((x) => x.pane === n.pane && x.kind === n.kind);
    if (i >= 0) heldNotes[i] = n; else heldNotes.push(n);
    if (heldNotes.length > 50) heldNotes.shift();
  }
  function notify(n) {
    if (!st?.phones) return 0;
    if (!up) {
      // A note sent now would be lost. Keep it and send it when the connection is back
      // (stability run 2027-01-02: a turn that ended during a 20 s outage never reached the phone).
      hold({ ...n, held: Date.now() });
      return 0;
    }
    return sendNote(n);
  }
  function sendNote(n) {
    let sent = 0;
    const { held, sentAt: _s, left: _l, ...rest } = n;
    const u = { ...rest, held: held ?? Date.now(), sentAt: 0, left: 0 }; // left: boxes still in the queue
    unproven.push(u);
    if (unproven.length > 50) unproven.shift();
    const note = { push: "notify", ...rest, host: hostNameOf(), at: Date.now() };
    for (const [id, ph] of Object.entries(st.phones)) {
      if (phonesOnline.has(id)) { toPhone(id, note, u); sent++; continue; }
      // Not connected (Android killed the app): the relay wakes it through FCM. The box is
      // sealed with this phone's key; Google carries ciphertext. Trimmed to fit FCM's 4 KB.
      const small = { ...note, msg: note.msg ? String(note.msg).slice(0, 300) : null };
      const box = seal(unb64u(ph.key), small);
      if (box.length <= 3000) { control({ type: "push", phoneId: id, box }); u.sentAt = ++sendSeq; proveSoon(); sent++; }
    }
    return sent;
  }

  const status = () => ({
    relay: relayUrl() || null, connected: up, hostId: st?.hostId || null,
    phones: Object.entries(st?.phones || {}).map(([id, p]) => ({ id, name: p.name, added: p.added, seen: p.seen || null, online: phonesOnline.has(id) })),
  });

  function start(again) { if (again) stopped = false; if (st?.hostId && relayUrl() && !ws) connect(); }
  /** The config changed (tsm.config.set, tsm reload): connect when a relay was just set. */
  function reconfigure() { if (!stopped && st?.hostId && relayUrl() && !ws) connect(); }
  function stop() {
    stopped = true; clearTimeout(timer); liveStop();
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    outQ = [];
    try { ws?.close(); } catch { }
    for (const id of [...streams.keys()]) closeAll(id);
  }
  return { start, stop, pair, unpair, status, notify, reconfigure };
}
