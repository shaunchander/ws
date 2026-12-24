import { beforeEach, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Cause, Effect, Exit, Layer } from "effect";
import { BunServices } from "@effect/platform-bun";
import { Adapter } from "../runtime/adapter";
import { run as runWs } from "../cli/commands";
import { settings } from "../config/settings";
import { DbLive } from "../database/connection";
import { WsError } from "../domain/errors";
import * as shell from "../lib/shell";
import { ls, states, usage } from "../services/reports";
import { show } from "../services/workstreams";
import { listen } from "../web";
import {
  briefOf,
  commandsOf,
  contextOf,
  factsOf,
  idleOf,
  linkOf,
  moodOf,
  ordersOf,
  phaseOf,
  saidOf,
  sliceOf,
  spanOf,
  titleOf,
  toneOf,
  treeOf,
  updateOf,
  verdictOf,
  walk,
  type Event,
  type Ls,
  type States,
} from "../web/view";

const real = (cmd: string[]): string => {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new WsError({ message: `${cmd.join(" ")} failed: ${p.stderr.toString().trim()}` });
  return p.stdout.toString();
};

// One fake machine in place of lib/shell.ts: hc, herdr-app and rex keep their state here, git is real, so both adapters and
// every rule run as they do for real. `on` lets a test step in just before a command.
type Tab = { id: string; name: string; terminals: { terminal: string; pane: string }[] };
const machine = {
  runtime: "herdr" as "herdr" | "rex",
  up: true,
  live: new Set<string>(),
  facts: {} as Record<string, object>, // more of what hc says about a terminal
  tabs: [] as Tab[],
  calls: [] as string[][],
  next: 1,
  me: undefined as string | undefined,
  tty: false,
  stdin: "",
  ran: [] as string[][],
  stuck: null as string | null,
  pr: { state: "MERGED", head: undefined as string | undefined },
  onPr: () => {},
  on: (_cmd: string[]): void => {},
};
const open = () => {
  const t = `${machine.runtime === "rex" ? "block:" : "t"}${machine.next++}`;
  machine.live.add(t);
  return t;
};
// The terminals of the runtime in use: neither lists the other's.
const here = () => [...machine.live].filter((t) => t.startsWith("block:") === (machine.runtime === "rex"));
const hc = ([verb, t]: string[]): string => {
  if (!machine.up) throw new WsError({ message: "hc is down" });
  if (verb === "ls")
    return JSON.stringify({
      terminals: here().map((address) => ({ address, state: "live", ...machine.facts[address] })),
    });
  if (!machine.live.has(t)) throw new WsError({ message: `no terminal ${t}` });
  if (verb === "get") return JSON.stringify(machine.facts[t] ?? {});
  if (verb === "kill") {
    machine.live.delete(t);
    for (const tab of machine.tabs) tab.terminals = tab.terminals.filter((x) => x.terminal !== t);
  }
  return "";
};
const herdr = ([verb, command, args]: string[]): string => {
  if (verb === "ls") return JSON.stringify({ spaces: [{ id: "s1", name: "Acme", tabs: machine.tabs }] });
  const a = JSON.parse(args);
  if (command === "tab.new") {
    const terminal = open();
    machine.tabs.push({ id: `tab-${terminal}`, name: a.name, terminals: [{ terminal, pane: `p-${terminal}` }] });
    return JSON.stringify({ terminal });
  }
  if (command === "pane.split") {
    const terminal = open();
    machine.tabs
      .find((t) => t.terminals.some((x) => x.pane === a.pane))!
      .terminals.push({ terminal, pane: `p-${terminal}` });
    return JSON.stringify({ terminal, pane: `p-${terminal}` });
  }
  if (command === "tab.rename") machine.tabs.find((t) => t.id === a.id)!.name = a.name;
  return "{}";
};
// Shapes copied from rex 1.0.1. A terminal runs claude unless machine.facts says otherwise.
const claude = { pid: 1, name: "claude" };
const rexFake = (args: string[]): string => {
  if (!machine.up) throw new WsError({ message: "rex failed: Error: no Rex server is running" });
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  const tabOf = (t: string) => machine.tabs.find((tab) => tab.terminals.some((x) => x.terminal === t));
  const [verb, second] = args;
  if (verb === "session") return JSON.stringify({ sessions: [{ session_id: "session:1", label: "Acme" }] });
  if (verb === "do" && args.includes("--args")) return "";
  if (verb === "do" && second === "-e") {
    const blocks = here().map((id) => ({
      id,
      session: "session:1",
      window: tabOf(id)?.id,
      tab: tabOf(id)?.name,
      process: { foreground: claude, child: claude, last_exit: null },
      status: { records: {} },
      ...machine.facts[id],
    }));
    return JSON.stringify({ blocks: blocks.length ? blocks : {} });
  }
  if (verb === "run") {
    const beside = args.includes("-b") ? tabOf(after("-b")) : undefined;
    const terminal = open();
    const tab = beside ?? { id: `window:${terminal}`, name: "Window 1", terminals: [] };
    if (!beside) machine.tabs.push(tab);
    tab.terminals.push({ terminal, pane: terminal });
    return JSON.stringify({ block_ids: [terminal], ...(!beside && { window_id: tab.id }) });
  }
  if (verb === "window") machine.tabs.find((t) => t.id === args[4])!.name = args[5];
  if (verb === "block") {
    machine.live.delete(args[4]);
    for (const tab of machine.tabs) tab.terminals = tab.terminals.filter((x) => x.terminal !== args[4]);
  }
  return "";
};
const lift = <A>(f: () => A): Effect.Effect<A, WsError> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(f());
    } catch (e) {
      return e instanceof WsError ? Effect.fail(e) : Effect.die(e);
    }
  });
const realShell = { ...shell };
mock.module("../lib/shell", () => ({
  sh: (...cmd: string[]) =>
    lift(() => {
      machine.on(cmd);
      if (cmd[0] === "hc" || cmd[0] === "herdr-app") {
        machine.calls.push(cmd);
        return cmd[0] === "hc" ? hc(cmd.slice(1)) : herdr(cmd.slice(1));
      }
      if (cmd[1] === "--autostart=false") {
        machine.calls.push(["rex", ...cmd.slice(2)]);
        return rexFake(cmd.slice(2));
      }
      if (cmd[0] === "gh" && cmd[1] === "pr") {
        machine.onPr();
        return JSON.stringify({ state: machine.pr.state, headRefOid: machine.pr.head ?? head() });
      }
      if (cmd[0] === "gh" || cmd[2] === 'command -v "$0"') return "ok";
      return real(cmd);
    }),
  isTty: Effect.sync(() => machine.tty),
  stdin: Effect.sync(() => machine.stdin),
  attach: (...cmd: string[]) => Effect.sync(() => void machine.ran.push(cmd)),
}));
// Loaded after the fake is in place, so no test can reach this machine's real Herdr or Rex.
const { herdr: herdrRuntime } = await import("../runtime/herdr");
const { rexRuntime } = await import("../runtime/rex");
// The real adapter, except for which terminal called ws and the wait for a startup question.
const faked = Layer.effect(
  Adapter,
  Effect.gen(function* () {
    return { ...(yield* Adapter), self: Effect.sync(() => machine.me), stuck: () => Effect.sync(() => machine.stuck) };
  }),
);
const Runtime = faked.pipe(Layer.provide(herdrRuntime.layer));
const RexRuntime = faked.pipe(Layer.provide(rexRuntime.layer));
// DbLive opens the database once per command, as a real ws process does.
const services = () => Layer.mergeAll(machine.runtime === "rex" ? RexRuntime : Runtime, DbLive, BunServices.layer);
const ws = async (...argv: string[]): Promise<any> => {
  const exit = await Effect.runPromiseExit(runWs(argv).pipe(Effect.provide(services())));
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
};
const err = async (...argv: string[]): Promise<string> => {
  try {
    await ws(...argv);
  } catch (e: any) {
    if (e._tag === "WsError" || e._tag === "UsageError") return e.message;
    throw e;
  }
  return "";
};
const main = join(import.meta.dir, "..", "main.ts");
const spawnWs = (...args: string[]) =>
  Bun.spawn([process.execPath, main, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
const sql = (q: string): any[] => {
  const db = new Database(process.env.WS_DB!);
  try {
    return db.query(q).all();
  } finally {
    db.close();
  }
};
const toml = (s: string) => writeFileSync(process.env.WS_CONFIG!, s);
// Never this machine's worktrees or Git name: every test starts with these settings.
const base = () => `worktrees = ${JSON.stringify(join(dir, "worktrees"))}\nbranch_prefix = "ada"\n`;
const sent = () =>
  machine.calls.flatMap((c) => {
    if (c[0] === "hc" && c[1] === "send") return [[c[2], c[3]]];
    if (c[0] !== "rex" || !c.includes("--args")) return [];
    const { block, text } = JSON.parse(c.at(-1)!);
    return [[block, text]];
  });

let dir: string, repo: string, tree: string;
const git = (...args: string[]) =>
  real(["git", "-C", tree, "-c", "user.email=a@b", "-c", "user.name=t", ...args]).trim();
const head = () => git("rev-parse", "HEAD");
const commit = (m: string) => {
  git("commit", "-q", "--allow-empty", "-m", m);
  return head();
};
const PR = "https://x/pr/1";
// A workstream in a Herdr space, planned, with one checkout: number 1.
const planned = async () => {
  const r = await ws("start", "feat", "--space", "Acme", "--repo", repo);
  tree = r.checkouts[0].path;
  await ws("gate", "1", "plan");
  return r.manager.terminal as string;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ws-"));
  Object.assign(process.env, {
    WS_DB: join(dir, "ws.db"),
    WS_AGENTS: join(dir, "agents.md"),
    WS_CONFIG: join(dir, "ws.toml"),
    WS_PORT: "9", // never this machine's real dashboard
  });
  toml(base());
  delete process.env.HC_TERMINAL_ID;
  delete process.env.REX_BLOCK;
  Object.assign(machine, {
    runtime: "herdr",
    up: true,
    live: new Set(),
    facts: {},
    tabs: [],
    calls: [],
    next: 1,
    me: undefined,
    tty: false,
    stdin: "",
    ran: [],
    stuck: null,
    pr: { state: "MERGED", head: undefined },
    onPr: () => {},
    on: () => {},
  });
  repo = tree = join(dir, "myrepo");
  real(["git", "init", "-q", "-b", "main", repo]);
  commit("i");
});

// --- The workflow

test.each(["herdr", "rex"] as const)(
  "the whole workflow in %s: start, plan, coder, reviewer, review, PR, ready, merge, done",
  async (runtime) => {
    machine.runtime = runtime;
    const [sup, t1, t2, t3] = (runtime === "rex" ? "block:sup block:1 block:2 block:3" : "sup t1 t2 t3").split(" ");
    machine.me = sup;
    machine.live.add(sup);
    await ws("supervisor");
    const r = await ws(
      "start",
      "feat",
      "--space",
      "Acme",
      "--repo",
      repo,
      "--goal",
      "Ship it",
      "--accept",
      "a",
      "--accept",
      "b",
    );
    tree = r.checkouts[0].path;
    expect(r).toMatchObject({
      workstream: "feat",
      checkouts: [{ id: 1, branch: "ada/feat" }],
      manager: { role: "manager", terminal: t1 },
    });
    machine.me = t1;
    writeFileSync(join(dir, "plan.md"), "do it");
    await ws("gate", "1", "plan", "--plan", join(dir, "plan.md"));
    expect(await ws("launch", "1", "coder", "--brief", "slice 1")).toEqual({ role: "coder", terminal: t2 });
    const sha = commit("slice 1");
    expect(await ws("launch", "1", "reviewer", "--sha", sha)).toEqual({ role: "reviewer", terminal: t3 });
    expect(await ws("gate", "1", "review", "--sha", "HEAD")).toEqual({ checkout: 1, status: "review", sha });
    await ws("set", "1", "--pr", PR);
    expect(await ws("gate", "1", "ready")).toEqual({ checkout: 1, status: "ready", sha });
    await ws("beat", "feat", "merged | done");
    expect(await ws("done", "feat")).toEqual({ workstream: "feat", closed: true, manager_marked: true });
    expect(sent()).toEqual([[sup, "[feat] merged | done"]]);
    expect([...machine.live]).toEqual([sup, t1]); // workers stopped; the manager's tab is the user's to close
    expect(machine.tabs[0].name).toBe("[DONE] feat");
    expect((await ws("ls")).workstreams).toEqual([]);
    expect((await ws("ls", "--all")).workstreams[0].status).toBe("done");
  },
);

test("the briefs and guides agents receive", async () => {
  await ws("project", "set", "acme", "acme-process");
  await ws("project", "set", "workers", "worker-process");
  machine.me = "sup";
  machine.live.add("sup");
  await ws("supervisor");
  await ws(
    "start",
    "feat",
    "--space",
    "Acme",
    "--repo",
    repo,
    "--client",
    "acme",
    "--goal",
    "Ship it",
    "--ticket",
    "ENG-1",
    "--scope",
    "api",
    "--scope",
    "docs",
    "--accept",
    "tests pass",
  );
  const first = (await ws("guide", "manager", "feat")).text;
  await ws("launch", "1", "coder", "--brief", "THE SLICE");
  await ws("launch", "1", "reviewer", "--sha", "HEAD", "--brief", "check auth");
  const plain = (s: string) => s.replaceAll(dir, "<dir>").replaceAll(head(), "<sha>");
  const argv = machine.calls
    .filter((c) => c[1] === "do" && /tab.new|pane.split/.test(c[2]))
    .map((c) => JSON.parse(c[3]).argv as string[]);
  expect(argv.map((a) => plain(a.at(-1)!))).toMatchSnapshot("manager, coder, reviewer");
  expect(argv[0].slice(0, -1)).toEqual([
    "claude",
    "--permission-mode",
    "auto",
    "--model",
    "claude-opus-5-6",
    "--effort",
    "medium",
  ]);
  expect(first).toBe(argv[0].at(-1)!); // what ws guide prints is what the manager got
  const later = (await ws("guide", "manager", "feat")).text;
  for (const s of ["coder: THE SLICE", "reviewer: check auth"])
    expect(later).toContain(`#1 asked, no report yet: ${s}`);
  expect((await ws("guide", "supervisor")).text).toMatchSnapshot("supervisor");
  expect((await ws("guide", "slice")).text).toMatchSnapshot("slice");
});

test("every ws command named in a brief, a guide or the docs exists", async () => {
  await planned();
  const help = async (c: string) => {
    const p = spawnWs(c, "--help");
    return [await p.exited, await new Response(p.stdout).text()] as const;
  };
  const text = [
    (await ws("guide", "manager", "feat")).text,
    (await ws("guide", "supervisor")).text,
    readFileSync(join(import.meta.dir, "../../README.md"), "utf8"),
    readFileSync(join(import.meta.dir, "../../docs/spec.md"), "utf8"),
  ].join("\n");
  const used = new Map<string, Set<string>>();
  for (const [, c, rest] of text.matchAll(/`ws ([a-z]+)([^`]*)`/g)) {
    const f = used.get(c) ?? new Set();
    for (const [x] of rest.matchAll(/--[a-z-]+/g)) f.add(x);
    used.set(c, f);
  }
  expect(used.size).toBeGreaterThan(12);
  for (const [c, r] of await Promise.all([...used.keys()].map(async (c) => [c, await help(c)] as const))) {
    expect([c, r[0]]).toEqual([c, 0]);
    for (const f of used.get(c)!) expect(r[1]).toContain(f);
  }
}, 30_000);

// --- The ledger: agents come and go, the workstream remembers

const reports = (role: string, text: string, co = "1") => {
  machine.stdin = text;
  return ws("report", co, role);
};
const managerBrief = async () => (await ws("guide", "manager", "feat")).text as string;

test("a new manager gets the latest beats, each worker's last report, and a brief nobody answered", async () => {
  const manager = await planned();
  await ws("launch", "1", "coder", "--brief", "slice 1");
  expect(await reports("coder", "STATUS: blocked\n")).toEqual({ report: true, sent_to: manager });
  expect(sent().at(-1)).toEqual([manager, "[ws] Report from the coder of checkout #1:\nSTATUS: blocked"]);
  await reports("coder", "STATUS: done");
  await ws("launch", "1", "reviewer", "--sha", "HEAD");
  await reports("reviewer", "VERDICT: changes");
  await ws("launch", "1", "coder", "--brief", "fix it");
  for (let i = 1; i <= 11; i++) await ws("beat", "feat", `beat <${i}>`);
  machine.live.delete(manager);
  const brief = await managerBrief();
  for (const s of [
    "#1 coder: STATUS: done",
    "#1 reviewer: VERDICT: changes",
    "no report yet: coder: fix it",
    "beat <2>",
    "beat <11>",
  ])
    expect(brief).toContain(s);
  for (const s of ["beat <1>", "STATUS: blocked", "slice 1"]) expect(brief).not.toContain(s);
  const { events } = await ws("show", "feat", "--all");
  expect(events.filter((e: any) => e.kind === "brief" || e.kind === "report").length).toBe(6); // all of it is kept
  expect(await reports("coder", "late")).toMatchObject({ sent_to: null, warning: expect.stringContaining("saved") });
  await ws("gate", "1", "plan"); // a new plan: old reports are history
  expect(await managerBrief()).not.toContain("STATUS: done");
});

test("a new reviewer is told the last review; a running one is not told its own", async () => {
  await planned();
  const briefOf = () => JSON.parse(machine.calls.findLast((c) => c[2] === "pane.split")![3]).argv.at(-1) as string;
  const { terminal } = await ws("launch", "1", "reviewer", "--sha", "HEAD");
  expect(briefOf()).not.toContain("The last review");
  await reports("reviewer", "FINDINGS: 1. a.ts:3");
  await ws("launch", "1", "reviewer", "--sha", "HEAD");
  expect(sent().at(-1)![1]).not.toContain("The last review");
  machine.live.delete(terminal);
  await ws("launch", "1", "reviewer", "--sha", "HEAD");
  expect(briefOf()).toContain("by a reviewer you replace\nreviewer: FINDINGS: 1. a.ts:3");
});

test("a report needs text from stdin and an open workstream", async () => {
  await planned();
  expect(await err("report", "1", "manager")).not.toBe("");
  machine.stdin = " \n";
  expect(await err("report", "1", "coder")).toContain("cannot be empty");
  machine.tty = true;
  expect(await err("report", "1", "coder")).toContain("pipe the report in");
  await ws("done", "feat", "--force");
  expect(await err("report", "1", "coder")).toContain("is closed");
});

test("the report command in a brief survives quotes and backticks in every shell", async () => {
  await planned();
  await ws("launch", "1", "coder", "--brief", "s");
  const brief = JSON.parse(machine.calls.findLast((c) => c[2] === "pane.split")![3]).argv.at(-1) as string;
  const text = 'NOTES: it\'s `touch oops` and $HOME "q" (a';
  const command = brief.match(/^ws (report [^]*?\nREPORT)$/m)![1].replace("<the report>", () => text);
  for (const shell of ["/bin/sh", "/bin/bash"].filter((s) => existsSync(s))) {
    const p = Bun.spawnSync([shell, "-c", `cat ${command.replace(/^report 1 coder/, "")}`]);
    expect(p.stdout.toString()).toBe(`${text}\n`);
  }
  // The real command reads the real stdin.
  const p = Bun.spawn([process.execPath, main, "report", "1", "coder"], {
    env: { ...process.env, PATH: "/usr/bin:/bin" },
    stdin: new Blob([text]),
    stdout: "pipe",
  });
  expect(await p.exited).toBe(0);
  expect(sql("select note from event where kind='report'")).toEqual([{ note: `coder: ${text}` }]);
});

test("a bug in finished work: reopen, fix on a new checkout, done again", async () => {
  const old = await planned();
  await ws("beat", "feat", "chose X because Y");
  await ws("set", "1", "--pr", PR);
  await ws("gate", "1", "ready");
  expect(await err("reopen", "feat", "bug", "--repo", repo)).toContain("still open");
  await ws("done", "feat");
  real(["git", "-C", repo, "worktree", "remove", "--force", tree]); // cleaned up since
  real(["git", "-C", repo, "branch", "-D", "ada/feat"]);
  expect(await err("start", "feat")).toContain("ws reopen feat");
  expect(await err("reopen", "feat", "bug")).toContain("--repo is needed");
  expect(await err("reopen", "feat", " ", "--repo", repo)).toContain("say why");

  const r = await ws("reopen", "feat", "login fails", "--repo", repo, "--repo", repo);
  expect(r).toMatchObject({
    reopened: true,
    checkouts: [{ id: 2, branch: "ada/feat-2" }],
    manager: { role: "manager" },
  });
  expect(r.checkouts.length).toBe(1);
  expect(r.manager.terminal).not.toBe(old); // even though the old manager still sits in its [DONE] tab
  const brief = await managerBrief();
  for (const s of [
    "REOPENED",
    "login fails",
    `delivered before:\n  - #1 myrepo, PR ${PR}`,
    "chose X because Y",
    "#2 myrepo [new]",
    "ws show feat --all",
  ])
    expect(brief).toContain(s);
  const [w] = (await ws("ls")).workstreams;
  expect([w.status, w.checkouts.map((c: any) => c.id)]).toEqual(["new", [2]]); // not "ready" from last time
  expect(await err("done", "feat")).toContain("checkout 2 (myrepo) is new, not ready"); // the old PR does not count

  tree = r.checkouts[0].path;
  await ws("gate", "2", "plan");
  commit("fix");
  await ws("set", "2", "--pr", "https://x/pr/2");
  await ws("gate", "2", "ready"); // no worker on this checkout, so no review needed
  expect((await ws("done", "feat")).closed).toBe(true);
  expect((await ws("reopen", "feat", "again", "--repo", repo)).checkouts[0]).toMatchObject({
    id: 3,
    branch: "ada/feat-3",
  });
  expect((await ws("show", "feat")).checkouts.map((c: any) => c.pr)).toEqual([PR, "https://x/pr/2", null]);
});

test("work closed with --force can be reopened and finished: what was left undone does not block it", async () => {
  await planned();
  await ws("done", "feat", "--force");
  tree = (await ws("reopen", "feat", "finish it", "--repo", repo)).checkouts[0].path;
  await ws("gate", "2", "plan");
  await ws("set", "2", "--pr", "none");
  await ws("gate", "2", "ready");
  expect((await ws("done", "feat")).closed).toBe(true);
});

test("a reopen that fails leaves the workstream closed and nothing behind", async () => {
  await planned();
  await ws("done", "feat", "--force");
  expect(await err("reopen", "feat", "bug", "--repo", repo, "--repo", join(dir, "nope"))).toContain(
    "not a git repository",
  );
  expect(await err("reopen", "feat", "bug", "--repo", repo, "--space", "Gone")).toContain('no Herdr space "Gone"');
  expect(sql("select closed_at is not null closed from workstream")).toEqual([{ closed: 1 }]);
  expect(sql("select count(*) n from event where kind='reopen'")).toEqual([{ n: 0 }]);
  expect(real(["git", "-C", repo, "branch", "--list", "ada/feat-2"])).toBe("");
});

// --- Gates

test("no gate comes before the plan, and review needs a real commit", async () => {
  tree = (await ws("start", "feat", "--space", "Acme", "--repo", repo)).checkouts[0].path;
  expect(await err("gate", "1", "ready")).toContain("no plan yet");
  expect(await err("gate", "1", "review", "--sha", "HEAD")).toContain("no plan yet");
  expect(await err("gate", "1", "plan", "--plan", join(dir, "nope.md"))).toContain("no plan at");
  await ws("gate", "1", "plan");
  expect(await err("gate", "1", "review")).toContain("needs --sha");
  for (const bad of ["nope", "--all", "HEAD..HEAD"])
    expect(await err("gate", "1", "review", `--sha=${bad}`)).toContain("is not a commit");
  expect(await err("gate", "1", "compound")).toContain("Expected");
});

test("work with a worker needs a review of exactly HEAD; work by the manager alone does not", async () => {
  await planned();
  await ws("set", "1", "--pr", PR);
  await ws("gate", "1", "ready"); // no worker: the manager did it
  await ws("gate", "1", "plan");
  await ws("launch", "1", "coder", "--brief", "x");
  expect(await err("gate", "1", "ready")).toContain("built with workers");
  await ws("gate", "1", "review", "--sha", "HEAD"); // pinned now, not at ready
  commit("later");
  expect(await err("gate", "1", "ready")).toContain("is not the reviewed commit");
  await ws("gate", "1", "review", "--sha", "HEAD");
  await ws("gate", "1", "ready");
  await ws("gate", "1", "plan"); // a new plan needs a new review
  expect(await err("gate", "1", "ready")).toContain("built with workers");
});

test("ready needs the PR to point at HEAD, and the PR cannot be swapped afterwards", async () => {
  await planned();
  expect(await err("gate", "1", "ready")).toContain("record the PR first");
  await ws("set", "1", "--pr", PR);
  machine.pr.head = "f".repeat(40);
  expect(await err("gate", "1", "ready")).toContain("push the reviewed commit");
  machine.pr.head = undefined;
  await ws("gate", "1", "ready");
  expect(await err("set", "1", "--pr", "https://x/pr/2")).toContain("is ready with PR");
  await ws("gate", "1", "plan");
  await ws("set", "1", "--pr", "https://x/pr/2");
});

test("done needs every checkout ready, and its PR merged at the commit made ready", async () => {
  await planned();
  expect(await err("done", "feat")).toContain("is plan, not ready");
  await ws("set", "1", "--pr", PR);
  await ws("gate", "1", "ready");
  machine.pr.state = "OPEN";
  expect(await err("done", "feat")).toContain("is not merged");
  machine.pr = { state: "MERGED", head: "f".repeat(40) };
  expect(await err("done", "feat")).toContain("was not the reviewed code");
  machine.pr.head = undefined;
  expect((await ws("done", "feat")).closed).toBe(true);
});

test("--pr none ships nothing: no PR checks", async () => {
  await planned();
  machine.onPr = () => {
    throw new Error("GitHub asked");
  };
  await ws("set", "1", "--pr", "none");
  await ws("gate", "1", "ready");
  await ws("done", "feat");
});

test("GitHub is asked before the write lock is taken, and what changed meanwhile is checked again", async () => {
  await planned();
  await ws("set", "1", "--pr", PR);
  machine.onPr = () => {
    sql("update checkout set pr='https://x/pr/2'");
  }; // fails if ws held the lock
  expect(await err("gate", "1", "ready")).toContain("PR changed while GitHub was answering");
  machine.onPr = () => {};
  await ws("gate", "1", "ready");
  machine.onPr = () => {
    sql("insert into event(workstream_id,kind,note,at) values(1,'escalation','wait',1)");
  };
  expect(await err("done", "feat")).toContain("escalation #");
  expect(sql("select closed_at from workstream")).toEqual([{ closed_at: null }]);
});

// --- Messages

test("an escalation blocks gates, launches and done until its answer reaches the manager", async () => {
  machine.me = "sup";
  machine.live.add("sup");
  await ws("supervisor");
  const manager = await planned();
  const { escalation } = await ws("escalate", "feat", "ship it?");
  expect(sent().at(-1)).toEqual(["sup", `[feat] ESCALATION #${escalation}: ship it?`]);
  for (const argv of [
    ["gate", "1", "plan"],
    ["launch", "1", "coder", "--brief", "x"],
    ["done", "feat"],
  ])
    expect(await err(...argv)).toContain(`escalation #${escalation}: ship it?`);
  expect((await ws("ls")).attention).toEqual([{ kind: "escalation", ws: "feat", id: escalation, note: "ship it?" }]);
  await ws("resolve", String(escalation), "yes");
  expect(sent().at(-1)![0]).toBe(manager);
  expect(sent().at(-1)![1]).toContain("answered: yes");
  expect(await err("resolve", String(escalation), " ")).toContain("cannot be empty");
  expect(await err("resolve", String(escalation), "no")).toContain("no open escalation");
  await ws("gate", "1", "plan");
  expect((await ws("guide", "manager", "feat")).text).toContain(`#${escalation} ship it? → yes`);
});

test("the supervisor hears an answer it did not bring, and only then", async () => {
  machine.me = "sup";
  machine.live.add("sup");
  await ws("supervisor");
  const manager = await planned();
  const ask = async (q: string) => String((await ws("escalate", "feat", q)).escalation);
  const told = (id: string) =>
    sent().filter(([to, text]) => to === "sup" && text.includes(`#${id} is answered`)).length;
  const own = await ask("blue?");
  await ws("resolve", own, "yes");
  expect(told(own)).toBe(0); // it brought this one itself
  const other = await ask("green?");
  machine.me = "elsewhere";
  await ws("resolve", other, "maybe");
  expect(told(other)).toBe(1);
  expect(sent().filter(([to]) => to === manager).length).toBe(2);
  expect(await err("gate", "feat", "plan")).toContain("no checkout feat: use its number");
});

test("steering is recorded, delivered, and in the brief of a relaunched manager", async () => {
  const manager = await planned();
  expect(await ws("tell", "feat", "use blue")).toEqual({ steer: true, sent_to: manager });
  machine.live.delete(manager);
  expect((await ws("tell", "feat", "use red")).warning).toContain("in its brief");
  expect((await ws("ls")).attention).toEqual([{ kind: "dead-agent", ws: "feat", role: "manager", terminal: manager }]);
  await ws("beat", "feat", "half way");
  expect((await ws("start", "feat", "--space", "Acme")).manager.terminal).toBe("t2");
  const brief = machine.calls
    .filter((c) => c[2] === "tab.new")
    .map((c) => JSON.parse(c[3]).argv.at(-1))
    .at(-1);
  for (const s of ["use blue", "use red", "half way", "You are resuming"]) expect(brief).toContain(s);
});

test("a message nobody can receive is saved, and the sender is told what to do", async () => {
  machine.me = "sup";
  machine.live.add("sup");
  await ws("supervisor");
  const manager = await planned();
  machine.live.clear();
  expect(await ws("escalate", "feat", "q")).toMatchObject({
    sent_to: null,
    warning: expect.stringContaining("Tell the user directly"),
  });
  expect(await ws("tell", "feat", "use red")).toMatchObject({
    sent_to: null,
    warning: expect.stringContaining("in its brief"),
  });
  expect(sent()).toEqual([]);
  expect((await ws("ls")).attention.map((a: any) => a.kind)).toContain("escalation");
  machine.me = manager;
  await ws("start", "feat"); // a manager also runs ws start: it never becomes the supervisor
  expect(sql("select terminal from supervisor")).toEqual([{ terminal: "sup" }]);
});

test("every answer the manager missed is in its brief", async () => {
  machine.live.delete(await planned());
  for (const n of ["1", "2", "3", "4"]) {
    const { escalation } = await ws("escalate", "feat", `question ${n}`);
    await ws("resolve", String(escalation), `answer ${n}`);
  }
  const brief = (await ws("guide", "manager", "feat")).text;
  for (const n of ["1", "2", "3", "4"]) expect(brief).toContain(`question ${n} → answer ${n}`);
});

test("a failed command sends nothing", async () => {
  machine.me = "sup";
  machine.live.add("sup");
  await ws("supervisor");
  await planned();
  await ws("done", "feat", "--force");
  for (const c of ["beat", "tell", "escalate"]) expect(await err(c, "feat", "x")).toContain("is closed");
  expect(sent()).toEqual([]);
});

test("ws supervisor registers an agent's terminal, and for a person also starts the supervisor there", async () => {
  expect(await err("supervisor")).toContain("must run inside a Herdr pane");
  machine.me = "a";
  machine.live.add("a");
  expect(await ws("supervisor")).toEqual({ supervisor: "a" });
  expect(machine.ran).toEqual([]);
  machine.tty = true;
  machine.me = "b";
  toml("nope");
  expect(await err("supervisor")).toContain("ws.toml");
  expect(sql("select terminal from supervisor")).toEqual([{ terminal: "a" }]); // a broken file does not move the role
  expect((await ws("guide", "supervisor")).text).toContain("ws config"); // still readable: it says how to fix the file
  toml(base() + '[agents.supervisor]\nmodel = "m"\ncommand = ["gone"]\n');
  machine.on = (cmd) => {
    if (cmd.at(-1) === "gone") throw new WsError({ message: "x" });
  };
  expect(await err("supervisor")).toContain("gone is not on PATH");
  expect(sql("select terminal from supervisor")).toEqual([{ terminal: "a" }]);
  toml(base());
  await ws("supervisor");
  expect(machine.ran[0][0]).toBe("codex");
  expect(machine.ran[0].join(" ")).toContain('-m gpt-6.3-astra -c model_reasoning_effort="medium"');
  expect(await err("ask", "hi")).toContain("no live supervisor"); // b is not live here
  machine.live.add("b");
  await ws("ask", "what", "is", "up");
  expect(sent()).toEqual([["b", "[from the user] what is up"]]);
});

// --- Everything but the name and the space is optional

test("a question needs no repo: no gates, its own folder, done, and reopened", async () => {
  const r = await ws("start", "ask", "--space", "Acme");
  expect(r).toEqual({ workstream: "ask", checkouts: [], manager: { role: "manager", terminal: "t1" } }); // no warning
  const folder = join(dir, "worktrees", "scratch", "ask");
  const opened = () => JSON.parse(machine.calls.findLast((c) => c[2] === "tab.new")![3]);
  expect([opened().folder, existsSync(folder)]).toEqual([folder, true]);
  const brief = opened().argv.at(-1).replaceAll(dir, "<dir>");
  expect(brief).toMatchSnapshot("manager without a repo");
  expect(brief).not.toContain("ws gate");
  expect((await ws("ls")).workstreams[0].status).toBe("open");

  await ws("escalate", "ask", "which one?");
  expect(await err("done", "ask")).toContain("waits for the user's answer");
  await ws("resolve", "1", "the first");
  await ws("beat", "ask", "the answer is 42");
  expect((await ws("done", "ask")).closed).toBe(true);

  await ws("reopen", "ask", "and why?");
  expect(opened().folder).toBe(folder); // with what it made the first time
  for (const s of ["REOPENED", "and why?", "the answer is 42"]) expect(opened().argv.at(-1)).toContain(s);
  expect(opened().argv.at(-1)).not.toContain("checkouts above");
  expect((await ws("done", "ask")).closed).toBe(true);
});

test("what turns up later is filled in; what is set stays", async () => {
  await ws("start", "feat", "--space", "Acme", "--ticket", "ENG-1");
  const r = await ws("start", "feat", "--goal", "Ship it", "--client", "acme", "--scope", "api", "--ticket", "ENG-1");
  expect(r.filled.toSorted()).toEqual(["client", "goal", "scope"]);
  expect(r.warning).toContain("ws tell feat"); // the running manager read its brief before this
  expect((await ws("show", "feat")).workstream).toMatchObject({
    client: "acme",
    goal: "Ship it",
    brief: { ticket: "ENG-1", scope: ["api"], space: "Acme" },
  });
  const other = ["--goal", "Other", "--url", "https://x"];
  expect(await err("start", "feat", ...other)).toContain("different goal:");
  expect((await ws("show", "feat")).workstream.brief.url).toBeUndefined(); // refused as a whole
  await ws("start", "bare", "--space", "Acme");
  expect(await err("start", "bare", "--client", "../up")).toContain("client name");

  tree = (await ws("start", "feat", "--repo", repo)).checkouts[0].path; // and so is a repo, with its gates
  expect((await ws("ls")).workstreams[0].status).toBe("new");
  const brief = await managerBrief();
  expect(brief).toContain("ws gate <checkout> plan");
  expect(brief).toContain(join(dir, "worktrees", "scratch", "feat")); // the files made before the repo
  expect(await err("done", "feat")).toContain("not ready");
});

test("a running manager never misses what was added: the caller is told, even when the command then fails", async () => {
  await ws("start", "feat", "--space", "Acme", "--goal", "", "--pm-repo", " "); // empty is unknown, not an answer
  expect((await ws("start", "feat", "--goal", "Ship it")).filled).toEqual(["goal"]);
  const added = await ws("start", "feat", "--repo", repo);
  expect(added.warning).toContain('not told about repo myrepo: ws tell feat "read ws guide manager feat again"');
  expect((await ws("start", "feat", "--repo", repo)).warning).toBeUndefined(); // nothing new
  expect(await err("start", "feat", "--url", "https://x", "--space", "Other")).toContain('no Herdr space "Other"');
  expect((await ws("show", "feat")).workstream.brief.url).toBeUndefined();
  expect(await err("start", "feat", "--url", "https://x", "--space", "s1")).toMatch(
    /leave --space out\nurl was saved: .*ws tell/,
  );
  machine.me = "t1"; // the manager itself needs no telling
  expect((await ws("start", "feat", "--ticket", "ENG-1")).warning).toBeUndefined();
});

test("a field filled in while a manager launches is kept, and reaches its brief", async () => {
  machine.on = (cmd) => {
    if (cmd[0] !== "mkdir") return;
    const db = new Database(process.env.WS_DB!);
    db.run("update workstream set brief=json_set(brief,'$.url','https://x/late')");
    db.close();
  };
  await ws("start", "feat", "--space", "Acme");
  expect((await ws("show", "feat")).workstream.brief).toEqual({ space: "Acme", url: "https://x/late" });
});

// --- Launching

test("start again resumes: same manager, more repos, and a different answer is refused", async () => {
  const other = join(dir, "other");
  real(["git", "clone", "-q", repo, other]);
  await ws("start", "feat", "--space", "Acme", "--repo", repo, "--goal", "g");
  expect(await ws("start", "feat", "--space", "Acme", "--repo", repo, "--repo", other)).toMatchObject({
    checkouts: [{ id: 1 }, { id: 2 }],
    manager: { terminal: "t1", reused: true },
  });
  expect(await err("start", "feat", "--space", "Acme", "--goal", "h", "--client", "c")).toContain("different goal:");
  mkdirSync(join(dir, "x"));
  real(["git", "clone", "-q", repo, join(dir, "x", "myrepo")]);
  expect(await err("start", "feat", "--space", "Acme", "--repo", join(dir, "x", "myrepo"))).toContain(
    "is another repo called myrepo",
  );
  for (const bad of ["Bad Name", "1"])
    expect(await err("start", bad, "--space", "Acme")).toContain("starts with a letter");
});

test("a repo has one checkout per workstream, and a different or missing one is refused", async () => {
  await planned();
  const again = (...a: string[]) => err("start", "feat", "--repo", repo, ...a);
  expect(await again("--branch", "two")).toContain("already checkout 1, on ada/feat");
  expect(await again("--base", "main")).toContain("already exists with base HEAD");
  real(["git", "-C", repo, "worktree", "remove", tree]);
  expect(await again("--branch", "two")).toContain("already checkout 1"); // never two checkouts in one folder
  expect(await again()).toContain("worktree is gone");
});

test("each coder replaces the last; a running reviewer is reused", async () => {
  await planned();
  await ws("launch", "1", "coder", "--brief", "one");
  expect((await ws("launch", "1", "coder", "--brief", "two")).terminal).toBe("t3");
  expect(machine.live.has("t2")).toBe(false);
  await ws("launch", "1", "reviewer", "--sha", "HEAD");
  const sha = commit("fix");
  expect(await ws("launch", "1", "reviewer", "--sha", "HEAD")).toEqual({
    role: "reviewer",
    terminal: "t4",
    reused: true,
  });
  expect(sent().at(-1)![1]).toContain(`Review exactly: ${sha}`);
  expect(await err("launch", "1", "reviewer", "--sha", "nope")).toContain("is not a commit");
  expect(await err("launch", "1", "coder")).toContain("needs --brief");
  expect(await err("launch", "1", "reviewer")).toContain("needs --sha");
  // The first worker opens right of the manager, the next one below it.
  expect(
    machine.calls
      .filter((c) => c[2] === "pane.split")
      .map((c) => JSON.parse(c[3]))
      .map((a) => [a.pane, a.direction]),
  ).toEqual([
    ["p-t1", "right"],
    ["p-t1", "right"],
    ["p-t3", "down"],
  ]);
});

test("unknown liveness is never treated as dead", async () => {
  await planned();
  await ws("launch", "1", "coder", "--brief", "one");
  machine.up = false;
  expect(await err("start", "feat", "--space", "Acme")).toContain("can't tell whether manager t1 is alive");
  expect(await err("launch", "1", "coder", "--brief", "two")).toContain("can't tell whether coder t2 is alive");
  const r = await ws("ls");
  expect([r.liveness, r.attention, r.workstreams[0].agents[0].live]).toEqual([
    "unknown (hc ls failed: ws doctor says why)",
    [],
    null,
  ]);
});

test("a broken ws.toml or agents.md, or a coder that will not stop, never leaves two coders or none", async () => {
  await planned();
  await ws("launch", "1", "coder", "--brief", "one");
  toml("nope");
  expect(await err("launch", "1", "coder", "--brief", "two")).toContain("ws.toml");
  toml(base());
  writeFileSync(process.env.WS_AGENTS!, "| a | b |\n");
  expect(await err("launch", "1", "coder", "--brief", "two")).toContain("agents.md:1");
  writeFileSync(process.env.WS_AGENTS!, TOOLS_HEAD);
  machine.on = (cmd) => {
    if (cmd[1] === "kill") throw new WsError({ message: "no" });
  };
  expect(await err("launch", "1", "coder", "--brief", "two")).toContain("could not stop the previous coder t2");
  expect((await ws("show", "feat")).agents.map((a: any) => a.terminal)).toEqual(["t1", "t2"]);
  expect([...machine.live]).toEqual(["t1", "t2"]);
});

test("a manager always opens in a Herdr space: a missing one fails before anything is saved", async () => {
  expect(await err("start", "feat", "--repo", repo)).toContain("--space is needed");
  expect(await err("start", "feat", "--repo", repo, "--space", "Nope")).toContain('no Herdr space "Nope"');
  expect(sql("select * from workstream")).toEqual([]);
  await planned();
  machine.tabs[0].terminals = []; // its pane was moved out of the space
  expect(await err("launch", "1", "coder", "--brief", "x")).toContain("no Herdr pane");
  machine.live.delete("t1");
  await ws("start", "feat"); // the space was saved
  expect(machine.tabs.length).toBe(2);
});

test("two starts of one name at once make one workstream, and a running manager does not change space", async () => {
  const both = await Promise.all([1, 2].map(() => err("start", "feat", "--space", "Acme", "--repo", repo)));
  for (const message of both) expect(message).toMatch(/^$|another ws command is launching/);
  expect(both).toContain("");
  expect(machine.tabs.length).toBe(1);
  expect((await ws("show", "feat")).checkouts.length).toBe(1);
  expect(await err("start", "feat", "--space", "s1")).toContain("already runs in Acme: leave --space out");
});

test("a manager stuck at startup is reported", async () => {
  machine.stuck = "Do you trust this folder?";
  expect((await ws("start", "feat", "--space", "Acme")).manager.warning).toContain(
    'stuck at startup: "Do you trust this folder?"',
  );
});

test("a launch is refused while another holds its claim, and a claim left behind expires", async () => {
  await ws("start", "feat", "--space", "Acme");
  machine.live.clear();
  sql(`insert into launching values('manager of feat', 1, ${Date.now()})`);
  expect(await err("start", "feat", "--space", "Acme")).toContain("another ws command is launching");
  sql("update launching set at=0"); // left by a ws that died
  await ws("start", "feat", "--space", "Acme");
  expect(sql("select * from launching")).toEqual([]);
});

test("a start stopped by SIGTERM mid-launch still records the manager it opened", async () => {
  const bin = join(dir, "bin"),
    opened = join(dir, "opened");
  mkdirSync(bin);
  writeFileSync(join(bin, "hc"), `#!/bin/sh\necho '{"terminals":[]}'\n`);
  writeFileSync(
    join(bin, "herdr-app"),
    `#!/bin/sh\ncase "$2" in tab.new) touch '${opened}'; sleep 1; echo '{"terminal":"t7"}';; *) echo '{"spaces":[{"id":"s1","name":"Acme","tabs":[]}]}';; esac\n`,
  );
  for (const f of ["hc", "herdr-app"]) real(["chmod", "+x", join(bin, f)]);
  const p = Bun.spawn([process.execPath, main, "start", "feat", "--space", "Acme", "--repo", repo], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    stdout: "ignore",
    stderr: "ignore",
  });
  while (!existsSync(opened) && p.exitCode === null) await Bun.sleep(20);
  p.kill("SIGTERM");
  await p.exited;
  expect((await ws("show", "feat")).agents.map((a: any) => a.terminal)).toEqual(["t7"]);
});

// --- Worktrees

test("a failed start removes the worktrees and branches it made, before anyone else can write, and no others", async () => {
  real(["git", "-C", repo, "branch", "mine"]);
  let locked = 0;
  machine.on = (cmd) => {
    if (cmd.includes("remove")) {
      const db = new Database(process.env.WS_DB!);
      try {
        db.exec("begin immediate");
      } catch {
        locked++;
      }
      db.close();
    }
  };
  expect(await err("start", "feat", "--space", "Acme", "--repo", repo, "--repo", join(dir, "nope"))).toContain(
    "is not a git repository",
  );
  const hook = join(repo, ".git", "hooks", "post-checkout"); // git leaves the tree when a hook fails
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  real(["chmod", "+x", hook]);
  expect(await err("start", "feat", "--space", "Acme", "--repo", repo, "--branch", "mine")).toContain("failed");
  expect(locked).toBe(2);
  expect(real(["git", "-C", repo, "worktree", "list"]).trim().split("\n").length).toBe(1);
  expect(real(["git", "-C", repo, "branch", "--format=%(refname:short)"]).trim().split("\n")).toEqual(["main", "mine"]);
  expect(await ws("ls")).toMatchObject({ workstreams: [] });
});

test("branches start with the setting, else the first name in Git; changing it keeps existing checkouts", async () => {
  real(["git", "-C", repo, "config", "user.name", "Grace Hopper"]);
  const trees = (d: string) => `worktrees = ${JSON.stringify(join(dir, d))}\n`;
  toml(trees("trees"));
  expect(await err("start", "one", "--space", "Acme", "--repo", repo, "--ticket", "../../up")).toContain("ticket id");
  const first = await ws("start", "one", "--space", "Acme", "--repo", repo, "--ticket", "ENG-1");
  expect(first.checkouts).toEqual([{ id: 1, path: join(dir, "trees/ws/one-eng-1/myrepo"), branch: "grace/one-eng-1" }]);
  toml(`branch_prefix = "team/Ada"\n${trees("moved")}`);
  expect((await ws("start", "one", "--repo", repo)).checkouts[0].id).toBe(1);
  expect((await ws("start", "two", "--space", "Acme", "--repo", repo)).checkouts[0].branch).toBe("team/Ada/two");
});

// --- Settings and reports

test("ls marks a quiet workstream stale, but not one that is ready", async () => {
  await planned();
  expect((await ws("ls")).attention).toEqual([]);
  toml(base() + "stale_minutes = 0.0001\n");
  await Bun.sleep(10);
  expect((await ws("ls")).attention.map((a: any) => a.kind)).toEqual(["stale"]);
  await ws("set", "1", "--pr", "none");
  await ws("gate", "1", "ready");
  await Bun.sleep(10);
  expect((await ws("ls")).attention).toEqual([]);
});

test("the example ws.toml runs Codex managers and OpenCode coders, and the file can name the user", async () => {
  const example = readFileSync(join(import.meta.dir, "../../ws.example.toml"), "utf8");
  toml(base() + example.replace("# user", "user"));
  await planned();
  await ws("launch", "1", "coder", "--brief", "x");
  const argv = machine.calls.filter((c) => /tab.new|pane.split/.test(c[2])).map((c) => JSON.parse(c[3]).argv);
  expect(argv[0].slice(0, -1)).toEqual([
    "codex",
    "--no-daemon",
    "--approve-for-me",
    "-m",
    "gpt-6.3-astra",
    "-c",
    'model_reasoning_effort="medium"',
    "-c",
    "features.hooks=false",
  ]);
  expect(argv[1].slice(4, -1)).toEqual([
    "env",
    'OPENCODE_CONFIG_CONTENT={"model":"opencode/deepseek-v4.1-flash"}',
    "opencode",
    "--auto",
    "--prompt",
  ]);
  expect((await ws("show", "feat")).agents[0].model).toBe("gpt-6.3-astra");
  expect((await ws("guide", "supervisor")).text).toContain("The user (Your Name) talks to you");
  expect((await ws("guide", "manager", "feat")).text).toContain("the user is Your Name");
});

test("ws config prints a file that can be saved back unchanged, and one line changes a model", async () => {
  const model = async (r: "coder" | "reviewer") => (await Effect.runPromise(settings)).agents[r].model;
  rmSync(process.env.WS_CONFIG!);
  const first = await ws("config");
  expect(first.path).toBe(process.env.WS_CONFIG!);
  expect(first.text).toContain("not created yet");
  toml(first.text);
  expect((await ws("config")).text).toBe(first.text.replace("not created yet; save this there to start", "in use"));
  toml(first.text.replace('[agents.coder]\nmodel = "claude-opus-5-6"', '[agents.coder]\nmodel = "claude-sonnet-5-6"'));
  expect([await model("coder"), await model("reviewer")]).toEqual(["claude-sonnet-5-6", "claude-opus-5-6"]);
  toml(first.text.replace("# user", "user").replace("# branch_prefix", "branch_prefix")); // uncommenting a line must work as it stands
  expect((await ws("config")).text).toContain('user = "Your Name"\nbranch_prefix = "name"\n');
});

test("a mistake in ws.toml names the file and the key", async () => {
  const said = (s: string) => {
    toml(s);
    return err("config");
  };
  expect(await said("user = ")).toContain(`${process.env.WS_CONFIG}: TOML Parse error`);
  expect(await said('modle = "x"')).toContain('unknown key "modle"');
  expect(await said('[agents.codr]\nmodel = "x"')).toContain('unknown agent "codr"');
  expect(await said('[agents.coder]\nmodle = "x"')).toContain('unknown agents.coder key "modle"');
  expect(await said('[agents.coder]\ncommand = ["codex"]')).toContain("agents.coder needs model");
  expect(await said('[agents.coder]\nmodel = "m"\ncommand = "codex"')).toContain("agents.coder.command must be a list");
  expect(await said("agents = 1")).toContain("agents must be tables");
  expect(await said('branch_prefix = ""')).toContain("branch_prefix must be text");
  expect(await said("stale_minutes = inf")).toContain("above 0");
  expect(await said("stale_minutes = 0")).toContain("above 0");
  const checks = (await ws("doctor")).checks;
  expect(checks.find((c: any) => c.name === "settings")).toMatchObject({
    ok: false,
    detail: expect.stringContaining("stale_minutes"),
  });
});

const TOOLS_HEAD = "| Tool | Role | When and how to use it |\n|---|---|---|\n";
test("agents.md gives each role its own tools, and a mistake names its line", async () => {
  await planned();
  const plain = (await ws("guide", "manager", "feat")).text;
  writeFileSync(process.env.WS_AGENTS!, readFileSync(join(import.meta.dir, "../../agents.example.md"))); // the shipped example must parse
  expect((await ws("guide", "manager", "feat")).text).toContain("## Tools\n- agent-browser: ");
  const said = (md: string) => {
    writeFileSync(process.env.WS_AGENTS!, md);
    return err("guide", "manager", "feat");
  };
  expect(await said(TOOLS_HEAD + "| a | boss | b |\n")).toContain(
    ':3: role "boss" must be all, manager, coder, reviewer',
  );
  expect(await said(TOOLS_HEAD + "| a | all |\n")).toContain(":3: a row needs 3 filled cells");
  await said(TOOLS_HEAD + "| jq | reviewer | x |\n");
  expect((await ws("guide", "manager", "feat")).text).toBe(plain); // no row for this role: no section
});

test("a Herdr that answers in another shape is named, never read as every agent being dead", async () => {
  await planned();
  machine.facts = Object.fromEntries([...machine.live].map((t) => [t, { state: undefined }]));
  expect((await ws("ls")).liveness).toContain("unknown");
  expect((await ws("doctor")).checks.find((c: any) => c.name === "hc").detail).toContain("tested with herdr-app");
});

test("a branch started from origin/main does not track it, so a plain push cannot reach main", async () => {
  real(["git", "-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD"]);
  real(["git", "-C", repo, "remote", "add", "origin", repo]);
  const r = await ws("start", "feat", "--space", "Acme", "--repo", repo, "--base", "origin/main");
  const { branch, path } = r.checkouts[0];
  expect(real(["git", "-C", path, "for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`]).trim()).toBe("");
});

test("ws done never stops its caller, nor anyone when it is unknown what runs", async () => {
  await planned();
  const coder = (await ws("launch", "1", "coder", "--brief", "x")).terminal;
  machine.me = coder;
  expect((await ws("done", "feat", "--force")).still_running).toEqual([coder]);
  await ws("start", "other", "--space", "Acme", "--repo", repo);
  await ws("gate", "2", "plan");
  machine.me = undefined;
  const second = (await ws("launch", "2", "coder", "--brief", "x")).terminal;
  machine.up = false;
  expect((await ws("done", "other", "--force")).still_running).toEqual([second]);
  expect(machine.calls.some((c) => c[1] === "kill")).toBe(false);
});

test("doctor names each missing piece and its fix", async () => {
  machine.up = false;
  machine.on = (cmd) => {
    if (cmd[0] === "gh" || cmd.at(-1) === "claude") throw new WsError({ message: "x" });
  };
  const r = await ws("doctor");
  expect(r.ok).toBe(false);
  expect(r.checks.filter((c: any) => !c.ok).map((c: any) => `${c.name}: ${c.detail}`)).toEqual([
    "gh: not logged in: gh auth login",
    "hc: hc is down",
    "claude: claude is not on PATH: install it",
    "supervisor: none: type ws supervisor in a Herdr pane",
  ]);
  machine.up = true;
  machine.on = () => {};
  machine.me = "a";
  machine.live.add("a");
  await ws("supervisor");
  expect((await ws("doctor")).ok).toBe(true);
});

test("without gh, doctor passes and only a GitHub PR is refused, with the way out", async () => {
  await planned();
  await ws("set", "1", "--pr", "https://github.com/a/b/pull/1");
  machine.on = (cmd) => {
    if (cmd[0] === "gh") throw new WsError({ message: "cannot run gh: is it installed and on PATH?" });
    if (cmd[2] === 'command -v "$0"' && cmd.at(-1) === "gh") throw new WsError({ message: "x" });
  };
  const gh = (await ws("doctor")).checks.find((c: any) => c.name === "gh");
  expect(gh).toEqual({ name: "gh", ok: true, detail: "not installed: only needed for GitHub PRs" });
  expect(await err("gate", "1", "ready")).toContain("install it (https://cli.github.com), run gh auth login");
  await ws("set", "1", "--pr", "none");
  await ws("gate", "1", "ready");
  expect((await ws("done", "feat")).closed).toBe(true);
});

test("project rows can be listed, set and removed", async () => {
  await ws("project", "set", "acme", "x");
  await ws("project", "set", "acme", "y");
  expect(await ws("project", "ls")).toEqual({ projects: [{ name: "acme", harness: "y" }] });
  expect(await ws("project", "rm", "acme")).toEqual({ projects: [] });
  expect(await err("project", "rm", "acme")).toContain("no project");
  expect(await err("project", "set", "acme")).toContain("ws project set <name> <harness>");
});

test("the entry point prints text or --json, and a mistake as one ws: line with exit 1", async () => {
  const out = async (...a: string[]) => {
    const p = spawnWs(...a);
    return [await p.exited, await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  };
  expect(await out("project", "ls", "--json")).toEqual([0, '{"projects":[]}\n', ""]);
  expect(await out("show", "nope")).toEqual([1, "", 'ws: no workstream "nope"\n']);
  expect(await out("nope")).toEqual([1, "", expect.stringContaining("see ws --help")]);
  expect((await out("--version"))[1]).toContain("1.0.0");
  expect((await out("--help"))[1]).toContain("escalate");
}, 20_000);

// --- Dashboard

test("the web server reports what ls and show do, only for this machine", async () => {
  await ws("start", "feat", "--space", "Acme");
  machine.calls = [];
  let down = false;
  const server = listen(
    0,
    {
      ls: () =>
        down
          ? Promise.reject(new WsError({ message: "hc down" }))
          : Effect.runPromise(ls(false).pipe(Effect.provide(services()))),
      show: (ws) => Effect.runPromise(show(ws, true).pipe(Effect.provide(services()))),
      states: async () => ({ t1: "working" }),
      usage: async () => ({}),
      spaces: async () => [],
    },
    {} as any,
  );
  try {
    process.env.WS_PORT = "nope";
    expect(await err("web")).toContain("WS_PORT must be");
    const at = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${server.port}${path}`, init);
    expect(((await (await at("/api/ls")).json()) as Ls).workstreams.map((w) => w.name)).toEqual(["feat"]);
    expect(((await (await at("/api/show?ws=feat")).json()) as any).workstream).toMatchObject({
      name: "feat",
      status: "open",
    });
    expect(machine.calls.map((c) => c[1])).toEqual(["ls", "ls"]);
    expect(await (await at("/api/states")).json()).toEqual({ t1: "working" });
    for (const path of ["/api/show?ws=feat", "/api/states", "/api/usage"]) {
      expect((await at(path, { method: "POST" })).status).toBe(404);
      expect((await at(path, { headers: { host: "evil.example" } })).status).toBe(403);
    }
    expect((await at("/api/ls", { headers: { host: "evil.example" } })).status).toBe(403); // DNS rebinding
    expect((await at("/api/ls", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403); // another website
    expect((await at("/api/ls", { method: "POST" })).status).toBe(404);
    const second = Bun.spawn([process.execPath, join(import.meta.dir, "..", "main.ts"), "web", "--foreground"], {
      env: { ...process.env, WS_PORT: String(server.port) },
      stdout: "ignore",
      stderr: "pipe",
      timeout: 4000,
    });
    expect(await new Response(second.stderr).text()).toContain(`cannot serve on port ${server.port}`);
    down = true;
    const failed = await at("/api/ls");
    expect([failed.status, await failed.json()]).toEqual([500, { error: "hc down" }]);
    // The whole page comes from this server: it works without internet.
    const html = await (await at("/")).text();
    const files = [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)]
      .map((m) => m[1])
      .filter((f) => !f.startsWith("data:"));
    expect(files.length).toBeGreaterThan(1);
    for (const f of files) {
      expect(f).toStartWith("/");
      const r = await at(f);
      expect([f, r.status]).toEqual([f, 200]);
      expect(await r.text()).not.toMatch(/https?:\/\/[^"'\s]*(cdn|jsdelivr|unpkg)/);
    }
  } finally {
    await server.stop(true);
  }
});

const freePort = () => {
  const s = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = s;
  s.stop(true);
  return port!;
};
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
test("ws web is one background process that later calls point to", async () => {
  const port = freePort();
  const run = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, main, "web", "--json", ...args], {
      env: { ...process.env, WS_PORT: String(port), PORT: "1", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, error] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return (await p.exited) === 0 ? JSON.parse(out) : { error };
  };
  try {
    const both = await Promise.all([run(), run()]); // at once, from two terminals
    expect(both[0].pid).toBeGreaterThan(1);
    expect(both[1].pid).toBe(both[0].pid);
    expect(alive(both[0].pid)).toBe(true); // after the commands that started it have ended
    expect(await run()).toMatchObject({ pid: both[0].pid, url: `http://localhost:${port}` });
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toContain('x-data="workstreams"');
    expect(await run("--stop")).toMatchObject({ stopped: true });
    expect(await run("--stop")).toMatchObject({ stopped: false });
  } finally {
    await run("--stop");
  }
  const other = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => Response.json({ ws: 0 }) });
  try {
    expect((await run()).error).toContain(`port ${port} is taken`);
    expect((await run("--stop")).error).toContain(`port ${port} is taken`);
  } finally {
    await other.stop(true);
  }
}, 30_000);

test("the dashboard acts only for its own page, and winding down is the manager's job", async () => {
  const port = freePort(),
    folder = process.cwd();
  process.env.WS_PORT = String(port);
  const stop = new AbortController();
  const served = Effect.runPromiseExit(runWs(["web", "--foreground"]).pipe(Effect.provide(services())), {
    signal: stop.signal,
  });
  const own = { "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const post = async (path: string, body: unknown, headers: Record<string, string> = own) => {
    const r = await fetch(`http://localhost:${port}/api/${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return [r.status, await r.json()] as [number, any];
  };
  try {
    while (!(await fetch(`http://localhost:${port}/api/spaces`).catch(() => null))) await Bun.sleep(20);
    expect(await (await fetch(`http://localhost:${port}/api/spaces`)).json()).toEqual(["Acme"]);
    const made = { name: "feat", space: "Acme", goal: "Ship it", repos: `${tree}\n` };
    for (const headers of [
      { ...own, "sec-fetch-site": "same-site" },
      { ...own, "content-type": "text/plain" },
      { "content-type": own["content-type"] },
      { ...own, host: "evil.example" },
    ])
      expect((await post("start", made, headers))[0]).toBe(403);
    expect(sql("select * from workstream")).toEqual([]);
    expect((await post("start", { ...made, repos: "api" }))[1].error).toContain("full path");
    expect((await post("start", { ...made, space: "" }))[1].error).toBe("space is needed");
    const [status, started] = await post("start", made);
    expect([status, started.checkouts.length]).toEqual([200, 1]);
    const manager = started.manager.terminal;
    expect((await post("start", made))[1].error).toContain("already exists");
    expect((await post("start", { ...made, name: "other", client: "../up" }))[1].error).toContain("client name");
    expect(sql("select name from workstream")).toEqual([{ name: "feat" }]);
    expect((await post("start", { name: "question", space: "Acme", repos: "" }))[1].checkouts).toEqual([]);
    machine.calls = [];
    expect((await post("open", { ws: "feat", terminal: manager }))[0]).toBe(200);
    expect(machine.calls).toEqual([
      ["herdr-app", "do", "agent.focus", JSON.stringify({ terminal: manager })],
      ["herdr-app"],
    ]);
    expect((await post("open", { ws: "feat", terminal: "t999" }))[1].error).toContain("not a running agent");
    expect((await post("close", { ws: "feat" }))[1].sent_to).toBe(manager);
    expect(sent().at(-1)![1]).toContain("run ws done feat");
    expect(sql("select closed_at from workstream where name = 'feat'")).toEqual([{ closed_at: null }]); // the manager closes it
    machine.live.delete(manager);
    expect((await post("tell", { ws: "feat", message: "hurry" }))[1].warning).toContain("ws start feat");
    expect((await post("revive", { ws: "feat" }))[1].manager.terminal).not.toBe(manager);
    machine.me = "sup"; // the page runs under the terminal that started it, here the supervisor's
    machine.live.add("sup");
    await ws("supervisor");
    const { escalation } = await ws("escalate", "feat", "ship it?");
    await post("resolve", { id: String(escalation), answer: "yes" });
    expect(sent().at(-1)).toEqual(["sup", expect.stringContaining(`#${escalation} is answered: yes`)]);
  } finally {
    stop.abort();
    await served;
    process.chdir(folder); // serving moves to /
  }
});

test("the dashboard draws one tree: client, workstream, then its workers", () => {
  const agent = (role: string, live: boolean | null, checkout_id: number | null = null) => ({
    role,
    terminal: `t-${role}`,
    checkout_id,
    live,
  });
  const w = (over: object) => ({
    name: "acme-pr-fix",
    client: "acme",
    status: "plan",
    goal: null,
    checkouts: [{ id: 1, repo: "api" }],
    agents: [agent("reviewer", true, 1), agent("manager", true), agent("coder", false, 1)],
    ...over,
  });
  const states: States = { "t-manager": "working", "t-reviewer": "blocked", "t-coder": "working" };
  const draw = (over: Partial<Ls>) =>
    walk(treeOf({ liveness: "known", attention: [], workstreams: [w({})], ...over }, states)).map(({ n, path }) => [
      path.length,
      n.id,
      n.name,
      n.sub,
      n.word,
      n.ask,
    ]);
  expect(draw({})).toEqual([
    [0, "root", "Supervisor", "1 workstream", "", false],
    [1, "c/acme", "Acme", "1 workstream", "", false],
    [2, "w/acme-pr-fix", "PR Fix", "Building and reviewing", "Working", false],
    [3, "a/acme-pr-fix/t-coder", "Coder", "api", "Stopped", false], // ws's liveness wins over a leftover state
    [3, "a/acme-pr-fix/t-reviewer", "Reviewer", "api", "Needs you", true],
  ]);
  const question = { kind: "escalation", ws: "acme-pr-fix", id: 7, note: "ship?" };
  expect(draw({ attention: [question] })[2].slice(4)).toEqual(["Needs you", true]);
  const bare = [w({ name: "notes", client: null, status: "open", agents: [], checkouts: [] })];
  expect(draw({ workstreams: bare }).slice(1)).toEqual([
    [1, "c/", "No client", "1 workstream", "", false],
    [2, "w/notes", "Notes", "No repo, so no phases", "Stopped", false],
  ]);
  expect(draw({ workstreams: bare, liveness: "unknown" })[2][4]).toBe("Unknown"); // unknown is never dead
  expect(titleOf(w({}))).toBe("[Acme] PR Fix");
  expect(moodOf(agent("manager", true), {})).toBe("unknown"); // running, but its state could not be read
  expect(moodOf(agent("manager", null), states)).toBe("unknown");
  expect(["new", "plan", "review", "ready", "open"].map((s) => phaseOf(s)?.step)).toEqual([0, 1, 2, 3, undefined]);
  expect(idleOf(w({}), [{ kind: "stale", ws: "acme-pr-fix", idle_min: 125 }])).toBe("no update for 2 h"); // not "idle": its agents may be working
  const full = (tokens: number, window: number, live = true) =>
    contextOf(agent("manager", live), { "t-manager": { tokens, window } });
  expect(full(150_000, 200_000)).toEqual({ pct: 75, hot: true });
  expect([full(299_999, 1e6)?.hot, full(300_000, 1e6)?.hot]).toEqual([false, true]); // before the default compaction near 400k
  expect(full(1, 2, false)).toBeNull(); // a stopped agent has no live context
});

test("cards read stored updates, briefs and reports in parts, and keep other text whole", () => {
  expect(["built | tests | none", "only this", "a | b | c | none"].map(updateOf)).toEqual([
    { now: "built", next: "tests", more: "" },
    { now: "only this", next: "", more: "" },
    { now: "a", next: "c", more: "b" },
  ]);
  const began = performance.now();
  updateOf(`a${"\n".repeat(200_000)}b`);
  expect(performance.now() - began).toBeLessThan(500); // it runs on every redraw
  const brief =
    "# Slice 1/2: Add the thing\n\n## Goal\nIt works.\n\n## Do exactly this\n1. In x: y\n2. Test z\n\n## Done when\n- [ ] ok";
  expect(sliceOf(brief)).toEqual({
    n: 1,
    of: 2,
    title: "Add the thing",
    goal: "It works.",
    steps: ["In x: y", "Test z"],
    done: "- [ ] ok",
    raw: "",
  });
  const loose = "Slice 1/2: Foo. Never touch payments.\n1. check auth\n   and tokens\n2. test\nFiles allowed: a.ts";
  expect(sliceOf(loose)).toMatchObject({ title: "Foo", steps: ["check auth\n   and tokens", "test"], raw: loose });
  for (const odd of [
    brief.replace(/1\. In x: y\n2\. /, ""),
    brief.replace("2. Test z", "2. Test z\nCommit nothing yet"),
  ])
    expect(sliceOf(odd).raw).toBe(odd);
  expect(sliceOf("Check the diff for races")).toMatchObject({ of: 0, title: "", raw: "Check the diff for races" });
  expect(verdictOf("STATUS: done\nCHECKS:\n- a → pass (1)\n- b → fail\nNOTES: hi")).toEqual({
    status: "done",
    checks: 2,
    passed: 1,
    notes: "hi",
    raw: "",
  });
  expect(verdictOf("looks fine")).toMatchObject({ status: "", raw: "looks fine" });
});

test("the detail panel shows every stored value, and the palette finds workstreams by any word", () => {
  expect(
    factsOf({ id: 3, estimate: 55000, spend: null, new_column: "x", brief: "{}" }, ["brief"]).map((f) => [
      f.label,
      f.text,
    ]),
  ).toEqual([
    ["ID", "3"],
    ["Token estimate", (55000).toLocaleString()],
    ["New column", "x"],
  ]);
  expect(
    briefOf({ scope: ["a", "b"], space: "Acme", harness: { manager: "m", project: null } }).map((f) => f.lines),
  ).toEqual([["a", "b"], ["Acme"], ["manager: m"]]);
  expect([linkOf("https://x.dev/1"), linkOf("javascript:alert(1)"), linkOf("none"), linkOf(null)]).toEqual([
    "https://x.dev/1",
    null,
    null,
    null,
  ]);
  const event = (kind: string, resolved_at: number | null = null) => ({ kind, resolved_at }) as Event;
  expect([event("escalation"), event("escalation", 1), event("review"), event("beat")].map(toneOf)).toEqual([
    "open",
    "note",
    "gate",
    "note",
  ]);
  expect([59, 60, 47 * 60, 72 * 60].map((min) => spanOf(min * 60_000))).toEqual(["59 min", "1 h", "47 h", "3 days"]);
  const w = (name: string, repo: string) => ({
    name,
    client: null,
    status: "plan",
    goal: "Fix it",
    agents: [],
    checkouts: [{ id: 1, repo, ticket: "OPS-7", pr: null }],
  });
  const d: Ls = { liveness: "known", attention: [], workstreams: [w("login-bug", "api"), w("search", "web")] };
  const ids = (query: string, chosen = false) => commandsOf(treeOf(d, {}), query, chosen).map((c) => c.id);
  expect(ids("")).toEqual(["w/login-bug", "w/search", "new", "help", "next", "prev", "fit"]);
  expect([ids("API ops-7"), ids("bug web"), ids("log"), ids("show log", true)]).toEqual([
    ["w/login-bug"],
    [],
    ["w/login-bug"],
    ["history"],
  ]);
});
test("orders name their target, and say who they reached", () => {
  const d = {
    workstream: { id: 1, name: "feat", client: null, status: "ready", goal: null, brief: {}, closed_at: null },
    checkouts: [],
    agents: [
      {
        id: 1,
        role: "manager",
        terminal: "t1",
        checkout_id: null,
        live: true,
        model: null,
        started_at: 5,
        ended_at: null,
      },
    ],
    events: [
      {
        id: 6,
        kind: "escalation",
        checkout_id: null,
        at: 60,
        sha: null,
        note: null,
        answer: null,
        resolved_at: null,
      },
    ],
  };
  expect(ordersOf(d).map((o) => [o.id, o.path, o.body("go")])).toEqual([
    ["answer:6", "resolve", { id: "6", answer: "go" }],
    ["tell", "tell", { ws: "feat", message: "go" }],
    ["close", "close", { ws: "feat" }],
  ]);
  expect(ordersOf({ ...d, events: [], agents: [] }).map((o) => o.id)).toEqual(["revive", "tell", "close"]);
  expect(ordersOf({ ...d, workstream: { ...d.workstream, closed_at: 99 } }).map((o) => o.id)).toEqual(["answer:6"]);
  expect(saidOf({ sent_to: null, warning: "the manager did not get it" }, "Sent.")).toBe("the manager did not get it");
  expect(saidOf({ manager: {}, warning: "no project" }, "On it.")).toBe("On it. no project");
});
test("ws show --all adds the whole log and the ended agents; plain ws show stays short", async () => {
  await ws("start", "feat", "--space", "Acme");
  for (let i = 0; i < 12; i++) await ws("beat", "feat", `beat ${i}`);
  const db = new Database(process.env.WS_DB!);
  db.run("insert into agent(workstream_id,role,terminal,started_at,ended_at) values(1,'coder','t1',1,2)"); // ended, though its terminal is live again
  db.close();
  const short = await ws("show", "feat"),
    all = await ws("show", "feat", "--all");
  expect([short.events.length, short.agents.length]).toEqual([10, 1]);
  expect(all.events.length).toBe(12);
  expect(all.agents.map((a: any) => [a.role, a.live])).toEqual([
    ["coder", false],
    ["manager", true],
  ]);
});
test("every agent's state comes from one hc ls, without the ones it does not know", async () => {
  const said = { t1: "working", t2: "idle", t3: "done", t4: "blocked", t5: "error", t6: "new-word", t7: undefined };
  machine.live = new Set(Object.keys(said));
  machine.facts = Object.fromEntries(Object.entries(said).map(([t, status]) => [t, { status }]));
  const read = () => Effect.runPromise(states.pipe(Effect.provide(Runtime)));
  expect(await read()).toEqual({ t1: "working", t2: "idle", t3: "done", t4: "blocked", t5: "error" });
  expect(machine.calls).toEqual([["hc", "ls", "--json"]]);
  machine.up = false;
  await expect(read()).rejects.toThrow("hc is down");
});
test("the Herdr adapter reads context use from the session of a terminal's process or its parent", async () => {
  mkdirSync(join(dir, "sessions"));
  mkdirSync(join(dir, "projects", "p"), { recursive: true });
  writeFileSync(join(dir, "sessions", `${process.ppid}.json`), JSON.stringify({ sessionId: "s1" }));
  const reply = (model: string, usage: object, more = {}) =>
    JSON.stringify({ type: "assistant", message: { model, usage }, ...more });
  writeFileSync(
    join(dir, "projects", "p", "s1.jsonl"),
    [
      'cut off "usage"',
      reply("claude-opus-5-6", { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 50 }),
      reply("<synthetic>", { input_tokens: 5 }),
      reply("claude", { input_tokens: 7 }, { isSidechain: true }),
    ].join("\n"),
  );
  machine.live = new Set(["t1", "t2", "mac/t3", "t4"]);
  const claude = { agent: "claude-code" };
  // t1 runs something claude started: only its parent has a session file. t4 cannot be read, and must not hide t1.
  machine.facts = {
    t1: { ...claude, foreground: { pid: process.pid } },
    t2: { agent: "codex" },
    "mac/t3": claude,
    t4: claude,
  };
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    const read = () => Effect.runPromise(usage.pipe(Effect.provide(Runtime)));
    expect(await read()).toEqual({ t1: { tokens: 10_050, window: 1_000_000 } });
    const windowOf = async (model: string, tokens = 10) => {
      writeFileSync(join(dir, "projects", "p", "s1.jsonl"), reply(model, { input_tokens: tokens }));
      return (await read()).t1?.window;
    };
    for (const m of ["claude-opus-4-8", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-sonnet-4-6[1m]"])
      expect([m, await windowOf(m)]).toEqual([m, 1_000_000]);
    for (const m of [
      "claude-opus-4-6",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-4-20250514",
      "claude-opus-4@20250514",
    ])
      expect([m, await windowOf(m)]).toEqual([m, 200_000]);
    expect(await windowOf("claude-opus-4-6", 200_001)).toBe(1_000_000);
    expect(machine.calls).not.toContainEqual(["hc", "get", "mac/t3", "--json"]);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

// --- Rex

const inRex = async () => {
  machine.runtime = "rex";
  return planned();
};
const zsh = { pid: 2, name: "zsh" },
  login = { pid: 3, name: "login" };

test("a Rex server that is down, or answers in another shape, never reads as every agent being dead", async () => {
  await inRex();
  machine.up = false;
  expect((await ws("ls")).liveness).toContain("unknown (Rex did not answer");
  expect(await err("start", "feat")).toContain("can't tell whether manager block:1 is alive");
  expect((await ws("doctor")).checks.find((c: any) => c.name === "rex").detail).toBe("Rex: no Rex server is running");
  machine.up = true;
  machine.facts = { "block:1": { id: undefined } };
  expect((await ws("ls")).liveness).toContain("unknown");
  expect(machine.live.size).toBe(1);
  // Only the snapshot fails: sending would still work, but might type into a shell.
  expect((await ws("tell", "feat", "hurry")).sent_to).toBe(null);
  expect(sent()).toEqual([]);
});
test("a pane left with only a shell gets no message and no second agent, but an agent's own shell is alive", async () => {
  const manager = await inRex();
  machine.facts = { [manager]: { process: { foreground: zsh, child: login, ancestors: [login] } } };
  expect((await ws("ls")).workstreams[0].agents[0].live).toBe(null);
  expect((await ws("tell", "feat", "hurry")).sent_to).toBe(null);
  expect(sent()).toEqual([]);
  expect(await err("start", "feat", "--space", "Acme")).toContain("shows only a shell, close that pane");
  const git = { pid: 4, name: "git" };
  machine.facts = { [manager]: { process: { foreground: git, child: login, ancestors: [zsh, login] } } };
  expect((await ws("tell", "feat", "hurry")).sent_to).toBe(null); // the user's own program
  machine.facts = {
    [manager]: {
      process: { foreground: zsh, child: login, ancestors: [claude, zsh, login] },
      status: { records: [{ state: "working", app: "claude-code" }] },
    },
  };
  expect((await ws("tell", "feat", "hurry")).sent_to).toBe(manager);
  machine.facts = { [manager]: { process: { last_exit: { exit_code: 127 } } } }; // its program could not start
  expect((await ws("start", "feat", "--space", "Acme")).manager.terminal).toBe("block:2");
});
test("each runtime leaves the other's agents alone", async () => {
  await planned();
  const coder = (await ws("launch", "1", "coder", "--brief", "x")).terminal;
  machine.runtime = "rex";
  expect((await ws("ls")).attention).toEqual([]);
  sql("insert or replace into supervisor(id,terminal,at) values(1,'t9',1)");
  expect((await ws("doctor")).checks.find((c: any) => c.name === "supervisor").detail).toContain("leave it");
  expect(await err("start", "feat", "--space", "Acme")).toContain("run ws from there");
  await ws("set", "1", "--pr", "none");
  sql("insert into event(workstream_id,checkout_id,kind,sha,at) values(1,1,'review','x',1)");
  expect(await err("done", "feat")).toContain(`can't tell whether coder ${coder} still runs`);
  expect(sql("select closed_at from workstream")).toEqual([{ closed_at: null }]);
  expect((await ws("done", "feat", "--force")).still_running).toEqual([coder]);
  expect(machine.live.has(coder)).toBe(true);
  await ws("start", "other", "--space", "Acme");
  machine.runtime = "herdr";
  expect((await ws("ls")).workstreams[0].agents[0].live).toBe(null);
});
test("ws done refuses while the runtime is down, and stops a worker opened since it first looked", async () => {
  const manager = await inRex();
  const coder = (await ws("launch", "1", "coder", "--brief", "x")).terminal;
  await ws("set", "1", "--pr", "none");
  sql("insert into event(workstream_id,checkout_id,kind,sha,at) values(1,1,'review','x',1)");
  machine.up = false;
  expect(await err("done", "feat")).toContain("still runs (Rex did not answer");
  expect(sql("select closed_at from workstream")).toEqual([{ closed_at: null }]);
  machine.up = true;
  // Missing from the first look only, as if it opened just after.
  machine.live.delete(coder);
  const push = machine.calls.push.bind(machine.calls);
  let looks = 0;
  machine.calls.push = (...c) => {
    if (c[0].includes("-e") && !c[0].includes("--args") && ++looks === 2) machine.live.add(coder);
    return push(...c);
  };
  expect((await ws("done", "feat", "--force")).still_running).toBeUndefined();
  expect([...machine.live]).toEqual([manager]);
  expect(machine.calls).toContainEqual(["rex", "block", "close", "-s", coder, coder]);
});
test("Rex reports each agent's state, and blocked when any part of it waits for a person", async () => {
  machine.runtime = "rex";
  const said: Record<string, object | object[]> = {
    "block:1": [{ state: "working", app: "claude-code" }],
    "block:2": [{ state: "working" }, { id: "startup/hooks", state: "blocked" }],
    "block:3": [{ id: "part", state: "done" }],
    "block:4": {},
  };
  machine.live = new Set(Object.keys(said));
  machine.facts = Object.fromEntries(Object.entries(said).map(([t, records]) => [t, { status: { records } }]));
  const read = Effect.runPromise(states.pipe(Effect.provide(RexRuntime)));
  expect(await read).toEqual({ "block:1": "working", "block:2": "blocked" });
});
test("Rex calls name the session of the pane they act on, and never move the user's view", async () => {
  const manager = await inRex();
  const coder = (await ws("launch", "1", "coder", "--brief", "x")).terminal;
  await ws("launch", "1", "reviewer", "--sha", "HEAD");
  const runs = machine.calls.filter((c) => c[1] === "run");
  expect(runs.every((c) => c.includes("--focus=false"))).toBe(true);
  const until = (c: string[]) => c.slice(2, c.indexOf("--focus=false"));
  expect(runs.map(until)).toEqual([
    ["-s", "session:1"],
    ["-s", manager, "-b", manager, "--split=right"],
    ["-s", coder, "-b", coder, "--split=below"],
  ]);
  await ws("tell", "feat", "hurry");
  expect(machine.calls.at(-1)!.slice(0, 4)).toEqual(["rex", "do", "-s", manager]);
  expect(sent().at(-1)).toEqual([manager, expect.stringContaining("hurry")]);
  // The fake does not run Lua, so this only holds the order: look for a prompt, then paste, then press Enter.
  const script = machine.calls.at(-1)!.find((a) => a.includes("block.event"))!;
  const order = ['"blocked"', '"paste"', '"\\r"'].map((s) => script.indexOf(s));
  expect(order.every((at, i) => at > (order[i - 1] ?? 0))).toBe(true);
});
test("ws uses the runtime it was called from, or else the one that is installed", async () => {
  const fake = (...names: string[]) => {
    const bin = mkdtempSync(join(dir, "bin-"));
    for (const n of names) {
      writeFileSync(join(bin, n), `#!/bin/sh\necho '{"terminals":[],"spaces":[],"blocks":{}}'\n`);
      chmodSync(join(bin, n), 0o755);
    }
    return bin;
  };
  const both = fake("hc", "herdr-app", "rex"),
    onlyRex = fake("rex");
  // A server is found by its process name, so a shell of that name stands in for one.
  const server = (name: string) => {
    const path = join(mkdtempSync(join(dir, "server-")), name);
    symlinkSync("/bin/bash", path);
    return [path, "-c", '"$@"; exit $?', "sh"];
  };
  const chosen = async (bin: string, env: object, under: string[] = []) => {
    const p = Bun.spawn([...under, process.execPath, main, "doctor", "--json"], {
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, ...env },
      stdout: "pipe",
      stderr: "ignore",
    });
    const { checks } = JSON.parse(await new Response(p.stdout).text());
    return checks.map((c: any) => c.name).find((n: string) => n === "hc" || n === "rex");
  };
  const inside = { HC_TERMINAL_ID: "t1", REX_BLOCK: "block:1" };
  expect(
    await Promise.all([
      chosen(both, { REX_BLOCK: "block:1" }),
      chosen(both, { HC_TERMINAL_ID: "t1" }),
      chosen(both, {}),
      chosen(onlyRex, {}),
      chosen(both, inside, server("rex")),
      chosen(both, inside, server("herdr-core")),
    ]),
  ).toEqual(["rex", "hc", "hc", "rex", "rex", "hc"]);
});

// --- Real processes and the database

test("sh leaves a command's background children running (a hook's daemon outlives ws)", async () => {
  const f = join(dir, "bg-done");
  await Effect.runPromise(realShell.sh("sh", "-c", `(sleep 1; touch '${f}') >/dev/null 2>&1 &`));
  await Bun.sleep(1500);
  expect(existsSync(f)).toBe(true);
});
test("the supervisor session shares ws's process group, so it keeps the terminal", async () => {
  const f = join(dir, "pgid");
  await Effect.runPromise(realShell.attach("sh", "-c", `ps -o pgid= -p $$ > '${f}'`));
  expect((await Bun.file(f).text()).trim()).toBe(real(["ps", "-o", "pgid=", "-p", String(process.pid)]).trim());
});

test("stopping ws waits for the supervisor session", async () => {
  const f = join(dir, "session-done");
  const code = `import { Effect } from "effect"; import { BunRuntime } from "@effect/platform-bun";
    import { attach } from "${join(import.meta.dir, "../lib/shell.ts")}";
    BunRuntime.runMain(attach("sh", "-c", "echo up; sleep 1; touch '${f}'"));`;
  const p = Bun.spawn([process.execPath, "-e", code], { cwd: import.meta.dir, stdout: "pipe" });
  await p.stdout.getReader().read();
  p.kill("SIGTERM");
  await p.exited;
  expect(existsSync(f)).toBe(true);
});

test("a database failure is not reported as a mistake in the command", async () => {
  await planned();
  sql("create trigger broken before insert on event begin select raise(abort, 'disk trouble'); end");
  await expect(ws("beat", "feat", "x")).rejects.toMatchObject({ _tag: "SqlError" });
});

test("a database from before version 1 is backed up once and keeps its meaning", async () => {
  await planned();
  await ws("set", "1", "--pr", PR);
  await ws("launch", "1", "coder", "--brief", "x");
  // Each history as the old version wrote it, and what it still needs now.
  const upgraded = async (...kinds: string[]) => {
    sql("delete from event");
    sql("pragma user_version=0");
    for (const k of kinds)
      sql(`insert into event(workstream_id,checkout_id,kind,sha,note,at) values(1,1,'${k}','${head()}','n',1)`);
    return [(await ws("ls")).workstreams[0].checkouts[0].status, (await err("gate", "1", "ready")) === ""];
  };
  expect(await upgraded("plan", "slice", "review1")).toEqual(["plan", false]); // only the final review counts
  const copy = new Database(`${process.env.WS_DB}.before-v1`);
  expect(copy.query("select kind from event order by id desc limit 1").get()).toEqual({ kind: "review1" });
  expect(await upgraded("plan", "slice", "review1", "review2", "fix")).toEqual(["plan", false]);
  expect(await upgraded("plan", "slice", "review1", "fix", "review2")).toEqual(["review", true]);
  expect(await upgraded("plan", "slice", "review1", "review2", "ready", "compound")).toEqual(["ready", true]);
  await upgraded("plan", "approval");
  expect((await ws("ls")).attention.map((a: any) => a.kind)).toContain("escalation");
});

test("a database that cannot be backed up is not upgraded", async () => {
  await planned();
  sql("pragma user_version=0");
  sql("update event set kind='review2'");
  chmodSync(dir, 0o555); // the database can still be written, but nothing new created next to it
  try {
    expect(await err("ls")).toContain("was not upgraded");
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(sql("select kind from event")).toEqual([{ kind: "review2" }]);
  await ws("ls");
  expect(sql("select kind from event")).toEqual([{ kind: "review" }]);
});

test("commands at the same time upgrade an old database once and wait out a long write lock", async () => {
  await ws("project", "set", "acme", "x");
  sql("pragma user_version=0");
  await ws("start", "old", "--space", "Acme");
  sql("pragma user_version=0");
  const set = async (n: string) => {
    const p = spawnWs("project", "set", n, "h");
    return [await p.exited, await new Response(p.stderr).text()];
  };
  expect(await Promise.all(Array.from({ length: 8 }, (_, i) => set(`w${i}`)))).toEqual(Array(8).fill([0, ""]));
  const db = new Database(process.env.WS_DB!);
  db.exec("begin immediate");
  const waiting = set("late");
  await Bun.sleep(6000); // longer than the client's default 5 seconds
  db.exec("commit");
  db.close();
  expect(await waiting).toEqual([0, ""]);
  expect((await ws("project", "ls")).projects.length).toBe(10);
}, 20_000);

// --- Architecture

test("without overrides, everything ws keeps is in ~/.ws", async () => {
  const { WS_DB, WS_CONFIG, WS_AGENTS, ...rest } = process.env;
  const env = { ...rest, HOME: dir, PATH: "/usr/bin:/bin" }; // not this machine's hc or gh
  const p = Bun.spawn([process.execPath, main, "config"], { env, stdout: "pipe" });
  expect(await new Response(p.stdout).text()).toContain(join(dir, ".ws", "ws.toml"));
  expect(await p.exited).toBe(0);
  expect(readFileSync(join(dir, ".ws", "workstreams.db")).length).toBeGreaterThan(0);
  expect(statSync(join(dir, ".ws")).mode & 0o777).toBe(0o700);

  writeFileSync(join(dir, ".ws", "agents.md"), "| a | b |\n");
  const doctor = Bun.spawn([process.execPath, main, "doctor"], { env, stdout: "pipe" });
  expect(await new Response(doctor.stdout).text()).toContain(join(dir, ".ws", "agents.md"));
});

// The dependency rule: each layer may import only what is listed. README.md "Source layout" explains it.
const MAY_IMPORT: Record<string, string[]> = {
  main: ["cli", "database", "runtime"],
  cli: ["web", "services", "briefs", "database", "runtime", "config", "lib", "domain"],
  web: ["services", "lib", "domain"],
  services: ["briefs", "database", "runtime", "config", "lib", "domain"],
  briefs: ["runtime", "domain"],
  database: ["lib", "domain"],
  runtime: ["lib", "domain"],
  config: ["lib", "domain"],
  lib: ["domain"],
  domain: [],
};
test("layers import only downward, without cycles", () => {
  const src = join(import.meta.dir, "..");
  const layer = (file: string) => file.split("/")[0].replace(/\.ts$/, "");
  const files = [...new Bun.Glob("**/*.ts").scanSync(src)].filter((f) => layer(f) !== "tests");
  const imports = new Map(
    files.map((f) => [
      f,
      [...readFileSync(join(src, f), "utf8").matchAll(/(?:from|import|require)\s*\(?\s*["'`](\.[^"'`]+)["'`]/g)]
        .map((m) => relative(src, Bun.resolveSync(m[1], join(src, f, ".."))))
        .filter((t) => !t.startsWith("..")),
    ]),
  ); // ../package.json is not a layer
  const bad = files.flatMap((f) =>
    imports
      .get(f)!
      .filter((t) => layer(t) !== layer(f) && !MAY_IMPORT[layer(f)]?.includes(layer(t)))
      .map((t) => `${f} -> ${t}`),
  );
  expect(bad).toEqual([]);
  const done = new Set<string>();
  const visit = (f: string, path: string[]): void => {
    if (path.includes(f)) throw new Error(`import cycle: ${[...path, f].join(" -> ")}`);
    if (done.has(f)) return;
    for (const t of imports.get(f) ?? []) visit(t, [...path, f]);
    done.add(f);
  };
  for (const f of files) visit(f, []);
  expect(imports.get("main.ts")).toContain("cli/commands.ts"); // the scan really sees imports
});
test("the file tree in the README is the real one", () => {
  const readme = readFileSync(join(import.meta.dir, "../../README.md"), "utf8");
  const tree = readme.match(/```\nsrc\/\n([^]*?)```/)![1];
  let folder = "";
  const listed: string[] = [];
  for (const line of tree.split("\n")) {
    const name = line.match(/[├└]── ([\w./-]+)/)?.[1];
    if (!name) continue;
    if (/^[├└]/.test(line)) folder = name.endsWith("/") ? name : "";
    if (!name.endsWith("/")) listed.push(line.startsWith("│") || line.startsWith(" ") ? folder + name : name);
  }
  expect(listed.sort()).toEqual([...new Bun.Glob("**/*.ts").scanSync(join(import.meta.dir, ".."))].sort());
});
test("only each adapter names its runtime's commands, and only main chooses one", () => {
  const src = join(import.meta.dir, "..");
  const files = [...new Bun.Glob("**/*.ts").scanSync(src)].filter((f) => !f.startsWith("tests"));
  const naming = (words: RegExp) => files.filter((f) => words.test(readFileSync(join(src, f), "utf8")));
  expect(naming(/["'`]hc["'` ]|herdr-app|HC_TERMINAL_ID/)).toEqual(["runtime/herdr.ts"]);
  expect(naming(/["'`]rex["'` ]|REX_BLOCK/)).toEqual(["runtime/rex.ts"]);
  expect(naming(/from "[^"]*\/(herdr|rex)"/)).toEqual(["main.ts"]);
});
