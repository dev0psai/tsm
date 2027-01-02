// Stand-ins for the phone-link tests: a relay (one host socket, boxes to test receivers) and a tsm
// socket (answers the calls src/remote.mjs makes, can stream agent events). No wrangler needed.
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
// ---- a relay stand-in: one host socket, boxes to "phones" (the test's receivers)
function frame(text) {
  const d = Buffer.from(text, "utf8"), n = d.length;
  let head;
  if (n < 126) head = Buffer.from([0x81, n]);
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, d]);
}
function parse(conn) {
  const out = [];
  for (;;) {
    const b = conn.buf;
    if (b.length < 2) return out;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return out; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return out; len = Number(b.readBigUInt64BE(2)); off = 10; }
    const need = off + (masked ? 4 : 0) + len;
    if (b.length < need) return out;
    let payload = b.subarray(off + (masked ? 4 : 0), need);
    if (masked) { const mask = b.subarray(off, off + 4); payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]; }
    conn.buf = b.subarray(need);
    if (op === 8) { conn.closed = true; conn.socket.end(); return out; }
    if (op === 9) { conn.socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); continue; }
    if (op === 10) continue;
    conn.parts.push(payload);
    if (fin) { const text = Buffer.concat(conn.parts).toString("utf8"); conn.parts = []; try { out.push(JSON.parse(text)); } catch { } }
  }
}
export async function relay() {
  const state = { conns: 0, silent: false, refuse: false, neverAnswers: false, online: new Set(), rx: new Map(), budget: null, hostMsgs: 0, dropped: 0, host: null, checks: 0, answers: 0 };
  const sockets = new Set();
  const srv = createServer();
  srv.on("upgrade", (req, socket) => {
    if (state.refuse) return socket.destroy();
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    state.conns++;
    const conn = { socket, buf: Buffer.alloc(0), parts: [], closed: false };
    const send = (o) => { if (!conn.closed) socket.write(frame(JSON.stringify(o))); };
    const phones = () => [...state.online].map((phoneId) => ({ phoneId, online: true }));
    sockets.add(socket);
    socket.on("data", (d) => {
      conn.buf = Buffer.concat([conn.buf, d]);
      for (const m of parse(conn)) {
        state.hostMsgs++;
        if (state.budget && !state.budget()) continue; // as on the relay, an over-budget message is gone
        if (m.type === "auth") send({ type: "ready", phones: phones() });
        else if (m.type === "phones") { state.checks++; if (!state.silent && !state.neverAnswers) { state.answers++; send({ type: "phones", phones: phones() }); } }
        else if (m.type === "register") send({ type: "registered", phoneId: m.phoneId });
        else if (m.type === "to") state.rx.get(m.phoneId)?.(m.box);
        else if (m.type === "push") send({ type: "pushed", phoneId: m.phoneId, result: "no-token" });
      }
    });
    const end = () => { conn.closed = true; };
    socket.on("close", end); socket.on("error", end);
    state.host = { send, conn };
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { state, url: `http://127.0.0.1:${srv.address().port}`, close: () => { for (const x of sockets) x.destroy(); srv.close(); } };
}
/** The relay's own limit: 20 messages a second per socket, burst 60; the rest is dropped. */
export function realBudget(state) {
  const b = { tokens: 60, at: Date.now(), dropped: 0 };
  return () => {
    const now = Date.now();
    b.tokens = Math.min(60, b.tokens + ((now - b.at) / 1000) * 20); b.at = now;
    if (b.tokens < 1) { state.dropped++; return false; }
    b.tokens -= 1;
    return true;
  };
}

// ---- a tsm socket stand-in: answers the calls remote.mjs makes, and can stream agent events
export async function tsmSocket() {
  const streams = new Map(), sockets = new Set();
  const srv = net.createServer((s) => {
    sockets.add(s);
    let b = "";
    s.on("error", () => { });
    s.on("data", (d) => {
      b += d; let nl;
      while ((nl = b.indexOf("\n")) >= 0) {
        const m = JSON.parse(b.slice(0, nl)); b = b.slice(nl + 1);
        const reply = (result) => s.write(JSON.stringify({ id: m.id, result }) + "\n");
        if (m.method === "tsm.agent.stream") {
          reply({ type: "agent_stream_started", connected: true, running: false });
          streams.set(m.params.pane, (line) => s.write(JSON.stringify(line) + "\n"));
        } else if (m.method === "tsm.list") reply({ workspaces: [{ id: "w1", name: "one", cwd: "/tmp" }], panes: [{ id: "p1", ws: "w1", name: "pane one", cwd: "/tmp", state: "idle", agent: "ta" }] });
        else if (m.method === "tsm.agent.list") reply({ agents: [{ pane: "p1", sessionId: "s1", model: "m" }] });
        else reply({ ok: true });
      }
    });
  });
  // remote.mjs connects to `sock` as to a path (the server's unix socket): a real one in a temp dir.
  const path = join(mkdtempSync(join(tmpdir(), "tsm-link-sock-")), "s.sock");
  await new Promise((r) => srv.listen(path, r));
  return { sock: path, emit: (pane, line) => streams.get(pane)?.(line), count: () => streams.size, close: () => { for (const x of sockets) x.destroy(); srv.close(); } };
}

