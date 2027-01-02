<img src="docs/img/tsm-icon.png" width="80" align="right" alt="tsm icon">

# tsm

A terminal session manager for coding agents ([ta](https://github.com/dev0psai/homebrew-ta), pi, Claude Code, Codex and others). Agent panes keep running after you detach; a sidebar shows which ones are working, finished or waiting for you; a scriptable CLI and a socket API let agents start, prompt and watch each other. It speaks herdr's socket API, so tools written for herdr work with it.

```
brew install dev0psai/tsm/tsm      # macOS
winget install tsm                 # Windows (needs Node.js 22+)
tsm                                # start (or attach)
```

![tsm: the sidebar lists two projects, one agent working and one finished, next to the agent's pane](docs/img/tsm-demo.gif)

## Quick start

1. **Install** (above) and run `tsm`. The first time, press **Enter** on *new agent here*: an agent (`ta` by default) starts in the current folder, as its own *space*.
2. **Start more work** without leaving the terminal:
   - `C-\ c` — new agent in the pane area; `C-\ T` — new tab; `C-\ |` / `C-\ -` — split side by side / stacked.
   - `C-\ w` — new space (one per project); `Alt-↑` / `Alt-↓` or a click in the sidebar switches; `C-\ g` jumps to any space, tab or pane.
   - From any other terminal: `tsm new -C ~/code/my-app -n "fix tests"` starts an agent there and prints its pane (`p3`). `tsm new -- claude` runs anything else.
3. **Watch the sidebar**: ● working (with elapsed time and what it is doing), ◆ needs you, ✓ finished, ○ idle or a plain shell. A finished agent in another space gets a ✓ and a click-to-open notice.
4. **Detach and come back**: `C-\ d` leaves; `tsm` returns to the same panes, and the agents never stopped. Close the laptop, reboot (`tsm integration install login` starts tsm at login), restart tsm itself with `tsm restart`: panes and agents survive.
5. **Drive it from scripts** (or let an agent drive it):
   ```
   tsm ls                                    # panes, states, folders
   tsm send p3 "run the tests and fix what fails"
   tsm wait p3 --timeout 600                 # until the agent finishes its turn
   tsm capture p3 --lines 40                 # what is on the pane's screen
   tsm msg p3 "the API is back"              # a labelled message to another pane
   tsm --skill                               # a skill file that teaches an agent all of this
   ```

`C-\ ?` shows every key; `C-\ ,` opens settings (theme, sounds, profiles). The rest of this file covers each area in detail.

## What it does

- **Persistent panes**: detach with `C-\ d`, close the terminal, come back with `tsm`. A restart (`tsm restart`) hands every pane over to the new server: agents keep running mid-turn.
- **Spaces, tabs and splits**: one space per project, tabs inside it, panes side by side or stacked; all of it survives restarts.
- **Live agent status**: working / needs you / finished per pane, from the agents' own reports (ta, pi, herdr hooks) or by reading the screen with herdr's detection rules (Claude Code, Codex, Gemini, …). Cards and sounds tell you when an agent in another pane finishes or needs approval.
- **Session search and resume**: every saved pi / ta session is searchable (`tsm sessions`, `C-\ r`); a stopped server brings agents back on their sessions.
- **For agents**: `tsm new`, `send`, `wait`, `capture`, `msg` (labelled messages between panes and machines), `events`; `tsm --skill` prints a skill that teaches an agent to use them.
- **Pictures** in panes (Kitty graphics; Sixel in Windows Terminal), moving with their text.
- **Other machines** over SSH (`tsm --machine box`), Windows natively (ConPTY), any terminal app.
- **Fast CLI**: a small native client answers `ls`, `send`, `wait`, … in ~3 ms.

## Install

```
brew install dev0psai/tsm/tsm      # macOS (Homebrew)
winget install tsm                 # Windows (package DevOpsAI.tsm); or tsm-X.Y.Z-setup.exe from github.com/dev0psai/tsm/releases
```

- **macOS:** Homebrew installs the release with its node, plus the prebuilt native CLI. `tsm-node` runs the Node CLI directly.
- **Windows:** the installer needs Node.js 22+ (official MSI; winget installs it). It installs into `%LOCALAPPDATA%\Programs\tsm`, adds that to the user PATH and sets up the tsm app (icon, Windows Terminal profile, Start menu and desktop shortcuts). It uninstalls from Settings → Apps; `~/.tsm` (your spaces and sessions) stays.
- **Updates:** `tsm update` or menu → update tsm. A brew install runs `brew upgrade tsm` and restarts live (panes keep running). A Windows install downloads the new installer, checks its sha256 and restarts (agents resume on their sessions).
- Dependencies are pinned: every install path installs the exact dependency tree the release checked (`npm-shrinkwrap.json`).

## Development

```
git clone https://github.com/dev0psai/tsm && cd tsm
npm ci
npm test                    # node --test, ~6 min (spawns real servers and panes)
node bin/tsm.mjs            # run from the checkout
cargo build --release --manifest-path native/Cargo.toml   # optional: the fast native CLI
```

Releases: bump `package.json` `version`, tag `vX.Y.Z`; `.github/workflows/release.yml` tests, builds the native CLI and the Windows installer, runs the release gate (package check, gitleaks, npm audit + signatures, OSV) and publishes to the tap.

## Licence

MIT. See [LICENSE](LICENSE).

## How agents report to tsm
Each pane gets `HERDR_ENV=1`, `HERDR_SOCKET_PATH=<tsm socket>` and `HERDR_PANE_ID`. ta's `HerdrReporter` and pi's `herdr-agent-state` extension then report to tsm the same way they report to herdr:
`pane.report_agent` (working / blocked / idle), `pane.report_agent_session`, `pane.report_metadata`, `pane.release_agent` and `agent.list`.
OSC 7501 (status) and OSC 7577 (resume argv, MAC-checked with a per-pane token) are parsed too.

**Relaunch in the same pane** (0.5.81): an agent that is about to exit can ask tsm to start a command in its pane, instead of the shell a quitting agent leaves. OSC 7577 `relaunch=<argv>[:env=<env>]:mac=<mac>`: `argv` is base64 parts joined by `,` (like `argv=`), `env` base64 JSON of extra variables, `mac` = sha256 of `<body>:<OSC7577_TOKEN>` in hex, as for `argv=`. On its next exit (within a minute) the command runs in the same pane and folder, with the pane's env and token plus `env`. ta uses it for `/update` on Windows, which has no `execve`: no parent process left waiting.

- `done` means the agent finished a turn you haven't looked at yet. It clears when you focus the pane.
- When the server restarts, agent panes come back through the resume argv they reported (`ta --session <id>`). Ad-hoc commands are not re-run.
- **When an agent quits** (`/quit`, Ctrl+C twice, a crash), its pane stays and becomes a shell in the same folder, tab and spot in the split, like herdr. Run `ta`, `pi` or anything else there again. Typing `exit` in that shell closes the pane, and when it was the last pane of its workspace, the workspace too (`"closeEmptyWs": false` keeps it). Killing a pane from a menu or `C-\ x` leaves the emptied workspace with its start card. `tsm kill` / `C-\ x` closes a pane at once. `"shellAfterAgent": false` brings back the old behaviour (the pane closes).

## The `herdr` CLI and API inside tsm

tsm answers the herdr 0.9.5 socket API (protocol 22) on its own socket, and every pane exports `HERDR_ENV=1`, `HERDR_SOCKET_PATH` (tsm's socket) and `HERDR_PANE_ID`. So inside a tsm pane `herdr workspace list`, `herdr pane read p12`, `herdr pane run`, `herdr pane wait-output`, `herdr tab create`, `herdr agent prompt … --wait` and herdr-aware scripts act on tsm. Results have herdr's shapes (`type`, `workspace_id`, `pane_id`…), errors herdr's codes (`pane_not_found`, `unsupported_method`…). Ids are tsm's (`p12`, `w3`, `w3:t1`). Not provided: plugins, popups, copy-mode and client surface calls (they answer `unsupported_method`). Code: src/herdr-api.mjs.

## Agent skill: `tsm --skill`

`tsm --skill` prints a skill that tells an agent how to drive tsm (check it is in a pane, list, split and start another agent, prompt, wait, read). `tsm integration install skill` puts it at `~/.agents/skills/tsm/SKILL.md`, which ta and pi read.

## State safety

`~/.tsm/state.json` holds spaces, tabs, panes and splits. If it cannot be read, the original is copied to `~/.tsm/state-backups/` (newest 3) before anything is written; saving stays off until a copy exists. Every save may first copy the previous layout to `~/.tsm/state-snapshots/` (at most every 15 minutes, unchanged ones skipped, newest 48). To go back: `tsm stop` from another terminal, copy a snapshot over `state.json`, start tsm. `"stateSnapshots": false` turns snapshots off.

At start, resumed agents launch `restoreDelayMs` apart (default 100 ms, like herdr), so 30 agents do not hit the CPU and the model router at once; their panes and splits are there at once and show `starting` until their turn.

## Memory

Measured on an M1 Max, 20 panes with 3000 lines of output each, macOS physical footprint:

| | server | window |
|---|---|---|
| tsm 0.3.2 | 238 MB | 54 MB |
| tsm 0.4.0 | 62 MB | 43 MB |
| herdr 0.9.5 | 26 MB | 11 MB |

How 0.4.0 gets there:

- **Compact history** (`src/history.mjs`). The terminal emulator (xterm) stores 12 bytes per column per row, so a 200-column row costs 2,400 bytes even when it says `123`. Each pane's live terminal now keeps only the screen plus `liveScrollback` rows (200); older rows, up to `scrollback` (5000) in total, are kept as text with their colours, about what they say. `capture --all`, `--ansi`, `wait-output --all`, screen history across restarts and the live handoff all include them.
- **The window fetches history on demand.** It no longer mirrors the whole scrollback: scrolling past the top of what it has (wheel, keys, copy mode `g`, search) pulls the next rows from the server (`tsm.history`).
- **Flat history strings** (0.5.5). History lines were built one character at a time, and V8 kept each one as a chain of tiny pieces (~4,700 bytes of heap for a 160-character line instead of ~200). After a live handoff the lines were reloaded flat, so the server looked small until it had run for a while: on the Mac it grew to 384 MB with 32 panes. Now each line is joined once. Measured with 32 panes × 3000 lines: 298 → 117 MB RSS (heap 204 → 41 MB) on Node 24, 285 → 110 MB on Node 26.
- **Borders and gaps** (0.5.6): `border` is `line` (default), `double`, `heavy`, `space` or `none`; `gap` (0–4) adds blank cells around each divider.
- **Narrow terminals** (0.5.6): below `mobileBelow` columns (60) the sidebar and splits collapse to one pane with a one-row switcher (click or Alt+1..9). Set `mobileBelow` to 0 to turn it off.
- **Fast CLI** (0.5.9, 0.5.31): a small native client (`native/`, Rust, ~400 KB) handles `tsm ls|get|capture|ping|send|keys|new -d|split|wait|wait-output|rename|kill` over the socket directly, ~3 ms instead of Node's ~70 ms startup. `test/native-parity.mjs` checks that it prints exactly what the Node CLI prints, with the same exit codes.
- **Window young generation** (0.5.31): the window re-runs itself once at start with `--max-semi-space-size=1` (as the server does); before, it grew from ~95 to ~140 MB over hours of switching spaces. The release ships binaries for macOS (arm64, x64) and Linux x64; postinstall links `tsm` to it. Everything else (attach, terminal, events, update, all of Windows) still runs the Node CLI.
- **Scratch terminal** (0.5.7): `prefix f` opens a floating shell over the current view. The same key closes it. It is not part of the layout.
- **Plugins** (0.5.7): `.mjs` files in `~/.config/tsm/plugins/` get server events (`server.started`, `pane.created`, `pane.closed`, `pane.focused`). A plugin that throws is logged and skipped.
- **Pictures in panes**: a picture an agent shows (or one you paste into ta) is drawn in the pane and moves with its text: Ghostty / Kitty use Kitty graphics, Windows Terminal Sixel. `prefix i` opens the last one in the system viewer. The status line always stays the pane's state. `config.images`: `inline` (default), `marker` (not drawn, `prefix i` only) or `off`.
- **Pictures move with their text** (0.5.32): a placement is pinned to its line of output, so when the pane scrolls the picture scrolls with it (cropped at the top as it leaves), and in scroll/copy mode it is drawn where its text is shown instead of disappearing. Before, it stayed at its screen row and was sliced or landed on the wrong text (Windows). Panes asking CSI 16 t / 14 t get the attached terminal's real cell size (pi-tui sized pictures for 9x18; Windows Terminal at font 10 is 10x20).
- **Pictures on Windows** (0.5.19): ConPTY drops Kitty graphics between a pane and tsm, so ta (0.8.35+) wraps them as OSC 7578; tsm stores them as usual and, in Windows Terminal, draws them as Sixel (built-in PNG decoder, 240-colour palette, sized from the terminal's cell size). `TSM_SIXEL=1` uses Sixel in another terminal.
- **Clicks** (0.5.7): a click on a workspace selects it. Renaming is the menu or `prefix W`, no longer a double-click.
- **Smaller young generation** for the server process (`--max-semi-space-size=1`): ~25 MB less, no measurable CPU cost. `TSM_NODE_FLAGS` overrides.
- **First-time session index in a child process** (0.3.2): reading thousands of session files grows the heap to ~300 MB, and a server never gives that back.
- Idle panes (not on screen, no output for `trimIdleAfterMin` minutes, 15) keep their last `idleScrollback` rows (500).

The rest of the gap to herdr is Node itself: an empty Node process is ~25 MB, and tsm has two (server + window).

## Agents that don't report: screen detection
Claude Code, Codex, Gemini, Cursor, Copilot, Kiro, Qwen and others (22 agents) don't tell tsm what they're doing. tsm reads their screen instead, using **herdr's own detection rules**. These are the manifests herdr keeps current in `~/.local/state/herdr/agent-detection/remote/*.toml`. tsm uses the same regions, gates and priorities as herdr, so both reach the same verdict.
- A pane is screen-checked when its command is a known agent (`claude`, `codex`, …) and it never reported over the socket or OSC 7501. ta and pi report, so they are never screen-checked.
- A working → idle change must hold for 0.7 s (the same as herdr), so spinner flicker doesn't count as finished.
- `tsm explain <pane>` shows how a pane's state is decided: hook or screen, which rule matched, and every rule's result.
- Your own rules go in `~/.config/tsm/detect/<agent>.toml` and override herdr's. `"detect": false` in config turns screen detection off.

## Sidebar details
- **Git per space**: right of the space name, `fix/login-timeout ↑2 ↓1 ±3`, meaning branch (hidden for main/master), commits to push, commits to pull, changed files. It refreshes every 5 s while attached, with one `git status` per repo (spaces in the same repo share it). When the row is narrow the branch is dropped first. `"git": false` turns it off.
- **What the agent is doing**: when an agent reports a message while working (ta: `compacting`, the session name; herdr `report_agent` `message`), the agent's second line shows it: `running npm test · 12s`.
- **Hook labels** (herdr `pane.report_metadata`): `state_labels` (per state), `title`, `display_agent`, `tokens`, `ttl_ms`, `seq`. A label for the current state wins, then the title, then the agent's message.

## Settings: `C-\ ,`
A menu for the switches you change: cards, desktop notifications, sounds, git, follow `cd`, shell after an agent quits, screen history, scrollbar, wheel lines, sidebar side, and what a new pane runs. Picking one writes that single key to `~/.config/tsm/config.json`. The rest of the file, comments included, is kept, and tsm reloads. The menu is also under **menu → settings…**.

## `tsm doctor`
`tsm doctor` checks the config: unknown keys (with "did you mean"), wrong types, profiles without `argv` or whose program isn't on PATH, unknown actions in `bindings`/`keys`, sounds that don't exist, and bad values such as `sidebar.position`. It also checks the tools tsm calls (afplay, git, lsof, osascript, open, pbcopy, `$EDITOR`), the server and herdr. It exits 1 when there are errors. `tsm reload` prints the same config warnings.

## Agent hooks: `tsm integration`
```
tsm integration status
tsm integration install            # pi + Claude Code (or: install pi / install claude)
tsm integration uninstall pi       # puts herdr's back
```
tsm's own copies of the hooks that tell a pane what its agent is doing, so they don't depend on herdr's files:
- **pi:** `~/.pi/agent/extensions/tsm-agent-state.ts` reports working / blocked / idle and the session file. herdr's `herdr-agent-state.ts` is moved aside (`.off-by-tsm`), so a pane isn't reported twice.
- **Claude Code:** `~/.claude/hooks/tsm-agent-state.sh` and a SessionStart entry in `~/.claude/settings.json` (replacing herdr's) report the session id, so a restart resumes it. Working and idle come from screen detection.
- Both use the herdr socket protocol, so they also work inside herdr.
- Every file that changes is backed up first (`.bak-tsm-<time>`).

## Shell completion
```
tsm completion zsh > ~/.oh-my-zsh/completions/_tsm     # oh-my-zsh (or anywhere on $fpath)
tsm completion bash > ~/.local/share/bash-completion/completions/tsm
tsm completion fish > ~/.config/fish/completions/tsm.fish
```
Completes commands, subcommands and options, and live names: pane ids (with state and name), spaces, machines, named sessions, profiles. Names come from the running server and never start one.

## After a reboot

```
tsm integration install login     # start tsm at login (macOS LaunchAgent, Windows Startup folder)
```
- At login tsm starts by itself and brings every agent back on its session; open `tsm` whenever you like.
- A shutdown ends the agents before tsm: such an agent (killed by a signal, or on Windows by the shutdown's exit codes) keeps its pane and resume command instead of becoming a shell, so it comes back. An agent you quit (`/quit`) still turns into a shell, as before.
- `tsm start-server` starts the server without attaching (what the login item runs). `tsm integration uninstall login` removes the item.

## Restarting without stopping agents
```
tsm restart                 # new server code, every pane keeps running (live handoff)
tsm restart --when-idle     # wait until no agent is working, then restart
tsm restart --hard          # stop + start: agents restart on their sessions
```
`tsm ws close`, `tsm tab close` and `tsm kill` refuse to close the space, tab or pane the command itself runs in (0.5.37): an agent that made a pane next to itself and then closed that space ended itself. Add `--self` to do it on purpose. The same guard applies to herdr's `workspace.close` / `tab.close` when the caller's pane is known.

A hung server (it accepts connections but no longer answers) shows `HUNG` in `tsm status`, and a "tsm server not answering" warning in attached windows after 15 s. `tsm stop --force` ends it through `~/.tsm/server.pid`; agents resume on their sessions at the next start. Run from inside one of the server's own panes, `tsm stop --force` also needs `TSM_SOCKET` set to that server's socket (or `TSM_ALLOW_SELF_STOP=1`), so a script that forgot its socket can't take the live server down.

`tsm restart` works like herdr's `update --handoff`:
- A new server (with the code on disk now) takes over every pane's terminal from the old one. Processes keep their pid, an agent mid-turn keeps working, and the screen, state, tabs and splits stay.
- Attached windows reconnect by themselves within a second. After an update a window also reloads itself into the new client code (macOS / Linux: the same process and terminal, `execve`), so no window keeps running old code; on Windows it shows "tsm X installed · C-\ d, tsm: reload". `TSM_NO_CLIENT_RELOAD=1` turns the reload off.
- Other `tsm` commands run during the handoff wait for the new server; they never start a second one (0.5.21: one did, and all agents were restarted).
- Taken-over panes are repainted once, right after the first window attaches (herdr's rule: a one-row resize and back), so no half-drawn screen stays — not when each is first shown, which would make the pane redraw and scroll in your face as you switch to it. Panes restored after a hard restart get the same. `tsm redraw [pane] | --all` does it by hand.
- Works only once the running server has this feature. A server started before it needs one last `tsm restart --hard --when-idle`; after that, plain `tsm restart` always works.

## Labels, files and ports

- `tsm label <pane> k=v ...` (0.5.34): key=value tags on a pane, `k=` removes one, kept across restarts, shown in `tsm ls --json` and `tsm get --json` (`labels`).
- `tsm file read <pane> <path>` / `tsm file write <pane> <path>` (< stdin): copies a file to or from the machine the pane runs on, through the pane's own shell (base64, 8 MB cap), so it works for a remote tsm too.
- `tsm fwd <pane> <local-port> <host>:<port>`: starts a small Node relay inside the pane's shell on its machine, listening on 127.0.0.1:<local-port> and bridging to host:port. `tsm fwd ls`, `tsm fwd stop <pane>:<port>`. The relay dies with the pane's shell.
- `tsm open-url <url>`: opens a link on the machine the window is on (not where the pane runs).

## Agent channel (for the phone app)

ta 0.8.39+ in a tsm pane keeps a structured channel to tsm (`src/agents.mjs`): the same event records as `ta --mode json` (messages, tool calls with their command and output, run start/end), and commands back (`prompt`, `steer`, `follow_up`, `abort`). A command from the channel goes through the same path as typing, so the terminal shows it too. The pane's OSC 7577 token authenticates ta; the channel reconnects by itself after a live restart.

- `tsm.agent.list`: panes with a live channel (session id, cwd, model, running).
- `tsm.agent.command {pane, command}`: forwarded to ta; resolves when ta has accepted it.
- `{"method":"tsm.agent.stream","params":{"pane":"p3"}}`: the connection becomes an event stream: a backlog (the current and previous run, without per-token deltas), then every event as it happens.

### Phone app over the relay

With `"relay": "https://ta-relay.<you>.workers.dev"` in config.json, tsm keeps one outgoing WebSocket to the relay (`src/remote.mjs`; a small Cloudflare Worker relay, not part of this repo). `tsm pair [name]` shows a QR code for the ta app; `tsm pair ls` lists phones, `tsm pair rm <id>` revokes one. Each phone has its own 32-byte key, carried only by the QR code: every message is AES-256-GCM sealed, so the relay routes bytes it cannot read. Phone requests: `hello`, `sessions`, `stream` (live events of a pane), `command` (prompt/steer/follow_up/abort), `history` (from the session file), `spaces`, `new` (a new agent pane, `phoneProfile` or `defaultProfile`, optional first prompt). State lives in `~/.tsm/remote.json` (0600). `test/remote-e2e.mjs` drives all of it against a relay (`RELAY=…`).

`test/agent-e2e.mjs` runs a real ta against a fake model in a throwaway tsm and drives all of it, including a live restart.

What the phone can do (each request is `{id, method, params}` in a sealed box; an older tsm answers `unknown method X` and the app hides that option):

| method | params | does |
|---|---|---|
| `hello` | | host, tsm version, platform, `profiles` the phone may start, `defaultProfile`, `methods` (what this tsm answers) and `commands` (what it passes to ta): show an option only when it is listed |
| `profiles` | | `profiles`, `defaultProfile` (as in hello) |
| `sessions` / `spaces` / `folders` | `folders`: `limit?` | agent panes; spaces; folders for a new session (open spaces, then recent sessions' folders; temp folders and the root left out) |
| `stream` / `unstream` / `history` | `pane`, `since?` / `limit?` | live events of a session; its older transcript |
| `command` | `pane`, `command: {type, …}` | to ta: `prompt`/`steer`/`follow_up` (`message`), `abort`, `get_state`, `set_model` (`model`), `set_thinking` (`level`), `compact` (`instructions?`), `new_session`, `set_name` (`name`); the reply has ta's `result` when it sends one |
| `new` | `cwd?`, `space?`, `name?`, `prompt?`, `profile?` | a new agent pane (own space unless `space`); returns `pane`, `space` |
| `rename` | `pane`, `name`, `space?` | renames the pane's space when the pane is alone in it (what the phone shows), else the pane |
| `close` | `pane` | closes the pane, and its space when that leaves it empty |
| `seen` / `answer` | `pane` / `pane`, `approve` | marks a finished turn seen; Allow / Deny for a blocked agent |

**Phone login and replays** (0.5.91, app 0.8.21): a phone logs in to the relay with a token derived from its box key (HKDF-SHA256), never the key itself; the relay keeps only its hash. Every request carries a timestamp and a random id; tsm acts on a box once and only within 10 minutes, and remembers the ids across a restart (`~/.tsm/remote-seen.json`, 0600). Phones paired before keep their key login until their first request from a newer app, which withdraws it.

`phoneProfiles` (e.g. `["tim", "claude"]`, names from `profiles`) is the list the phone may start; default: only `phoneProfile` / `defaultProfile`.

## Releases, update and restart (ta's cycle)

The version is `package.json` `"version"`. A release is a GitHub Release `vX.Y.Z` with `tsm-X.Y.Z.tgz` + `.sha256` and the Windows installer, built and tested by `.github/workflows/release.yml` when a tag is pushed (gitleaks, tests, the release gate, the tarball must install and run), and copied to the public tap. To release: bump the version, commit, `git tag vX.Y.Z && git push --tags`.

Hosts install a release with brew or the Windows installer (see Install). Older npm installs (`npm i -g ./tsm-X.Y.Z.tgz`) still update the old way. The server checks for a newer release at start and hourly (the tap's formula, no login needed; cached 1 h in `~/.cache/tsm/update.json`); then **menu** (bottom right) shows **↑ menu** and **update tsm to X.Y.Z**. Update = `brew upgrade` (Homebrew), the new installer (Windows) or a checked `npm i -g` (old npm installs), then the live restart (agents keep running, the window reconnects). **restart tsm** is the live restart alone. Shell: `tsm --version`, `tsm version`, `tsm update [--force]`. npm and Windows installs are updated next to the current one and swapped in when complete, so an update that is cut off leaves a working tsm. If a Homebrew upgrade is cut off and `tsm` is not found afterwards, run `brew link --overwrite tsm`. What 0.6.x keeps stable: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md). A checkout (`~/git/tsm` linked as `~/.local/bin/tsm`) is never overwritten; `tsm update` says how to switch to a release install. `"updateCheck": false` or `TSM_UPDATE_CHECK=0` turns the check off.

No GitHub CLI (`gh`) or login is needed for updates: the version comes from the public tap's formula (the public releases API as a fallback), and brew, the Windows installer or the release tarball over https (checked against its `.sha256`) install it.

**macOS login session.** A server started from outside your login session (over ssh, `launchctl managername` says `Background`) can't read the login keychain, and neither can anything in its panes (gh, git credentials). Live restarts keep that session, so since 0.5.88 tsm started from ssh starts its server through launchd in your login session (`gui/<uid>`) when you are logged in at the screen; `tsm doctor` warns about a server that runs outside it (fix: `tsm stop && tsm` in a Terminal on that Mac). `TSM_NO_LOGIN_SESSION=1` turns this off.

One client per terminal: after a restart or update the window reattaches inside the same process (no new `tsm a` is started), and a client that attaches on a terminal that already has one replaces it (the old one is told to exit, then signalled if it is stuck), so keys always go to the one client on screen.

## Terminal-agnostic (0.5.0)

**Any terminal app.** tsm draws with plain VT sequences and adapts to the terminal it runs in:

- Colours: 24-bit where the terminal has it, else the nearest 256 or 16 colours, for tsm's own UI and for what agents print. Detected from `COLORTERM`, `TERM`, `TERM_PROGRAM` (Apple's Terminal is 24-bit only from macOS 26, whatever `COLORTERM` says); `"colorDepth": "truecolor" | "256" | "16"` forces it.
- Mouse wheel over a full-screen program that didn't ask for the mouse (less, man, git log, vim without mouse): sent as ↑/↓ keys, as most terminals do (`"wheelArrows": false` turns it off). Programs that ask for the mouse get the wheel itself; everything else scrolls tsm's history.
- Optional features degrade quietly: synchronized output (`?2026`), focus reports, the Kitty keyboard protocol and OSC 52 copy are ignored by terminals without them (copy also goes through `pbcopy` / `clip.exe` / `xclip`).
- Tested in: Ghostty, iTerm2, Terminal.app, Windows Terminal, and over ssh.

**Any terminal engine.** The emulator that keeps each pane's screen is behind one interface, `src/vt.mjs` (write, resize, modes, rows/cells, OSC/CSI hooks, scrolled-off rows, serialize). The xterm.js backend (`src/vt-xterm.mjs`) is the only file that touches an engine; a test enforces it. xterm.js is built in and is all tsm ships. Other engines are **optional add-ons, not part of tsm**: each lives in its own repo and release, and is installed into `~/.tsm/engines/<name>/` with `tsm engine install <name>` (the archive for this OS/CPU, checked against its `.sha256`), or by hand (a folder with `package.json` whose `main` module exports `TSM_ENGINE_API = 1` and `createVT`). Pick one with `"engine": "<name>"` in config (or `TSM_ENGINE`) and `tsm restart`. An add-on that is missing, has another API version, fails to load or fails a short self-test is skipped: tsm runs on xterm and says why in `server.log` and `tsm doctor`. `tsm engine ls` lists them; `tsm engine rm <name>` removes one.

## Windows (beta, since 0.3.0)

tsm runs natively on Windows 10/11 (tested on Windows 11, Node 24, Windows Terminal, PowerShell 5.1). Panes are ConPTY terminals, like herdr's Windows build.

- Install: `winget install tsm`, or `tsm-X.Y.Z-setup.exe` from the tap (see Install). An older npm install (`npm i -g .\tsm-X.Y.Z.tgz`) still works and updates the old way.
- App: `powershell -ExecutionPolicy Bypass -File "%APPDATA%\npm\node_modules\tsm\scripts\windows-app.ps1"` adds an icon, a Windows Terminal profile "tsm" (a fragment; settings.json is untouched) and Start menu + desktop shortcuts. Undo: delete the two `tsm.lnk` files, `%LOCALAPPDATA%\tsm\` and `Fragments\tsm`.
- The server listens on a named pipe (`\\.\pipe\tsm-<hash of the tsm dir>`); agents get it in `HERDR_SOCKET_PATH`, which is how ta reports to tsm there as well.
- The server is started through WMI, so it is not part of the caller's job object: it outlives the window and an `ssh` session that started it. Its console is hidden (0.3.1): closing a stray window used to stop the server and every pane.
- npm shims (`ta.cmd`, `tim-agent.cmd`) run as `node <script>`; the shell profile is PowerShell (`TSM_SHELL` picks another).
- **Prefix:** Ctrl+\ and Ctrl+Q by default on Windows (0.5.1): 1Password's global autofill shortcut is Ctrl+\ there, so it never reaches tsm. The status bar shows the active prefix(es) on the right; click it for the key list. `"showPrefix": false` hides it.
- **Update on Windows** (0.5.2): npm can't replace node-pty's `conpty.node` while the server has it loaded (EBUSY), so `tsm update` / menu → update saves, stops the panes and exits; a helper (`src/win-update.mjs`) installs the release and starts tsm again, and agents resume on their sessions. If the install fails it starts the old version again. Hosts without `gh`: copy the release over and run `tsm update --file tsm-X.Y.Z.tgz`.
- **Elevated shells / SSH** (0.5.3): an admin's OpenSSH session runs elevated (High integrity), and a pipe created by an elevated process can't be opened from the normal desktop (EPERM). tsm started from an elevated shell now launches its server through a one-off per-user Scheduled Task with RunLevel Limited, so the server runs at normal level and both the desktop and SSH reach it (`TSM_WIN_START=wmi` forces the old path). If a server is running but closed to you, every command says so and how to fix it, instead of starting a second server and failing with "server did not start".
- **No live handoff.** A ConPTY cannot be passed to another process, so `tsm restart` and `tsm update` save, stop the panes and start the new server, which resumes every agent on its session (`--hard` on macOS / Linux). Plain shells and ad-hoc commands do not come back.
- Folders follow OSC 7 only (no `lsof`). Sounds use `C:\Windows\Media` .wav files (Glass, Funk… map to Windows sounds); notifications are tray balloons; copy uses `clip.exe`.
- herdr on Windows (pipe `%APPDATA%\herdr\herdr.sock`) is seen: `tsm open` refuses a session that a herdr pane has open, and `tsm takeover` moves it.

## Named sessions
`tsm --session work` is a separate tsm with its own server, spaces and panes (in `~/.tsm/sessions/work`), like herdr's `--session`. Every command takes it: `tsm --session work ls`, `… new`, … The sidebar shows `spaces [work]`.
```
tsm session ls                 # default + named ones, running or stopped
tsm session attach work        # same as tsm --session work
tsm session stop work
tsm session delete work        # stops it and removes its folder
```

## Watching one pane
```
tsm observe p12            # live, read-only: what the pane prints, from its current screen on
tsm observe p12 --json     # the stream as JSON lines (herdr terminal session observe)
tsm attach-raw p12         # only that pane in this terminal, no tsm UI; C-\ d detaches
```
Over the socket: `{"method":"tsm.observe","params":{"pane":"p12","input":false}}` gives a `snapshot` line, then `output` lines.

## Logs
`server.log` (the server), `client.log` (attach, detach, disconnects, crashes of the UI) and `cli.log` (commands that failed), all in `~/.tsm`. Each is capped at 2 MB and then rolls to `.1`. `tsm logs` shows the end of all three; `tsm logs server -f` follows one.

## Space order: sorted by state, or your own
By default the sidebar sorts spaces like the phone app: **WORKING** (working or waiting for you), then **DONE**, then **OLDER** (idle, exited, plain shells), each under a thin divider, the most recent state change first inside each. A space ranks by its busiest agent and its newest change (a turn starting or ending). `Alt-↑` / `Alt-↓` and the agents list follow the shown order; while a menu, rename or drag is open the list stays put.

Turn it off for your own order: settings (`C-\ ,`) → *spaces sorted by state*, or `"sidebar": {"sort": "manual"}` in config. Your order is kept underneath either way (`tsm ws ls`, `tsm ws move`), so switching back and forth loses nothing.

### Reordering spaces (manual order)
Drag a space up or down in the sidebar (with sorting off), use its menu (move up / move down), or:
```
tsm ws move w5 up | down | 3          # by a step, or to a position
tsm ws move w5,w6 --before w1         # a block, in that order (herdr workspace.move_block)
tsm ws move w5 --end
```
A repo space moves together with its worktrees. Every change sends a `workspace.reordered` event.

## Non-Latin keyboard layouts
Prefix keys work in the Russian layout out of the box: `C-\ ц` is `C-\ w`. For other input methods (Japanese, Chinese, Korean, …) set `"prefixAsciiInput": true`. Then `C-\` switches macOS to ABC for the next key and puts your layout back after it, like herdr's `switch_ascii_input_source_in_prefix`. The switch is done by `native/tsm-input`, a small Swift helper built on `npm install` (or `npm run build:native`).

## Other machines over SSH
Run tsm on another machine and use it from here, like herdr's saved machines:
```
tsm machine install ubuntu        # copy this tsm there (~/.local/share/tsm), npm install, link ~/.local/bin/tsm
tsm --machine ubuntu              # attach to it: same UI, "spaces @ ubuntu" on top
tsm --machine ubuntu ls           # any command works there: new, send, capture, events, worktree, …
tsm --remote some-host ls         # an SSH host that isn't saved
tsm machine add box user@box.example --tsm /opt/tsm/bin/tsm.mjs
tsm machine ls | status | remove <name>
```
- **How it works:** one `ssh <host> tsm bridge` per command or attach. The bridge starts tsm there if needed and passes its socket through, so nothing listens on the network and your SSH config (keys, jump hosts) is used as-is.
- **Your panes live on that machine.** If the link drops, tsm says so and exits; the panes keep running, and `tsm --machine ubuntu` reattaches.
- **Sounds and desktop notifications** for agents there play on the Mac you're attached from, not on the server.
- `tsm --machine ubuntu doctor` runs the checks on that machine.
- Saved machines live in `~/.tsm/machines.json`.
- **From a Windows machine:** tsm runs Windows' ssh.exe with overlapped pipes; on Node's default pipes it passed nothing back until stdin closed, so every `--machine` command hung.
- **No node on PATH over ssh:** the native `tsm` finds the node of its own npm install, so a non-interactive ssh shell works too.
- **Windows machines:** `tsm machine add` detects Windows (`"os": "windows"`) and runs `tsm bridge` there directly; Windows' OpenSSH uses cmd.exe, which has no login shell.

## Messages between panes and machines
```
tsm msg p12 "migrations done"            # a pane here
tsm msg win-pc:p16 "pictures look fine"    # a pane on a saved machine (or any ssh host)
tsm msg win-pc:poe2 "…"                    # a space by name: its agent pane (pane ids change when a pane is reopened)
tsm msg laptop:p12 - < report.md     # text from stdin
tsm inbox [p12 | win-pc:p16]               # what a pane received (default: this pane)
```
- The receiver gets `[message from <machine> <space> (<pane>)] <text>`, so it's clear who it came from (the pane id is there to reply to). The sender is filled in automatically.
- The alert in the tsm window says who asks whom by space name: `✉ <sender space> → <receiver space>`, with the sender's machine first when it is another one.
- Click the toast in any tsm window to open the receiving pane. Paired phones also get a notification with the sender, receiver and a preview of up to 300 characters, except for messages to scratch panes.
- An agent in the middle of a turn gets the message after the turn (queued), never mid-answer.
- Each pane keeps its last 50 messages (`tsm inbox`), also across a live restart. Event `pane.message` for `tsm events`.

## Git worktrees
A worktree is a space whose folder is a linked checkout of a repo, listed under the repo's space: `⎇ fix/login`.
```
tsm worktree create -b fix/login          # new checkout ~/.tsm/worktrees/<repo>/fix-login, opens as a space with an agent
tsm worktree create -b fix/login --base origin/main
tsm worktree open -b feat/x               # an existing checkout (or --path ~/somewhere)
tsm worktree ls                           # git worktree list, with the space each one is open in
tsm worktree remove -w w12                # closes the space, git worktree remove; the branch stays
```
- If a local branch with that name already exists, it is checked out; otherwise a new branch is made from `--base` (or HEAD).
- `remove` refuses a checkout with uncommitted changes unless you add `--force`, and the panes stay open when it refuses.
- The repo is taken from `-w <space>`, `-C <dir>`, or the folder you run it in.
- From the mouse, right-click a repo's space (or one of its worktrees) for **new worktree…**; a worktree's menu also has **remove worktree**.
- `"worktrees": {"directory": "~/src/wt"}` changes where checkouts go.

## Layouts: save and apply
```
tsm layout save api.json -w api      # tabs, splits, pane names / folders / profiles
tsm layout apply api.json -n "api 2" # build it again as a new space
tsm layout apply api.json -w api     # or add its tabs to an existing space
```
Agents are saved by profile, not by session, so a copy starts fresh agents.

## Pane labels on splits
In a stacked split, the divider above a pane shows its state and name (`── ○ logs ──`), with the focused one highlighted. Panes on the top row show their name in the bottom bar. `"borderLabels": false` turns this off; `"all"` also labels the top row.

## Notices
When an agent finishes, or needs your approval, in a pane you are not looking at, a card appears in the top-right of the pane area: `✓ billing export finished` or `◆ deploy needs you · run: rm -rf build/?`.
- Click a card to jump to that pane, or click `×` to dismiss it. A card also goes away when you open its pane.
- A "finished" card stays 6 s and a "needs you" card 15 s. At most 3 show at once.
- While Ghostty is in the background, cards stay until you come back, and their time starts then. You see what happened while you were away.
- `notification.show` and `tsm notify` show a card too, alongside the desktop notification.
- `"toasts": false` turns cards off; `"toasts": {"max": 5}` shows more at once. The agent's name (ta, claude, …) is left off the card; `"toasts": {"agent": true}` (or settings → *agent name on cards*) adds it.

## Go to anything: `C-\\ g`
Type a few letters to jump to any open space, tab or pane, like herdr's `prefix+g`.
- Matches the name, first prompt, agent, folder, session id and pane id. Each word you type must match something, so `garmin build` finds the `build logs` tab in the `garmin-face` space.
- Letters can be scattered (`wtch` finds `watchface tweaks`). Matched letters are highlighted.
- ↑↓ (or Tab / Shift-Tab) move, Enter jumps there, Esc closes. With nothing typed, the list starts on your current pane.
- From a script: `tsm find <words> [--json]` lists the same matches; it exits 1 when nothing matches.

## Folders follow `cd`
tsm knows which folder each pane is in now, not only where it started:
- It learns this from OSC 7, which zsh/fish with a prompt theme, pi and ta send. For other programs it checks the process's folder every 2 seconds.
- Splits (`C-\ |` / `C-\ -`), new tabs and "new pane in same folder" open in that live folder.
- A space named after its folder is renamed as its first pane moves. Inside a git repo it takes the repo's name, so `cd src/lib` still shows `myrepo`.
- A name you typed (`C-\ ,` / `tsm ws rename`) never changes.
- The live folder is saved, so after a restart panes come back where you left them.
- `"followCwd": false` turns off the 2-second check.

## Tabs

A new tab (`C-\ T`, `+` in the tab bar, menus) opens with its name box, like herdr: type a name and Enter, or Esc / empty Enter for `tab N`. `"promptNewTabName": false` skips it.

Window title: `"windowTitle": "{hostname}: {workspace}"` (herdr's default) or any of `{hostname} {workspace} {tab} {pane} {terminal_title} {attention}`; unset = tsm's own (`tsm: space · pane`), `false` = leave the title alone.
A space can hold several tabs, each with its own panes and split layout, like herdr's tabs.
- **Tab bar** on top of the pane, like herdr: `  1    2 logs    +  `. Click a number to switch, click `+` for a new tab, right-click a tab to rename or close it. A tab you're not on shows ● / ◆ / ✓ when its agent is working, needs you, or has finished. `"tabBar": false` hides the bar.
- `C-\ T` new tab (with an agent), `C-\ >` / `C-\ <` next / previous tab, `C-\ #` rename it. "New tab" is also in the space, pane and main menus.
- In the sidebar, a space with more than one tab lists its agents under `▸ tab` headers. Click one to open it, right-click for rename / new tab / close.
- A tab goes away with its last pane, unless it's the space's only tab. Tabs and their layouts survive restarts.
- CLI: `tsm tab ls [-w ws]`, `tsm tab new [-w ws] [-n name] [-- cmd]`, `tsm tab rename <tab> <name>`, `tsm tab close <tab>`, `tsm tab move <pane> <tab|new>`.

## Screen history across restarts
On `tsm stop` each pane's scrollback (last 2000 lines) is saved to `~/.tsm/history/`. When the pane comes back, the history appears above a dim `──── restored from before restart ────` line, so a shell you were reading still has its output. `"history": false` turns this off, and `"historyLines"` sets how much is kept.

## More
- **Scrollbar**: appears on the pane's right edge while you're scrolled back. Click or drag it to jump. `"scrollbar": false` hides it.
- **Links**: Ctrl-click (or Cmd-click) a URL to open it. This works for plain URLs, URLs wrapped over two lines, and OSC 8 hyperlinks.
- **Scrollback in your editor**: `C-\ e` (or `tsm edit <pane>`) opens the pane's whole scrollback in `$EDITOR` in a split below. It closes when the editor quits.
- **Wheel speed**: `"mouseScrollLines": 3`.
- **Desktop notifications**: `"notify": {"done": true, "blocked": true}` notifies for panes you're not looking at. `tsm notify <title> [body]`, or the socket method `notification.show` (same as herdr).

## Copy
- **Mouse:** drag in a pane to select. On release the text is copied to the clipboard. **Double-click** copies the word under the pointer, e.g. a path, URL or id. Apps that use the mouse (vim, htop, …) get it as usual. Hold Shift for the terminal's own selection.
- **Keys:** `C-\ [` enters copy mode, which works like tmux/vim:

| keys | |
|---|---|
| `h j k l` / arrows, `w b e`, `0 ^ $`, `g G`, `H M L` | move |
| `C-u C-d`, `PgUp PgDn` | half / full page |
| `v` / `V` / `C-v` | select characters / lines / block (`o` swaps ends) |
| `y` or `Enter` | copy and exit (with no selection, copies the cursor line) |
| `/` `?`, then `n` `N` | search forward / back, next / previous |
| `q` / `Esc` | exit (`Esc` first clears the selection) |

The clipboard is set with OSC 52 (Ghostty, iTerm2, kitty) and `pbcopy`. `"mouseSelect": false` in config turns off mouse selection.

## Events (push, no polling)
Same protocol as herdr's `events.subscribe`. Send one JSON line on the socket and read events back as JSON lines: `{"event": "...", "data": {...}}`. The current state of every pane arrives first, so nothing is missed.
```
tsm events                                   # agent status of every pane
tsm events --type pane.created,pane.closed,workspace.created,layout.updated
tsm events --pane p3 --match 'PASS|FAIL'     # output lines that match, each once
```
Event types: `pane.agent_status_changed`, `pane.output_matched`, `pane.created`, `pane.closed`, `pane.exited`, `workspace.created`, `workspace.closed`, `workspace.renamed`, `layout.updated`.

## Sounds
Like herdr, tsm can chime when an agent finishes and alert when one needs you.
- **finished** (default `Glass`): an agent finished a turn in a pane you're not looking at.
- **needs you** (default `Funk`): an agent asks for approval or has a question, even in the pane you're looking at.
- Change them in the app: menu → **sound…** or `C-\ S`. Picking a sound plays it.
- Or from a terminal:
```
tsm sound                      # settings + available sounds
tsm sound off | on
tsm sound done Hero            # any macOS sound name, or a file path (.aiff/.mp3/.wav)
tsm sound request off          # silence one event
tsm sound volume 0.4
tsm sound focused on           # also chime for the pane in view
tsm sound agent claude off     # per agent
tsm sound test
```
Settings are kept in `~/.tsm/sound.json` and take effect immediately. Defaults are in config under `"sound"`.

## Commands
```
tsm                     attach (starts the server)
tsm new [-P profile] [-C dir] [-n name] [-p prompt] [-d] [-- cmd]
tsm open <id|query>     resume a saved session (focuses it if already open)
tsm sessions [query]    search ~/.pi/agent/sessions
tsm ls | get | send | wait | capture [--lines N] | kill | rename
tsm keys <pane> <key>...          enter esc tab up down ctrl+c alt+x f5 ... (herdr send-keys)
tsm wait-output <pane> <regex>    block until the screen matches (herdr wait-output); 124 = timeout
tsm run <prompt>        new pane, prompt, wait, print screen
tsm approve|deny [pane] answer a blocked agent's permission dialog
tsm reload | stop | status
```
`tsm wait` exit codes: 0 done/idle, 2 blocked, 1 exited, 124 timeout.

## Quit
- **Detach** (agents keep running): `C-\ d`, or click **⏏ quit** in the sidebar footer. Run `tsm` to come back.
- **Stop everything**: `tsm stop`. Agent sessions come back on the next `tsm`.
- **Inside herdr**: herdr's own prefix is `C-b`, so `C-\` goes through to tsm. To avoid nesting, run tsm in a plain terminal tab.

## Keys (prefix `C-\`, i.e. Ctrl+Backslash)
`c` new, `C` new from profile, `r` resume a session (`s` also works), `n`/`p`/`j`/`k` next/prev, `a` next pane that needs you, `y`/`N` approve/deny, `R` rename, `x` kill, `[` scroll, `K`/`J` move, `d` detach, `?` help.
Direct keys: `M-1..9` select by position (top = 1), ``M-` `` attention. Press the prefix twice to send it through.

## Splits (several panes on screen)
Each space can show its panes side by side and stacked, like herdr/tmux. The layout belongs to the space: every attached client and `tsm split` see the same one, and it survives `tsm stop` / restart.
- **Split**: `C-\ |` (or `%`) starts a new agent on the right, `C-\ -` (or `"`) below. Right-click a pane in the sidebar for **split right / split below / show next to current / take out of split**.
- **Move focus**: click a pane, or `C-\ ←↑↓→` (`h`/`l` too). The dividers next to the focused pane are highlighted.
- **Resize**: drag a `│` or `─` divider with the mouse, or `C-\ H`/`L` (narrower/wider) and `C-\ U`/`D` (shorter/taller).
- **Swap / back**: `C-\ {` / `}` swap with the pane on the left/right. `C-\ ;` goes back to the pane you were in last.
- **Scroll a pane you are not in**: wheel over it.
- **Close**: kill the pane (`C-\ x`), and its neighbour takes the space. `C-\ o` takes the focused pane out of the split. It keeps running and stays in the sidebar.
- Clicking a pane in the sidebar that is not in the split shows it alone. Clicking one that is in it brings the split back.
- Each pane's terminal is sized to its slot, so agents redraw for their real width.
- CLI (herdr `pane split` / `swap` / `resize` / `layout`):
```
tsm split [pane] [-v] [-n name] [-P profile] [-p prompt] [-- cmd]   new pane right (-v below), prints its id
tsm split <pane> --with <other>      put an existing pane next to it
tsm unsplit <pane> | swap <a> <b> | resize-pane <pane> -x N | -y N
tsm layout [pane] [--json]
```

## Spaces (workspaces)
- Each pane belongs to a **space**, a project container like herdr's workspaces. A new pane joins the space whose folder matches its own, or a new space is created for it.
- The sidebar shows **spaces** on top, each with the state of its most urgent pane (◆ > ● > ✓ > ○). Below them are **all agents of every space**, grouped under their space's name. Click an agent to open it. The wheel scrolls the list, and `↑ N more` / `↓ N more` show what is out of view.
- Click the **agents** title to switch between all spaces and the current space only. The choice is kept in `~/.tsm/ui.json`. `"sidebar": {"agents": "space"}` in config makes "current space only" the default.
- Click a space to open it. It returns to the pane you last used there.
- Double-click a space to rename it. Right-click it for: open, new agent here, rename, new space, move, close.
- Keys: `C-\ w` new space (type a name, Enter), `C-\ W` rename the space, `M-↑/M-↓` or `C-\ (`/`)` previous/next space. `n`/`p` and `M-1..9` act within the current space.
- CLI: `tsm ws` lists spaces, `tsm ws new <name> [-C dir]`, `tsm ws rename <ws> <name>`, `tsm ws close <ws>`, `tsm new -w <space>`.

## Moving from herdr
```
tsm import-herdr --dry-run   # show what would come over; changes nothing
tsm import-herdr             # create the spaces + agent panes
```
- herdr is only read, never changed. The import copies each workspace's name and its ta and pi agents, each on its own session. `--all` also brings plain shells.
- Imported panes are **parked** (◌): no process runs until you open one, so 50+ agents don't start at once.
- Opening a parked pane checks that herdr doesn't still have that session open. If it does, tsm refuses with "open in herdr pane w6B:p2" instead of running the same session twice. `tsm start <pane> --force` overrides.
- Running the import again skips sessions that are already in tsm.

## Mouse
- **Sidebar** (herdr-style): `agents` title with blocked/working/done counts, then two lines per pane: state glyph and name (● working · ◆ needs approval · ✓ done · ○ idle · `·` plain terminal), then folder · detail, or the approval question when blocked.
- **+ ws** (bottom left) and the **+** at the right of the status bar make a new space (it asks for a name; Enter keeps the folder name). Right-click **+ ws** for a profile menu. To add an agent to the current space use `C-\ c` or **menu → new agent**. **menu** (bottom right) has new, profile, resume, hide sidebar, help and detach. A **+** is also in the status bar for when the sidebar is hidden.
- **Rename in place**: double-click a pane's name in the sidebar (or right-click → rename…, or `C-\ R`). The name becomes an editable field: arrows/Home/End, Ctrl+W/U/K, paste. Enter or clicking elsewhere saves, Esc cancels, and an empty name returns to the automatic one.
- **No yes/no prompts:** kill, close space / tab, and remove worktree act at once. Set `"confirm": true` in config.json to get the prompts back.
- Click a pane in the sidebar to focus it. Click **×** to kill it. Right-click a pane for a floating menu next to the pointer: focus, approve/deny, rename, new pane in same folder, move, kill. Choose with a click, the arrows + Enter, or an item's first letter. Esc or a click outside closes it.
- A blocked agent shows **approve** / **deny** buttons in the status bar.
- Footer: **⌕ sessions** opens search. Click a row to select it, click again to open it. The wheel scrolls the list.
- **Resize the sidebar**: drag the `│` border between the sidebar and the pane. Drag the `─` line under the spaces to show more spaces (down) or more agents (up). Both are kept in `~/.tsm/ui.json` and survive restarts. When agents don't fit, the list ends with `+N more`.
- Wheel over the spaces list scrolls it. Clicking a space goes back to following the current one.
- Wheel over a pane scrolls back. Apps that ask for the mouse (vim, htop, …) get clicks with corrected coordinates.
- To select text, hold Shift (Option in iTerm2), or set `"mouse": false`.

## Colours = ta's theme
- tsm uses ta's current theme (`tim`, `pi`, `dark`, `light`, or a custom `~/.pi/agent/themes/<name>.json`). It reads the colours through the installed ta's own theme code, so they match exactly.
- **ta → tsm:** change the theme in ta (`/settings` → theme), and every attached tsm repaints within about a second. With `pi`, tsm also follows pi's theme setting.
- **tsm → ta:** menu → theme…, or `C-\ t`, saves the choice to ta's `~/.config/ta/settings.json`, the same as its `/settings`. ta applies a theme when it starts, so running panes switch on their next start or restart.
- The sidebar has no background of its own, so light themes look right.
- In tsm's config, `"theme": {"accent": "#…"}` overrides single colours. `"colors": "own"` turns the sync off.
- If `TIM_AGENT_THEME` is set, it wins over the setting (the same rule as in ta). tsm then shows it but won't change it.

## Config: `~/.config/tsm/config.json`
Your file is merged over the defaults in `src/common.mjs`. Apply changes with `tsm reload`.
```json
{
  "prefix": ["ctrl+\\", "ctrl+a"],
  "bindings": { "g": "attention" },
  "keys": { "alt+n": "next" },
  "sidebar": { "width": 34, "position": "right" },
  "defaultProfile": "tim",
  "profiles": {
    "tim":    { "argv": ["ta"] },
    "fast":   { "argv": ["ta", "-m", "qwen-auto", "-t", "low"] },
    "safe":   { "argv": ["ta"], "env": { "TIM_AGENT_CONFIRM": "1" } },
    "pi":     { "argv": ["pi"] }
  },
  "hooks": { "blocked": "osascript -e 'display notification \"'\"$TSM_MSG\"'\" with title \"tsm: '\"$TSM_NAME\"'\"'" },
  "theme": { "accent": "#ff8800" },
  "fps": 60, "streamFps": 30, "scrollback": 5000
}
```
Hooks run on `blocked`, `done` and `exit`. They get `TSM_PANE`, `TSM_NAME`, `TSM_STATE`, `TSM_MSG` and `TSM_CWD`.

## Performance (measured on an M1 Max)
- Session index: 903 files / 6.4 GB in about 3.1 s cold. After that, about 13 ms, because only changed files are re-read, and only their head and tail windows.
- Server: about 84 MB RSS with one ta pane, 0% CPU when idle.
- Attached: rendering is capped at `fps` (60) with row diffing. A flood of 200k lines produced about 306 KB of client output.
- While panes stream output and you are not typing, the window draws at `streamFps` (30; 0 = always `fps`). Typing or clicking switches back to `fps` for half a second.
- In a split, the other panes' painted rows are reused until that pane gets output or scrolls.
- 10 streaming panes in one tab at 200×50 (0.5.92 vs 0.5.91, 6 runs each): the window takes about 7.7% of a core instead of 9.4%; with 10 idle panes, 1.9% instead of 2.5%.
- Keystroke echo through server and client: 5 ms median, 19 ms p90.

## Files
`~/.tsm/` holds `tsm.sock`, `state.json`, `index.json` and `server.log`. To use a separate test instance, set `TSM_DIR` / `TSM_SOCKET`.
