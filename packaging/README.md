# Packaging

Every release (tag `vX.Y.Z`, `.github/workflows/release.yml`) publishes:

| Asset | For |
|---|---|
| `tsm-X.Y.Z.tgz` + `.sha256` | the npm package (with `npm-shrinkwrap.json`): brew, old npm installs |
| `tsm-X.Y.Z-setup.exe` + `.sha256` | Windows installer (NSIS, `tsm.nsi`) |
| commit + tag `vX.Y.Z` to `dev0psai/homebrew-tsm` | Homebrew tap; the tap's workflow makes a GitHub Release with the installer (permanent URL for winget) |

- Homebrew: `brew install dev0psai/tsm/tsm`. The formula lives in the tap; the release only rewrites its `url` / `sha256`.
- winget: `DevOpsAI.tsm`, moniker `tsm` (`winget/`). New versions: see `winget/README.md`.
- Release gate (publish job, before anything is uploaded): `scripts/check-package.mjs` (files, install scripts, private strings from the `PRIVATE_WORDS` secret, home paths in native binaries), gitleaks on the unpacked package, shrinkwrap present, `npm audit` + `npm audit signatures` in the installed pinned package, OSV-Scanner on the shrinkwrap and `native/Cargo.lock`.
- Secrets: `TAP_DEPLOY_KEY` (SSH deploy key, write access to the tap only), `PRIVATE_WORDS`. Variable `SELF_HOSTED=true` uses the project's own runners (private repo only).

## Going public: dev0psai/tsm

The public source repo is **dev0psai/tsm**, private until the steps below are done. It started as
one clean commit (no history: the old history in bikboy/tsm holds a personal email and machine
names in commit messages). bikboy/tsm stays the working repo until the switch.

Done:
- README for outside users (what it does, install, development, licence); MIT `LICENSE`.
- No machine, test-device or workplace names in code, tests or workflows; the private-word list is the `PRIVATE_WORDS` secret, not in the public script.
- CI on GitHub's runners unless `SELF_HOSTED=true`; pull requests always on GitHub's, so fork code never reaches a self-hosted machine. Release jobs run on tags / dispatch only (maintainers).
- dev0psai/tsm's first CI run on GitHub's runners: secret scan + package check, Linux (Node 22, 24), Windows, native CLI all green. macOS: no runner was assigned (queued 15 min, cancelled twice: GitHub's hosted macOS capacity, not the code); rerun when it is free.
- Dependabot config; `PRIVATE_WORDS` set on dev0psai/tsm.

Before making it public:
1. Read the tree once more as a stranger (`git grep` for anything personal; README; packaging).
2. Settings: Actions -> "Require approval for all outside collaborators" for fork PRs; branch protection on main (PR + CI required); secret scanning + push protection; Dependabot alerts + security fixes.
3. Make it public: `gh repo edit dev0psai/tsm --visibility public --accept-visibility-change-consequences`.

Switching releases over (after it is public):
1. `TAP_DEPLOY_KEY` secret on dev0psai/tsm (a new deploy key on the tap), `PRIVATE_WORDS` is set.
2. `REPO` in `src/update.mjs` -> `dev0psai/tsm` (old npm installs then update anonymously; brew and winget installs read the tap already).
3. Release vX.Y.Z from dev0psai/tsm; the formula `homepage` points at it.
4. Archive bikboy/tsm (stays private); its self-hosted runner registration goes with it.
5. homebrew-core (`brew install tsm`) later: needs the public repo 30+ days old and 225+ stars (self-submitted).
