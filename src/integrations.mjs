// tsm integration install/status/uninstall (herdr integration …): tsm-owned
// copies of the agent hooks, so panes keep reporting with herdr gone.
//   pi:     ~/.pi/agent/extensions/tsm-agent-state.ts (state + session); herdr's
//           herdr-agent-state.ts is moved aside so the pane is not reported twice.
//   claude: ~/.claude/hooks/tsm-agent-state.sh + a SessionStart entry in
//           ~/.claude/settings.json (herdr's entry is swapped for it).
// Every file that is changed gets a .bak-tsm-<time> copy first.
import { modPath } from "./platform.mjs";
import { existsSync, readFileSync, writeFileSync, copyFileSync, renameSync, mkdirSync, chmodSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

// Looked up on each call ($HOME can differ per run, e.g. tests).
const home = () => process.env.HOME || homedir();
const SRC = modPath("../integrations/", import.meta.url);
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
const backup = (f) => { if (existsSync(f)) { const b = `${f}.bak-tsm-${stamp()}`; copyFileSync(f, b); return b; } return null; };
const versionOf = (f, id) => { try { return Number((/TSM_INTEGRATION_VERSION=(\d+)/.exec(readFileSync(f, "utf8")) || [])[1]) || 0; } catch { return 0; } };

const PI_DIR = () => join(process.env.PI_CODING_AGENT_DIR || join(home(), ".pi", "agent"), "extensions");
const CLAUDE_DIR = () => process.env.CLAUDE_CONFIG_DIR || join(home(), ".claude");
const CLAUDE_CMD = (f) => `sh '${f}'`;
const CLAUDE_MATCHER = "^(startup|resume|clear|compact|fork)$";

export const INTEGRATIONS = {
  pi: {
    what: "pi: working / blocked / idle + session file for each pane",
    file: () => join(PI_DIR(), "tsm-agent-state.ts"),
    herdr: () => join(PI_DIR(), "herdr-agent-state.ts"),
    status() {
      const f = this.file();
      return { installed: existsSync(f), version: versionOf(f), latest: versionOf(join(SRC, "pi-tsm-state.ts")), herdr: existsSync(this.herdr()) };
    },
    install() {
      const out = [];
      mkdirSync(PI_DIR(), { recursive: true });
      backup(this.file());
      copyFileSync(join(SRC, "pi-tsm-state.ts"), this.file());
      out.push(`wrote ${this.file()}`);
      // Two reporters in one pane would race: herdr's goes aside (not deleted).
      if (existsSync(this.herdr())) { const to = `${this.herdr()}.off-by-tsm`; renameSync(this.herdr(), to); out.push(`moved herdr's ${this.herdr()} → ${to}`); }
      out.push("open pi panes pick it up on their next start (or /reload)");
      return out;
    },
    uninstall() {
      const out = [];
      if (existsSync(this.file())) { unlinkSync(this.file()); out.push(`removed ${this.file()}`); }
      const off = `${this.herdr()}.off-by-tsm`;
      if (existsSync(off) && !existsSync(this.herdr())) { renameSync(off, this.herdr()); out.push(`put herdr's ${this.herdr()} back`); }
      return out;
    },
  },
  claude: {
    what: "Claude Code: session id for each pane (restarts resume it); state comes from screen detection",
    file: () => join(CLAUDE_DIR(), "hooks", "tsm-agent-state.sh"),
    settings: () => join(CLAUDE_DIR(), "settings.json"),
    entries(s) {
      const found = { tsm: false, herdr: false };
      for (const g of s?.hooks?.SessionStart || []) for (const h of g.hooks || []) {
        if (/tsm-agent-state\.sh/.test(h.command || "")) found.tsm = true;
        if (/herdr-agent-state\.sh/.test(h.command || "")) found.herdr = true;
      }
      return found;
    },
    status() {
      let s = {}; try { s = JSON.parse(readFileSync(this.settings(), "utf8")); } catch { }
      const e = this.entries(s);
      return { installed: existsSync(this.file()) && e.tsm, version: versionOf(this.file()), latest: versionOf(join(SRC, "claude-tsm-state.sh")), herdr: e.herdr };
    },
    install() {
      const out = [];
      mkdirSync(dirname(this.file()), { recursive: true });
      copyFileSync(join(SRC, "claude-tsm-state.sh"), this.file());
      chmodSync(this.file(), 0o755);
      out.push(`wrote ${this.file()}`);
      let s = {};
      if (existsSync(this.settings())) {
        try { s = JSON.parse(readFileSync(this.settings(), "utf8")); } catch (e) { throw new Error(`${this.settings()} is not valid JSON (${e.message}); not touching it`); }
      }
      s.hooks ||= {}; s.hooks.SessionStart ||= [];
      // herdr's entry out, ours in (once).
      let removed = 0;
      for (const g of s.hooks.SessionStart) { const n = (g.hooks || []).length; g.hooks = (g.hooks || []).filter((h) => !/herdr-agent-state\.sh|tsm-agent-state\.sh/.test(h.command || "")); removed += n - g.hooks.length; }
      s.hooks.SessionStart = s.hooks.SessionStart.filter((g) => (g.hooks || []).length);
      s.hooks.SessionStart.push({ matcher: CLAUDE_MATCHER, hooks: [{ type: "command", command: CLAUDE_CMD(this.file()) }] });
      const b = backup(this.settings());
      mkdirSync(dirname(this.settings()), { recursive: true });
      writeFileSync(this.settings(), JSON.stringify(s, null, 2) + "\n");
      out.push(`${this.settings()}: SessionStart → tsm-agent-state.sh${removed ? " (herdr's entry replaced)" : ""}${b ? `, backup ${b}` : ""}`);
      out.push("new Claude Code sessions use it");
      return out;
    },
    uninstall() {
      const out = [];
      if (existsSync(this.settings())) {
        const s = JSON.parse(readFileSync(this.settings(), "utf8"));
        for (const g of s.hooks?.SessionStart || []) g.hooks = (g.hooks || []).filter((h) => !/tsm-agent-state\.sh/.test(h.command || ""));
        if (s.hooks?.SessionStart) s.hooks.SessionStart = s.hooks.SessionStart.filter((g) => (g.hooks || []).length);
        const b = backup(this.settings());
        writeFileSync(this.settings(), JSON.stringify(s, null, 2) + "\n");
        out.push(`${this.settings()}: tsm entry removed${b ? ` (backup ${b})` : ""}`);
      }
      if (existsSync(this.file())) { unlinkSync(this.file()); out.push(`removed ${this.file()}`); }
      return out;
    },
  },
  skill: {
    what: "agent skill: tells tim-agent / pi how to drive tsm (~/.agents/skills/tsm/SKILL.md)",
    file: () => join(process.env.TSM_SKILLS_DIR || join(home(), ".agents", "skills"), "tsm", "SKILL.md"),
    src: () => modPath("../skills/tsm/SKILL.md", import.meta.url),
    status() { const f = this.file(); return { installed: existsSync(f), version: versionOf(f), latest: versionOf(this.src()), herdr: false }; },
    install() {
      mkdirSync(dirname(this.file()), { recursive: true });
      backup(this.file());
      copyFileSync(this.src(), this.file());
      return [`wrote ${this.file()}`, "new agent sessions pick it up (skills are read at start)"];
    },
    uninstall() { const out = []; if (existsSync(this.file())) { unlinkSync(this.file()); out.push(`removed ${this.file()}`); } return out; },
  },
};

/**
 * After an update: integrations that are installed but older than the copy in this
 * release get the new copy (a new skill text, a fixed hook). Not-installed ones stay
 * off. Returns "name vA -> vB" lines. Before 0.5.44 the installed skill stayed at the
 * text of the release it was first installed from.
 */
export function refreshInstalled() {
  const done = [];
  for (const [n, i] of Object.entries(INTEGRATIONS)) {
    try {
      const s = i.status();
      if (s.installed && s.version && s.latest > s.version) { i.install(); done.push(`${n} v${s.version} -> v${s.latest}`); }
    } catch (e) { done.push(`${n}: refresh failed (${e.message})`); }
  }
  return done;
}
