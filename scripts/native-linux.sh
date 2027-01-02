#!/usr/bin/env bash
# The Linux x64 native CLI, built the same way in CI and in a release: with zig as the linker,
# against glibc 2.28 (Debian 10+, Ubuntu 20.04+; also the oldest glibc Node's own builds run on).
# A plain cargo build needs the build machine's own, much newer, glibc.
set -euo pipefail
cd "$(dirname "$0")/.."
Z=0.13.0 MAX=2.28 T="${RUNNER_TEMP:-/tmp}"
if [ ! -x "$T/zig/zig" ]; then mkdir -p "$T/zig"; curl -sSfL "https://ziglang.org/download/$Z/zig-linux-x86_64-$Z.tar.xz" | tar -xJ -C "$T/zig" --strip-components=1; fi
export PATH="$T/zig:$PATH"
command -v cargo-zigbuild >/dev/null || cargo install --locked cargo-zigbuild --version 0.19.8
cargo zigbuild --release --target "x86_64-unknown-linux-gnu.$MAX" --manifest-path native/Cargo.toml
B=native/target/x86_64-unknown-linux-gnu/release/tsm
need=$(grep -aoE 'GLIBC_[0-9]+(\.[0-9]+)+' "$B" | sed 's/GLIBC_//' | sort -Vu | tail -1)
echo "needs glibc $need (allowed: $MAX)"
[ -n "$need" ] && [ "$(printf '%s\n' "$need" "$MAX" | sort -V | tail -1)" = "$MAX" ] || { echo "::error::the Linux CLI needs glibc $need, more than $MAX"; exit 1; }
