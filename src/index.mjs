// Session index over ~/.pi/agent/sessions/<cwd-slug>/<ts>_<uuid>.jsonl
// (pi and tim-agent share the format). Incremental: a file is re-read only
// when its size or mtime changed. Per file we read a head and a tail window,
// never the whole file, except a one-time name scan when the name is not in
// either window (session_info can sit anywhere).
import { openSync, readSync, closeSync, statSync, readdirSync, readFileSync, writeFileSync, renameSync, createReadStream } from "node:fs";
import { join, basename } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { INDEX_FILE, SESSIONS_DIR } from "./common.mjs";

const HEAD = 96 * 1024;
const TAIL = 192 * 1024;
const VERSION = 2;

function readWindow(fd, pos, len) {
  const b = Buffer.allocUnsafe(len);
  const n = readSync(fd, b, 0, len, pos);
  return b.subarray(0, n).toString("utf8");
}

function lines(text, dropFirst, dropLast) {
  const ls = text.split("\n");
  if (dropFirst) ls.shift();
  if (dropLast) ls.pop();
  const out = [];
  for (const l of ls) {
    if (!l || l[0] !== "{") continue;
    try { out.push(JSON.parse(l)); } catch { /* partial line */ }
  }
  return out;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((c) => c && c.type === "text").map((c) => c.text).join(" ");
  return "";
}

const isPrompt = (t) => t && !/^\s*</.test(t);

async function scanName(path) {
  // Last session_info in the file, streaming with a byte search.
  return new Promise((resolve) => {
    let name, carry = "";
    const s = createReadStream(path, { highWaterMark: 1 << 20 });
    s.on("data", (chunk) => {
      const str = carry + chunk.toString("latin1");
      let i = 0;
      while ((i = str.indexOf('"type":"session_info"', i)) >= 0) {
        const start = str.lastIndexOf("\n", i) + 1;
        const end = str.indexOf("\n", i);
        if (end < 0) break;
        try { name = JSON.parse(Buffer.from(str.slice(start, end), "latin1").toString("utf8")).name ?? name; } catch { }
        i = end;
      }
      carry = str.slice(Math.max(str.lastIndexOf("\n") + 1, str.length - 4096));
    });
    s.on("end", () => resolve(name));
    s.on("error", () => resolve(name));
  });
}

export async function readSession(path, st, prev = loadCache().get(path)) {
  const fd = openSync(path, "r");
  try {
    const size = st.size;
    const head = lines(readWindow(fd, 0, Math.min(HEAD, size)), false, size > HEAD);
    const tailStart = Math.max(0, size - TAIL);
    const tail = tailStart > 0 ? lines(readWindow(fd, tailStart, size - tailStart), true, false) : head;
    const e = { path, size, mtime: st.mtimeMs, id: "", cwd: "", created: 0, name: "", first: "", last: "", model: "", tokens: 0, parent: "" };
    const hdr = head.find((x) => x.type === "session");
    if (hdr) {
      e.id = hdr.id; e.cwd = hdr.cwd || ""; e.created = Date.parse(hdr.timestamp) || 0;
      e.parent = hdr.parentSession ? basename(String(hdr.parentSession)).replace(/\.jsonl$/, "").split("_").pop() : "";
    } else {
      e.id = basename(path, ".jsonl").split("_").pop();
    }
    let named = false;
    for (const x of head) {
      if (x.type === "message" && x.message?.role === "user" && !e.first) {
        const t = textOf(x.message.content).trim();
        if (isPrompt(t)) e.first = t.slice(0, 300);
      }
      if (x.type === "session_info" && typeof x.name === "string") { e.name = x.name; named = true; }
      if (x.type === "model_change" && x.modelId) e.model = x.modelId;
    }
    for (const x of tail) {
      if (x.type === "session_info" && typeof x.name === "string") { e.name = x.name; named = true; }
      if (x.type === "model_change" && x.modelId) e.model = x.modelId;
      const m = x.type === "message" ? x.message : null;
      if (!m) continue;
      if (m.role === "assistant") {
        if (m.model) e.model = m.model;
        const u = m.usage;
        if (u) e.tokens = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) + (u.output || 0);
      }
      if (m.role === "user") {
        const t = textOf(m.content).trim();
        if (isPrompt(t)) e.last = t.slice(0, 300);
      }
    }
    // Files are append-only: a name set earlier stays valid unless a newer
    // session_info lands in the tail window (handled above). Scan once only.
    if (!named && size > HEAD + TAIL) e.name = prev && prev.size <= size ? prev.name : (await scanName(path)) || "";
    if (!e.first && prev?.first) e.first = prev.first;
    return e;
  } finally {
    closeSync(fd);
  }
}

let cache = null;

function loadCache() {
  if (cache) return cache;
  try {
    const j = JSON.parse(readFileSync(INDEX_FILE, "utf8"));
    if (j.version === VERSION) cache = new Map(j.entries.map((e) => [e.path, e]));
  } catch { }
  return (cache ??= new Map());
}

function saveCache() {
  const tmp = INDEX_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify({ version: VERSION, entries: [...cache.values()] }));
  renameSync(tmp, INDEX_FILE);
}

let inflight = null;

/** Refresh the index (only changed files are read). Returns entries newest first. */
/**
 * Files whose size / mtime differ from the index (a cheap stat pass), and
 * whether any were deleted.
 */
function staleFiles(dir, c) {
  const stale = [], seen = new Set();
  let dirs = [];
  try { dirs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { }
  for (const d of dirs) {
    let files = [];
    try { files = readdirSync(join(dir, d.name)); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const p = join(dir, d.name, f);
      seen.add(p);
      try { const st = statSync(p); const old = c.get(p); if (!old || old.size !== st.size || old.mtime !== st.mtimeMs) stale.push(p); } catch { }
    }
  }
  return { stale, gone: [...c.keys()].some((p) => !seen.has(p)) };
}

// Above this many changed files (first start, a new machine, a lost
// index.json) the reading runs in a short-lived child process: reading
// thousands of session files grows V8's heap to ~300 MB, and a long-running
// server never gives that back. The child writes index.json and exits; the
// server just loads the result (~90 MB instead of ~320 MB, measured).
const CHILD_ABOVE = Number(process.env.TSM_INDEX_CHILD_ABOVE ?? 30);
const IS_CHILD = process.env.TSM_INDEX_CHILD === "1";

function refreshInChild(dir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--refresh", dir], {
      stdio: "ignore", windowsHide: true,
      env: { ...process.env, TSM_INDEX_CHILD: "1" },
    });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

export function refresh(dir = SESSIONS_DIR) {
  if (inflight) return inflight;
  inflight = (async () => {
    if (!IS_CHILD && CHILD_ABOVE >= 0) {
      const { stale } = staleFiles(dir, loadCache());
      if (stale.length > CHILD_ABOVE && (await refreshInChild(dir))) {
        cache = null; // re-read what the child wrote
        loadCache();
      }
    }
    const c = loadCache();
    const seen = new Set();
    let changed = 0;
    let dirs = [];
    try { dirs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { }
    for (const d of dirs) {
      let files = [];
      try { files = readdirSync(join(dir, d.name)); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const p = join(dir, d.name, f);
        seen.add(p);
        let st;
        try { st = statSync(p); } catch { continue; }
        const old = c.get(p);
        if (old && old.size === st.size && old.mtime === st.mtimeMs) continue;
        try { c.set(p, await readSession(p, st, old)); changed++; } catch { }
      }
    }
    for (const p of [...c.keys()]) if (!seen.has(p)) { c.delete(p); changed++; }
    if (changed) saveCache();
    return list();
  })().finally(() => { inflight = null; });
  return inflight;
}

/** Re-read one session file now (for a live pane) and store it in the index. */
export async function touch(path) {
  const st = statSync(path);
  const c = loadCache();
  const old = c.get(path);
  if (old && old.size === st.size && old.mtime === st.mtimeMs) return old;
  const e = await readSession(path, st, old);
  c.set(path, e);
  return e;
}

export function list() {
  return [...loadCache().values()].sort((a, b) => b.mtime - a.mtime);
}

/** All query words must match (case-insensitive) somewhere in the entry. */
export function search(entries, q) {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return entries;
  return entries.filter((e) => {
    const hay = `${e.name} ${e.first} ${e.last} ${e.cwd} ${e.id} ${e.model}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export function byId(prefix) {
  const p = String(prefix).toLowerCase();
  const hits = list().filter((e) => e.id.toLowerCase().startsWith(p) || basename(e.path).toLowerCase().includes(p));
  return hits.length === 1 ? hits[0] : hits.length ? hits : null;
}

// Child mode: `node index.mjs --refresh <dir>` reads every changed file, writes index.json, exits.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "--refresh") {
  refresh(process.argv[3] || SESSIONS_DIR).then(() => process.exit(0), () => process.exit(1));
}
