# winget manifest (DevOpsAI.tsm)

The manifest submitted to microsoft/winget-pkgs (`manifests/d/DevOpsAI/tsm/<version>/`).
Package `DevOpsAI.tsm`, publisher DevOpsAI (GitHub org dev0psai), moniker `tsm`: users run
`winget install tsm`.

The installer URL is the GitHub Release asset of dev0psai/tsm
(`https://github.com/dev0psai/tsm/releases/download/vX.Y.Z/tsm-X.Y.Z-setup.exe`): it never
changes. The first submission (0.5.51, PR #519961) points at the same asset in the tap repo
dev0psai/homebrew-tsm, from before tsm was public: keep the tap's releases up to 0.5.63.

A new version: copy the three files, change `PackageVersion`, `DisplayVersion`,
`InstallerUrl` and `InstallerSha256` (from `tsm-X.Y.Z-setup.exe.sha256` in that release), `PackageUrl: https://github.com/dev0psai/tsm`,
`winget validate --manifest <dir>`, then a PR titled "New version: DevOpsAI.tsm version X.Y.Z"
(or `wingetcreate update DevOpsAI.tsm -v X.Y.Z -u <url> --submit`, or `komac update`).
