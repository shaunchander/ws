<h1 align="center">🧵 ws</h1>
<p align="center">Tell one agent what you want done. It runs the rest.</p>

> [!NOTE]
> ws is a work in progress. Commands, settings and behavior can change between versions, and it has only been tested on Apple Silicon Macs so far.

Running one coding agent is easy. Running ten means remembering which one is stuck, which PR was reviewed, and what you decided yesterday. ws gives them a fixed shape: you talk to a supervisor, it opens a manager for each piece of work, and managers hand the building and reviewing to other agents. Everything they do is saved, so any agent can be replaced mid-task.

- ✅ one conversation, no matter how many things are in flight
- ✅ works for a PR across three repos, or a question with no repo at all
- ✅ a separate git worktree and branch for each repo in each piece of work
- ✅ reviews are pinned to a commit, so new code needs a new review
- ✅ agents never merge, you do
- ✅ replacement agents get the brief and history they need to continue
- ✅ a Codex supervisor and Claude Code workers by default; pick the CLI and model per role

## Getting started

You'll need macOS or Linux, plus:

- Herdr or Rex, with its window open: that is where the agents run. You need only one
  - [Herdr](https://github.com/herdrdev/herdr-app): ws was tested with `herdr-app` 0.1.21 and `hc` 0.1.23. It has no ready-made build for Intel Macs, and needs a desktop on Linux
  - [Rex](https://www.superlogical.com/rex): ws was tested with Rex 1.0.1 on a Mac. For the dashboard's **Jump in**, turn on Remote Control in its Settings under General
- [Codex](https://github.com/openai/codex) for the supervisor and [Claude Code](https://code.claude.com/docs) for the other agents, both logged in (run `codex` and `claude` once). To use only one of them, see [Configuration](#️-configuration)
- `git` 2.31 or later with your `user.name` and `user.email` set
- [`gh`](https://cli.github.com), logged in, only for GitHub PRs
- [Bun](https://bun.sh) 1.4 or later, only to build ws

Build and install it:

```bash
git clone https://github.com/shaunchander/ws && cd ws
bun install && bun run build
dist/install.sh
```

This puts `ws` in `~/.local/bin` and lists anything your machine is missing. `FAIL supervisor` is normal until you start one. If it says `ws` is not on your PATH, add `~/.local/bin` to it. Run `ws doctor` to check again.

Then open a Herdr or Rex pane and start your supervisor:

```bash
ws supervisor
```

🎉 Now say what you want done:

> Fix the login redirect in ~/code/web. Open the manager in my "web" space.

> Which of our services still use the old auth library? No code changes, just an answer.

> [!WARNING]
> By default, managers, coders and reviewers run Claude Code in `auto` permission mode, so they run commands without asking you each time. The supervisor runs Codex with `--approve-for-me`, where an automatic review answers approval requests instead of you. Change `command` in the [configuration](#️-configuration) if you want something stricter.

### Which agents use ws?

Only the ones you ask to. Installing `ws` adds one command and changes nothing about your other agents.

- **Start a supervisor:** run `ws supervisor` in a Herdr or Rex pane. It opens the agent and tells it its role.
- **Use an agent that's already open in a pane:** tell it "You are the supervisor. Run `ws guide supervisor` and follow it."
- **Managers, coders and reviewers:** `ws` opens these itself and gives each one its instructions.

Use one supervisor at a time. Messages go to the last one registered.

### Herdr and Rex on one machine

ws uses the one whose pane you call it from. Outside both, such as `ws web` in another terminal, it uses the one that is installed, or Herdr if both are. In Rex, a "space" is a session: name one with `--space`.

Finish each workstream where it started. From the other one, its agents show as unknown, and ws will not message, replace or stop them. To see Rex agents on the dashboard when you have both, run `ws web --stop`, then `ws web` in a Rex pane.

## 📘 Documentation

### How it works

```
you → supervisor → one manager per workstream → one coder and one reviewer per checkout
```

- **Workstream:** one outcome, with one manager. It only needs a name and a Herdr space or Rex session. Repos, PRs, tickets and goals are optional and can be added later.
- **Checkout:** one branch of one repo, in its own git worktree.

Each checkout moves through four steps:

| Step | What it means |
|---|---|
| `plan` | the manager has a plan |
| `review` | a reviewer passed one exact commit |
| `ready` | the PR is at that same commit, ready for you to merge |
| `done` | you merged it, and the workstream is closed |

A manager can skip the review on small work it does alone. Work without a repo has no steps: it stays `open` until it's done. The exact rules are in [`docs/spec.md`](docs/spec.md).

### When an agent needs you

A manager that needs a decision escalates it to your supervisor. That workstream can't pass a step, launch an agent or close until you answer. Just reply to the supervisor in plain words.

### Checking in

Ask your supervisor, or look for yourself:

| Command | What it shows |
|---|---|
| `ws ls` | open workstreams, with what needs attention first |
| `ws show <name>` | one workstream: its checkouts, agents and latest events |
| `ws web` | the dashboard at [`localhost:4747`](http://localhost:4747): every agent on one tree, live |

`ws web` starts the dashboard in the background and gives you your terminal back. Run it again and it points you to the one already running. `ws web --stop` stops it. It never starts by itself, so run `ws web` again after a restart or an update.

The dashboard has no login and is only served on your machine. Do not run it on a machine that other people log in to: they could read your work and start agents as you. It is built into `ws` and works without internet.

### Picking work back up

Found a bug a week after merging? Tell your supervisor. It reopens the workstream with a new branch and a manager that knows the old PRs and the reason you're back.

### All commands

`ws supervisor` is the only one you need to type. Agents use the rest, and `ws <command> --help` explains each one.

| Who | Commands |
|---|---|
| Supervisor | `ls` `start` `reopen` `tell` `resolve` `project` `config` `doctor` |
| Manager | `launch` `gate` `set` `beat` `escalate` `done` |
| Coder, reviewer | `report` |
| Anyone | `guide` `show` `ask` `web` |

## ⚙️ Configuration

Everything is optional. Ask your supervisor to change a setting, or edit `~/.ws/ws.toml` yourself and run `ws doctor` to check it:

```toml
user = "Your Name"       # what agents call you
branch_prefix = "you"    # default: your first name from git

[agents.coder]
model = "claude-opus-5-6"
command = ["claude", "--permission-mode", "auto", "--model", "{model}"]
```

| Key | Default | Meaning |
|---|---|---|
| `user` | "the user" | your name in briefs |
| `branch_prefix` | your first name in git | the start of each branch name |
| `worktrees` | `~/.herdr/worktrees` | where checkouts go |
| `stale_minutes` | `60` | quiet time before `ws ls` flags a workstream |
| `[agents.<role>]` | GPT-6.3 Astra in Codex for the supervisor, Claude Opus 5.6 in Claude Code for the rest, all at medium effort | `model` and `command` for the `supervisor`, `manager`, `coder` or `reviewer` |

No Codex? Run the supervisor in Claude Code:

```toml
[agents.supervisor]
model = "claude-opus-5-6"
command = ["claude", "--model", "{model}"]
```

[`ws.example.toml`](ws.example.toml) sets up a Codex manager and an OpenCode coder.

- **Extra tools:** list them per role in `~/.ws/agents.md`. Start from [`agents.example.md`](agents.example.md).
- **Your own way of working:** `ws project set <client> <harness>` names the skills a client's managers follow. Use `workers` as the client to set it for every coder and reviewer.

## 🔄 Update

```bash
git pull && bun install && bun run build
dist/install.sh
ws web
```

Your data stays where it is, and running agents keep working.

## 🩹 When something is off

- **`ws doctor` first.** It checks every tool ws needs and says how to fix what is missing.
- **A new agent just sits there.** Look in its pane. Claude Code may be asking whether to trust a new folder, or asking you to log in.
- **ws can't tell whether an agent is alive.** After Rex restarts, a pane can come back with only a shell. If the agent does not return, close that pane and retry.
- **`command not found` in a pane, but not in your terminal.** Herdr reads your PATH from your login shell, so set it in `~/.zprofile` and not only in `~/.zshrc`. Then run `hc server restart --fresh` in a terminal outside Herdr. Running agents stay alive.
- **Agents ask before every command.** Your Claude plan, model or organization may not allow `auto` permission mode.
- **A new branch starts from the wrong place.** It starts from whatever the repo has checked out. Tell the supervisor which branch to start from.

## 🗑️ Uninstall

```bash
ws web --stop
rm ~/.local/bin/ws
```

Your history and settings stay in `~/.ws`, and checkouts stay in `~/.herdr/worktrees`. Delete `~/.ws` to remove your history too.

## 🛠️ Contributing

[`docs/spec.md`](docs/spec.md) has the exact workflow, command, dashboard and settings rules. Keep it and this file in step with the code. `bun run test` runs every test.

### Source layout

Each folder answers one question, listed top down.

```
src/
├── main.ts               starts ws: picks Herdr or Rex, and SQLite, runs one command
├── cli/                  WHAT CAN I TYPE?
│   ├── commands.ts       every command: its arguments, its help, the service it calls
│   └── output.ts         how a result prints
├── web/                  the dashboard
│   ├── index.ts          the server; index.html is the page
│   ├── app.ts            the page's browser code
│   ├── canvas.ts         the tree: its layout, cards and camera
│   └── view.ts           what the page shows, worked out from ws's data
├── services/             WHAT ARE THE RULES?
│   ├── workstreams.ts    start, reopen, show, done
│   ├── agents.ts         launching a manager, coder or reviewer
│   ├── gates.ts          plan → review → ready, and what done checks
│   ├── messages.ts       beat, report, escalate, resolve, tell, ask, supervisor
│   └── reports.ts        ls, doctor
├── briefs/               WHAT IS EACH AGENT TOLD?
│   ├── supervisor.ts
│   ├── manager.ts
│   ├── coder.ts          also the slice template
│   ├── reviewer.ts
│   └── shared.ts         the lines they have in common
├── database/             WHAT DO WE REMEMBER?
│   ├── connection.ts     opens SQLite, creates the tables, upgrades an old database
│   └── models.ts         every query
├── runtime/              WHERE DO AGENTS RUN?
│   ├── adapter.ts        the interface: what ws needs from a runtime
│   ├── herdr.ts          every hc and herdr-app call
│   └── rex.ts            every rex call
├── config/               WHAT CAN BE CHANGED?
│   ├── settings.ts       ws.toml
│   └── tools.ts          agents.md
├── domain/               WHAT WORDS DO WE USE?
│   ├── types.ts          roles, gates, workstream, checkout, agent, event
│   └── errors.ts         the failures ws reports
├── lib/
│   ├── shell.ts          runs a program
│   ├── agent-cli.ts      reads the agent CLIs: startup questions, context use
│   └── helpers.ts        small helpers
└── tests/
    └── index.ts          every test
```

#### Boundaries

```
main → cli → web → services → briefs, database, runtime, config → lib → domain
```

Imports only go down this line, never up. Skipping a level is fine: `ws config` reads `config/` directly. Two rules narrow it further:

- Folders on the same level do not import each other, except that `briefs/` uses the adapter's type for the runtime's wording.
- Only `main.ts` picks the runtime and opens the database. Everything else sees the `Adapter` interface.

Tests enforce the import rules, and that the tree above matches the files.

#### One command, end to end

`ws gate 3 review --sha abc123`:

1. `main.ts` hands the words to `cli/commands.ts`, which checks them and calls `recordGate`.
2. `services/gates.ts` applies the rules: no open escalation, a plan exists, `abc123` is a real commit.
3. `database/models.ts` saves the event.
4. The result goes back up, and `cli/output.ts` prints it.

#### Where a change goes

| To | Edit |
|---|---|
| add a command | an entry in `cli/commands.ts` and a function in `services/`, plus a query in `database/models.ts` if it needs one |
| change what an agent is told | that role's file in `briefs/` |
| change a rule | `services/gates.ts` for gates, `services/agents.ts` for launches |
| add a setting | `config/settings.ts`, then the Configuration table above, `docs/spec.md` and `ws.example.toml` |
| add a column | `database/connection.ts`, as a step that is safe to repeat, and `domain/types.ts` |
| run agents somewhere other than Herdr or Rex | a new file in `runtime/` that implements `Adapter`, its name in `main.ts`, and its addresses in the other adapters' `live` |

ws uses [Effect](https://effect.website) lightly: its command line, its SQLite client and its typed errors. The only service of our own is `Adapter`; everything else is a plain function.

A database from before version 1 is upgraded on first use, after a copy is saved next to it as `workstreams.db.before-v1`. To go back, restore that copy: older versions do not know the new gate name.
