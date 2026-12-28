// Screen-based agent state detection, using herdr's own detection manifests
// (~/.local/state/herdr/agent-detection/remote/<agent>.toml, kept current by
// herdr). For agents that do not report their state over the socket (Claude
// Code, Codex, Gemini, …): the same rules herdr applies, ported from
// herdr src/detect/manifest.rs (regions, gates, priority).
//
// Agents that report through pane.report_agent (tim-agent, pi) are never
// screen-scraped: a hook report always wins.
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";

export const MANIFEST_DIRS = [
  process.env.TSM_DETECT_DIR,
  join(homedir(), ".config", "tsm", "detect"),                         // local overrides
  join(homedir(), ".local", "state", "herdr", "agent-detection", "remote"), // herdr's live copies
].filter(Boolean);

// ---------- minimal TOML for the manifest subset ----------
// Supports: key = "str" | 'lit' | '''multi''' | int | bool | [array of those or
// inline tables], [[rules]] headers, inline tables { k = v, ... }, comments.
export function parseToml(src) {
  let i = 0;
  const root = {}; let cur = root;
  const err = (m) => { throw new Error(`toml: ${m} at ${src.slice(i, i + 30).replace(/\n/g, "\\n")}`); };
  const ws = () => { for (;;) { while (i < src.length && /[ \t\r\n]/.test(src[i])) i++; if (src[i] === "#") { while (i < src.length && src[i] !== "\n") i++; continue; } break; } };
  const wsLine = () => { while (i < src.length && /[ \t]/.test(src[i])) i++; };
  const key = () => { const m = /^[A-Za-z0-9_\-]+/.exec(src.slice(i)); if (!m) err("key"); i += m[0].length; return m[0]; };
  const value = () => {
    ws();
    if (src.startsWith("'''", i)) { i += 3; if (src[i] === "\n") i++; else if (src.startsWith("\r\n", i)) i += 2; const e = src.indexOf("'''", i); if (e < 0) err("unterminated '''"); const v = src.slice(i, e); i = e + 3; return v; }
    if (src.startsWith('"""', i)) { i += 3; if (src[i] === "\n") i++; const e = src.indexOf('"""', i); const v = unesc(src.slice(i, e)); i = e + 3; return v; }
    if (src[i] === "'") { const e = src.indexOf("'", i + 1); const v = src.slice(i + 1, e); i = e + 1; return v; }
    if (src[i] === '"') {
      let s = "", j = i + 1;
      for (; j < src.length && src[j] !== '"'; j++) { if (src[j] === "\\") { s += src[j] + src[j + 1]; j++; } else s += src[j]; }
      i = j + 1; return unesc(s);
    }
    if (src[i] === "[") {
      i++; const arr = [];
      for (;;) { ws(); if (src[i] === "]") { i++; return arr; } arr.push(value()); ws(); if (src[i] === ",") { i++; continue; } ws(); if (src[i] === "]") { i++; return arr; } err("array"); }
    }
    if (src[i] === "{") {
      i++; const o = {};
      for (;;) { ws(); if (src[i] === "}") { i++; return o; } const k = key(); ws(); if (src[i] !== "=") err("="); i++; o[k] = value(); ws(); if (src[i] === ",") { i++; continue; } ws(); if (src[i] === "}") { i++; return o; } err("inline table"); }
    }
    const m = /^(true|false|[-+]?\d[\d_]*(?:\.\d+)?|\d{4}-\d\d-\d\dT[^\s,\]}]*)/.exec(src.slice(i));
    if (!m) err("value");
    i += m[0].length;
    return m[0] === "true" ? true : m[0] === "false" ? false : /^[-+]?\d[\d_]*$/.test(m[0]) ? Number(m[0].replace(/_/g, "")) : m[0];
  };
  for (;;) {
    ws();
    if (i >= src.length) break;
    if (src.startsWith("[[", i)) {
      const e = src.indexOf("]]", i); const name = src.slice(i + 2, e).trim(); i = e + 2;
      (root[name] ||= []).push(cur = {});
      continue;
    }
    if (src[i] === "[") { const e = src.indexOf("]", i); const name = src.slice(i + 1, e).trim(); i = e + 1; cur = root[name] ||= {}; continue; }
    const k = key(); wsLine(); if (src[i] !== "=") err("="); i++;
    cur[k] = value();
  }
  return root;
}
function unesc(s) {
  return s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, c) => c[0] === "u" || c[0] === "U" ? String.fromCodePoint(parseInt(c.slice(1), 16)) : ({ n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" })[c] ?? c);
}

// ---------- Rust regex -> JS RegExp ----------
// Handles the subset the manifests use: leading inline flags (?imsx),
// \x{HEX}, \p{...}, verbose mode (x: strip unescaped whitespace and # comments
// outside classes).
export function rustRegex(pattern) {
  let p = pattern, flags = "u";
  const lead = /^\(\?([imsx]+)\)/.exec(p);
  if (lead) { p = p.slice(lead[0].length); for (const f of lead[1]) if (f !== "x" && !flags.includes(f)) flags += f; }
  if (lead?.[1].includes("x")) p = stripVerbose(p);
  p = p.replace(/\\x\{([0-9A-Fa-f]+)\}/g, (_, h) => `\\u{${h}}`);
  // \A / \z are absolute text start/end even in multiline mode.
  p = p.replace(/(^|[^\\])((?:\\\\)*)\\A/g, "$1$2(?<![\\s\\S])").replace(/(^|[^\\])((?:\\\\)*)\\z/g, "$1$2(?![\\s\\S])");
  return new RegExp(p, flags);
}
function stripVerbose(p) {
  let out = "", inClass = false;
  for (let k = 0; k < p.length; k++) {
    const c = p[k];
    if (c === "\\") { out += c + (p[k + 1] ?? ""); k++; continue; }
    if (inClass) { if (c === "]") inClass = false; out += c; continue; }
    if (c === "[") { inClass = true; out += c; continue; }
    if (/\s/.test(c)) continue;
    if (c === "#") { while (k < p.length && p[k] !== "\n") k++; continue; }
    out += c;
  }
  return out;
}

// ---------- gates ----------
function compileGate(g) {
  const list = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
  return {
    contains: list(g.contains).map((s) => String(s).toLowerCase()),
    regex: list(g.regex).map(rustRegex),
    line_regex: list(g.line_regex).map(rustRegex),
    all: list(g.all).map(compileGate),
    any: list(g.any).map(compileGate),
    not: list(g.not).map(compileGate),
  };
}
function gateMatches(g, text, lower) {
  if (!g.contains.every((n) => lower.includes(n))) return false;
  if (!g.regex.every((r) => { r.lastIndex = 0; return r.test(text); })) return false;
  if (g.line_regex.length) {
    const lines = text.split("\n");
    if (!g.line_regex.every((r) => lines.some((l) => { r.lastIndex = 0; return r.test(l); }))) return false;
  }
  if (!g.all.every((x) => gateMatches(x, text, lower))) return false;
  if (g.any.length && !g.any.some((x) => gateMatches(x, text, lower))) return false;
  if (g.not.some((x) => gateMatches(x, text, lower))) return false;
  return true;
}

// ---------- regions (herdr manifest.rs) ----------
const isRule = (line) => {
  const t = line.trim();
  if (!t) return false;
  const m = /^─+/.exec(t);
  if (!m) return false;
  const rest = t.slice(m[0].length).trimStart();
  return !rest || [...m[0]].length >= 3;
};
const codexPrompt = (l) => l === "›" || l.startsWith("› ");
const codexBlock = (l) => /^[•■✗✓]/.test(l);
function promptTop(lines) { let n = 0; for (let k = lines.length - 1; k >= 0; k--) if (isRule(lines[k]) && ++n === 2) return k; return -1; }
function curCodexPrompt(lines) {
  let k = -1; for (let j = lines.length - 1; j >= 0; j--) if (codexPrompt(lines[j])) { k = j; break; }
  if (k < 0) return -1;
  return lines.slice(k + 1).some(codexBlock) ? -1 : k;
}
export function region(input, spec) {
  const s = spec.trim();
  if (s === "osc_title") return input.title || "";
  if (s === "osc_progress") return input.progress || "";
  const text = input.screen;
  const lines = text.split("\n");
  const from = (k) => lines.slice(Math.max(0, k)).join("\n");
  const upto = (k) => lines.slice(0, Math.max(0, k)).join("\n");
  const nonEmpty = lines.map((l, k) => [l, k]).filter(([l]) => l.trim());
  let m;
  switch (s) {
    case "whole_recent": return text;
    case "after_last_prompt_marker": { let k = -1; for (let j = lines.length - 1; j >= 0; j--) if (codexPrompt(lines[j])) { k = j; break; } return k < 0 ? text : from(k + 1); }
    case "before_current_prompt_marker": { const k = curCodexPrompt(lines); return k < 0 ? text : upto(k); }
    case "whole_recent_without_current_prompt_marker": return curCodexPrompt(lines) >= 0 ? "" : text;
    case "current_prompt_block_marker": { const k = curCodexPrompt(lines); if (k < 0) return ""; for (let j = k - 1; j >= 0; j--) if (codexBlock(lines[j])) return lines[j]; return ""; }
    case "after_current_prompt_block_marker": { const k = curCodexPrompt(lines); if (k < 0) return ""; for (let j = k - 1; j >= 0; j--) if (codexBlock(lines[j])) return from(j); return ""; }
    case "prompt_box_body": { const t = promptTop(lines); if (t < 0) return ""; let e = lines.length; for (let j = t + 1; j < lines.length; j++) if (isRule(lines[j])) { e = j; break; } return lines.slice(t + 1, e).join("\n"); }
    case "above_prompt_box": { const t = promptTop(lines); return t < 0 ? text : upto(t); }
    case "last_non_empty_above_prompt_box": { const t = promptTop(lines); const a = (t < 0 ? lines : lines.slice(0, t)).filter((l) => l.trim()); return a[a.length - 1] || ""; }
    case "after_last_horizontal_rule": { let k = -1; for (let j = 0; j < lines.length; j++) if (isRule(lines[j])) k = j; return k < 0 ? text : from(k + 1); }
  }
  if ((m = /^bottom_lines\((\d+)\)$/.exec(s))) return lines.slice(-Number(m[1])).join("\n");
  if ((m = /^bottom_non_empty_lines\((\d+)\)$/.exec(s))) { const pick = nonEmpty.slice(-Number(m[1])); return pick.length ? from(pick[0][1]) : ""; }
  if ((m = /^top_non_empty_lines\(([1-9]\d*)\)$/.exec(s))) { const pick = nonEmpty.slice(0, Number(m[1])); return pick.length ? lines.slice(0, pick[pick.length - 1][1] + 1).join("\n") + "\n" : ""; }
  return "";
}

// ---------- manifests ----------
const cache = new Map(); // agent -> { mtime, manifest, rules, file }
const aliasOf = new Map();
function manifestFile(agent) {
  for (const d of MANIFEST_DIRS) { const f = join(d, `${agent}.toml`); if (existsSync(f)) return f; }
  return null;
}
export function loadManifest(agent) {
  const f = manifestFile(agent);
  if (!f) return null;
  const mt = statSync(f).mtimeMs;
  const c = cache.get(agent);
  if (c && c.file === f && c.mtime === mt) return c;
  try {
    const m = parseToml(readFileSync(f, "utf8"));
    const rules = (m.rules || []).map((r) => ({ id: r.id, state: r.state || "unknown", priority: Number(r.priority) || 0, region: r.region || "whole_recent", skip: !!r.skip_state_update, gate: compileGate(r) }));
    const v = { file: f, mtime: mt, version: m.version, aliases: m.aliases || [], rules };
    cache.set(agent, v);
    return v;
  } catch (e) {
    cache.set(agent, { file: f, mtime: mt, error: e.message, rules: [] });
    return cache.get(agent);
  }
}

/** Agent names the manifests know, with aliases, e.g. "claude-code" -> "claude". */
export function knownAgents() {
  if (aliasOf.size) return aliasOf;
  for (const d of MANIFEST_DIRS) {
    let files = [];
    try { files = readdirSync(d).filter((f) => f.endsWith(".toml")); } catch { continue; }
    for (const f of files) {
      const id = basename(f, ".toml");
      if (!aliasOf.has(id)) aliasOf.set(id, id);
      const m = loadManifest(id);
      for (const a of m?.aliases || []) if (!aliasOf.has(a)) aliasOf.set(a, id);
    }
  }
  return aliasOf;
}

/** Which manifest agent a command line runs: argv0 basename, or a script after node/bun/python. */
export function agentFromArgv(argv) {
  const known = knownAgents();
  const names = (argv || []).slice(0, 4).map((a) => basename(String(a)).toLowerCase().replace(/\.(js|mjs|cjs|py|exe|cmd|bat|ps1)$/, ""));
  for (const n of names) if (known.has(n)) return known.get(n);
  return null;
}

/**
 * Evaluate the agent's manifest on the visible screen + OSC title.
 * Returns { state, rule, skip } or null when there is no manifest / no rule matched.
 */
export function detect(agent, input) {
  const m = loadManifest(agent);
  if (!m || !m.rules.length) return null;
  let best = null;
  for (const r of m.rules) {
    const t = region(input, r.region);
    if (!gateMatches(r.gate, t, t.toLowerCase())) continue;
    if (!best || r.priority > best.priority) best = r;
  }
  if (!best) return { state: "idle", rule: null, skip: false }; // herdr: known agent, nothing matched = idle
  return { state: best.state, rule: best.id, skip: best.skip };
}

/** Same, with every rule's outcome (for `tsm explain`). */
export function explain(agent, input) {
  const m = loadManifest(agent);
  if (!m) return { agent, manifest: null };
  const rules = m.rules.map((r) => { const t = region(input, r.region); return { id: r.id, state: r.state, priority: r.priority, region: r.region, matched: gateMatches(r.gate, t, t.toLowerCase()), bytes: t.length }; });
  return { agent, manifest: m.file, version: m.version, error: m.error, result: detect(agent, input), rules };
}
