// Run by the Windows installer (tsm.nsi) from its temp folder, with the new release's src/update.mjs
// next to it:  node setup-install.mjs <install dir> <tarball> <version> <npm-cli.js>
// The same steps as tsm update: install next to the current tsm, check it, then swap it in. An
// installer that is stopped midway leaves the previous version working.
import { dirname, delimiter } from "node:path";
import { installInto } from "../src/update.mjs";

const [dir, tgz, version, npmCli] = process.argv.slice(2);
// node-pty's install script calls plain `node`.
const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
process.env[key] = dirname(process.execPath) + delimiter + (process.env[key] || "");
try { await installInto(dir, tgz, version, dirname(tgz), { cmd: process.execPath, args: [npmCli] }); }
catch (e) { console.error(e.message); process.exit(1); }
