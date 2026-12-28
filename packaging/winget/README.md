# winget manifest (DevOpsAI.tsm)

The manifest submitted to microsoft/winget-pkgs (`manifests/d/DevOpsAI/tsm/<version>/`).
Package `DevOpsAI.tsm`, publisher DevOpsAI (GitHub org dev0psai), moniker `tsm`: users run
`winget install tsm`.

The installer URL is the GitHub Release asset in the public tap repo dev0psai/homebrew-tsm,
which tsm's release workflow creates for every version (it pushes tag vX.Y.Z there, whose own
workflow publishes the release): it never changes, unlike files on the tap's main branch.

A new version: copy the three files, change `PackageVersion`, `DisplayVersion`,
`InstallerUrl` and `InstallerSha256` (from `tsm-X.Y.Z-setup.exe.sha256` in that release),
`winget validate --manifest <dir>`, then a PR titled "New version: DevOpsAI.tsm version X.Y.Z"
(or `wingetcreate update DevOpsAI.tsm -v X.Y.Z -u <url> --submit`, or `komac update`).
