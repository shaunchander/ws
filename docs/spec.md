# ws spec

The exact rules. To install ws and get going, start with the [README](../README.md).

A CLI that agents use to run other agents, in one fixed shape:

```
user → supervisor → one manager per workstream → one coder and one reviewer per checkout
```

You talk to the supervisor. It opens a manager for each piece of work, and the manager plans, delegates and ships it. ws launches everyone, hands each one a complete brief, records what passed, and tells the supervisor what needs you. You never have to type a ws command except `ws supervisor`.

- **Workstream**: one outcome, with one manager. **Checkout**: one branch in one repo, in its own Git worktree.
- **Everything else is optional.** A workstream can answer a question or build a prototype with no repo, PR, client or goal. What turns up later is filled in later.
- **ws knows stages, not skills.** How to plan, build or review comes from a skill harness you name per client. The words agents get are all in `src/briefs/`.
- **Agents are disposable; the workstream remembers.** Every gate, beat, brief, report, answer and steer is saved as it happens, so a new agent picks up where the last one stopped, minutes or months later.
- **SQLite says what should exist; the runtime says what runs.** `ws ls` reports the difference.

## The runtime

Agents run in Herdr or in Rex. ws uses the one it was called from; outside both, the one that is installed, and Herdr if both are. There is no setting.

- Each agent belongs to the runtime that opened it. From the other one it is unknown: ws does not message, replace or stop it, and `ws done` refuses if it has workers there, unless `--force`. Finish a workstream where it started.
- There is one supervisor, in one runtime. Messages from managers in the other one are saved but not delivered.
- **Unknown is not dead.** Nothing is launched over an agent that ws cannot judge, or sent to it. In Rex that includes a pane with only a shell: after a restart Claude Code may still resume there, and a message would run as commands. If the agent is gone, close the pane.
- ws never types into an agent that waits at a prompt, because Enter would accept what it asks. The message is saved, and the result says it was not delivered.

## The workflow

`plan → review → ready → done`, per checkout, recorded with `ws gate`.

| Step | Needs |
|---|---|
| `plan` | nothing. Starts a new cycle from any state, so later work needs a new review |
| `review --sha <sha>` | a plan. Pins the one commit the reviewer passed; repeat it for each new commit |
| `ready` | the PR recorded with `ws set`. HEAD, the reviewed commit and the PR are the same commit |
| `ws done` | every checkout `ready`, and its PR merged at the commit made ready. Without a checkout, nothing |

- **Small work** the manager does alone can go from `plan` to `ready`. Once a coder or reviewer was launched on a checkout, `ready` needs a review.
- The user merges. Agents never do.
- `ws set <checkout> --pr none` marks a checkout that ships nothing, such as research: GitHub is not asked.
- **Work without a repo** has no gates and no workers: its status is `open` until `ws done`. Its manager opens in the PM repo, or else in `scratch/<name>` under the worktrees, and `ws done` keeps that folder. Adding a repo adds the gates. A checkout is always Git, because a review pins a commit, so a prototype that needs a coder or reviewer gets a local repo and `--pr none`.
- **An open escalation blocks** gates, launches and `done` until `ws resolve` or the dashboard records the user's answer. The manager gets the answer, and so does the supervisor when it came from someone else, so it stops asking.
- Each coder launch replaces the last one, so every slice starts clean. A running reviewer is reused.
- `ws done` stops the workers and marks the manager's tab `[DONE]`. ws never stops a manager, the supervisor or its caller. `--force` closes without the checks.

## Commands

`ws <command> --help` lists each one's options. Add `--json` for JSON.

| Who | Commands |
|---|---|
| The user | `ws supervisor` |
| Supervisor | `ws ls`, `ws start`, `ws reopen`, `ws tell`, `ws resolve`, `ws project`, `ws config`, `ws doctor` |
| Manager | `ws launch`, `ws gate`, `ws set`, `ws beat`, `ws escalate`, `ws done` |
| Coder, reviewer | `ws report` |
| Anyone | `ws guide`, `ws show`, `ws ask`, `ws web` |

- `ws start <name>` creates a workstream, a worktree per `--repo`, and its manager in the Herdr space or Rex session `--space` names. Only the name and the space are needed. Run it again to add a repo, to fill in a field that was left out, or to relaunch a dead manager, which gets the same brief plus where the work stands. A field that is set does not change: use `ws tell`.
- `ws reopen <name> "<why>" --repo <path>` takes up finished work, such as a bug found a week later. It needs the path of each repo the fix changes, unless the work never had one, and makes a new checkout and branch there (`feat-2`), because the old PR is merged and its worktree may be gone. Old checkouts stay as history: only the new ones go through the gates and `ws done`. The new manager's brief has the reason, the old PRs and the latest beats.
- `ws report <checkout> <coder|reviewer>` reads a worker's report from stdin, saves it and sends it to the manager. A new manager's brief has each worker's last report since the plan, and any brief nobody reported on yet. A new reviewer's brief has the last review.
- `ws guide supervisor`, `ws guide manager <workstream>` and `ws guide slice` print how each role works.
- Every message is saved before it is sent. If nobody can receive it, the command says so and what to do; an unanswered escalation stays in `ws ls`, and steering stays in the manager's brief.
- `ws show <workstream> --all` adds every event and the agents that have ended.
- `ws web` serves the dashboard: see below.

## Dashboard

- One dashboard runs at a time, always on port 4747. `ws web` starts it in the background, waits until it answers and prints its address. If one is already up, it prints that one's address and starts nothing.
- It runs until `ws web --stop`, an install, or the machine stops. Nothing starts it at login.
- If something else holds the port, `ws web` says so and never picks another port.
- `ws web --foreground` serves in the terminal instead. `WS_PORT` changes the port, for tests; `PORT` is ignored. Use both when running from source, or `ws web` points to the installed dashboard, or leaves yours on 4747.

`ws web` serves a page at http://localhost:4747, on this machine only and with no login. It draws every open workstream as one tree on a canvas: the supervisor, each client, its workstreams (their managers), then the coders and reviewers.

- **Moving around**: drag or scroll to pan, pinch or ⌘ + scroll to zoom, and click a card to fly to it and everything under it. Cards show more as they grow on screen. The trail at the top goes back up.
- **Blobs**: the shape is the agent's role. The eyes, colour and word are its state, read from the runtime every 2 seconds:
  - Working: its turn is running.
  - Turn done: its turn ended and nobody has looked at it yet. The workstream may not be finished.
  - Sleeping: idle, waiting for its next message.
  - Needs you: blocked on a person. A workstream also says this when it has an open question.
  - Hit an error: the runtime reports an error.
  - Stopped: ws expects it, but it no longer runs.
  - Unknown: its state could not be read, or it runs in the other runtime.
- **A workstream's card** has its phase, open questions, the manager's last update as what is true now and what is next, its goal and its repos. The phase is the work after the last gate passed: `new` is Plan, `plan` is Build, `review` is Publish, `ready` is Merge. ws does not record building and reviewing apart. A workstream with no repo has no phase.
- **A worker's card** has the brief it is working from and its last report, split into parts where the text has the shape `ws guide slice` gives. Text in another shape is also shown whole. History has the full text of both.
- **Context use** is shown for Claude Code agents on this machine only. The window comes from the model: 200k for older ones until a session passes that, 1M for the rest. It turns red at 75% of a 200k window, and at 300k on 1M, because Claude Code compacts near 400k by default. ws cannot see a custom auto-compact window.
- **Actions**, below the chosen workstream: answer a question, give the manager an order, revive a stopped manager or wind the workstream down, the same as `ws resolve`, `ws tell` and `ws start`. Winding down tells the manager to finish up and run `ws done`. It never closes anything itself, so unfinished work comes back as a question.
  - **Jump in** shows the chosen agent in Herdr or Rex, or the manager when a workstream is chosen, and raises its window, to watch and steer it there.
  - **New** starts a workstream, as `ws start` does. Only the name and the space are needed.
  - Those are all the actions there are. Each must come from the page itself: other websites and frames are refused. A program on this machine could still fake one. One of yours could run `ws` anyway, but so could another person's on a shared machine: do not run `ws web` there.
- **History** holds everything `ws show <workstream> --all --json` prints.
- **Keys**: arrows move through the tree, Esc goes up, + and − zoom, 0 shows everyone, N goes to the next one that needs you, J and K step through the workstreams, C starts one, O jumps to the chosen agent, H opens its history, Page Up and Page Down scroll the chosen card. ⌘K (or Ctrl+K) searches open workstreams and lists the keys.
- The whole page is inside the `ws` program, Alpine included, so it works without internet. `src/web/theme.css` holds the look, as shadcn variables.

## Settings

To change a setting, ask an agent: it runs `ws config`, edits the file that names, and checks it with `ws doctor`. The file is `~/.ws/ws.toml`, and every key is optional.

| Key | Default |
|---|---|
| `user` | not set: briefs say "the user" |
| `branch_prefix` | the first name in `git config user.name` |
| `worktrees` | `~/.herdr/worktrees` |
| `stale_minutes` | 60: how long a workstream is quiet before `ws ls` flags it |
| `[agents.<role>]` `model`, `command` | GPT-6.3 Astra in Codex for `supervisor`; Claude Opus 5.6 in Claude Code for `manager`, `coder` and `reviewer`. All at medium effort |

- `command` runs with `{model}` filled in and the first message as its last argument. With `command`, `model` is required. `model` alone keeps the default command, so a Claude supervisor needs both. `ws.example.toml` runs Codex managers and OpenCode coders.
- A mistake names its key and stops the commands that need settings. It never stops a running agent.
- **Harnesses**: `ws project set <client> <harness>` for a client's managers, and the row `workers` for every coder and reviewer. Without a row, agents follow the repo's AGENTS.md.
- **Tools**: `~/.ws/agents.md` holds one table of tools per role, added to the briefs. Start from `agents.example.md`.
- `WS_DB`, `WS_CONFIG` and `WS_AGENTS` move the three files in `~/.ws` elsewhere, for tests.
