import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const H = mkdtempSync(join(tmpdir(), "tsm-integ-"));
process.env.HOME = H; process.env.TSM_SKILLS_DIR = join(H, "skills"); process.env.PI_CODING_AGENT_DIR = join(H, "pi"); process.env.CLAUDE_CONFIG_DIR = join(H, "claude");
const { refreshInstalled } = await import(new URL("../src/integrations.mjs", import.meta.url).href);
let ok = true;
const r0 = refreshInstalled(); if (r0.length) { ok = false; console.log("FAIL nothing installed must stay off:", r0); }
mkdirSync(join(H, "skills", "tsm"), { recursive: true });
writeFileSync(join(H, "skills", "tsm", "SKILL.md"), "old\n<!-- TSM_INTEGRATION_VERSION=1 -->\n");
const r1 = refreshInstalled();
const txt = readFileSync(join(H, "skills", "tsm", "SKILL.md"), "utf8");
if (!r1.some((l) => /^skill v1 -> v\d+/.test(l)) || !txt.includes("tsm msg")) { ok = false; console.log("FAIL outdated skill not refreshed:", r1); }
const r2 = refreshInstalled(); if (r2.length) { ok = false; console.log("FAIL second run must be a no-op:", r2); }
rmSync(H, { recursive: true, force: true });
console.log(ok ? "ALL PASS" : "SOME FAILED"); process.exit(ok ? 0 : 1);
