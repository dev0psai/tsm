// Agent channel: structured events from ta panes, for the phone app.
//
// ta in a pane connects with {"method":"tsm.agent.attach","params":{pane,token}}
// (the pane's OSC7577 token proves it runs in that pane) and then sends JSON lines:
//   {"type":"hello", sessionId, sessionPath, cwd, model, version, name}
//   {"type":"event", event:{...pi wire record...}}
//   {"type":"command_result", id, ok, error?, result?}
// and receives {"type":"command", id, command:{type, ...}}: prompt | steer | follow_up (message),
// abort, and (ta 0.9.30+) get_state, set_model {model}, set_thinking {level}, compact
// {instructions?}, new_session, set_name {name}. ta's `result` (e.g. get_state's) is passed back.
//
// Readers (the relay, a test, `tsm agent-watch`) use:
//   tsm.agent.list                     -> panes with a live agent channel
//   tsm.agent.command {pane, command}  -> forwarded to ta, resolves with its command_result
//   {"method":"tsm.agent.stream","params":{pane, since?}} -> this connection becomes a stream:
//       {"type":"backlog", events:[...]} (the current run, or the last one) then
//       {"type":"event", seq, event} per event, {"type":"state", ...} on hello/close.
//
// Each pane keeps a ring of recent events (the current run plus the one before),
// so a phone opening a session mid-turn sees the turn so far.

const RING = 2000;
/** Commands ta takes on its channel, with the fields each one carries. */
const COMMANDS = {
  prompt: ["message"], steer: ["message"], follow_up: ["message"], abort: [],
  get_state: [], set_model: ["model"], set_thinking: ["level"], compact: ["instructions"], new_session: [], set_name: ["name"],
};
/** Command types ta takes on its channel (the phone's hello.commands). */
export const AGENT_COMMANDS = Object.keys(COMMANDS);

export function makeAgents({ log, findPane, panes }) {
  /** pane id -> { sock, hello, ring:[{seq,event}], seq, runStart, readers:Set, waiting:Map } */
  const chans = new Map();
  let nextCmd = 1;

  const line = (sock, o) => { if (!sock.destroyed && sock.writableLength < 8 << 20) sock.write(JSON.stringify(o) + "\n"); };
  const info = (id, ch) => {
    const p = panes.get(id);
    return {
      pane: id, workspace: p?.ws ?? null, name: p?.name || null, state: p?.state ?? null,
      sessionId: ch.hello?.sessionId ?? p?.sessionId ?? null, sessionPath: ch.hello?.sessionPath ?? null,
      cwd: ch.hello?.cwd ?? p?.cwd ?? null, model: ch.hello?.model ?? null, version: ch.hello?.version ?? null,
      running: ch.running, seq: ch.seq,
    };
  };
  const toReaders = (ch, o) => { for (const r of ch.readers) line(r, o); };

  /** A ta connection: returns true when the attach was accepted (the socket is ours). */
  function attach(sock, params, reply) {
    const p = findPane(params?.pane);
    if (!p || !params?.token || params.token !== p.token) { reply("bad pane or token"); return false; }
    const old = chans.get(p.id);
    // A new ta in the pane (resume, /new) replaces the old channel; readers stay.
    const ch = old || { ring: [], seq: 0, runStart: 0, readers: new Set(), waiting: new Map(), running: false };
    if (old?.sock && old.sock !== sock) { try { old.sock.destroy(); } catch { } }
    ch.sock = sock;
    chans.set(p.id, ch);
    reply(null, { type: "agent_attached", pane: p.id });
    log("agent channel", p.id);
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const s = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!s.trim()) continue;
        let m; try { m = JSON.parse(s); } catch { continue; }
        onMessage(p.id, ch, m);
      }
    });
    sock.on("close", () => {
      if (ch.sock !== sock) return;
      ch.sock = null; ch.running = false;
      for (const [, w] of ch.waiting) w(new Error("agent disconnected"));
      ch.waiting.clear();
      toReaders(ch, { type: "state", ...info(p.id, ch), connected: false });
    });
    return true;
  }

  function onMessage(id, ch, m) {
    if (m.type === "hello") {
      const changed = ch.hello?.sessionId && ch.hello.sessionId !== m.sessionId;
      ch.hello = m;
      if (changed) { ch.ring = []; ch.runStart = ch.seq; } // a different session in this pane
      toReaders(ch, { type: "state", ...info(id, ch), connected: true });
      return;
    }
    if (m.type === "command_result") {
      const w = ch.waiting.get(String(m.id)); ch.waiting.delete(String(m.id));
      w?.(m.ok ? null : new Error(m.error || "failed"), m.result);
      return;
    }
    if (m.type === "event" && m.event && typeof m.event === "object") {
      const ev = m.event, seq = ++ch.seq;
      if (ev.type === "agent_start") {
        // Keep the previous run and this one: drop events older than the previous run's start.
        const keepFrom = ch.runStart;
        ch.ring = ch.ring.filter((x) => x.seq >= keepFrom);
        ch.runStart = seq; ch.running = true;
      } else if (ev.type === "agent_end" || ev.type === "agent_settled") ch.running = false;
      // Streaming text deltas are folded: the ring keeps message_end (the full message).
      if (ev.type !== "message_update") ch.ring.push({ seq, event: ev });
      if (ch.ring.length > RING) ch.ring.splice(0, ch.ring.length - RING);
      toReaders(ch, { type: "event", seq, event: ev });
    }
  }

  function stream(sock, params, reply) {
    const p = findPane(params?.pane);
    if (!p) { reply("no pane"); return false; }
    let ch = chans.get(p.id);
    if (!ch) { ch = { ring: [], seq: 0, runStart: 0, readers: new Set(), waiting: new Map(), running: false }; chans.set(p.id, ch); }
    ch.readers.add(sock);
    sock.on("close", () => ch.readers.delete(sock));
    reply(null, { type: "agent_stream_started", ...info(p.id, ch), connected: !!ch.sock });
    const since = Number(params?.since) || 0;
    line(sock, { type: "backlog", events: ch.ring.filter((x) => x.seq > since) });
    return true;
  }

  function command(params) {
    const p = findPane(params?.pane);
    if (!p) throw new Error(`no pane ${params?.pane}`);
    const ch = chans.get(p.id);
    if (!ch?.sock) throw new Error(`${p.id} has no agent channel (ta 0.8.39+ in a tsm pane)`);
    const c = params.command || {};
    const fields = COMMANDS[c.type];
    if (!fields) throw new Error(`unknown command ${c.type}`);
    // Only the fields each command takes, as strings (what ta reads).
    const cmd = { type: c.type };
    for (const f of fields) if (c[f] != null) cmd[f] = String(c[f]);
    const id = String(nextCmd++);
    // compact runs a model call: give it longer than a prompt hand-off.
    const wait = c.type === "compact" ? 300_000 : 10_000;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { ch.waiting.delete(id); reject(new Error("agent did not answer")); }, wait);
      ch.waiting.set(id, (err, result) => { clearTimeout(t); err ? reject(err) : resolve(result !== undefined ? { ok: true, result } : { ok: true }); });
      line(ch.sock, { type: "command", id, command: cmd });
    });
  }

  const list = () => [...chans].filter(([id, ch]) => ch.sock && panes.has(id)).map(([id, ch]) => ({ ...info(id, ch), connected: true }));
  const forget = (id) => { const ch = chans.get(id); if (!ch) return; for (const r of ch.readers) try { r.end(); } catch { } chans.delete(id); };
  return { attach, stream, command, list, forget };
}
