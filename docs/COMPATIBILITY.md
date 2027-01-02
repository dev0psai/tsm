# Compatibility and stability

tsm is pre-1.0. **0.6.x is the stability series**: fixes only. No new features, no changed
defaults, nothing removed from the list below. A fix that has to change behaviour someone may rely
on says so in its release notes. New features wait for 0.7.

## Kept stable

| Surface | What is promised |
|---|---|
| **Command line** | The commands and flags in `tsm --help`, their meanings, exit codes and `--json` fields. Fields may be added. |
| **Socket API** | The `tsm.*` methods and the herdr methods and events that tsm answers. |
| **Config** | The keys of `~/.config/tsm/config.json` and their defaults. |
| **Saved state** | `~/.tsm/state.json` (version 3) and `remote.json`: written by an older tsm, read by a newer one. |
| **Live restart** | A server from the previous release hands its panes to the new one (macOS, Linux). On Windows agents resume on their sessions. |
| **Phone link** | The messages between tsm, the relay and the phone app. A newer tsm works with an older relay and app, and the other way round. |
| **Distribution** | The release assets `tsm-X.Y.Z.tgz`, `tsm-X.Y.Z-setup.exe` and their `.sha256`, the Homebrew formula `tsm`, the winget id `DevOpsAI.tsm`, and `tsm update`. |

## Internal (may change without notice)

Module names and exports under `src/`, log text, the look of the window, the files in
`~/.tsm/handoff` and `~/.cache/tsm`, and the scripts in `scripts/` and `packaging/`.

## Known limits

- Windows has no live handoff: an update or restart stops the panes and resumes the agents.
  Plain shells do not come back.
- After a crash of the server or the machine, agents resume on their sessions as new processes.
- The prebuilt Linux command is x86-64 and needs glibc 2.28 or newer. On other processors it is
  built at install time if cargo is there, else the Node command is used.
