// npm postinstall, any OS (it used to be a sh one-liner, which cmd.exe cannot run).
//  - macOS / Linux: node-pty's spawn-helper must be executable (npm drops the bit);
//  - macOS: build the input-source helper when swiftc is there (optional).
// Never fails the install: every step is best effort.
import { chmodSync, existsSync, readdirSync, readlinkSync, symlinkSync, unlinkSync, lstatSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
if (process.platform !== "win32") {
  // node-pty may be nested (node_modules/node-pty) or hoisted next to tsm.
  let pty = join(root, "node_modules", "node-pty");
  try { pty = dirname(createRequire(join(root, "package.json")).resolve("node-pty/package.json")); } catch { }
  const pre = join(pty, "prebuilds");
  try {
    for (const d of readdirSync(pre)) {
      const f = join(pre, d, "spawn-helper");
      if (existsSync(f)) try { chmodSync(f, 0o755); } catch { }
    }
  } catch { }
}
if (process.platform === "darwin") {
  const has = spawnSync("swiftc", ["--version"], { stdio: "ignore" }).status === 0;
  if (has) spawnSync("swiftc", ["-O", "-o", join(root, "native", "tsm-input"), join(root, "native", "tsm-input.swift")], { stdio: "ignore" });
}

// Fast CLI (0.5.9): a native binary for `tsm ls|get|capture|ping`, so a quick
// command costs a few ms instead of Node's ~70 ms startup. It is linked as the
// global `tsm` (the Node CLI stays at bin/tsm.mjs and handles everything else,
// including all of Windows). Shipped in native/bin/ by the release build;
// from a checkout the cargo build in native/target/release/ is used.
if (process.platform !== "win32") {
  const name = `tsm-${process.platform}-${process.arch}`;
  let cand = [join(root, "native", "bin", name), join(root, "native", "target", "release", "tsm")].find((f) => existsSync(f));
  // Prebuilt in the release tarball: linux-x64, darwin-arm64, darwin-x64 (cross-built on
  // Linux with zig, 0.5.50). Anything else: built here when cargo is there.
  if (!cand) {
    // npm's PATH may not have ~/.cargo/bin.
    const cargo = ["cargo", join(homedir(), ".cargo", "bin", "cargo")].find((c) => spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0);
    if (cargo) {
      spawnSync(cargo, ["build", "--release", "--manifest-path", join(root, "native", "Cargo.toml")], { stdio: "ignore", timeout: 300000 });
      const b = join(root, "native", "target", "release", "tsm");
      if (existsSync(b)) cand = b;
    }
  }
  if (cand) {
    try { chmodSync(cand, 0o755); } catch { }
    // A global install: <prefix>/lib/node_modules/tsm -> link <prefix>/bin/tsm.
    const prefix = dirname(dirname(dirname(root)));
    const link = join(prefix, "bin", "tsm");
    try {
      if (lstatSync(join(prefix, "bin")).isDirectory() && existsSync(link)) {
        const cur = readlinkSync(link);
        const want = relative(join(prefix, "bin"), cand);
        if (cur !== want) { unlinkSync(link); symlinkSync(want, link); }
      }
    } catch { }
  }
}
