# tsm vs herdr: feature check

Source: every herdr release note, 61 stable releases (v0.1.0 2026-03-27 … v0.9.5 2026-10-14), 907 bullets.
The one preview build after 0.9.5 (2026-12-05) has no notes, only a compare link.
Also used: herdr 0.9.5 `--help` for each command, `herdr api schema --json`, and the user's herdr config and integrations.
Checked against tsm at commit 22badb7 (2026-12-19).
Re-tested 2026-12-24 with tsm 0.5.24 against the herdr 0.9.5 CLI and the latest preview build
(0.9.5-preview.2026-12-05-47171967debc; same 127 API methods, same protocol 22): a 52-command sweep
of the herdr CLI over tsm's socket passes on both builds with identical results. That sweep found
`pane neighbor/resize/swap/focus --direction`, `worktree list/create/open/remove` and `pane current`
with no window attached missing or failing over the herdr API; all fixed in 0.5.24.

Legend: ✅ in tsm · 🟡 partial · ❌ missing · ➖ not needed for this setup (tim-agent / pi on one Mac)

## 1. Sessions, persistence, server
| herdr | tsm | notes |
|---|---|---|
| persistent server/client, detach/reattach | ✅ | `tsm` / `C-\ d` |
| agent sessions come back after a server restart (resume_agents_on_restore, self-reported resume command) | ✅ | OSC 7577 + `resume_argv`; ad-hoc commands not re-run, same as herdr |
| pane *screen history* across full server restart (experimental pane_history) | ✅ | last 2000 lines per pane, shown above a `restored` line |
| named sessions (`--session`, `session list/stop/delete`) | ✅ | `tsm --session <name>`, `tsm session ls/attach/stop/delete`, `[name]` in the sidebar |
| `status server/client` | ✅ | `tsm status` |
| live handoff on update (`update --handoff`) | ✅ | `tsm restart`: pty fds passed to the new server, processes and screens kept, clients reconnect; `--when-idle`, `--hard` |
| self-update, release channels, update toasts | ➖ | git repo |
| nested-launch guard (`allow_nested`) | ✅ | refuses to attach to the same server from inside it. `--nested` / `TSM_ALLOW_NESTED=1` |
| support logs per mode | ✅ | server.log / client.log / cli.log, capped 2 MB with one rollover, `tsm logs [-f]` |
| `session.json` symlink preserve | ➖ | |

## 2. Workspaces / spaces
| herdr | tsm | notes |
|---|---|---|
| workspaces, custom names, rename, close, reorder | ✅ | `tsm ws …`, sidebar menu, move up/down |
| name derived from repo/folder, follows cwd | ✅ | named after the git repo (else the folder) and follows `cd`. A name you typed stays |
| git ahead/behind + branch in sidebar | ✅ | branch ↑ahead ↓behind ±changed per space, deduplicated per repo, every 5 s |
| worktrees (`worktree create/open/remove`, sidebar groups) | ✅ | `tsm worktree ls/create/open/remove`, spaces grouped under the repo (⎇), menu entries, dirty-remove guard |
| prompt for workspace name on create | ✅ | `C-\ w` asks for the name inline |
| `workspace.move_block`, reordered events | ✅ | `workspace.move_block`, `workspace.reordered`, drag in the sidebar, `tsm ws move`; repo + worktrees move as one |

## 3. Tabs
| herdr | tsm | notes |
|---|---|---|
| tabs inside a workspace, rename | ✅ | `C-\\ T < > #`, `▸ tab` groups in the sidebar, own layout per tab, survive restart |
| `herdr tab …` CLI | ✅ | `tsm tab ls/new/rename/close/move` |

## 4. Panes, splits, layout
| herdr | tsm | notes |
|---|---|---|
| split right / down | ✅ | `C-\ \|` `C-\ -`, `tsm split` |
| focus by direction, `alt+h/l` direct keys | ✅ | `C-\ ←↑↓→`. Direct keys can be set in `keys` |
| resize by keys and mouse drag | ✅ | `C-\ HLUD`, drag dividers |
| swap (directional + context menu) | ✅ | `C-\\ {` / `}`, `tsm swap a b` |
| `pane edges`, `pane process-info`, `workspace report-metadata` | ✅ | `tsm edges`, `tsm process-info` (shell pid, tty, foreground processes with cwd), `workspace.report_metadata` tokens with TTL, shown as `metadata` on the workspace (0.5.18) |
| zoom pane | ➖ | removed (2026-12-22, user's choice): the sidebar is always shown; drag its edge to make it narrow |
| move a pane to another tab/workspace without restart | ✅ | sidebar → move. `tsm.pane.toWs` |
| `last_pane` toggle | ✅ | `C-\\ ;` |
| pane labels / rename, labels on split borders | ✅ | rename; `── ● name ──` on stacked split dividers (`borderLabels`) |
| layout export/apply | ✅ | `tsm layout save/apply`: tabs, split trees, pane names/folders/profiles |
| configurable borders/gaps | ✅ | `border` (line/double/heavy/space/none) and `gap` (0–4 blank cells around each divider) (0.5.6) |
| new pane starts at the right size | ✅ | sized to its slot |
| new pane follows the focused pane's cwd (`new_cwd = follow`) | ✅ | live folder from OSC 7, else a 2 s `lsof` poll. Splits, tabs and new panes open there |
| `TERM_PROGRAM`, strip parent session ids | ✅ | `TERM_PROGRAM=tsm`. Strips tmux/iTerm/kitty/WezTerm/Ghostty/Claude ids |
| login shell on macOS | ✅ | shell profile runs `zsh -l` |

## 5. Scrolling, copy, mouse
| herdr | tsm | notes |
|---|---|---|
| wheel scrollback, fullscreen apps get the wheel | ✅ | |
| scrollbars | ✅ | shown while scrolled back, click/drag jumps |
| copy mode `prefix+[` with selection + yank | ✅ | `C-\\ [`: vi keys, v/V/C-v, search, y. OSC 52 + pbcopy |
| double-click token copy, copy-on-select | ✅ | drag copies on release, double-click copies the word |
| Ctrl-click URLs (OSC 8) | ✅ | Ctrl/Cmd-click: plain, wrapped and OSC 8 links |
| edit scrollback in `$EDITOR` | ✅ | `C-\\ e` / `tsm edit`, split below, closes with the editor |
| `mouse_capture = false` | ✅ | `"mouse": false` |
| mouse wheel lines setting | ✅ | `mouseScrollLines` |
| scrolling in a split pane that is not focused | ✅ | the wheel scrolls that pane |

## 6. Agent state and integrations
| herdr | tsm | notes |
|---|---|---|
| socket protocol for hooks: `pane.report_agent`, `report_agent_session`, `report_metadata`, `release_agent`, `agent.list` | ✅ | same socket env vars, so tim-agent and the pi extension report unchanged |
| OSC 7501 status (blocked + message) | ✅ | herdr 0.9.5 does not read it, tsm does |
| screen detection for agents without hooks (Claude Code, Codex, Kiro, Qwen, …) + manifests | ✅ | uses herdr's own manifests (22 agents, 144 rules). Checked against `herdr agent explain` on real Claude Code screens: same state and rule every time |
| `agent explain` | ✅ | `tsm explain <pane>` |
| `integration install/status` | ✅ | `tsm integration status/install/uninstall` for pi + Claude Code, tsm-owned hooks, herdr's moved aside, backups |
| custom status labels from hooks | ✅ | `report_metadata` state_labels/title/display_agent/ttl/seq shown in the agents list, plus the working message |
| answer permission dialogs without focusing | ✅ | `tsm approve/deny`, buttons. Ahead of herdr |
| `done` until seen | ✅ | |
| search + resume any saved session | ✅ | `C-\ r`. Ahead of herdr |
| `HERDR_AGENT` wrapper hint | ➖ | |

## 7. Notifications
| herdr | tsm | notes |
|---|---|---|
| sound on done / needs-input, per-agent, custom files | ✅ | `tsm sound`, menu → sound…, `~/.tsm/sound.json` |
| toasts in the app | ✅ | finished / needs-you cards for panes out of view; click jumps, × dismisses; kept while the window is in the background; `notification.show` too |
| OS notifications (`terminal-notifier`/`osascript`) | ✅ | `"notify": {...}` for panes out of view |
| jump to notification target | ✅ | `C-\ a` / `M-\`` = next pane that needs you |
| window title sync | ✅ | `tsm: ◆N · space · agent`, restored on detach. `"windowTitle": false` |

## 8. Scripting: CLI + API
| herdr | tsm |  |
|---|---|---|
| pane list/get/read (text, ANSI), send-text, send-keys | ✅ | `ls/get/capture [--ansi]/send/keys` |
| `wait` for agent state, `wait-output` regex | ✅ | |
| `agent prompt` (send + wait), `agent start` | ✅ | `tsm run`, `tsm new -p` |
| event subscriptions (state changes, output matches, layout, create/close) | ✅ | `events.subscribe` with herdr's envelope, or `tsm events`. Current state is sent on subscribe |
| `session.snapshot`, `api schema`, completions | ✅ | completions (zsh/bash/fish, live pane/space/machine names); herdr 0.9.5 API answered on tsm's socket incl. session.snapshot (src/herdr-api.mjs) |
| terminal observe/control streams, direct attach | ✅ | `tsm observe [--json]` (`tsm.observe` / `terminal.session.observe`), `tsm attach-raw` with input |
| `notification.show` | ✅ | socket method + `tsm notify` |

## 9. UI and config
| herdr | tsm |  |
|---|---|---|
| sidebar: spaces + agents, resize, collapse | ✅ | drag width/split, `C-\ z`. All-spaces agent list |
| session navigator `prefix+g` (search workspaces/tabs/panes) | ✅ | `C-\\ g` fuzzy finder over live spaces/tabs/panes (name, prompt, folder, session, id), `tsm find` |
| themes (17 + light + terminal palette) | ✅ | follows tim-agent's theme live. Custom colours |
| settings popup | ✅ | `C-\\ ,` writes single keys to config.json, keeps the rest |
| keybinding config, prefix, direct keys, help filter | ✅ | no `/` filter in help |
| config validation + diagnostics | ✅ | `tsm doctor` (keys, types, did-you-mean, profiles, actions, sounds, tools); `tsm reload` warns |
| mobile layout for narrow terminals | ✅ | below `mobileBelow` columns (60): no sidebar, no splits, one pane with a one-row switcher (0.5.6). The Telegram bot stays the phone path |
| CJK / macOS input-source switching in prefix | ✅ | `prefixAsciiInput` switches to ABC for the prefix key and back (native/tsm-input); Russian keys map without it |
| Kitty graphics | ✅ | images a pane sends are kept, shown as a marker, `prefix i` opens them (0.5.7) |
| plugins | ✅ | scripts in `~/.config/tsm/plugins/` hear server events (0.5.7); no registry |
| popups / floating terminals | ✅ | `prefix f`: a floating scratch shell over the view (0.5.7) |

## 10. Remote
| herdr | tsm |  |
|---|---|---|
| `--remote ssh`, saved machines, keepalive | ✅ | `tsm --machine/--remote`, `tsm machine add/install/status`, ssh keepalive, sounds/notifications on the attached Mac |

## Verdict for this setup
| herdr CLI / socket API inside panes (protocol 22) | ✅ | ping, workspace/tab/pane/agent list/get/create/rename/close/focus, pane read/run/send/wait-output/split, agent prompt/wait/start/read, herdr result types + error codes; plugins/popups/copy-mode → unsupported_method |
| agent skill (`herdr --skill`) | ✅ | `tsm --skill`, `tsm integration install skill` → ~/.agents/skills/tsm |
| session.json recovery copies + 48 layout snapshots | ✅ | state-backups/ (3) + state-snapshots/ (15 min, 48) |
| startup_per_agent_delay_ms | ✅ | `restoreDelayMs` (100) |
| ui.window_title template | ✅ | `windowTitle` with {hostname} {workspace} {tab} {pane} {terminal_title} |
| prompt_new_tab_name | ✅ | `promptNewTabName` (on) |
| scrollback limit | ✅ | `scrollback` lines + idle panes trimmed to `idleScrollback` |

Native Windows (ConPTY panes, Windows Terminal app): ✅ beta since 0.3.0, without live handoff (restart resumes agents on their sessions).

Totals: 73 ✅, 0 🟡, 5 ❌, 4 ➖ (re-counted 2026-12-22 against herdr 0.9.5 source + `herdr api schema`).

tsm covers the daily path: persistent agents, spaces, splits, a sidebar with every agent, approvals, search/resume, restart restore, scripting, push events, sounds, and screen detection for agents that don't report (with herdr's own rules).

Still missing that could matter here: nothing on the original list. What remains ❌ is listed above and is not used in this setup.

Not needed here: remote SSH machines, worktrees, plugins, mobile layout, self-update/handoff, Kitty graphics, popups.

## Inline pictures (0.5.41)

Same model as herdr: a picture belongs to the text line it was drawn on, in the pane's own
emulator. tsm pins it to that line in xterm (a buffer marker, `vt.pin`): it moves when the
program scrolls (normal or alternate screen, scroll regions), follows reflow on resize, and is
dropped when the line is erased (ED 2, RIS) or leaves the scrollback, and alternate-screen
pictures go away with the alternate screen, as Ghostty does with Kitty placements. The window
sends Ghostty only changes: each picture has one placement with a fixed placement id (`p=1`),
moved by placing it again, removed with `a=d,d=i,i=…,p=1`. A full "delete all, place all" only
after the window cleared its screen (resize, attach). herdr: `src/kitty_graphics.rs`
`encode_graphics_output`, positions from libghostty-vt `KittyPlacementRenderInfo`.

Windows Terminal (Sixel, 0.5.42): tsm encodes the picture itself (`src/sixel.mjs`): box-filter
downscaling (alpha-weighted), a per-image median-cut palette of up to 256 colours (exact when
the picture has fewer), Floyd-Steinberg dithering. herdr has no Sixel output.
