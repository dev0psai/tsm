# windows-app.ps1: "tsm" app on Windows: icon, Windows Terminal profile, Start menu + desktop shortcuts.
# Same layout as the tim-agent app. Re-runnable.
# Undo: delete the two tsm.lnk files, %LOCALAPPDATA%\tsm\, and the WT fragment folder Fragments\tsm.
# -TsmDir <dir>: the install folder holding tsm.cmd (the installer passes it: its PATH is not updated yet).
param([string]$TsmDir = "")
$ErrorActionPreference = "Stop"
$appDir = Join-Path $env:LOCALAPPDATA "tsm"
New-Item -ItemType Directory -Force $appDir | Out-Null
$ico = Join-Path $appDir "tsm.ico"

# 1. Icon: dark rounded square, "tsm" in blue, written as a multi-size .ico (PNG frames).
Add-Type -AssemblyName System.Drawing
function Frame([int]$s) {
  $bmp = New-Object System.Drawing.Bitmap $s, $s
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = "AntiAlias"; $g.TextRenderingHint = "AntiAliasGridFit"
  $r = [int]($s * 0.22); $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddArc(0, 0, $r, $r, 180, 90); $path.AddArc($s - $r - 1, 0, $r, $r, 270, 90)
  $path.AddArc($s - $r - 1, $s - $r - 1, $r, $r, 0, 90); $path.AddArc(0, $s - $r - 1, $r, $r, 90, 90); $path.CloseFigure()
  $g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 24, 28, 36))), $path)
  $font = New-Object System.Drawing.Font "Consolas", ([float]($s * 0.36)), ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
  $sf = New-Object System.Drawing.StringFormat; $sf.Alignment = "Center"; $sf.LineAlignment = "Center"
  $g.DrawString("tsm", $font, (New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 110, 170, 255))), (New-Object System.Drawing.RectangleF 0, 0, $s, $s), $sf)
  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream; $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
  return ,$ms.ToArray()
}
$sizes = 16, 32, 48, 256
$frames = $sizes | ForEach-Object { ,(Frame $_) }
$out = New-Object System.IO.MemoryStream; $w = New-Object System.IO.BinaryWriter $out
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $s = $sizes[$i]; $b = if ($s -ge 256) { 0 } else { $s }
  $w.Write([byte]$b); $w.Write([byte]$b); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]$frames[$i].Length); $w.Write([uint32]$offset)
  $offset += $frames[$i].Length
}
foreach ($f in $frames) { $w.Write($f) }
[System.IO.File]::WriteAllBytes($ico, $out.ToArray())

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
  $l.Description = "tsm: tim-agent session manager"
  $l.Save()
  "shortcut: " + (Join-Path $dir "tsm.lnk")
}
"icon: $ico ($((Get-Item $ico).Length) bytes)"
"profile fragment: $fragDir"
"tsm: $cmdLine"
