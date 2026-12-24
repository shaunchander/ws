// What should exist (SQLite) against what runs (the adapter), and whether this machine is set up.
import { existsSync } from "node:fs";
import { Effect } from "effect";
import { Adapter, type Check } from "../runtime/adapter";
import { agentsFile, readTools } from "../config/tools";
import { configFile, programOf, settings } from "../config/settings";
import { WORKERS, type Status, type Workstream } from "../domain/types";
import { fail, firstLine, now } from "../lib/helpers";
import {
  agentsOf,
  currentCheckouts,
  latestEvents,
  listWorkstreams,
  openEscalations,
  projects,
  statusOf,
  supervisor,
} from "../database/models";
import { sh } from "../lib/shell";

// A workstream is as far as its least advanced current checkout. Without one it has no gates: it is open, then done.
export const overall = (w: Workstream, statuses: Status[]) =>
  w.closed_at ? "done" : ((["new", "plan", "review", "ready"] as const).find((s) => statuses.includes(s)) ?? "open");

export const ls = Effect.fnUntraced(function* (all: boolean) {
  const ad = yield* Adapter,
    live = yield* ad.live,
    stale = (yield* settings).stale_minutes * 60_000,
    t = yield* now;
  const attention: object[] = [],
    workstreams = [];
  for (const w of yield* listWorkstreams(all)) {
    const checkouts: { id: number; repo: string; pr: string | null; status: Status }[] = [];
    for (const c of yield* currentCheckouts(w.id))
      checkouts.push({ id: c.id, repo: c.repo, pr: c.pr, status: yield* statusOf(c.id) });
    const status = overall(
      w,
      checkouts.map((c) => c.status),
    );
    const agents = (yield* agentsOf(w.id)).map((a) => ({
      role: a.role,
      terminal: a.terminal,
      checkout_id: a.checkout_id,
      live: live ? live(a.terminal) : null,
    }));
    for (const e of yield* openEscalations(w.id))
      attention.push({ kind: "escalation", ws: w.name, id: e.id, note: e.note });
    for (const a of agents)
      if (a.live === false) attention.push({ kind: "dead-agent", ws: w.name, role: a.role, terminal: a.terminal });
    const last = (yield* latestEvents(w.id, 1))[0]?.at ?? w.created_at;
    if (!w.closed_at && status !== "ready" && t - last > stale)
      attention.push({ kind: "stale", ws: w.name, idle_min: Math.round((t - last) / 60_000) });
    workstreams.push({ name: w.name, client: w.client, status, goal: w.goal, agents, checkouts });
  }
  return { liveness: live ? "known" : `unknown (${ad.text.down})`, attention, workstreams };
});

// What each running agent is doing, and how full its context is.
export const states = Effect.gen(function* () {
  return yield* (yield* Adapter).states;
});
export const spaces = Effect.gen(function* () {
  return yield* (yield* Adapter).spaces;
});
export const usage = Effect.gen(function* () {
  return yield* (yield* Adapter).usage;
});

export const which = Effect.fnUntraced(function* (bin: string) {
  return (yield* sh("sh", "-c", 'command -v "$0"', bin).pipe(
    Effect.catch(() => fail(`${bin} is not on PATH: install it`)),
  )).trim();
});
// Everything ws needs on this machine, each failure with its fix.
export const doctor = Effect.gen(function* () {
  const ad = yield* Adapter,
    live = yield* ad.live,
    me = yield* supervisor,
    rows = yield* projects;
  const check = <R>(name: string, e: Effect.Effect<string, unknown, R>) =>
    e.pipe(
      Effect.map((detail): Check => ({ name, ok: true, detail })),
      Effect.catchCause((c) => Effect.succeed<Check>({ name, ok: false, detail: firstLine(c) })),
    );
  const file = yield* configFile,
    tools = yield* agentsFile;
  const programs = yield* settings.pipe(
    Effect.map((s) => [...new Set(Object.values(s.agents).map((a) => programOf(a.command)))]),
    Effect.catch(() => Effect.succeed([] as string[])),
  );
  const checks: Check[] = [
    yield* check("ws", which("ws")), // agents call it by name
    yield* check("git", which("git")),
    yield* check(
      "gh",
      which("gh").pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
        Effect.flatMap((installed) =>
          installed
            ? sh("gh", "auth", "status").pipe(
                Effect.as("logged in"),
                Effect.catch(() => fail("not logged in: gh auth login")),
              )
            : Effect.succeed("not installed: only needed for GitHub PRs"),
        ),
      ),
    ),
    ...(yield* ad.health),
    yield* check("settings", settings.pipe(Effect.as(existsSync(file) ? file : "defaults (ws config shows them)"))),
  ];
  for (const p of programs) checks.push(yield* check(p, which(p)));
  if (existsSync(tools))
    checks.push(yield* check("tools", readTools.pipe(Effect.map((all) => `${all.length} rows in ${tools}`))));
  checks.push(
    yield* check(
      "supervisor",
      !me
        ? fail(`none: type ws supervisor in a ${ad.text.pane}`)
        : live && live(me) === null
          ? fail(
              `can't tell whether ${me} is running. If it runs in another runtime, leave it: a new one here would replace it. If its pane shows only a shell, type ws supervisor there`,
            )
          : live && !live(me)
            ? fail(`${me} is not running: type ws supervisor in a ${ad.text.pane}`)
            : Effect.succeed(me),
    ),
    // Optional: without a row, agents follow the repo's AGENTS.md.
    {
      name: "projects",
      ok: true,
      detail:
        rows.map((p) => `${p.name}=${p.harness}`).join(", ") ||
        `none, so agents follow each repo's AGENTS.md (ws project set <client|${WORKERS}> <harness>)`,
    },
  );
  return { ok: checks.every((c) => c.ok), checks };
});
