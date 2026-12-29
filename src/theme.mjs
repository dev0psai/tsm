// tsm colours from ta's theme, live.
//
// ta (called tim-agent before 0.8.75) picks its theme from TA_THEME / TIM_AGENT_THEME or
// "theme" in its settings.json (~/.config/ta, or ~/.config/tim-agent for older ta): "ta"
// (its own palette, the default; "tim" before 0.8.78), "pi" (whatever pi's settings.json says), "dark", "light",
// or a custom ~/.pi/agent/themes/<name>.json. We load the installed ta's own theme.js and
// pi-tui colour code, so the colours (okhsl etc.) match exactly. Writing goes through ta's
// saveUserSettings, the same call its /settings command makes.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, watch } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { HOME } from "./common.mjs";

const AGENT_DIR = join(HOME, ".pi", "agent");

function findTimAgent() {
  if (process.env.TSM_TA || process.env.TSM_TIM_AGENT) return process.env.TSM_TA || process.env.TSM_TIM_AGENT;
  for (const d of (process.env.PATH || process.env.Path || "").split(delimiter).concat(["/opt/homebrew/bin", "/usr/local/bin"])) {
    // Windows: npm's ta.cmd shim sits next to the package folder: node_modules\ta (the npm
    // package is "ta" from ta 0.8.81), or node_modules\tim-agent (older ta).
    if (process.platform === "win32") {
      for (const pkg of ["ta", "tim-agent"]) { const js = join(d, "node_modules", pkg, "dist", "cli.js"); if (existsSync(js)) return js; }
      continue;
    }
    // ta, else tim-agent (ta before the rename). Homebrew's ta is a launcher script, not a link
    // to cli.js: read the cli.js path out of it.
    for (const n of ["ta", "tim-agent"]) {
      const p = join(d, n);
      if (!existsSync(p)) continue;
      const js = cliOf(p);
      if (js) return js;
    }
  }
  return null;
}
/** The cli.js a ta command runs: the file itself (npm link), or the path in a launcher script (Homebrew). */
function cliOf(p) {
  try {
    const real = realpathSync(p);
    if (real.endsWith(".js")) return real;
    if (statSync(real).size < 4096) {
      const m = /"([^"]+\/dist\/cli\.js)"/.exec(readFileSync(real, "utf8"));
      if (m && existsSync(m[1])) return m[1];
    }
  } catch { }
  return null;
}

let ta; // undefined = not tried, null = unavailable
async function loadTa() {
  if (ta !== undefined) return ta;
  ta = null;
  try {
    const bin = findTimAgent();
    if (!bin) return ta;
    const dist = dirname(realpathSync(bin));
    const imp = (p) => import(pathToFileURL(p).href);
    const theme = await imp(join(dist, "theme.js"));
    const us = await imp(join(dist, "user-settings.js"));
    // pi-tui sits next to ta (hoisted) or under it.
    let tuiIndex = join(dist, "..", "node_modules", "@earendil-works", "pi-tui", "dist", "index.js");
    if (!existsSync(tuiIndex)) tuiIndex = join(dist, "..", "..", "@earendil-works", "pi-tui", "dist", "index.js");
    const tui = await imp(tuiIndex);
    ta = { loadThemeJson: theme.loadThemeJson, parseColor: tui.parseColor, colorToRgb: tui.colorToRgb, loadUserSettings: us.loadUserSettings, saveUserSettings: us.saveUserSettings, settingsPath: us.settingsPath };
  } catch {
    ta = null;
  }
  return ta;
}

function resolveVal(v, vars, seen = new Set()) {
  if (v == null || v === "") return v ?? "";
  if (/^#|^ok(lch|hsl)\(|^\d+$/i.test(v)) return v;
  if (seen.has(v) || !(v in vars)) return v;
  seen.add(v);
  return resolveVal(vars[v], vars, seen);
}

function toHex(m, v) {
  if (v === "" || v == null) return "";
  const c = m.parseColor(/^\d+$/.test(v) ? Number(v) : v);
  const { r, g, b } = m.colorToRgb(c);
  return "#" + [r, g, b].map((x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, "0")).join("");
}

// ta token -> tsm colour role. First token that resolves wins.
const MAP = {
  accent: ["accent"],
  text: ["text"],
  dim: ["dim", "muted"],
  border: ["borderMuted", "border"],
  working: ["warning"],
  blocked: ["error"],
  done: ["success"],
  idle: ["dim", "muted"],
  exited: ["error"],
  selBg: ["selectedBg"],
};

/**
 * Current ta theme as tsm colours: { name, colors } or null when
 * ta is not installed. barBg is "" (terminal background), like
 * ta and herdr, so light themes look right.
 */
export async function taTheme(env = process.env) {
  const m = await loadTa();
  if (!m) return null;
  try {
    const { name, json } = m.loadThemeJson(AGENT_DIR, env);
    const vars = json.vars || {}, colors = json.colors || {};
    const out = { barBg: "" };
    for (const [role, tokens] of Object.entries(MAP)) {
      for (const t of tokens) {
        if (!(t in colors)) continue;
        const v = resolveVal(colors[t], vars);
        try { out[role] = toHex(m, v); break; } catch { /* unparseable: try next token */ }
      }
    }
    // A theme without a selection background (tim's tool boxes are empty) still needs one.
    if (!out.selBg) delete out.selBg;
    return { name, colors: out };
  } catch {
    return null;
  }
}

/** Theme names ta accepts: built-ins plus ~/.pi/agent/themes/*.json. */
export function themeNames() {
  // "ta" is ta's own palette (called "tim" before ta 0.8.78; both are accepted). "pi" follows pi's
  // theme: ta 0.8.78 dropped it from its own picker but still accepts it.
  const names = ["ta", "pi", "dark", "light"];
  try {
    for (const f of readdirSync(join(AGENT_DIR, "themes"))) if (f.endsWith(".json")) names.push(f.slice(0, -5));
  } catch { }
  return [...new Set(names)];
}

/** The theme ta will use (its setting; TA_THEME / TIM_AGENT_THEME wins). */
export async function currentSetting(env = process.env) {
  const m = await loadTa();
  const forced = env.TA_THEME || env.TIM_AGENT_THEME;
  if (forced) return { name: forced, forcedByEnv: true };
  const name = m?.loadUserSettings(env).theme || "ta";
  return { name: name === "tim" ? "ta" : name, forcedByEnv: false };
}

/** Save the theme in ta's settings (what its /settings → theme does). */
export async function setTaTheme(name, env = process.env) {
  const m = await loadTa();
  if (!m) throw new Error("ta is not installed, cannot set its theme");
  if (name === "tim") name = "ta";
  if (!themeNames().includes(name)) throw new Error(`unknown theme ${name} (have: ${themeNames().join(", ")})`);
  m.saveUserSettings({ theme: name === "ta" ? undefined : name }, env); // ta's own palette is the default: no key
  return m.settingsPath(env);
}

/**
 * Call `onChange` when anything that decides ta's theme changes:
 * its settings.json, pi's settings.json (for "pi"), custom theme files.
 * fs.watch on the directories plus a slow stat poll as a safety net.
 */
export async function watchTheme(onChange, env = process.env) {
  const m = await loadTa();
  const files = [m ? m.settingsPath(env) : join(HOME, ".config", existsSync(join(HOME, ".config", "ta")) ? "ta" : "tim-agent", "settings.json"), join(AGENT_DIR, "settings.json")];
  const dirs = [...new Set([...files.map(dirname), join(AGENT_DIR, "themes")])].filter((d) => existsSync(d));
  let t = null;
  const fire = () => { clearTimeout(t); t = setTimeout(onChange, 120); };
  const watchers = [];
  for (const d of dirs) {
    try { watchers.push(watch(d, { persistent: false }, (_e, f) => { if (!f || f.endsWith(".json")) fire(); })); } catch { }
  }
  const stamp = () => files.map((f) => { try { const s = statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return "-"; } }).join("|");
  let last = stamp();
  const poll = setInterval(() => { const s = stamp(); if (s !== last) { last = s; fire(); } }, 3000);
  poll.unref();
  return () => { clearInterval(poll); for (const w of watchers) try { w.close(); } catch { } };
}
