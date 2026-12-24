// The life of a workstream: ws start creates or resumes it, ws done closes it, ws reopen takes it up again.
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Effect } from "effect";
import { Adapter } from "../runtime/adapter";
import { settings, wtRoot } from "../config/settings";
import { NO_PR, type Checkout, type Dispatch, type Workstream } from "../domain/types";
import { absolute, fail } from "../lib/helpers";
import {
  addCheckout,
  addEvent,
  addWorkstream,
  agentsOf,
  checkoutsOf,
  closeWorkstream,
  currentCheckouts,
  dispatchOf,
  everyAgentOf,
  fillWorkstream,
  findWorkstream,
  latestEvents,
  openWorkstream,
  projects,
  reopenWorkstream,
  statusOf,
  tx,
  workstream,
} from "../database/models";
import { sh } from "../lib/shell";
import { launchManager } from "./agents";
import { checkDelivered, pullRequest } from "./gates";
import { overall } from "./reports";

// Runs git in a repo. A failure is undefined, for questions whose answer may be no.
const git = Effect.fnUntraced(function* (repo: string, ...args: string[]) {
  return yield* sh("git", "-C", repo, ...args).pipe(
    Effect.map((out): string | undefined => out.trim()),
    Effect.catch(() => Effect.succeed(undefined)),
  );
});

// The setting, else the first name in the user's Git identity.
const branchPrefix = Effect.fnUntraced(function* (repo: string) {
  const { branch_prefix } = yield* settings;
  if (branch_prefix) return branch_prefix;
  const user = (yield* git(repo, "config", "user.name")) ?? "";
  return (
    user
      .split(" ")[0]
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "") || "ws"
  );
});

// What a start has made so far, so a failed one can be undone. branch is null when it existed before: never delete those.
type Made = { repo: string; path: string; branch: string | null };
const undo = Effect.fnUntraced(function* (made: Made[]) {
  for (const m of made) {
    yield* git(m.repo, "worktree", "remove", "--force", m.path);
    if (m.branch) yield* git(m.repo, "branch", "-D", m.branch);
  }
});

type Branch = { branch?: string; base?: string };

// A workstream has one checkout per repo. Asking again returns it.
const existingCheckout = Effect.fnUntraced(function* (co: Checkout, repo: string, o: Branch) {
  if (o.branch && o.branch !== co.branch)
    yield* fail(`${co.repo} is already checkout ${co.id}, on ${co.branch}: a second branch needs its own workstream`);
  if (o.base && o.base !== co.base)
    yield* fail(`checkout ${co.id} already exists with base ${co.base ?? "HEAD"}: leave --base out`);
  if (!existsSync(co.path))
    yield* fail(
      `checkout ${co.id}'s worktree is gone: git -C ${repo} worktree prune, then git -C ${repo} worktree add ${co.path} ${co.branch}`,
    );
  // The same folder name is not the same repo: worktrees of one repo share its Git folder.
  const shared = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  if ((yield* git(co.path, ...shared)) !== (yield* git(repo, ...shared)))
    yield* fail(`checkout ${co.id} is another repo called ${co.repo}`);
  return co;
});

const newCheckout = Effect.fnUntraced(function* (w: Workstream, repo: string, o: Branch, made: Made[]) {
  if ((yield* git(repo, "rev-parse", "--git-dir")) === undefined) yield* fail(`${repo} is not a git repository`);
  const { ticket } = dispatchOf(w);
  const before = (yield* checkoutsOf(w.id)).filter((c) => c.repo === basename(repo)).length;
  const folder = `${ticket ? `${w.name}-${ticket.toLowerCase()}` : w.name}${before ? `-${before + 1}` : ""}`; // reopened: beside the old one
  const path = join(yield* wtRoot, w.client ?? "ws", folder, basename(repo));
  if (existsSync(path))
    yield* fail(`${path} already exists: use another name, or remove that folder if nothing uses it`);

  const branch = o.branch ?? `${yield* branchPrefix(repo)}/${folder}`;
  const exists = (yield* git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)) !== undefined;
  made.push({ repo, path, branch: exists ? null : branch }); // first: git can fail and still leave the folder
  // Tracking origin/main would let a plain git push reach main.
  yield* sh(
    "git",
    "-C",
    repo,
    "worktree",
    "add",
    path,
    ...(exists ? [branch] : ["--no-track", "-b", branch, o.base ?? "HEAD"]),
  );
  return yield* addCheckout({ workstream_id: w.id, repo: basename(repo), path, branch, base: o.base ?? null });
});

const checkoutIn = Effect.fnUntraced(function* (w: Workstream, repo: string, o: Branch, made: Made[]) {
  const mine = (yield* currentCheckouts(w.id)).find((c) => c.repo === basename(repo));
  return mine ? yield* existingCheckout(mine, repo, o) : yield* newCheckout(w, repo, o, made);
});

// Both become part of a folder under the worktrees.
const checkFolders = Effect.fnUntraced(function* (o: { client?: string; ticket?: string }) {
  if (o.client && !/^[^./][^/]*$/.test(o.client)) yield* fail("a client name cannot contain / or start with a dot");
  if (o.ticket?.includes("/")) yield* fail("a ticket id cannot contain /: put its link in --url");
});

// Resuming fills in what was not known before and returns those names. A different answer is refused, not silently dropped.
type Given = Omit<Dispatch, "space"> & { client?: string; goal?: string; pm_repo?: string };
const fillIn = Effect.fnUntraced(function* (w: Workstream, { client, goal, pm_repo, ...dispatch }: Given) {
  const given: Record<string, unknown> = { client, goal, pm_repo, ...dispatch };
  const stored: Record<string, unknown> = { ...dispatchOf(w), ...w };
  const other = Object.keys(given).filter(
    (k) => given[k] !== undefined && JSON.stringify(given[k]) !== JSON.stringify(stored[k]),
  );
  const changed = other.filter((k) => stored[k] != null);
  if (changed.length)
    yield* fail(
      `${w.name} already exists with a different ${changed.join(", ")}: leave that out to resume it, or ws tell ${w.name} "<the change>"`,
    );
  if (!other.length) return other;
  yield* checkFolders({ client, ticket: dispatch.ticket });
  const row = {
    id: w.id,
    client: client ?? w.client,
    goal: goal ?? w.goal,
    pm_repo: pm_repo ?? w.pm_repo,
  };
  yield* fillWorkstream(row, { ...dispatchOf(w), ...JSON.parse(JSON.stringify(dispatch)) }); // JSON drops what was not given
  return other;
});

export type Start = Omit<Dispatch, "space"> &
  Branch & { repo?: string[]; client?: string; space?: string; "pm-repo"?: string; goal?: string };
export const start = Effect.fnUntraced(function* (name: string, o: Start) {
  // An empty value is one the caller does not know: saved, it would count as set and could not be filled in.
  const known: Start = Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v !== "string" || v.trim()));
  const { repo: repos = [], client, space, "pm-repo": pmRepo, goal, branch, base, ...dispatch } = known;
  const adapter = yield* Adapter;
  const pm = pmRepo && absolute(pmRepo);
  if (space && !(yield* adapter.hasSpace(space))) yield* fail(`no ${adapter.text.space} "${space}"`);

  const made: Made[] = [];
  const { w, checkouts, filled, resumed } = yield* tx(
    Effect.gen(function* () {
      let filled: string[] = [];
      const found = yield* findWorkstream(name);
      if (found?.name === name) {
        if (found.closed_at)
          yield* fail(`workstream ${name} is closed: ws reopen ${name} "<why>" [--repo <path>], or use a new name`);
        filled = yield* fillIn(yield* openWorkstream(name), { client, goal, pm_repo: pm, ...dispatch });
      } else {
        if (!/^[a-z][a-z0-9-]{0,40}$/.test(name))
          yield* fail("a name starts with a letter, then lowercase letters, digits and dashes");
        yield* checkFolders({ client, ticket: dispatch.ticket });
        if (!space) yield* fail(`--space is needed: the ${adapter.text.space} the manager opens in`);
        yield* addWorkstream({ name, client: client ?? null, pm_repo: pm ?? null, goal: goal ?? null }, dispatch);
      }
      const w = yield* openWorkstream(name);
      const checkouts: Checkout[] = [];
      for (const repo of repos.map(absolute)) checkouts.push(yield* checkoutIn(w, repo, { branch, base }, made));
      return { w, checkouts, filled, resumed: found?.name === name };
    }).pipe(Effect.onError(() => undo(made))),
  ); // inside the transaction, before another command can use the folder

  // A manager that already runs has an older brief. It is not told by ws, so the caller must.
  const news = resumed ? [...filled, ...made.map((m) => `repo ${basename(m.repo)}`)] : [];
  const tellIt = `ws tell ${w.name} "read ws guide manager ${w.name} again"`;
  const manager = yield* launchManager(w, space).pipe(
    Effect.catchTag("WsError", (e) =>
      fail(news.length ? `${e.message}\n${news.join(", ")} was saved: if the manager runs, ${tellIt}` : e.message),
    ),
  );
  const result = {
    workstream: w.name,
    checkouts: checkouts.map((c) => ({ id: c.id, path: c.path, branch: c.branch })),
    ...(filled.length && { filled }),
    manager,
  };
  const warnings = [];
  if (news.length && "reused" in manager && (yield* adapter.self) !== manager.terminal)
    warnings.push(`the running manager was not told about ${news.join(", ")}: ${tellIt}`);
  if (w.client && !(yield* projects).some((p) => p.name === w.client))
    warnings.push(
      `no project "${w.client}": the manager follows the repo's AGENTS.md (ws project set <client> <harness>)`,
    );
  return warnings.length ? { ...result, warning: warnings.join("\n") } : result;
});

// Only a new one: start would quietly resume a name that is taken.
export const create = Effect.fnUntraced(function* (name: string, o: Start) {
  if ((yield* findWorkstream(name))?.name === name) yield* fail(`${name} already exists: use another name`);
  return yield* start(name, o);
});

// Finished work that needs a fix: new checkouts beside the old ones, and a new manager told what happened before.
export const reopen = Effect.fnUntraced(function* (
  name: string,
  why: string,
  o: { repo?: string[]; base?: string; space?: string },
) {
  const adapter = yield* Adapter;
  const [first, ...more] = (o.repo ?? []).map(absolute);
  if (!why.trim()) yield* fail("say why: the manager starts from it");
  const old = yield* workstream(name);
  // Without a new checkout to start from, the old ones would count as this round's.
  if (!first && (yield* checkoutsOf(old.id)).length)
    yield* fail("--repo is needed: the path of each repo the fix changes");
  const space = o.space ?? dispatchOf(old).space ?? "";
  if (!(yield* adapter.hasSpace(space)))
    yield* fail(`no ${adapter.text.space} "${space}": add --space <space>, where the manager's tab opens`);

  const made: Made[] = [];
  const { w, checkouts } = yield* tx(
    Effect.gen(function* () {
      const w = yield* workstream(name);
      if (!w.closed_at) yield* fail(`${w.name} is still open: ws tell ${w.name} "<message>"`);
      yield* reopenWorkstream(w.id);
      const co = first && (yield* newCheckout(w, first, { base: o.base }, made));
      yield* addEvent({ workstream_id: w.id, checkout_id: co ? co.id : undefined, kind: "reopen", note: why.trim() });
      const checkouts = co ? [co] : [];
      for (const repo of more) {
        const next = yield* checkoutIn(w, repo, { base: o.base }, made);
        if (!checkouts.some((c) => c.id === next.id)) checkouts.push(next);
      }
      return { w: yield* openWorkstream(w.id), checkouts };
    }).pipe(Effect.onError(() => undo(made))),
  );
  return {
    workstream: w.name,
    reopened: true,
    checkouts: checkouts.map((c) => ({ id: c.id, path: c.path, branch: c.branch })),
    manager: yield* launchManager(w, space),
  };
});

export const done = Effect.fnUntraced(function* (ref: string, force: boolean) {
  const adapter = yield* Adapter;
  const w = yield* openWorkstream(ref);
  // GitHub is asked first, so a slow answer never holds the database.
  const prs = new Map<string, { state: string; head: string }>();
  if (!force)
    for (const { pr } of yield* currentCheckouts(w.id)) if (pr && pr !== NO_PR) prs.set(pr, yield* pullRequest(pr));

  // Closing first would leave a worker running that nobody tracks.
  const before = yield* adapter.live;
  const unsure = (yield* agentsOf(w.id)).find(
    (a) => a.role !== "manager" && (before ? before(a.terminal) : null) === null,
  );
  if (unsure && !force)
    yield* fail(
      `can't tell whether ${unsure.role} ${unsure.terminal} still runs${before ? "" : ` (${adapter.text.down})`}. If it runs in another runtime, run ws done from there. If its pane shows only a shell, close that pane, then retry`,
    );

  const agents = yield* tx(
    Effect.gen(function* () {
      yield* openWorkstream(w.id);
      if (!force) yield* checkDelivered(w, prs);
      const agents = yield* agentsOf(w.id);
      yield* closeWorkstream(w.id);
      return agents;
    }),
  );

  // The workers are ws's to stop. The manager's tab is only marked: the user closes it.
  const live = yield* adapter.live, // again: a worker may have been opened since the first look
    me = yield* adapter.self;
  const stillRunning: string[] = [];
  for (const { role, terminal } of agents) {
    if (role === "manager" || live?.(terminal) === false) continue;
    // Never the caller, and nothing when it is unknown what runs.
    if (terminal === me || !live?.(terminal) || !(yield* adapter.stop(terminal))) stillRunning.push(terminal);
  }
  const manager = agents.find((a) => a.role === "manager")?.terminal;
  const marked = manager ? yield* adapter.markDone(manager, w.name) : false;
  return {
    workstream: w.name,
    closed: true,
    manager_marked: marked,
    ...(stillRunning.length && { still_running: stillRunning }),
  };
});

// The short form is what is current. All of it adds every event and the agents that have ended.
export const show = Effect.fnUntraced(function* (ref: string, all: boolean) {
  const w = yield* workstream(ref);
  const live = yield* (yield* Adapter).live;
  const checkouts = [];
  for (const co of yield* checkoutsOf(w.id)) checkouts.push({ ...co, status: yield* statusOf(co.id) });
  const agents = (yield* all ? everyAgentOf(w.id) : agentsOf(w.id)).map((a) => ({
    ...a,
    live: a.ended_at ? false : live ? live(a.terminal) : null,
  }));
  const current = new Set((yield* currentCheckouts(w.id)).map((c) => c.id));
  const status = overall(
    w,
    checkouts.filter((c) => current.has(c.id)).map((c) => c.status),
  );
  return {
    workstream: { ...w, brief: dispatchOf(w), status },
    checkouts,
    agents,
    events: yield* latestEvents(w.id, all ? -1 : 10),
  };
});
