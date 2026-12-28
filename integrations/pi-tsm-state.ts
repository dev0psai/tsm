// installed by tsm (tsm integration install pi)
// TSM_INTEGRATION_ID=pi
// TSM_INTEGRATION_VERSION=1
// @ts-nocheck
//
// Reports pi's state to the pane it runs in: working / blocked / idle and the
// session file, over the herdr socket protocol (pane.report_agent,
// pane.report_agent_session). tsm and herdr both set HERDR_ENV=1,
// HERDR_SOCKET_PATH and HERDR_PANE_ID in their panes, so this one file works
// under both. It replaces herdr's herdr-agent-state.ts: when both are
// installed, only this one reports (it checks for the other below).
import net from "node:net";
import path from "node:path";

const socketPath = process.env.HERDR_SOCKET_PATH;
const paneId = process.env.HERDR_PANE_ID;
const source = "tsm:pi";
const enabled = () => process.env.HERDR_ENV === "1" && !!socketPath && !!paneId;

function send(request: unknown, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const s = net.createConnection(socketPath!);
    const finish = (ok: boolean) => { if (done) return; done = true; clearTimeout(t); s.destroy(); resolve(ok); };
    const t = setTimeout(() => finish(false), timeoutMs);
    t.unref?.();
    s.on("error", () => finish(false));
    s.on("connect", () => s.write(`${JSON.stringify(request)}\n`));
    s.on("data", () => finish(true));
    s.on("end", () => finish(false));
  });
}
async function sendRetry(request: unknown) { if (!(await send(request, 500))) await send(request, 1500); }

let seq = Date.now() * 1000;
let sessionPath: string | undefined, sessionId: string | undefined;
function updateSession(ctx: any) {
  try { const f = ctx?.sessionManager?.getSessionFile?.(); sessionPath = typeof f === "string" && (path.posix.isAbsolute(f) || path.win32.isAbsolute(f)) ? f : undefined; } catch { sessionPath = undefined; }
  try { const id = ctx?.sessionManager?.getSessionId?.(); sessionId = typeof id === "string" && id ? id : undefined; } catch { sessionId = undefined; }
}
const sessionRef = () => (sessionPath ? { agent_session_path: sessionPath } : sessionId ? { agent_session_id: sessionId } : undefined);
function reportSession(start?: string) {
  const ref = sessionRef(); if (!ref) return Promise.resolve();
  return sendRetry({ id: `${source}:s:${Date.now()}`, method: "pane.report_agent_session", params: { pane_id: paneId, source, agent: "pi", seq: ++seq, session_start_source: start, ...ref } });
}

// Latest state wins: one request in flight, the newest queued behind it.
let inFlight = false, queued: { state: string; message?: string; seq: number } | undefined;
function queue(state: string, message?: string) { queued = { state, message, seq: ++seq }; if (!inFlight) void drain(); }
async function drain() {
  if (inFlight) return;
  inFlight = true;
  try {
    while (queued) {
      const q = queued; queued = undefined;
      await sendRetry({ id: `${source}:${Date.now()}`, method: "pane.report_agent", params: { pane_id: paneId, source, agent: "pi", state: q.state, message: q.message, seq: q.seq, ...(sessionRef() || {}) } });
    }
  } finally { inFlight = false; if (queued) void drain(); }
}

export default function (pi) {
  if (!enabled()) return;
  let active = false, blocked = 0, blockedMsg: string | undefined, root = false;
  let last = "";
  const publish = (force = false) => {
    const st = blocked > 0 ? { state: "blocked", message: blockedMsg } : active ? { state: "working" } : { state: "idle" };
    const key = `${st.state}:${st.message ?? ""}`;
    if (!force && key === last) return;
    last = key;
    queue(st.state, st.message);
  };
  // Permission prompts from other extensions (herdr's event name, kept for them).
  pi.events.on("herdr:blocked", (d) => {
    if (!root) return;
    if (!d?.active) { blocked = Math.max(0, blocked - 1); if (!blocked) blockedMsg = undefined; }
    else { blocked++; blockedMsg = d.label; }
    publish();
  });
  pi.on("session_start", async (event, ctx) => {
    // The full-screen UI owns the pane; print/RPC runs inside a pane must not report.
    if (ctx?.mode !== "tui") return;
    root = true;
    updateSession(ctx);
    await reportSession(event?.reason);
    active = ctx?.isIdle?.() === false;
    publish(true);
  });
  pi.on("agent_start", (_e, ctx) => { if (!root) return; updateSession(ctx); void reportSession(); active = true; publish(); });
  // Settled + idle = the turn is over (agent_end fires before queued follow-ups run).
  pi.on("agent_settled", (_e, ctx) => { if (!root || ctx?.isIdle?.() !== true) return; active = false; publish(); });
}
