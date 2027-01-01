---
name: tsm
description: "Control tsm, the terminal session manager running this agent: list spaces and panes, start another agent next to you, send it a prompt, wait for it, read its screen. Use when the user asks to start, check on, or coordinate other agents or terminals in tsm (or herdr, which tsm replaces)."
---
<!-- TSM_INTEGRATION_VERSION=4 -->

# tsm

tsm runs agents (ta, pi, claude, codex…) and shells in panes, grouped
into spaces (one per project) and tabs. It tracks each agent's state:
`working`, `blocked` (waiting for an answer), `done` (finished, not yet
seen), `idle`.

## Check you are inside tsm

```bash
test -n "${TSM_PANE:-}" && echo "inside tsm pane $TSM_PANE"
```

If `TSM_PANE` is empty you are not in a tsm pane: say so and stop. Do not
control the user's tsm from outside it unless they ask.

Never run `tsm stop`, `tsm restart --hard` or bare `tsm` / `tsm a` from a
pane: the first two stop every agent (this one too), the last attaches a
second UI inside your own pane. `tsm stop` refuses inside a pane for that
reason.

## Learn the CLI

`tsm --help` is the authority. Most commands accept `--json`.

Ids: spaces `w3`, tabs `w3:t1`, panes `p12`. Wherever a pane is expected you
can also pass its position in `tsm ls`, its name, or a session-id prefix.

```bash
tsm ls --json            # every pane: id, ws, tab, state, agent, cwd, name, status
tsm ws ls                # spaces with rolled-up state
tsm get "$TSM_PANE" --json
tsm layout --json        # split tree of the current space
```

## Start another agent next to you

Default to a split of your own pane, same folder. Only make a new space or
tab when the user asks.

```bash
new=$(tsm split "$TSM_PANE" -n reviewer -p "Review the diff in $PWD and list problems")   # side by side
new=$(tsm split "$TSM_PANE" -v -n tests -- npm test)                                         # below, a plain command
```

`tsm split` prints the new pane id. `-P <profile>` picks the agent
(profiles live in `~/.config/tsm/config.json`; default is ta).
`-p` sends the prompt once the agent's editor is ready.

Elsewhere:

```bash
tsm new -d -C ~/proj -n api -p "…"     # new pane (grouped into the space for that folder)
tsm ws new api -C ~/proj               # new space with an agent
tsm tab new -w w3 -n logs -- tail -f log/dev.log
tsm run -C ~/proj "summarise README"   # new agent, prompt, wait, print its screen
```

## Talk to an agent and wait for it

```bash
tsm send p12 "also check the migrations"        # types text + Enter
tsm wait p12 --timeout 600                       # until idle / done / blocked / exited
tsm wait p12 --for blocked,done
tsm capture p12 --lines 60                       # what is on its screen
tsm capture p12 --all                            # whole scrollback
tsm wait-output p12 'PASS|FAIL' --timeout 300    # until the screen matches (exit 124 on timeout)
tsm keys p12 esc                                 # named keys: enter esc tab up down ctrl+c …
tsm approve p12 / tsm deny p12                   # answer a permission dialog (blocked)
```

A `wait` that times out does not mean nothing happened: `capture` before
sending the same prompt again.

## Pass information to another agent or machine

To report back or hand something over to another agent (a result, "done, looks
fine", a handoff note), use `tsm msg`, not `tsm send`:

```bash
tsm msg p12 "pictures on win-pc look fine, 5 images, scrolling OK"    # pane on this machine
tsm msg laptop:p12 "…"                        # pane on another machine (tsm machine ls)
tsm msg win-pc:poe2 "…"                             # a space by name: its agent (stable when pane ids change)
tsm msg win-pc:p16 - < notes.md                     # long text from stdin
tsm inbox                                         # messages this pane received
```

The receiver sees `[message from <machine> <space> (<pane>)] …` (reply to the pane id in
the brackets), the user gets a toast in the tsm window, "✉ <sender space> → <receiver space>",
that opens that pane, and an agent busy with a turn gets
it right after the turn instead of being interrupted. `tsm send` is only for
typing into a pane (commands, prompts you write as if you were the user).

## Events

```bash
tsm events --type pane.agent_status_changed      # JSON lines as states change
tsm events --match 'error:' --pane p12           # output matches
```

## Other

```bash
tsm notify "title" "body"      # desktop notification on the user's Mac
tsm rename p12 reviewer        # name a pane
tsm kill p12                   # close a pane (its agent stops)
tsm sessions "query" --json    # saved sessions; tsm open <id> resumes one
tsm --machine ubuntu ls        # same commands on a saved remote machine
```

## herdr compatibility

tsm panes export `HERDR_ENV=1`, `HERDR_SOCKET_PATH` (tsm's socket) and
`HERDR_PANE_ID`, and tsm answers the herdr 0.9.5 API. So `herdr workspace
list`, `herdr pane read`, `herdr agent prompt … --wait` and herdr-aware hooks
work inside tsm and act on tsm. Prefer `tsm` commands; ids are tsm's (`p12`,
not `w1:p2`).
