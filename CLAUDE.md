# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

`ws` runs coding agents in one fixed shape. docs/spec.md is the spec for the workflow, commands, dashboard and settings; README.md is the user guide, and has the file tree and where each kind of change goes. Read both before changing behavior, and keep them in step with the code.

## Commands

- `bun install` once. Effect 4.2.1 is pinned exactly.
- Run from source: `bun src/main.ts <command>`. This uses your real database: set `WS_DB` to a scratch file first.
- All tests: `bun run test`. Plain `bun test` finds nothing, because the file is not named `*.test.ts`.
- One test: `bun test ./src/tests/index.ts -t "whole workflow"`
- Typecheck: `bun run typecheck`. Format: `bun run format`
- Build and install: `bun run build`, then `dist/install.sh`. The installed binary does not pick up source edits.

## Rules

- **Keep it basic.** One workflow, plain code, and one runtime at a time. Add no command, flag, setting or layer without a present need, and prefer telling the caller what to do over recovering automatically.
- **File tree**: a new source file goes in the folder whose question it answers, and in the README tree; a test compares them.
- **Effect, lightly**: use its CLI, its SQL client (`sql` templates, in `src/database/` only) and typed errors. `Adapter` is the only service of our own: everything else is a plain function. Imports only go down the line in README "Boundaries"; a test enforces it.
- **The adapter owns the runtime**: only `src/runtime/herdr.ts` names `hc`, `herdr-app` or `HC_TERMINAL_ID`, and only `src/runtime/rex.ts` names `rex` or `REX_BLOCK`. `main.ts` picks one. `Adapter` methods are intents, not runtime calls.
- **Errors**: fail with `fail("…")`, a `WsError` printed as `ws: <message>` with exit 1. Say what to do next. Anything else is a bug and crashes.
- **Messages** are saved, then sent once. There is no queue and no retry: the result tells the caller what to do instead.
- **Agents are disposable.** What the next agent needs must be saved as an event and reach its brief, never live only in a terminal.
- **Liveness** is never stored. `Adapter.live` is `null` when the runtime does not answer, and answers `null` for one terminal it cannot judge. Both must stop destructive actions and never count as dead.
- **GitHub is asked before a write transaction**, and what may have changed meanwhile is checked again inside it.
- **Launches** hold a row in `launching`, so two commands cannot open the same agent, and cannot be stopped between opening an agent and recording it.
- **Schema changes** are additive and safe to repeat, in `src/database/connection.ts`: real databases exist.
- **Briefs name stages, never skills**, and every `ws` command they mention must exist: a test checks.
- **The dashboard takes few actions**: start, revive, wind down, tell, resolve and show an agent (`Actions` in `src/web/index.ts`). Each is a POST that calls a service and must pass `act`. Never add one that stops an agent, forces a close or passes a gate. `src/web/app.css` uses shadcn variables only; `theme.css` sets them.

## Tests

The tests run the real CLI, services, database and both adapters over one fake `machine` that replaces `src/lib/shell.ts`; Git is real. `ws(...)` runs a command, `err(...)` returns its error message, and `machine.on` steps in just before an outside command. Briefs are snapshots: a changed snapshot is changed agent behavior, so say why in the commit.
