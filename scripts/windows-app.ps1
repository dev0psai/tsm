# windows-app.ps1: "tsm" app on Windows: icon (assets/tsm.ico), Windows Terminal profile, Start menu + desktop shortcuts.
# Same layout as the ta app. Re-runnable.
# Undo: delete the two tsm.lnk files, %LOCALAPPDATA%\tsm\, and the WT fragment folder Fragments\tsm.
# -TsmDir <dir>: the install folder holding tsm.cmd (the installer passes it: its PATH is not updated yet).
param([string]$TsmDir = "")
$ErrorActionPreference = "Stop"
$appDir = Join-Path $env:LOCALAPPDATA "tsm"
New-Item -ItemType Directory -Force $appDir | Out-Null
$ico = Join-Path $appDir "tsm.ico"

# 1. Icon: the tsm icon shipped in the package (assets/tsm.ico: blue t + teal dot on the dark
#    tile, 16-256 px), copied next to the app's other files so shortcuts keep working across updates.
$shipped = Join-Path $PSScriptRoot "..\assets\tsm.ico"
if (-not (Test-Path $shipped)) { throw "tsm.ico not found at $shipped" }
Copy-Item -Force $shipped $ico

# 2. Windows Terminal profile (a fragment: WT merges it, the user's settings.json is untouched).
$tsmCmd = if ($TsmDir -and (Test-Path (Join-Path $TsmDir "tsm.cmd"))) { Join-Path $TsmDir "tsm.cmd" } else { (Get-Command tsm.cmd -ErrorAction SilentlyContinue).Source }
if (-not $tsmCmd) { throw "tsm.cmd not found on PATH (install tsm first: winget install tsm)" }
# Launch node on bin/tsm.mjs directly, not `cmd.exe /c tsm.cmd`: through cmd the
# window shows cmd.exe's title and colours until tsm renames it (the "tsm" icon
# looked like plain cmd, Windows report #2).
$tsmJs = Join-Path (Split-Path $tsmCmd) "node_modules\tsm\bin\tsm.mjs"
# The official Node.js first (what the installer uses), then node on PATH.
$node = Join-Path $env:ProgramFiles "nodejs\node.exe"
if (-not (Test-Path $node)) { $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source }
if (-not (Test-Path $tsmJs)) { $tsmJs = $tsmCmd }
$cmdLine = if (Test-Path $tsmJs) { "`"$node`" `"$tsmJs`"" } else { "cmd.exe /c `"$tsmCmd`"" }
$fragDir = Join-Path $env:LOCALAPPDATA "Microsoft\Windows Terminal\Fragments\tsm"
New-Item -ItemType Directory -Force $fragDir | Out-Null
$guid = "{3c8e5f2a-9b1d-4e7f-a6c3-5d2b8e9f0a14}"
$frag = @{ profiles = @(@{
  guid = $guid; name = "tsm"; commandline = $cmdLine
  icon = $ico; startingDirectory = "%USERPROFILE%"; tabTitle = "tsm"; suppressApplicationTitle = $false
  closeOnExit = "graceful"; colorScheme = "One Half Dark"; font = @{ size = 10 }
}) }
$frag | ConvertTo-Json -Depth 5 | Set-Content -Encoding UTF8 (Join-Path $fragDir "tsm.json")

# 3. Shortcuts: Start menu + desktop, opening a new WT window with that profile.
$wt = Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps\wt.exe"
$sh = New-Object -ComObject WScript.Shell
$desk = [Environment]::GetFolderPath("Desktop")
$start = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
foreach ($dir in $start, $desk) {
  $l = $sh.CreateShortcut((Join-Path $dir "tsm.lnk"))
  $l.TargetPath = $wt
  $l.Arguments = "--window new -p `"tsm`" --title tsm"
  $l.WorkingDirectory = $env:USERPROFILE
  $l.IconLocation = "$ico,0"
  $l.Description = "tsm: ta session manager"
  $l.Save()
  "shortcut: " + (Join-Path $dir "tsm.lnk")
}
"icon: $ico ($((Get-Item $ico).Length) bytes)"
"profile fragment: $fragDir"
"tsm: $cmdLine"
