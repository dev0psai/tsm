; Windows installer for tsm (NSIS): for winget and a plain double-click install.
; Built by .github/workflows/release.yml on the Windows runner, from the repo root:
;   makensis /NOCD /DVERSION=0.6.0 /DTGZ=tsm-0.6.0.tgz packaging\tsm.nsi
; Same layout as tim-agent's installer: npm install --global into %LOCALAPPDATA%\Programs\tsm
; with the official Node.js (MSI), that folder on the user PATH, an uninstaller, and the tsm
; app (icon, Windows Terminal profile, Start menu + desktop shortcuts: scripts\windows-app.ps1).
; Silent: setup.exe /S. Tests: /PATHVAR=<name> edits that user variable instead of Path;
; /NOAPP skips the app step.
Unicode true
!ifndef VERSION
  !error "VERSION is required"
!endif
!ifndef TGZ
  !error "TGZ is required"
!endif

Name "tsm ${VERSION}"
OutFile "tsm-${VERSION}-setup.exe"
InstallDir "$LOCALAPPDATA\Programs\tsm"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var NodeExe
Var NpmCli
Var PathVar

; /PATHVAR=<name>: edit that user variable instead of Path (CI check, never the real PATH).
!macro PATHVAR_FROM_CMDLINE UN
  StrCpy $PathVar "Path"
  ${${UN}GetParameters} $R9
  ClearErrors
  ${${UN}GetOptions} $R9 "/PATHVAR=" $R8
  ${IfNot} ${Errors}
    StrCpy $PathVar $R8
  ${EndIf}
!macroend

!macro FIND_NODE
  StrCpy $NodeExe ""
  ${If} ${FileExists} "$PROGRAMFILES64\nodejs\node.exe"
    StrCpy $NodeExe "$PROGRAMFILES64\nodejs\node.exe"
  ${ElseIf} ${FileExists} "$PROGRAMFILES\nodejs\node.exe"
    StrCpy $NodeExe "$PROGRAMFILES\nodejs\node.exe"
  ${EndIf}
  ${If} $NodeExe == ""
    MessageBox MB_ICONSTOP "Node.js is required: install Node.js 22 or newer with the official MSI installer from https://nodejs.org (winget install OpenJS.NodeJS.LTS), then run this setup again." /SD IDOK
    Abort
  ${EndIf}
  StrCpy $NpmCli "$PROGRAMFILES64\nodejs\node_modules\npm\bin\npm-cli.js"
  ${IfNot} ${FileExists} $NpmCli
    StrCpy $NpmCli "$PROGRAMFILES\nodejs\node_modules\npm\bin\npm-cli.js"
  ${EndIf}
  ${IfNot} ${FileExists} $NpmCli
    MessageBox MB_ICONSTOP "Could not find npm next to $NodeExe. Reinstall Node.js with the official MSI installer, then run this setup again." /SD IDOK
    Abort
  ${EndIf}
!macroend

Section "tsm" SEC_MAIN
  !insertmacro FIND_NODE
  SetOutPath "$INSTDIR"
  File "${TGZ}"
  DetailPrint "Installing tsm ${VERSION} into $INSTDIR ..."
  ; An update over a running tsm: its server holds node-pty's conpty.node open and npm cannot
  ; replace it (EBUSY). tsm update stops the server before it runs this setup; a manual run
  ; over a running tsm asks to stop it first.
  ; --ignore-scripts: no dependency runs code at install time, except node-pty's (rebuilt below).
  nsExec::ExecToStack '"$NodeExe" "$NpmCli" install --global --prefix "$INSTDIR" --no-fund --no-audit --ignore-scripts "$INSTDIR\${TGZ}"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    DetailPrint "$1"
    MessageBox MB_ICONSTOP "npm install failed (exit $0). If tsm is running, quit it (tsm stop) and run this setup again." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  ; npm resolves version ranges afresh for a tarball; npm ci in the package follows its
  ; npm-shrinkwrap.json, so the dependencies are exactly the ones the release checked.
  SetOutPath "$INSTDIR\node_modules\tsm"
  nsExec::ExecToStack '"$NodeExe" "$NpmCli" ci --omit=dev --ignore-scripts --no-fund --no-audit'
  Pop $0
  Pop $1
  ${If} $0 != 0
    SetOutPath "$INSTDIR"
    DetailPrint "$1"
    MessageBox MB_ICONSTOP "npm ci (pinned dependencies) failed (exit $0). If tsm is running, quit it (tsm stop) and run this setup again." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  ; node-pty's own install script (prebuilt check, conpty files): the one dependency script tsm needs.
  nsExec::ExecToStack '"$NodeExe" "$NpmCli" rebuild node-pty --no-fund --no-audit'
  Pop $0
  Pop $1
  ${If} $0 != 0
    SetOutPath "$INSTDIR"
    DetailPrint "$1"
    MessageBox MB_ICONSTOP "npm rebuild node-pty failed (exit $0). If tsm is running, quit it (tsm stop) and run this setup again." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  ; tsm's own postinstall (best effort, never fails the install).
  nsExec::ExecToStack '"$NodeExe" "$INSTDIR\node_modules\tsm\scripts\postinstall.mjs"'
  Pop $0
  Pop $1
  SetOutPath "$INSTDIR"
  Delete "$INSTDIR\${TGZ}"
  ; tsm.cmd is an npm shim in $INSTDIR: put it on the user PATH. Never through
  ; ReadRegStr/WriteRegExpandStr: NSIS strings stop at 1024 chars, and a longer PATH read as
  ; "" was overwritten whole (tim-agent's installer, 2026-12-28).
  !insertmacro PATHVAR_FROM_CMDLINE ""
  nsExec::ExecToStack 'powershell -NoProfile -Command "$$v=\"$PathVar\"; $$d=\"$INSTDIR\"; $$p=[Environment]::GetEnvironmentVariable($$v,\"User\"); $$parts=@(); if ($$p) { $$parts=$$p -split \";\" | Where-Object { $$_ -and $$_ -ne $$d } }; [Environment]::SetEnvironmentVariable($$v, (($$parts + $$d) -join \";\"), \"User\")"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    DetailPrint "could not add $INSTDIR to PATH: $1"
  ${EndIf}
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tsm" "DisplayName" "tsm"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tsm" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tsm" "Publisher" "DevOpsAI"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tsm" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tsm" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tsm" "QuietUninstallString" "$\"$INSTDIR\uninstall.exe$\" /S"
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tsm" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tsm" "NoRepair" 1
  ; The tsm app: icon, Windows Terminal profile, Start menu + desktop shortcuts.
  ${GetParameters} $R9
  ClearErrors
  ${GetOptions} $R9 "/NOAPP" $R8
  ${If} ${Errors}
    nsExec::ExecToStack 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\node_modules\tsm\scripts\windows-app.ps1" -TsmDir "$INSTDIR"'
    Pop $0
    Pop $1
    ${If} $0 != 0
      DetailPrint "tsm app (shortcuts) not set up: $1"
    ${EndIf}
  ${EndIf}
SectionEnd

Section "Uninstall"
  !insertmacro PATHVAR_FROM_CMDLINE un.
  ; Only the install dir is removed from PATH; an unreadable or empty variable is left alone.
  nsExec::ExecToStack 'powershell -NoProfile -Command "$$v=\"$PathVar\"; $$d=\"$INSTDIR\"; $$p=[Environment]::GetEnvironmentVariable($$v,\"User\"); if ($$p) { $$n=($$p -split \";\" | Where-Object { $$_ -ne $$d }) -join \";\"; if ($$n -ne $$p) { [Environment]::SetEnvironmentVariable($$v, $$n, \"User\") } }"'
  Pop $0
  ; The app step's files (same names windows-app.ps1 writes). ~/.tsm (sessions, state) stays.
  Delete "$SMPROGRAMS\tsm.lnk"
  Delete "$DESKTOP\tsm.lnk"
  RMDir /r "$LOCALAPPDATA\Microsoft\Windows Terminal\Fragments\tsm"
  Delete "$LOCALAPPDATA\tsm\tsm.ico"
  RMDir "$LOCALAPPDATA\tsm"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tsm"
  RMDir /r "$INSTDIR\node_modules"
  RMDir /r "$INSTDIR"
SectionEnd
