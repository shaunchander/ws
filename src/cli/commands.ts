// The command line: each command's arguments, flags and help, and the service it calls. No rules here.
import { Effect, Option } from "effect";
import { Argument, CliOutput, Command, Flag } from "effect/cli";
import pkg from "../../package.json" with { type: "json" };
import { Adapter } from "../runtime/adapter";
import { SLICE } from "../briefs/coder";
import { supervisorGuide } from "../briefs/supervisor";
import { configFile, settings, settingsText } from "../config/settings";
import { GATES } from "../domain/types";
import { UsageError, WsError } from "../domain/errors";
import { fail } from "../lib/helpers";
import { openWorkstream, projects, removeProject, setProject } from "../database/models";
import { launchWorker, managerBriefOf } from "../services/agents";
import { recordGate, setPr } from "../services/gates";
import { ask, beat, escalate, report, resolveEscalation, startSupervisor, tell } from "../services/messages";
import { doctor, ls } from "../services/reports";
import { done, reopen, show, start } from "../services/workstreams";
import { serve, stopWeb, web } from "../web";

const text = (name: string, help: string) =>
  Flag.String(name).pipe(Flag.withDescription(help), Flag.optional, Flag.map(Option.getOrUndefined));
const many = (name: string, help: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(`${help} (repeatable)`),
    Flag.atLeast(0),
    Flag.map((v) => (v.length ? [...v] : undefined)),
  );
const yes = (name: string, help: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(help), Flag.withDefault(false));
const arg = (name: string, help: string) => Argument.String(name).pipe(Argument.withDescription(help));
const maybe = (name: string, help: string) =>
  arg(name, help).pipe(Argument.optional, Argument.map(Option.getOrUndefined));
const ws = arg("workstream", "its name"),
  co = arg("checkout", "its number, from ws show");

// Each command's result goes to `out`, which the entry point prints.
const commands = (out: (result: unknown) => void) => {
  const make = <const C extends Command.Command.Config, A, E, R>(
    name: string,
    help: string,
    config: C,
    run: (o: Command.Command.Config.Infer<C>) => Effect.Effect<A, E, R>,
  ) => Command.make(name, config, (o) => run(o).pipe(Effect.map(out))).pipe(Command.withDescription(help));
  return [
    make(
      "start",
      "Create a workstream, with a worktree per --repo if it has any, and launch its manager. Again: add repos, fill in what was left out, or relaunch a dead manager.",
      {
        name: arg("name", "a letter, then lowercase, digits, dashes"),
        repo: many("repo", "path of a repo to change; none for a question or research"),
        client: text("client", "whose work it is; picks the project harness"),
        space: text("space", "where the manager's tab opens; needed for a new workstream"),
        "pm-repo": text("pm-repo", "path of the project-management repo"),
        goal: text("goal", "the outcome, in one sentence"),
        ticket: text("ticket", "ticket id"),
        url: text("url", "ticket link"),
        scope: many("scope", "in scope"),
        out: many("out", "out of scope"),
        accept: many("accept", "acceptance check"),
        read: many("read", "document to read first"),
        branch: text("branch", "branch to use instead of the default"),
        base: text("base", "what a new branch starts from (default HEAD)"),
      },
      ({ name, ...o }) => start(name, o),
    ),
    make(
      "launch",
      "Launch a coder or reviewer on a checkout.",
      {
        co,
        role: Argument.Literals("role", ["coder", "reviewer"]),
        brief: text("brief", "the slice, or what to check"),
        sha: text("sha", "the commit to review"),
      },
      ({ co, role, ...o }) => launchWorker(co, role, o),
    ),
    make(
      "gate",
      "Record that a checkout passed a gate: plan, review, ready.",
      {
        co,
        gate: Argument.Literals("gate", GATES),
        plan: text("plan", "plan: path of the written plan"),
        sha: text("sha", "review: the commit that passed"),
        note: text("note", "kept with the gate"),
      },
      ({ co, gate, ...o }) => recordGate(co, gate, o),
    ),
    make(
      "set",
      "Record a checkout's pull request.",
      { co, pr: Flag.String("pr").pipe(Flag.withDescription('its URL, or "none" when nothing ships')) },
      (o) => setPr(o.co, o.pr),
    ),
    make(
      "done",
      "Close a workstream whose checkouts, if any, are ready and merged, and stop its workers.",
      { ws, force: yes("force", "close it without the checks") },
      (o) => done(o.ws, o.force),
    ),
    make(
      "reopen",
      "Take up a finished workstream again: new checkouts, and a new manager that knows its history.",
      {
        ws,
        why: arg("why", "what is wrong, in the user's words"),
        repo: many("repo", "path of a repo the fix changes; at least one, unless it never had any"),
        base: text("base", "what the new branches start from (default HEAD)"),
        space: text("space", "where the manager's tab opens, if its old one is gone"),
      },
      ({ ws, why, ...o }) => reopen(ws, why, o),
    ),
    make(
      "report",
      "Save a coder's or reviewer's report, read from stdin, and send it to its manager.",
      {
        co,
        role: Argument.Literals("role", ["coder", "reviewer"]),
      },
      (o) => report(o.co, o.role),
    ),
    make(
      "beat",
      "Tell the supervisor where a workstream stands.",
      { ws, message: arg("message", "where it stands, and what is next") },
      (o) => beat(o.ws, o.message),
    ),
    make(
      "escalate",
      "Ask the user for a decision. Blocks gates and launches until it is answered.",
      { ws, question: arg("question", "the decision needed") },
      (o) => escalate(o.ws, o.question),
    ),
    make(
      "resolve",
      "Record the user's answer to an escalation and tell the manager.",
      { id: arg("id", "from ws ls"), answer: arg("answer", "in the user's words") },
      (o) => resolveEscalation(o.id, o.answer),
    ),
    make(
      "tell",
      "Record the user's steering and tell the manager.",
      { ws, message: arg("message", "in the user's words") },
      (o) => tell(o.ws, o.message),
    ),
    make(
      "ask",
      "Pass the user's words to the supervisor.",
      { words: arg("words", "anything").pipe(Argument.atLeast(1)) },
      (o) => ask(o.words.join(" ")),
    ),
    make("ls", "Every open workstream, and what needs attention first.", { all: yes("all", "closed ones too") }, (o) =>
      ls(o.all),
    ),
    make(
      "show",
      "One workstream: its checkouts, agents and latest events.",
      { ws, all: yes("all", "every event, and the agents that have ended") },
      (o) => show(o.ws, o.all),
    ),
    make(
      "guide",
      "How to work: supervisor, manager <workstream>, or slice (the shape of a coder's brief).",
      { topic: Argument.Literals("topic", ["supervisor", "manager", "slice"]), ws: maybe("workstream", "for manager") },
      (o) =>
        Effect.gen(function* () {
          if (o.topic === "slice") return { text: SLICE };
          if (o.topic === "manager")
            return {
              text: yield* managerBriefOf(
                yield* openWorkstream(o.ws ?? (yield* fail("ws guide manager <workstream>"))),
              ),
            };
          // A broken ws.toml only costs the user's name here: the guide says how to fix it.
          return {
            text: supervisorGuide(
              (yield* Adapter).text,
              yield* settings.pipe(
                Effect.map((s) => s.user),
                Effect.catch(() => Effect.succeed(undefined)),
              ),
            ),
          };
        }),
    ),
    make(
      "supervisor",
      "Make this terminal the supervisor; typed by a person, also start the supervisor agent here.",
      {},
      () => startSupervisor,
    ),
    make(
      "project",
      'Which skill harness a client\'s managers use; the row "workers" is for every coder and reviewer.',
      {
        action: Argument.Literals("action", ["ls", "set", "rm"]),
        name: maybe("name", "the client, or workers"),
        harness: maybe("harness", "for set"),
      },
      (o) =>
        Effect.gen(function* () {
          if (o.action === "set")
            yield* setProject(
              o.name ?? (yield* fail("ws project set <name> <harness>")),
              o.harness ?? (yield* fail("ws project set <name> <harness>")),
            );
          if (o.action === "rm" && !(yield* removeProject(o.name ?? (yield* fail("ws project rm <name>")))))
            yield* fail(`no project "${o.name}"`);
          return { projects: yield* projects };
        }),
    ),
    make("config", "Your settings, and the file to edit to change them.", {}, () =>
      Effect.gen(function* () {
        return { path: yield* configFile, text: yield* settingsText };
      }),
    ),
    make(
      "web",
      "Open the dashboard on http://localhost:4747. It runs in the background; run again, this points to the same one.",
      {
        stop: yes("stop", "stop it"),
        foreground: yes("foreground", "serve in this terminal instead, until it is closed"),
      },
      (o) =>
        Effect.gen(function* () {
          if (o.stop) return yield* stopWeb;
          return yield* o.foreground ? serve : web;
        }),
    ),
    make("doctor", "Check that this machine has everything ws needs.", {}, () => doctor),
  ] as const;
};

// Help and --version print themselves; mistakes become errors for the entry point to print.
const presenter = CliOutput.layerPresenter({
  present: (ev) =>
    ev._tag === "Version" || (ev._tag === "Help" && ev.reason === "Requested")
      ? CliOutput.defaultPresenter.present(ev)
      : Effect.void,
});

// build.sh fills in the commit, for bug reports.
const version = process.env.WS_BUILD ? `${pkg.version} (${process.env.WS_BUILD})` : pkg.version;

// Runs one ws command. The result is undefined for --help and --version.
export const run = (argv: ReadonlyArray<string>) =>
  Effect.suspend(() => {
    let result: unknown;
    const app = Command.make("ws").pipe(
      Command.withDescription(
        "Runs agents in one fixed shape: user, supervisor, a manager per workstream, a coder and a reviewer per checkout. Supervisor: start with `ws guide supervisor`. Manager: `ws guide manager <workstream>`. Coder or reviewer: follow your brief.",
      ),
      Command.withSharedFlags({ json: yes("json", "print JSON") }),
      Command.withSubcommands(
        commands((r) => {
          result = r;
        }),
      ),
    );
    return Command.runWith(app, { version, renderErrors: false })(argv).pipe(
      Effect.catchTag(
        "SqlError",
        (e) =>
          /SQLITE_BUSY|database is locked/.test(Bun.inspect(e))
            ? Effect.fail(
                new WsError({
                  message: "the database stayed locked by another ws command: check ws show before running this again",
                }),
              )
            : Effect.die(e), // a bug or a broken database, not a mistake in the command
      ),
      Effect.catch((e: any): Effect.Effect<never, WsError | UsageError> =>
        e instanceof WsError
          ? Effect.fail(e)
          : Effect.fail(
              new UsageError({
                message:
                  e.errors?.map((x: any) => x.message).join("; ") ||
                  (e._tag === "ShowHelp" ? "which command?" : String(e.message)),
              }),
            ),
      ),
      Effect.map(() => result),
    );
  }).pipe(Effect.provide(presenter));
