// Used by `npm run pack:release` (CI). The tarball ships npm-shrinkwrap.json (a copy of
// package-lock.json) and every installer runs `npm ci` inside the installed package, so users get
// exactly the dependency tree the release checked, not a newer match of a version range. The repo
// keeps only package-lock.json; --remove deletes the copy after packing.
import { copyFileSync, existsSync, rmSync } from "node:fs";
const lock = new URL("../package-lock.json", import.meta.url);
const wrap = new URL("../npm-shrinkwrap.json", import.meta.url);
if (process.argv.includes("--remove")) rmSync(wrap, { force: true });
else {
	if (!existsSync(lock)) throw new Error("package-lock.json missing: run npm install first");
	copyFileSync(lock, wrap);
}
