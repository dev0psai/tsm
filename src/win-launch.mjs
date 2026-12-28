// Windows server launcher. `tsm` starts the server through WMI
// (Win32_Process.Create) so it is not a child of the caller: Windows OpenSSH
// kills every process of a session when it ends (a job object), detached or
// not, so a server started from `ssh win-pc tsm …` or `tsm --machine win-pc`
// would die with the connection. WMI does not pass the caller's environment,
// so the caller writes it to a file and this launcher loads it before the
// server's modules read TSM_DIR / TSM_SOCKET / … at import time. There is no
// console either: stdout / stderr go to the server log, as on Unix.
import { openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

const file = process.argv[2];
if (file) {
  try {
    const env = JSON.parse(readFileSync(file, "utf8"));
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
  } catch (e) { process.stderr.write(`tsm win-launch: cannot read ${file}: ${e.message}\n`); }
  try { unlinkSync(file); } catch { }
}
if (process.env.TSM_DIR || process.env.USERPROFILE) {
  try {
    const fd = openSync(join(process.env.TSM_DIR || join(process.env.USERPROFILE, ".tsm"), "server.log"), "a");
    const w = (chunk, enc, cb) => {
      try { writeSync(fd, typeof chunk === "string" ? chunk : Buffer.from(chunk)); } catch { }
      if (typeof enc === "function") enc(); else if (typeof cb === "function") cb();
      return true;
    };
    process.stdout.write = w; process.stderr.write = w;
  } catch { }
}
const { start } = await import("./server.mjs");
start();
