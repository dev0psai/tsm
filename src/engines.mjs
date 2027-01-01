// Optional terminal engines: install / remove add-ons in <TSM_DIR>/engines/<name>/.
// They are not part of tsm: each lives in its own repo with its own releases. A release
// carries one archive per platform, tsm-engine-<name>-<version>-<os>-<arch>.tar.gz (zip on
// Windows), and a .sha256 next to it; the archive holds the add-on folder's contents
// (package.json with "main", the module, its native library). src/vt.mjs loads it.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { engineDir } from "./vt.mjs";
import { loadConfig } from "./common.mjs";
const configEngine = () => { try { return loadConfig().engine; } catch { return undefined; } };

/** Engines tsm knows where to download. Any other name: install by hand into engineDir(). */
export const KNOWN_ENGINES = {
  ghostty: { repo: "dev0psai/tsm-engine-ghostty", what: "libghostty-vt: much faster on large output" },
};
const GH_WEB = (process.env.TSM_GITHUB_URL || "https://github.com").replace(/\/$/, "");
const GH_API = (process.env.TSM_GITHUB_API || "https://api.github.com").replace(/\/$/, "");

export function platformTag(platform = process.platform, arch = process.arch) {
  const os = { darwin: "macos", linux: "linux", win32: "windows" }[platform];
  if (!os || !["arm64", "x64"].includes(arch)) throw new Error(`no engine builds for ${platform}-${arch}`);
  return `${os}-${arch}`;
}

async function get(url, json = false) {
  const r = await fetch(url, { signal: AbortSignal.timeout(120_000), headers: json ? { Accept: "application/vnd.github+json" } : {} });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return json ? r.json() : Buffer.from(await r.arrayBuffer());
}

export async function installEngine(name, { log = () => { }, dir = engineDir(), platform = process.platform, arch = process.arch } = {}) {
  const k = KNOWN_ENGINES[name];
  if (!k) throw new Error(`unknown engine "${name}" (known: ${Object.keys(KNOWN_ENGINES).join(", ")}); other add-ons go into ${dir}/<name>/ by hand`);
  const rel = await get(`${GH_API}/repos/${k.repo}/releases/latest`, true);
  const tag = rel.tag_name, version = String(tag).replace(/^v/, "");
  const ext = platform === "win32" ? "zip" : "tar.gz";
  const file = `tsm-engine-${name}-${version}-${platformTag(platform, arch)}.${ext}`;
  const base = `${GH_WEB}/${k.repo}/releases/download/${tag}/`;
  log(`downloading ${file}…`);
  const data = await get(base + file);
  const want = String(await get(base + file + ".sha256")).trim().split(/\s+/)[0].toLowerCase();
  if (createHash("sha256").update(data).digest("hex") !== want) throw new Error(`checksum mismatch for ${file}`);
  // Unpack next to the target, then swap it in: a failed unpack leaves the old one working.
  mkdirSync(dir, { recursive: true });
  const tmp = mkdtempSync(join(dir, `.${name}-`));
  try {
    const arc = join(tmpdir(), file);
    writeFileSync(arc, data);
    // bsdtar (macOS, Windows 10+) and GNU tar both read .tar.gz; Windows' tar.exe reads .zip.
    const r = spawnSync("tar", ["-xf", arc, "-C", tmp], { encoding: "utf8" });
    rmSync(arc, { force: true });
    if (r.status !== 0) throw new Error(`unpacking ${file}: ${(r.stderr || r.error?.message || "").trim()}`);
    if (!existsSync(join(tmp, "package.json"))) throw new Error(`${file} has no package.json`);
    const target = join(dir, name);
    const old = existsSync(target) ? `${target}.old-${Date.now()}` : null;
    if (old) renameSync(target, old);
    renameSync(tmp, target);
    if (old) rmSync(old, { recursive: true, force: true });
    return { name, version, dir: target };
  } catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
}

export function removeEngine(name, { dir = engineDir() } = {}) {
  if (!name || name === "xterm") throw new Error("xterm is built in");
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error(`bad engine name "${name}"`);
  const target = join(dir, name);
  if (!existsSync(target)) return `${name} is not installed`;
  rmSync(target, { recursive: true, force: true });
  return `removed ${target}${configEngine() === name ? `\nconfig still says "engine": "${name}": tsm runs on xterm until you change it` : ""}`;
}
