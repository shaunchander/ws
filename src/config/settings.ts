// Settings: ~/.ws/ws.toml (every key optional), over the defaults here.
import { existsSync, readFileSync } from "node:fs";
import { Effect } from "effect";
import { ROLES, type Role } from "../domain/types";
import { WsError } from "../domain/errors";
import { absolute, fail, home } from "../lib/helpers";

export type Agent = { model: string; command: string[] };
export type Settings = {
  user?: string;
  branch_prefix?: string;
  worktrees: string;
  stale_minutes: number;
  agents: Record<Role, Agent>;
};

// {model} is filled in at launch. ws adds the brief as the last argument.
const WORKER: Agent = {
  model: "claude-opus-5-6",
  command: ["claude", "--permission-mode", "auto", "--model", "{model}", "--effort", "medium"],
};
const DEFAULTS: Record<Role, Agent> = {
  supervisor: {
    model: "gpt-6.3-astra",
    // prettier-ignore
    command: ["codex", "--no-daemon", "--approve-for-me", "-m", "{model}", "-c", 'model_reasoning_effort="medium"', "-c", "features.hooks=false"],
  },
  manager: WORKER,
  coder: WORKER,
  reviewer: WORKER,
};

export const configFile = Effect.sync(() => process.env.WS_CONFIG ?? home("ws.toml"));

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// Read at each use. A mistake fails, naming the file and the key, rather than being ignored.
export const settings = Effect.gen(function* () {
  const path = yield* configFile;
  const bad = (why: string) => fail(`${path}: ${why}`);
  const file = !existsSync(path)
    ? {}
    : yield* Effect.try({
        try: () => Bun.TOML.parse(readFileSync(path, "utf8")) as Record<string, unknown>,
        catch: (e: any) => new WsError({ message: `${path}: ${e.message}` }),
      });
  const known = (table: Record<string, unknown>, keys: readonly string[], where: string) => {
    const extra = Object.keys(table).find((k) => !keys.includes(k));
    return extra === undefined ? Effect.void : bad(`unknown ${where} "${extra}": use ${keys.join(", ")}`);
  };
  yield* known(file, ["user", "branch_prefix", "worktrees", "stale_minutes", "agents"], "key");
  for (const k of ["user", "branch_prefix", "worktrees"])
    if (file[k] !== undefined && !isText(file[k])) yield* bad(`${k} must be text`);
  const stale = file.stale_minutes ?? 60;
  if (typeof stale !== "number" || !Number.isFinite(stale) || stale <= 0)
    return yield* bad("stale_minutes must be a number above 0");
  const tables = file.agents ?? {};
  if (!isTable(tables)) return yield* bad("agents must be tables: [agents.coder]");
  yield* known(tables, ROLES, "agent");
  const agents = {} as Record<Role, Agent>;
  for (const role of ROLES) {
    const a = tables[role] ?? {};
    if (!isTable(a)) return yield* bad(`agents.${role} must be a table: [agents.${role}]`);
    yield* known(a, ["model", "command"], `agents.${role} key`);
    const { model = a.command === undefined ? DEFAULTS[role].model : undefined, command = DEFAULTS[role].command } = a;
    if (!isText(model)) return yield* bad(`agents.${role} needs model, as text`);
    if (!Array.isArray(command) || !command.length || !command.every(isText))
      return yield* bad(`agents.${role}.command must be a list of text, like ["claude", "--model", "{model}"]`);
    agents[role] = { model, command };
  }
  return {
    user: file.user,
    branch_prefix: file.branch_prefix,
    worktrees: file.worktrees ?? "~/.herdr/worktrees",
    stale_minutes: stale,
    agents,
  } as Settings;
});

export const argvOf = (a: Agent) => a.command.map((x) => x.replaceAll("{model}", a.model));
// The program a command runs, past a leading `env NAME=value`.
export const programOf = (command: string[]) => command.find((x) => x !== "env" && !/^\w+=/.test(x)) ?? command[0];

export const wtRoot = settings.pipe(Effect.map((s) => absolute(s.worktrees)));

// ws config: the file's settings over the defaults, written as the file itself, so an agent can save it and edit it.
export const settingsText = Effect.gen(function* () {
  const path = yield* configFile,
    s = yield* settings;
  const line = (k: string, v: unknown, hint: string) =>
    v === undefined ? `# ${k} = ${hint}` : `${k} = ${JSON.stringify(v)}`; // JSON text, numbers and lists are valid TOML
  return `# ws settings: ${path} (${existsSync(path) ? "in use" : "not created yet; save this there to start"})
# Edit that file, then run \`ws doctor\` to check it. Every key is optional; without the key, ws uses its default.

${line("user", s.user, '"Your Name"  # not set: briefs say "the user"')}
${line("branch_prefix", s.branch_prefix, '"name"  # not set: your first name in git config user.name')}
${line("worktrees", s.worktrees, "")}
${line("stale_minutes", s.stale_minutes, "")}

# Agents: ws runs command, with {model} filled in and the first message added as the last argument.
# To use another CLI, change command; the CLI must take its first message as the last argument.
# A role with a command needs a model too: it is recorded with each agent.
${ROLES.map((r) => `\n[agents.${r}]\n${line("model", s.agents[r].model, "")}\n${line("command", s.agents[r].command, "")}`).join("\n")}`;
});
