# Packaging

Every release (tag `vX.Y.Z`, `.github/workflows/release.yml`) publishes:

| Asset | For |
|---|---|
| `tsm-X.Y.Z.tgz` + `.sha256` | the npm package (with `npm-shrinkwrap.json`): brew, old npm installs |
| `tsm-X.Y.Z-setup.exe` + `.sha256` | Windows installer (NSIS, `tsm.nsi`) |
| commit to `dev0psai/homebrew-tsm` | the tap's formula: `url` = this release's `tsm-X.Y.Z.tgz`, its `sha256` (the tap holds only Formula, README, img) |

- Homebrew: `brew install dev0psai/tsm/tsm`. The formula lives in the tap; the release only rewrites its `url` / `sha256`.
- winget: `DevOpsAI.tsm`, moniker `tsm` (`winget/`). New versions: see `winget/README.md`.
- CI gate (verify job, `scripts/wait-ci.sh`): the tagged commit's `ci` run on main must pass first. Tagging right after pushing is fine: it waits (up to 90 min, through macOS runner retries) and fails on a real CI failure.
- Release gate (publish job, before anything is uploaded): `scripts/check-package.mjs` (files, install scripts, private strings from the `PRIVATE_WORDS` secret, home paths in native binaries), gitleaks on the unpacked package, shrinkwrap present, `npm audit` + `npm audit signatures` in the installed pinned package, OSV-Scanner on the shrinkwrap and `native/Cargo.lock`.
- Secrets: `TAP_DEPLOY_KEY` (SSH deploy key, write access to the tap only), `PRIVATE_WORDS`. Variable `SELF_HOSTED=true` uses the project's own runners (private repo only).

## Source repo

The source repo is **dev0psai/tsm** (public). Releases are tagged there and published to the
tap by its release workflow. CI runs on GitHub's runners; pull requests always do, so code from
a fork never reaches a self-hosted machine.

homebrew-core (`brew install tsm`) later: needs the repo 30+ days old and 225+ stars (self-submitted).
