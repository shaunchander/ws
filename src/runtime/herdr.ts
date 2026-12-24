// The Herdr runtime: every `hc` and `herdr-app` call, and all Herdr wording, live here.
// A manager is the first terminal of a new Herdr tab; its workers are panes in that tab.
import { Effect, Layer } from "effect";
import { AGENT_STATES, type AgentState, type Worker, type Usage } from "../domain/types";
import type { WsError } from "../domain/errors";
import { fail, firstLine } from "../lib/helpers";
import { Adapter, type AdapterText, type Runtime } from "./adapter";
import { startupQuestion, usageOfProcess } from "../lib/agent-cli";
import { sh } from "../lib/shell";

const text: AdapterText = {
  name: "Herdr",
  space: "Herdr space",
  pane: "Herdr pane",
  down: "hc ls failed: ws doctor says why",
  read: (t) => `hc read ${t}`,
  managerRules: `- Workers open as panes in your tab. Use \`hc wait\` (one wait per call), \`hc read\` and \`hc send\` with them.
- Never run terminal.show or anything else that moves the user's view, and never close your own tab: ws marks it [DONE] and the user closes it.`,
  supervisorRules: `- Never open a manager or its tab by hand. Keep the user's tab selected; never run terminal.show.
- hc kill / hc rm only terminals you launched: never the user's session, or a manager they are steering. Leave the Herdr core running.`,
};

// Another Herdr version can answer in another shape. Read as it is, every agent would look dead.
const TESTED = "herdr-app 0.1.21 and hc 0.1.23";
const unexpected = fail(
  `Herdr answered in a way ws does not know: ws was tested with ${TESTED}, so update both and ws`,
);
const json = (s: string): Effect.Effect<any, WsError> =>
  Effect.try({ try: () => JSON.parse(s), catch: () => undefined }).pipe(Effect.catch(() => unexpected));
const listOf = (all: unknown, keys: string[]) =>
  Array.isArray(all) && all.every((x) => keys.every((k) => x?.[k] !== undefined))
    ? Effect.succeed(all as any[])
    : unexpected;

const hc = (...args: string[]) => sh("hc", ...args);
const app = (command: string, args: object): Effect.Effect<any, WsError> =>
  sh("herdr-app", "do", command, JSON.stringify(args)).pipe(Effect.flatMap(json));
const terminals = hc("ls", "--json").pipe(
  Effect.flatMap(json),
  Effect.flatMap((d) => listOf(d?.terminals, ["address", "state"])),
  Effect.map((all) => all.filter((t) => t.state === "live")),
);
const spaces = sh("herdr-app", "ls").pipe(
  Effect.flatMap(json),
  Effect.flatMap((d) => listOf(d?.spaces, ["id", "tabs"])),
);
const findSpace = (space: string) =>
  spaces.pipe(Effect.map((all) => all.find((s) => s.id === space || s.name === space)));
const tabs = spaces.pipe(Effect.map((all) => all.flatMap((s: any) => s.tabs as any[])));
const paneOf = (all: any[], terminal?: string) =>
  all.flatMap((tab) => tab.terminals).find((x: any) => x.terminal === terminal)?.pane;
const quietly = <A, E>(e: Effect.Effect<A, E>) => Effect.ignoreCause(e); // a label is never worth losing a terminal over

// Terminal -> its foreground process -> its context use.
const usageOf = (terminal: string) =>
  hc("get", terminal, "--json").pipe(
    Effect.flatMap(json),
    Effect.flatMap((t) => usageOfProcess(Number(t.foreground?.pid))),
    Effect.catchCause(() => Effect.succeed(undefined)), // one unreadable agent must not hide the others
  );

const HerdrLive = Layer.succeed(Adapter, {
  text,
  self: Effect.sync(() => process.env.HC_TERMINAL_ID || undefined),
  live: terminals.pipe(
    Effect.map((all) => {
      const live = new Set<string>(all.map((t) => t.address));
      return (t: string) => (t.startsWith("block:") ? null : live.has(t)); // a block is Rex's
    }),
    Effect.catchCause(() => Effect.succeed(null)),
  ),
  states: terminals.pipe(
    Effect.map((all) => {
      const known = all.filter((t) => AGENT_STATES.includes(t.status));
      return Object.fromEntries(known.map((t) => [t.address, t.status])) as Record<string, AgentState>;
    }),
  ),
  // Only Claude Code on this machine: another machine's terminals have a "/" in their address.
  usage: terminals.pipe(
    Effect.map((all) => all.filter((t) => t.agent === "claude-code" && !t.address.includes("/"))),
    Effect.flatMap((all) =>
      Effect.forEach(all, (t) => usageOf(t.address).pipe(Effect.map((u) => [t.address as string, u] as const)), {
        concurrency: 8,
      }),
    ),
    Effect.map((rows) => Object.fromEntries(rows.filter(([, u]) => u)) as Record<string, Usage>),
  ),
  health: Effect.gen(function* () {
    const check = (name: string, e: Effect.Effect<string, unknown>) =>
      e.pipe(
        Effect.map((detail) => ({ name, ok: true, detail })),
        Effect.catchCause((c) =>
          Effect.succeed({
            name,
            ok: false,
            detail: firstLine(c).replace(
              "is it installed and on PATH?",
              "install Herdr from https://herdr.dev, or Rex from https://www.superlogical.com/rex",
            ),
          }),
        ),
      );
    return [
      yield* check("hc", terminals.pipe(Effect.map((all) => `${all.length} live terminals`))),
      yield* check("herdr", spaces.pipe(Effect.map((all) => `${all.length} spaces`))),
    ];
  }),
  send: (t, message) => Effect.asVoid(hc("send", t, message)),
  stop: (t) =>
    hc("kill", t).pipe(
      Effect.andThen(quietly(hc("rm", t))),
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    ),
  // One look, a few seconds in. shortcut: a dialog that appears later is missed, and the user sees it in the pane.
  stuck: (t) =>
    Effect.sleep("4 seconds").pipe(
      Effect.andThen(hc("read", t, "--lines", "40")),
      Effect.map(startupQuestion),
      Effect.catchCause(() => Effect.succeed(null)),
    ),
  spaces: spaces.pipe(Effect.map((all) => [...new Set(all.map((s) => s.name as string).filter(Boolean))])),
  // Bare herdr-app raises the window. The agent is shown already, so a window that stays behind is no failure.
  show: (t) => app("agent.focus", { terminal: t }).pipe(Effect.andThen(quietly(sh("herdr-app")))),
  hasSpace: (space) => findSpace(space).pipe(Effect.map(Boolean)),
  openManager: ({ space, name, cwd, argv }) =>
    Effect.gen(function* () {
      const s = (yield* findSpace(space)) ?? (yield* fail(`no Herdr space "${space}"`));
      const terminal: string = (yield* app("tab.new", { space: s.id, name, folder: cwd, focus: false, argv })).terminal;
      yield* quietly(
        Effect.gen(function* () {
          yield* app("pane.rename", { pane: paneOf(yield* tabs, terminal), name: "Manager" });
        }),
      );
      return terminal;
    }),
  // The first worker splits the manager's pane to the right; later ones split the newest worker's pane down.
  openWorker: ({
    manager,
    workers,
    role,
    cwd,
    argv,
  }: {
    manager?: string;
    workers: string[];
    role: Worker;
    cwd: string;
    argv: string[];
  }) =>
    Effect.gen(function* () {
      const all = yield* tabs,
        worker = workers.find((t) => paneOf(all, t));
      const target =
        paneOf(all, worker ?? manager) ??
        (yield* fail("the manager has no Herdr pane to open workers beside: stop it, then run ws start again"));
      // pane.split has no folder argument, so the shell enters the worktree first.
      const r = yield* app("pane.split", {
        pane: target,
        direction: worker ? "down" : "right",
        argv: ["sh", "-c", 'cd "$0" && exec "$@"', cwd, ...argv],
      });
      yield* quietly(app("pane.rename", { pane: r.pane, name: role === "coder" ? "Coder" : "Reviewer" }));
      return r.terminal as string;
    }),
  markDone: (manager, name) =>
    Effect.gen(function* () {
      const tab = (yield* tabs).find((t) => t.terminals.some((x: any) => x.terminal === manager));
      if (!tab) return false;
      if (!tab.name?.startsWith("[DONE]")) yield* app("tab.rename", { id: tab.id, name: `[DONE] ${tab.name ?? name}` });
      return true;
    }).pipe(Effect.catchCause(() => Effect.succeed(false))),
});

export const herdr: Runtime = {
  layer: HerdrLive,
  here: () => Boolean(process.env.HC_TERMINAL_ID),
  server: "herdr-core",
  installed: () => Bun.which("hc") !== null,
};
