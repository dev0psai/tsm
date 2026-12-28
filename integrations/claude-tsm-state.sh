#!/bin/sh
# installed by tsm (tsm integration install claude)
# TSM_INTEGRATION_ID=claude
# TSM_INTEGRATION_VERSION=1
#
# Claude Code SessionStart hook: tells the pane (tsm or herdr, same socket
# protocol) which Claude session runs in it, so restarts resume it. Working /
# blocked / idle come from tsm's screen detection (tsm explain <pane>).
[ "${HERDR_ENV:-}" = "1" ] || { cat >/dev/null 2>&1; exit 0; }
[ -n "${HERDR_SOCKET_PATH:-}" ] && [ -n "${HERDR_PANE_ID:-}" ] || { cat >/dev/null 2>&1; exit 0; }
command -v python3 >/dev/null 2>&1 || { cat >/dev/null 2>&1; exit 0; }
exec python3 -c '
import json, os, socket, sys, time
try:
    h = json.load(sys.stdin)
except Exception:
    sys.exit(0)
if h.get("hook_event_name") != "SessionStart" or h.get("agent_id") or "CURSOR_VERSION" in os.environ:
    sys.exit(0)
sid = h.get("session_id")
if not isinstance(sid, str) or not sid:
    sys.exit(0)
p = {"pane_id": os.environ["HERDR_PANE_ID"], "source": "tsm:claude", "agent": "claude", "seq": time.time_ns(), "agent_session_id": sid}
if isinstance(h.get("transcript_path"), str) and h["transcript_path"]:
    p["agent_session_path"] = h["transcript_path"]
if isinstance(h.get("source"), str) and h["source"]:
    p["session_start_source"] = h["source"]
req = {"id": "tsm:claude:%d" % int(time.time() * 1000), "method": "pane.report_agent_session", "params": p}
try:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(0.5)
    s.connect(os.environ["HERDR_SOCKET_PATH"]); s.sendall((json.dumps(req) + "\n").encode())
    try: s.recv(4096)
    except Exception: pass
    s.close()
except Exception:
    pass
'
