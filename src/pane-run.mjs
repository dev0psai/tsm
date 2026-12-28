// Run one short command inside a pane's own shell and read back what it prints,
// without disturbing the pane. Used by `tsm file` and `tsm fwd`: the server and
// the pane may be on different machines (a remote tsm), so the server cannot
// touch the pane's files or ports itself.
//
// The command's output is wrapped between two random markers. The pane's normal
// output never contains them, so the result is unambiguous. A timeout kills it.

import { randomBytes } from "node:crypto";

/**
 * Run `command` in pane p. Resolves with the text between the markers.
 * Rejects on timeout or if the pane dies.
 */
export function runInPane(p, command, { timeoutMs = 20000 } = {}) {
  const marker = `tsmrun_${randomBytes(9).toString("hex")}`;
  const begin = `__${marker}_BEGIN__`, end = `__${marker}_END__`;
  // One line, so it works in a shell with no job control tricks: print the
  // marker, run the command (stdout+stderr), print the marker again.
  // The marker is built at runtime from two halves, so the echoed command line
  // (which shows the halves separately) never contains the whole marker.
  // `( ... )` runs in a subshell so an `exit` in the command can't close the pane's shell.
  const line = `b=${begin.slice(0, 8)}; e=${begin.slice(8)}; printf "\${b}\${e}\n"; ( ${command} ) 2>&1; b=${end.slice(0, 8)}; e=${end.slice(8)}; printf "\n\${b}\${e}\n"`;
  return new Promise((resolve, reject) => {
    let buf = "", done = false;
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); try { sub?.dispose?.(); } catch { } err ? reject(err) : resolve(val); };
    const timer = setTimeout(() => finish(new Error(`command in ${p.id} timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
    // The pty's raw output (the same stream the server already forwards). node-pty
    // emits "data" as strings; the marker search works either way.
    const onData = (d) => {
      buf += typeof d === "string" ? d : d.toString("utf8");
      if (buf.length > 8_000_000) buf = buf.slice(-4_000_000);
      const a = buf.indexOf(begin), b = buf.indexOf(end);
      if (a >= 0 && b > a) {
        // Drop the echoed command line: the payload is the text after the begin
        // marker's line, up to the end marker.
        let body = buf.slice(a + begin.length, b);
        body = body.replace(/^[^\n]*\n/, "").replace(/\n$/, "");
        finish(null, body);
      }
    };
    if (!p.pty) return finish(new Error(`${p.id} has no program running`));
    const sub = p.pty.onData(onData);
    // Straight to the pty, not writeInput: that one delays the Enter by 150ms, which
    // would let the shell see the command before its newline.
    try { p.pty.write(line + "\r"); } catch (e) { finish(e); }
  });
}
