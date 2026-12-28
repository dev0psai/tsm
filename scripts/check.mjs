// npm run check, any OS: syntax-check every module, then the tests and the smoke run.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const run = (args) => { const r = spawnSync(process.execPath, args, { stdio: "inherit" }); if (r.status !== 0) process.exit(r.status ?? 1); };
for (const d of ["src", "bin"]) for (const f of readdirSync(d)) if (f.endsWith(".mjs")) run(["--check", join(d, f)]);
const tests = readdirSync("test").filter((f) => f.endsWith(".test.mjs")).map((f) => join("test", f));
run(["--test", ...tests]);
run(["bin/tsm.mjs", "--version"]);
spawnSync(process.execPath, ["bin/tsm.mjs", "--help"], { stdio: "ignore" });
{ const r = spawnSync(process.execPath, ["bin/tsm.mjs", "--skill"], { stdio: "ignore" }); if (r.status !== 0) process.exit(1); }
