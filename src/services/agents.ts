// Launching agents: one manager per workstream, one coder and one reviewer per checkout, never two of the same.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { Adapter } from "../runtime/adapter";
import { coderBrief } from "../briefs/coder";
import { managerBrief } from "../briefs/manager";
import { reviewerBrief } from "../briefs/reviewer";
import { argvOf, settings, wtRoot } from "../config/settings";
import { readTools } from "../config/tools";
import { WORKERS, type Event, type Worker, type Workstream } from "../domain/types";
import { fail } from "../lib/helpers";
import { sh } from "../lib/shell";
import {
  addEvent,
  agentIn,
  agentsOf,
  checkout,
  checkoutsOf,
  claimLaunch,
  currentCheckouts,
  dispatchOf,
  eventsOf,
  handoffsOf,
  lastGate,
  openWorkstream,
  projects,
  recordAgent,
  releaseLaunch,
  saveSpace,
} from "../database/models";
import { commit, refuseEscalated } from "./gates";

const harness = (name: string | null) => projects.pipe(Effect.map((all) => all.find((p) => p.name === name)?.harness));
const toolsFor = (role: "manager" | Worker) =>
  readTools.pipe(Effect.map((all) => all.filter((t) => t.role === "all" || t.role === role)));

const lastReport = (handoffs: readonly Event[], role: Worker) =>
  handoffs.findLast((e) => e.kind === "report" && e.note?.startsWith(role));

// Where a workstream without a repo keeps its files. By name only, so filling in the client later does not move it.
const scratchOf = (w: Workstream) => wtRoot.pipe(Effect.map((root) => join(root, "scratch", w.name)));

// The manager's standing orders plus where the work stands, so a relaunched manager resumes.
export const managerBriefOf = Effect.fnUntraced(function* (w: Workstream) {
  const checkouts = [],
    handoffs: Event[] = [];
  const current = yield* currentCheckouts(w.id);
  for (const co of current) {
    const g = yield* lastGate(co.id);
    checkouts.push({ ...co, status: (g?.kind as "plan") ?? ("new" as const), sha: g?.sha ?? null });
    const all = yield* handoffsOf(co.id);
    for (const role of ["coder", "reviewer"] as const) {
      const last = all.findLast((e) => e.note?.startsWith(role));
      const answered = lastReport(all, role);
      if (answered) handoffs.push(answered);
      if (last?.kind === "brief") handoffs.push(last); // asked, and no report yet
    }
  }
  const scratch = yield* scratchOf(w);
  const state = {
    checkouts,
    scratch: !current.length || existsSync(scratch) ? scratch : null,
    delivered: (yield* checkoutsOf(w.id)).filter((co) => !current.some((c) => c.id === co.id)),
    reopened: yield* eventsOf(w.id, "reopen"),
    handoffs,
    steers: yield* eventsOf(w.id, "steer"),
    escalations: yield* eventsOf(w.id, "escalation"),
    beats: (yield* eventsOf(w.id, "beat")).slice(-10),
  };
  return managerBrief(w, dispatchOf(w), state, {
    t: (yield* Adapter).text,
    tools: yield* toolsFor("manager"),
    user: (yield* settings).user,
    harness: w.client === WORKERS ? undefined : yield* harness(w.client),
    workerHarness: yield* harness(WORKERS),
  });
});

// The role's agent if it is running. Unknown is not dead: a second one is never launched on a guess.
const running = Effect.fnUntraced(function* (w: Workstream, role: "manager" | Worker, co: number | null) {
  const adapter = yield* Adapter;
  const live = yield* adapter.live;
  const agent = yield* agentIn(w.id, role, co);
  if (!agent) return null;
  if (!live)
    return yield* fail(`can't tell whether ${role} ${agent.terminal} is alive (${adapter.text.down}), then retry`);
  const alive = live(agent.terminal);
  if (alive === null)
    return yield* fail(
      `can't tell whether ${role} ${agent.terminal} is alive. If it runs in another runtime, run ws from there. If its pane shows only a shell, close that pane, then retry`,
    );
  return alive ? agent.terminal : null;
});

const oneAtATime = Effect.fnUntraced(function* <A, E, R>(job: string, launch: Effect.Effect<A, E, R>) {
  if (!(yield* claimLaunch(job)))
    yield* fail(`another ws command is launching the ${job}: wait for it to finish, then retry`);
  // Uninterruptible: stopping ws between opening an agent and recording it would leave one nobody tracks.
  return yield* launch.pipe(Effect.uninterruptible, Effect.ensuring(Effect.ignore(releaseLaunch(job))));
});

const opened = Effect.fnUntraced(function* (role: "manager" | Worker, terminal: string) {
  const { text, stuck } = yield* Adapter;
  const question = yield* stuck(terminal);
  if (!question) return { role, terminal };
  const warning = `${role} ${terminal} is stuck at startup: "${question}". Look in its ${text.pane}: answer a question there and its brief runs after that; if it could not start, fix that, close it and launch it again`;
  return { role, terminal, warning };
});

export const launchManager = Effect.fnUntraced(function* (w: Workstream, newSpace?: string) {
  const adapter = yield* Adapter;
  const launch = Effect.gen(function* () {
    const alive = yield* running(w, "manager", null);
    const dispatch = dispatchOf(w);
    if (alive && newSpace && newSpace !== dispatch.space)
      yield* fail(`${w.name}'s manager already runs in ${dispatch.space}: leave --space out`);
    if (alive) return { terminal: alive, reused: true };

    const space = newSpace ?? dispatch.space ?? "";
    if (!(yield* adapter.hasSpace(space)))
      yield* fail(`no ${adapter.text.space} "${space}": ws start ${w.name} --space <space>`);
    yield* saveSpace(w.id, space);

    const agent = (yield* settings).agents.manager;
    const latest = yield* openWorkstream(w.id); // another command may have filled something in
    const brief = yield* managerBriefOf(latest);
    const [first] = yield* currentCheckouts(w.id);
    const scratch = yield* scratchOf(w);
    if (!first) yield* sh("mkdir", "-p", scratch);
    const cwd = latest.pm_repo ?? first?.path ?? scratch;
    const terminal = yield* adapter.openManager({ space, name: w.name, cwd, argv: [...argvOf(agent), brief] });
    yield* recordAgent({ workstream_id: w.id, checkout_id: null, role: "manager", model: agent.model, terminal });
    return { terminal, reused: false };
  });
  const { terminal, reused } = yield* oneAtATime(`manager of ${w.name}`, launch);
  return reused ? { role: "manager", terminal, reused } : yield* opened("manager", terminal);
});

// Every coder launch replaces the last one, so each slice starts clean. A running reviewer gets the new brief instead.
export const launchWorker = Effect.fnUntraced(function* (
  id: string,
  role: Worker,
  o: { brief?: string; sha?: string },
) {
  const adapter = yield* Adapter;
  const co = yield* checkout(id);
  const w = yield* openWorkstream(co.workstream_id);
  if (role === "coder" && !o.brief?.trim()) yield* fail('a coder needs --brief "<slice>": see ws guide slice');
  if (role === "reviewer" && !o.sha) yield* fail("a reviewer needs --sha: the commit to review");

  const launch = Effect.gen(function* () {
    yield* refuseEscalated(w);
    const team = yield* agentsOf(w.id);
    const manager = team.find((a) => a.role === "manager")?.terminal;
    const facts = { tools: yield* toolsFor(role), harness: yield* harness(WORKERS) };
    const alive = yield* running(w, role, co.id);
    const sha = o.sha ? yield* commit(co.path, o.sha) : null;
    // A running reviewer remembers its own review; a new one is told.
    const earlier = alive ? undefined : lastReport(yield* handoffsOf(co.id), "reviewer")?.note;
    const brief =
      role === "coder"
        ? coderBrief(co, o.brief!, facts)
        : reviewerBrief(w, co, sha!, o.brief, { ...facts, earlier: earlier ?? undefined });
    // Read before anything is stopped: a mistake in ws.toml must not cost a running coder.
    const agent = (yield* settings).agents[role];

    const asked = { workstream_id: w.id, checkout_id: co.id, kind: "brief", sha } as const;
    const saveBrief = addEvent({ ...asked, note: `${role}: ${o.brief?.trim() || "review it"}` });
    if (alive && role === "reviewer") {
      yield* adapter.send(alive, brief);
      yield* saveBrief;
      return { terminal: alive, reused: true };
    }
    if (alive && !(yield* adapter.stop(alive))) {
      yield* fail(`could not stop the previous coder ${alive}: stop it in ${adapter.text.name}, then launch again`);
    }
    const workers = team
      .filter((a) => a.role !== "manager")
      .map((a) => a.terminal)
      .reverse(); // newest first
    const terminal = yield* adapter.openWorker({
      manager,
      workers,
      role,
      cwd: co.path,
      argv: [...argvOf(agent), brief],
    });
    yield* recordAgent({ workstream_id: w.id, checkout_id: co.id, role, model: agent.model, terminal });
    yield* saveBrief;
    return { terminal, reused: false };
  });
  const { terminal, reused } = yield* oneAtATime(`${role} of checkout ${co.id}`, launch);
  return reused ? { role, terminal, reused } : yield* opened(role, terminal);
});

// Moves the user's view to one of a workstream's running agents.
export const showAgent = Effect.fnUntraced(function* (ref: string, terminal: string) {
  const w = yield* openWorkstream(ref);
  if (!(yield* agentsOf(w.id)).some((a) => a.terminal === terminal))
    yield* fail(`${terminal} is not a running agent of ${w.name}`);
  yield* (yield* Adapter).show(terminal);
  return { shown: terminal };
});
