// Replace a file in one step (temp file, fsync, rename): a reader sees the old or the new content,
// never half of it, and a power cut leaves the old content rather than an empty or torn file.
// Stability run 2027-01-02: remote.json was written in place; a torn file made tsm invent a new
// host id, so every phone had to pair again.
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * @param {string} path
 * @param {string | Buffer} data
 * @param {number} [mode] permissions for the new file (default: keep the current file's, else 0666 & umask)
 */
export function writeFileAtomic(path, data, mode) {
  let m = mode;
  if (m === undefined) {
    try { m = statSync(path).mode & 0o777; } catch { m = 0o666; }
  }
  const tmp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    const fd = openSync(tmp, "w", m);
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    if (mode !== undefined) chmodSync(tmp, mode); // the umask may have narrowed it
    for (let i = 0; ; i++) {
      try { renameSync(tmp, path); break; } catch (e) {
        // Windows: an antivirus scanner or another program has the file open for a moment.
        if (i >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
        pause(20 * (i + 1));
      }
    }
  } finally {
    try { unlinkSync(tmp); } catch { }
  }
}
