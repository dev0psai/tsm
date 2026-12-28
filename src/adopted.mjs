// A pane terminal taken over from a previous tsm server (tsm restart / live
// handoff, like herdr update --handoff). The old server passes the pty master
// fd to the new one; this wraps it with the bits of node-pty's IPty that tsm
// uses: pid, write, resize, kill, onData, onExit.
//
// The adopted fd is blocking. A plain writeSync on it froze the whole server
// on 2026-12-25: an agent stopped reading its input, the pty buffer filled,
// and the write waited forever on the event loop (11:41 CET, pid 4618). So
// writes go through a non-blocking fd with a bounded queue and EAGAIN backoff.
import tty from "node:tty";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const native = require("node-pty/lib/index.js").native;

/** A pane that never reads can't grow this without bound (bytes of queued input). */
const MAX_QUEUE = 1 << 20;

export class AdoptedPty {
  constructor(fd, pid, cols, rows) {
    this.fd = fd; this.pid = pid; this.cols = cols; this.rows = rows;
    this._data = []; this._exit = []; this._done = false;
    this._queue = []; this._queued = 0; this._writing = false; this._dropped = 0;
    // The fd is non-blocking (server.mjs setNonBlocking, before this): a write
    // to a full pane returns EAGAIN and waits in the queue instead of stopping tsm.
    this._wfd = fd;
    this._rs = new tty.ReadStream(fd);
    this._rs.setEncoding("utf8");
    this._rs.on("data", (d) => { for (const f of this._data) f(d); });
    // EIO when the last process in the terminal is gone.
    this._rs.on("error", () => this._finish());
    this._rs.on("close", () => this._finish());
    // Not our child: poll for its exit (kill 0 fails once it is gone).
    this._poll = setInterval(() => { try { process.kill(pid, 0); } catch { this._finish(); } }, 1000);
    this._poll.unref();
  }
  _finish() {
    if (this._done) return;
    this._done = true;
    clearInterval(this._poll);
    // Exit code is unknown for a process we did not fork; 0 keeps tsm's
    // "agent quit -> shell" behaviour, a killed one shows as such in the log.
    setTimeout(() => { for (const f of this._exit) f({ exitCode: 0, signal: undefined }); try { this._rs.destroy(); } catch { } }, 50);
  }
  onData(f) { this._data.push(f); return { dispose: () => { this._data = this._data.filter((x) => x !== f); } }; }
  onExit(f) { this._exit.push(f); return { dispose: () => { this._exit = this._exit.filter((x) => x !== f); } }; }
  write(s) {
    if (this._done || typeof s !== "string" || !s) return;
    const b = Buffer.from(s);
    if (this._queued + b.length > MAX_QUEUE) { this._dropped += b.length; return; } // the pane isn't reading
    this._queue.push(b); this._queued += b.length;
    this._drain();
  }
  _drain() {
    if (this._writing || this._done) return;
    this._writing = true;
    try {
      while (this._queue.length) {
        const b = this._queue[0];
        let n = 0;
        try { n = fs.writeSync(this._wfd, b); } catch (e) {
          if (e.code === "EAGAIN" || e.code === "EWOULDBLOCK") { setTimeout(() => { this._writing = false; this._drain(); }, 20).unref?.(); return; }
          this._queue = []; this._queued = 0; this._writing = false; return; // EIO: the pty is gone
        }
        this._queued -= n;
        if (n < b.length) this._queue[0] = b.subarray(n); else this._queue.shift();
      }
    } finally { if (!this._queue.length) this._writing = false; }
  }
  resize(cols, rows) { if (this._done) return; try { native.resize(this.fd, cols, rows); this.cols = cols; this.rows = rows; } catch { } }
  kill(sig = "SIGHUP") { try { process.kill(this.pid, sig); } catch { } } // same as node-pty
}
