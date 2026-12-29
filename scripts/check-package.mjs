#!/usr/bin/env node
// Release gate: what ships (the npm tarball, public through the dev0psai/homebrew-tsm tap) must
// hold no secrets and nothing private. Run on an unpacked tarball:
//   node scripts/check-package.mjs <dir with package/>
// Checks:
//   1. only the expected files (package.json "files" plus the prebuilt native CLIs);
//   2. install scripts: only tsm's own postinstall (spawn-helper +x, native CLI link);
//   3. no private strings: home paths, private/Tailscale IPs, personal emails, private names (PRIVATE_WORDS);
//   4. the native binaries carry no home-directory paths (cargo builds in /home/ci are fine).
// gitleaks (secret patterns), npm audit, signatures and OSV run as separate steps.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(process.argv[2] ?? ".", "package");
const problems = [];
const files = [];
const walk = (d) => {
	for (const f of readdirSync(d)) {
		const p = join(d, f);
		if (statSync(p).isDirectory()) walk(p);
		else files.push(relative(root, p).split("\\").join("/"));
	}
};
walk(root);

// 1. files
const allowed = [
	/^bin\/[\w.-]+\.mjs$/,
	/^src\/[\w.-]+\.mjs$/,
	/^docs\/[\w.-]+\.md$/,
	/^integrations\/[\w.-]+\.(sh|ts)$/,
	/^skills\/[\w.-]+\/SKILL\.md$/,
	/^scripts\/(postinstall\.mjs|windows-app\.ps1)$/,
	/^assets\/tsm\.ico$/,
	/^native\/(tsm-input\.swift|Cargo\.toml|Cargo\.lock)$/,
	/^native\/src\/[\w.-]+\.rs$/,
	/^native\/bin\/tsm-(linux-x64|darwin-arm64|darwin-x64)$/,
	/^(README\.md|LICENSE|package\.json|npm-shrinkwrap\.json)$/,
];
for (const f of files) if (!allowed.some((r) => r.test(f))) problems.push(`unexpected file: ${f}`);

// 2. install scripts
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
for (const s of ["preinstall", "install", "prepare", "prepack", "postpack"]) if (pkg.scripts?.[s]) problems.push(`package.json has a "${s}" script`);
if (pkg.scripts?.postinstall && pkg.scripts.postinstall !== "node scripts/postinstall.mjs") problems.push(`unexpected postinstall: ${pkg.scripts.postinstall}`);

// 3. private strings in text files
const deny = [
	[/\/Users\/(?!<)[a-z][\w.-]*/i, "macOS home path"],
	[/\/home\/(?!ci\/|runner\/|<)[a-z][\w.-]*/, "Linux home path"],
	[/[A-Z]:\\\\?Users\\\\?(?!<|%|\$)[A-Za-z][\w.-]*/, "Windows home path"],
	[/\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, "Tailscale IP"],
	[/\b(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/, "private IP"],
	[/[\w.+-]+@(gmail|outlook|hotmail|icloud|yahoo|proton)\.\w+/i, "personal email"],
];
// Private names (machines, accounts, workplaces): from PRIVATE_WORDS (CI: a repository secret of
// the same name, comma or newline separated), so the list itself is not in a public script.
// Unset: this check is skipped (said so in the output).
const words = (process.env.PRIVATE_WORDS ?? "").split(/[\n,]/).map((w) => w.trim()).filter(Boolean);
if (words.length) deny.push([new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "i"), "private name"]);
else console.log("package check: PRIVATE_WORDS not set, private-word check skipped");
const binary = (f) => f.startsWith("native/bin/");
for (const f of files) {
	if (f === "LICENSE" || f === "npm-shrinkwrap.json" || f === "assets/tsm.ico") continue; // the icon: image data, nothing to read
	const text = readFileSync(join(root, f), binary(f) ? "latin1" : "utf8");
	if (binary(f)) {
		// 4. native binaries: only home-directory paths matter (they leak a user name).
		for (const m of text.matchAll(/\/(?:Users|home)\/[A-Za-z][\w.-]*/g)) if (!/^\/home\/(ci|runner)$/.test(m[0])) problems.push(`${f}: home path ${m[0]}`);
		continue;
	}
	text.split("\n").forEach((line, i) => {
		for (const [re, what] of deny) {
			const m = line.match(re);
			if (m) problems.push(`${f}:${i + 1}: ${what}: ${m[0]}`);
		}
	});
}

if (problems.length) {
	console.error(`package check: ${problems.length} problem(s)\n  ${[...new Set(problems)].join("\n  ")}`);
	process.exit(1);
}
console.log(`package check: ok (${files.length} files, ${pkg.name} ${pkg.version})`);
