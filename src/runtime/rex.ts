// The Rex runtime: every `rex` call, and all Rex wording, live here. Written for rex 1.0.1, which has less than its online
// docs say: check `rex <command> --help` and `rex api describe`.
// A manager is the first pane of a new Rex tab; its workers are panes in that tab. A terminal's address is its block ID.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { AGENT_STATES, type AgentState, type Usage } from "../domain/types";
import { WsError } from "../domain/errors";
import { fail, firstLine } from "../lib/helpers";
import { startupQuestion, usageOfProcess } from "../lib/agent-cli";
import { sh } from "../lib/shell";
import { Adapter, type AdapterText, type Runtime } from "./adapter";

const text: AdapterText = {
  name: "Rex",
  space: "Rex session",
  pane: "Rex pane",
  down: "Rex did not answer: ws doctor says why",
  read: (t) => `rex capture -s ${t} -b ${t} --trim`,
  managerRules: `- Workers open as panes in your tab. Their reports arrive here as messages, so end your turn instead of waiting. To look at one: \`rex capture -s <terminal> -b <terminal> --trim\`, with both options. \`rex wait\` waits until an agent exits, not until its turn ends.
- Never focus, zoom or switch anything in Rex: that moves the user's view. Never close your own tab: ws marks it [DONE] and the user closes it.
- Never type into a worker that waits at a prompt: Enter would accept what it asks.`,
  supervisorRules: `- Never open a manager or its tab by hand. Never focus, zoom or switch anything in Rex: that moves the user's view.
- Close only panes you opened: never the user's, or a manager they are steering. Never rename a Rex session: ws finds it by name. Leave the Rex server running.`,
};

// Only Rex's own panes have rex on PATH. On a Mac it is inside the app.
const inApp = "Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
const program = () =>
  Bun.which("rex") ?? ["/Applications", join(homedir(), "Applications")].map((d) => join(d, inApp)).find(existsSync);

// Never starts a server: a new one has no panes, so every agent would look dead.
const rex = (...args: string[]) =>
  sh(program() ?? "rex", "--autostart=false", ...args).pipe(
    Effect.mapError(
      (e) =>
        new WsError({
          message: e.message.startsWith("cannot run")
            ? "cannot run rex: install Rex from https://www.superlogical.com/rex"
            : `Rex: ${e.message.replace(/^.*? failed: (Error: )?/s, "")}`,
        }),
    ),
  );
// Another Rex version can answer in another shape. Read as it is, every agent would look dead.
const unexpected = fail(
  "Rex answered in a way ws does not know: ws was tested with rex 1.0.1, so update both Rex and ws",
);
const json = (s: string): Effect.Effect<any, WsError> =>
  Effect.try({ try: () => JSON.parse(s), catch: () => undefined }).pipe(Effect.catch(() => unexpected));
const quietly = <A, E>(e: Effect.Effect<A, E>) => Effect.ignoreCause(e); // a label is never worth losing a terminal over
// A block is only found from inside its own session, and its ID also names that session.
const at = (block: string) => ["-s", block, "-b", block];

// Every terminal in one call. A session can only be read once attached. A process that cannot be read is left out.
const SNAPSHOT = `
local T = "com.superlogical.terminal"
local out = {}
for _, s in ipairs(assert(assert(rex.call("session.list")).sessions, "no sessions field")) do
  local id = s.session_id
  assert(rex.call("session.attach", { session_id = id }))
  local tabs = {}
  for _, w in ipairs(assert(rex.call("session.view", { session_id = id })).windows or {}) do tabs[w.window_id] = w.label end
  for _, b in ipairs(assert(assert(rex.call("session.list_blocks", { session_id = id })).blocks, "no blocks field")) do
    if assert(b.creator_name, "no creator_name field") == T then
      local on = { session_id = id, block_id = b.block_id }
      out[#out + 1] = {
        id = b.block_id, session = id, window = b.window_id, tab = tabs[b.window_id],
        process = rex.call(T .. ".process", on), status = rex.call(T .. ".program_status", on),
      }
    end
  end
end
return { blocks = out }`;
// Pastes a message and presses Enter, unless the agent waits at a prompt: there Enter would accept what it asks.
const SEND = `
local id, on = rex.args.block, { session_id = rex.session_id, block_id = rex.args.block }
local T = "com.superlogical.terminal"
assert(rex.call("session.attach", { session_id = rex.session_id }))
for _, r in pairs(assert(rex.call(T .. ".program_status", on)).records or {}) do
  if r.state == "blocked" then error("the agent waits at a prompt", 0) end
end
assert(rex.call("block.event", { session_id = rex.session_id, block_id = id, event = { type = "paste", payload = { text = rex.args.text } } }))
assert(rex.call(T .. ".write", { session_id = rex.session_id, block_id = id, args = { data = "\\r" } }))`;

type Process = { pid: number; name: string };
type Block = {
  id: string;
  session: string;
  window?: string;
  tab?: string;
  process?: { foreground?: Process; child?: Process; ancestors?: Process[]; last_exit?: object | null };
  status?: { records?: { id?: string; state: string; app?: string }[] };
};
// Lua writes an empty list as {}.
const list = <A>(v: A[] | object | null | undefined): A[] => (Array.isArray(v) ? v : []);
const blocks = rex("do", "-e", SNAPSHOT).pipe(
  Effect.flatMap(json),
  Effect.flatMap((d) => {
    const all = list<Block>(d?.blocks);
    return d?.blocks && all.every((b) => b.id?.startsWith("block:") && b.session) ? Effect.succeed(all) : unexpected;
  }),
);
const sessions = rex("session", "ls", "--json").pipe(
  Effect.flatMap(json),
  Effect.map((d) => list<{ session_id: string; label: string }>(d?.sessions)),
);
const findSession = (space: string) =>
  sessions.pipe(Effect.map((all) => all.find((s) => s.session_id === space || s.label === space)));

const SHELL = /^-?(login|sh|bash|zsh|fish|dash|ash|ksh|mksh|oksh|pdksh|yash|nu)$/; // macOS runs a login shell under login
// After a server restart an agent's pane comes back with a plain shell, and Claude Code may resume in it a moment later.
// So a bare shell is neither alive (a message would run as commands) nor dead (a second agent could be opened).
// Anything else in a pane that began as a shell could be the user's own git or vim: there, an agent has to report itself.
const alive = ({ process: p, status }: Block) => {
  if (p?.last_exit) return false;
  if (!p?.foreground) return null;
  if (p.child && SHELL.test(p.child.name) && !list(status?.records).length) return null;
  return [p.foreground, ...list(p.ancestors), ...(p.child ? [p.child] : [])].every((x) => SHELL.test(x.name))
    ? null
    : true;
};
// What the program itself reports. Its parts have records of their own, with an id.
const root = (b: Block) => list(b.status?.records).find((r) => !r.id);
const stateOf = (b: Block) => (list(b.status?.records).some((r) => r.state === "blocked") ? "blocked" : root(b)?.state);

// Opens a pane without moving the user's view.
const run = (label: string, cwd: string, argv: string[], ...where: string[]) =>
  rex("run", ...where, "--focus=false", "--cwd", cwd, "--label", label, "--json", "--", ...argv).pipe(
    Effect.flatMap(json),
    Effect.flatMap((r) =>
      r?.block_ids?.[0] ? Effect.succeed(r as { block_ids: string[]; window_id?: string }) : unexpected,
    ),
  );

const RexLive = Layer.succeed(Adapter, {
  text,
  self: Effect.sync(() => process.env.REX_BLOCK || undefined),
  live: blocks.pipe(
    Effect.map((all) => {
      const known = new Map(all.map((b) => [b.id, alive(b)]));
      return (t: string) => (t.startsWith("block:") ? (known.has(t) ? known.get(t)! : false) : null);
    }),
    Effect.catchCause(() => Effect.succeed(null)),
  ),
  states: blocks.pipe(
    Effect.map((all) => {
      const known = all
        .map((b) => [b.id, stateOf(b)] as const)
        .filter(([, s]) => AGENT_STATES.includes(s as AgentState));
      return Object.fromEntries(known) as Record<string, AgentState>;
    }),
  ),
  usage: blocks.pipe(
    Effect.map((all) => all.filter((b) => root(b)?.app === "claude-code" && b.process?.foreground)),
    Effect.flatMap((all) =>
      Effect.forEach(
        all,
        (b) => usageOfProcess(b.process!.foreground!.pid).pipe(Effect.map((u) => [b.id, u] as const)),
        {
          concurrency: 8,
        },
      ),
    ),
    Effect.map((rows) => Object.fromEntries(rows.filter(([, u]) => u)) as Record<string, Usage>),
  ),
  health: blocks.pipe(
    Effect.map((all) => [{ name: "rex", ok: true, detail: `${all.length} terminals` }]),
    Effect.catchCause((c) => Effect.succeed([{ name: "rex", ok: false, detail: firstLine(c) }])),
  ),
  send: (t, message) =>
    Effect.asVoid(rex("do", "-s", t, "-e", SEND, "--args", JSON.stringify({ block: t, text: message }))),
  stop: (t) =>
    rex("block", "close", "-s", t, t).pipe(
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    ),
  // One look, a few seconds in. shortcut: a dialog that appears later is missed, and the user sees it in the pane.
  stuck: (t) =>
    Effect.sleep("4 seconds").pipe(
      Effect.andThen(rex("capture", ...at(t), "--trim")),
      Effect.map((screen) => startupQuestion(screen.split("\n").slice(-40).join("\n"))),
      Effect.catchCause(() => Effect.succeed(null)),
    ),
  spaces: sessions.pipe(Effect.map((all) => [...new Set(all.map((s) => s.label).filter(Boolean))])),
  // rex focus picks the pane inside its session; the app is then asked to go to that session, and to come to the front.
  show: (t) =>
    Effect.gen(function* () {
      const b = (yield* blocks).find((x) => x.id === t) ?? (yield* fail(`no Rex pane ${t}`));
      yield* rex("focus", "-s", t, t);
      yield* rex("do", "session.select", `session_id=${b.session}`, ...(b.window ? [`window_id=${b.window}`] : []));
      yield* quietly(rex("app"));
    }),
  hasSpace: (space) => findSession(space).pipe(Effect.map(Boolean)),
  openManager: ({ space, name, cwd, argv }) =>
    Effect.gen(function* () {
      const s = (yield* findSession(space)) ?? (yield* fail(`no Rex session "${space}"`));
      const r = yield* run("Manager", cwd, argv, "-s", s.session_id);
      if (r.window_id) yield* quietly(rex("window", "rename", "-s", s.session_id, r.window_id, name));
      return r.block_ids[0];
    }),
  // The first worker splits the manager's pane to the right; later ones split the newest worker's pane down.
  openWorker: ({ manager, workers, role, cwd, argv }) =>
    Effect.gen(function* () {
      const placed = new Set((yield* blocks).filter((b) => b.window).map((b) => b.id)),
        worker = workers.find((t) => placed.has(t)),
        target =
          worker ??
          (manager && placed.has(manager)
            ? manager
            : yield* fail("the manager has no Rex pane to open workers beside: stop it, then run ws start again"));
      const split = `--split=${worker ? "below" : "right"}`;
      const r = yield* run(role === "coder" ? "Coder" : "Reviewer", cwd, argv, ...at(target), split);
      return r.block_ids[0];
    }),
  markDone: (manager, name) =>
    Effect.gen(function* () {
      const b = (yield* blocks).find((x) => x.id === manager);
      if (!b?.window) return false;
      if (!b.tab?.startsWith("[DONE]"))
        yield* rex("window", "rename", "-s", b.session, b.window, `[DONE] ${b.tab ?? name}`);
      return true;
    }).pipe(Effect.catchCause(() => Effect.succeed(false))),
});

export const rexRuntime: Runtime = {
  layer: RexLive,
  here: () => Boolean(process.env.REX_BLOCK),
  server: "rex",
  installed: () => program() !== undefined,
};
