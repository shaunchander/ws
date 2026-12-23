// What the dashboard shows, worked out from what `ws ls` and `ws show` return. Pure.
import { GATES, type AgentState } from "../domain/types";

export type Agent = { role: string; terminal: string; checkout_id: number | null; live: boolean | null };
export type Checkout = { id: number; repo: string; ticket?: string | null; pr?: string | null; status?: string };
export type Workstream = {
  name: string;
  client: string | null;
  status: string;
  goal: string | null;
  agents: Agent[];
  checkouts: Checkout[];
};
export type Attention = { kind: string; ws: string; id?: number; note?: string; idle_min?: number };
export type Ls = { liveness: string; attention: Attention[]; workstreams: Workstream[] };
export type Usage = Record<string, { tokens: number; window: number }>;
// One workstream in full, as `ws show --all` returns it: the stored rows, plus each status and each agent's liveness.
export type Event = {
  id: number;
  checkout_id: number | null;
  kind: string;
  sha: string | null;
  note: string | null;
  answer: string | null;
  at: number;
  resolved_at: number | null;
};
export type Detail = {
  workstream: {
    id: number;
    name: string;
    client: string | null;
    status: string;
    goal: string | null;
    brief: Record<string, unknown>;
    [column: string]: unknown;
  };
  checkouts: (Checkout & { [column: string]: unknown })[];
  agents: (Agent & { id: number; model: string | null; started_at: number; ended_at: number | null })[];
  events: Event[];
};
export type States = Record<string, AgentState>;
export type Mood = AgentState | "stopped" | "unknown";

const RED_AT = 0.75; // the share of usable context that counts as nearly full
const COMPACT_AT = 400_000; // Claude Code's default auto-compact window on 1M models
const UPPER = new Set(["pr", "api", "ecs"]);
// Every mood, and its word on a card.
const MOODS: readonly (readonly [Mood, string])[] = [
  ["blocked", "Needs you"],
  ["error", "Hit an error"],
  ["working", "Working"],
  ["done", "Turn done"],
  ["idle", "Sleeping"],
  ["stopped", "Stopped"],
  ["unknown", "Unknown"],
];
const WORDS = Object.fromEntries(MOODS) as Record<Mood, string>;

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
// Its name without its client, which the tree shows above it.
const plainOf = (w: Pick<Workstream, "name" | "client">) => {
  const c = w.client ?? "";
  const rest = c && w.name.startsWith(`${c}-`) ? w.name.slice(c.length + 1) : w.name;
  return rest
    .split("-")
    .filter(Boolean)
    .map((p) => (UPPER.has(p) ? p.toUpperCase() : cap(p)))
    .join(" ");
};
export const titleOf = (w: Pick<Workstream, "name" | "client">) =>
  w.client ? `[${cap(w.client)}] ${plainOf(w)}` : plainOf(w);
const managerOf = (w: Workstream) => w.agents.find((a) => a.role === "manager");
// null liveness is unknown, never dead. With liveness known, a missing manager row (its launch failed) is stopped.
// ws decides whether an agent runs; the runtime only says what a running one is doing.
export const moodOf = (a: Agent, states: States): Mood =>
  a.live === false ? "stopped" : a.live === null ? "unknown" : (states[a.terminal] ?? "unknown");
const questionsOf = (w: Workstream, attention: Attention[]) =>
  attention.filter((a) => a.ws === w.name && a.kind === "escalation");
export const spanOf = (ms: number) => {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 60 ? `${min} min` : min < 48 * 60 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} days`;
};
// How long ws has heard nothing: an agent can be hard at work meanwhile.
export const idleOf = (w: Workstream, attention: Attention[]) => {
  const min = attention.find((a) => a.ws === w.name && a.kind === "stale")?.idle_min;
  return min == null ? "" : `no update for ${spanOf(min * 60_000)}`;
};
// How full an agent's context is, known for Claude Code agents on this machine only.
export const contextOf = (a: Agent, usage: Usage) => {
  const u = a.live === false ? undefined : usage[a.terminal];
  if (!u || u.window <= 0) return null;
  return {
    pct: Math.min(100, Math.round((100 * u.tokens) / u.window)),
    hot: u.tokens >= RED_AT * Math.min(u.window, COMPACT_AT),
  };
};
export const PANES = [
  ["log", "Log"],
  ["data", "Data"],
] as const;
export type Pane = (typeof PANES)[number][0];
export const timeOf = (at: number) =>
  new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
// Stored text becomes a link only when it is a web address: never a javascript: one.
export const linkOf = (text: unknown) => (typeof text === "string" && /^https?:\/\//.test(text) ? text : null);
const LABELS: Record<string, string> = {
  id: "ID",
  pm_repo: "PM repo",
  created_at: "Created",
  closed_at: "Closed",
  approved_at: "Plan approved",
  approved_plan: "Approved plan hash",
  estimate: "Token estimate",
  spend: "Tokens spent",
  pr: "PR",
  out: "Out of scope",
  accept: "Acceptance",
  steer: "Steering",
  read: "Read first",
};
const labelOf = (key: string) => LABELS[key] ?? cap(key.replaceAll("_", " "));
const textOf = (key: string, v: unknown) =>
  typeof v !== "number"
    ? String(v)
    : key.endsWith("_at")
      ? timeOf(v)
      : key === "estimate" || key === "spend"
        ? v.toLocaleString()
        : String(v);
// Every stored column that has a value, so a column added later shows up by itself.
export const factsOf = (row: Record<string, unknown>, skip: string[] = []) =>
  Object.entries(row)
    .filter(([k, v]) => v != null && v !== "" && !skip.includes(k))
    .map(([k, v]) => ({ key: k, label: labelOf(k), text: textOf(k, v) }));
export const briefOf = (brief: Record<string, unknown>) =>
  Object.entries(brief)
    .filter(([, v]) => v != null && v !== "")
    .map(([key, v]) => ({
      key,
      label: labelOf(key),
      lines: Array.isArray(v)
        ? v.map(String)
        : typeof v === "object"
          ? Object.entries(v as object)
              .filter(([, x]) => x != null)
              .map(([k, x]) => `${k}: ${x}`)
          : [String(v)],
    }));
export const repoOf = (d: Detail, checkout_id: number | null) =>
  d.checkouts.find((c) => c.id === checkout_id)?.repo ?? "";
// open: waits for an answer. gate: moved the workstream on. note: everything else.
export const toneOf = (e: Event) =>
  e.kind === "escalation" && !e.resolved_at ? "open" : (GATES as readonly string[]).includes(e.kind) ? "gate" : "note";

const ICONS: Record<string, string> = {
  new: "🌱",
  plan: "🗺️",
  review: "🔍",
  ready: "🚀",
  escalation: "🙋",
  steer: "🧭",
  brief: "📜",
  report: "📝",
  reopen: "🔁",
};
export const iconOf = (kind: string) => ICONS[kind] ?? "💬";
const NAMES: Record<string, string> = { beat: "Check-in", steer: "Order", escalation: "Question", score: "Sized up" };
export const nameOf = (kind = "") => NAMES[kind] ?? cap(kind);
// What the user can send to a workstream. `ask` is empty when there is nothing to type.
export type Order = {
  id: string;
  label: string;
  send: string;
  ask: string;
  note: string;
  path: string;
  body(text: string): object;
};
export const ordersOf = (d: Detail): Order[] => {
  const ws = d.workstream.name;
  const answers = d.events
    .filter((e) => toneOf(e) === "open")
    .map((e) => ({
      id: `answer:${e.id}`,
      label: `Answer #${e.id}`,
      send: "Send answer",
      ask: "Your answer…",
      note: e.note ?? "",
      path: "resolve",
      body: (answer: string) => ({ id: String(e.id), answer }),
    }));
  if (d.workstream.closed_at) return answers;
  const revive = {
    id: "revive",
    label: "Revive manager",
    send: "Revive",
    ask: "",
    note: "Starts a new manager, which picks up where the last one stopped.",
    path: "revive",
    body: () => ({ ws }),
  };
  return [
    ...answers,
    ...(d.agents.some((a) => a.role === "manager" && !a.ended_at && a.live !== false) ? [] : [revive]),
    {
      id: "tell",
      label: "Give an order",
      send: "Send order",
      ask: "Tell the manager what to do…",
      note: "",
      path: "tell",
      body: (message: string) => ({ ws, message }),
    },
    {
      id: "close",
      label: "Wind down",
      send: "Wind it down",
      ask: "",
      note: "The manager wraps up and closes this workstream. If something is unfinished, it asks you first.",
      path: "close",
      body: () => ({ ws }),
    },
  ];
};
// What to say after an action: a message that reached nobody was not a success, any other warning is a side note.
export const saidOf = (
  r: { sent_to?: string | null; warning?: string; manager?: { warning?: string } },
  done: string,
) => [r.sent_to === null ? "" : done, r.manager?.warning, r.warning].filter(Boolean).join(" ");

// What the stored text says, in parts. Text in another shape is kept whole.
// An update is "where it stands | what is next"; older ones have more parts and end in "none".
export const updateOf = (note: string) => {
  const parts = note
    .split(/(?<=\s)\|(?=\s)/) // not \s+ on each side, which is slow on a long blank run
    .map((p) => p.trim())
    .filter((p) => p && p !== "none");
  if (parts.length < 2) return { now: parts[0] ?? "", next: "", more: "" };
  return { now: parts[0], next: parts.at(-1)!, more: parts.slice(1, -1).join("\n") };
};
const NEXT_PART = String.raw`(?=\n(?:#+ |\d+\. |Files\b|Done when\b|Commit\b)|$)`;
export const sliceOf = (brief: string) => {
  const [, n, of, title] = brief.match(/Slice (\d+)\s*\/\s*(\d+):\s*(.+?)(?:\.(?=\s|$)|\n|$)/) ?? [];
  const block = (h: string) =>
    brief.match(new RegExp(String.raw`(?:^|\n)(?:#+ )?${h}:?\s+([^]*?)${NEXT_PART}`))?.[1].trim() ?? "";
  const steps = [...brief.matchAll(new RegExp(String.raw`(?:^|\n)\d+\.\s+([^]*?)${NEXT_PART}`, "g"))].map((m) =>
    m[1].trim(),
  );
  // Only the exact shape of the guide is fully shown by its parts: any other text is also kept whole.
  const guided = title && steps.length && /\n#+ Do exactly this/.test(brief) && !/\n(Files|Commit)\b/.test(brief);
  return {
    n: Number(n ?? 0),
    of: Number(of ?? 0),
    title: title ?? "",
    goal: block("Goal"),
    steps,
    done: block("Done when"),
    raw: guided ? "" : brief,
  };
};
export const verdictOf = (report: string) => {
  const field = (k: string) =>
    report.match(new RegExp(String.raw`(?:^|\n)${k}:\s*([^]*?)(?=\n[A-Z]{3,}:|$)`))?.[1].trim() ?? "";
  const checks = field("CHECKS")
    .split("\n")
    .filter((c) => c.includes("→"));
  const status = field("STATUS");
  return {
    status,
    checks: checks.length,
    passed: checks.filter((c) => /→\s*pass/i.test(c)).length,
    notes: field("NOTES"),
    raw: status ? "" : report,
  };
};
// ws stores the last gate passed. The phase is the work that comes after it.
export const PHASES = ["Plan", "Build", "Publish", "Merge"] as const;
const PHASE: Record<string, { step: number; label: string }> = {
  new: { step: 0, label: "Planning" },
  plan: { step: 1, label: "Building and reviewing" },
  review: { step: 2, label: "Reviewed, now publishing" },
  ready: { step: 3, label: "Ready to merge" },
};
export const phaseOf = (status: string) => PHASE[status] as (typeof PHASE)[string] | undefined; // none without a repo

// The tree: the supervisor, each client, its workstreams (their managers), and the workers under those.
type Fields = { id: string; name: string; sub: string; ask: boolean; word: string };
export type Node = Fields & { kids: Node[] } & (
    | { level: 0 | 1 }
    | { level: 2; mood: Mood; w: Workstream; questions: Attention[]; idle: string }
    | { level: 3; mood: Mood; w: Workstream; agent: Agent }
  );
const count = (n: number) => `${n} workstream${n === 1 ? "" : "s"}`;
export const treeOf = (d: Ls, states: States): Node => {
  const workerOf = (w: Workstream, agent: Agent): Node => {
    const mood = moodOf(agent, states);
    return {
      level: 3,
      id: `a/${w.name}/${agent.terminal}`,
      name: cap(agent.role),
      sub: w.checkouts.find((c) => c.id === agent.checkout_id)?.repo ?? "",
      word: WORDS[mood],
      ask: mood === "blocked",
      mood,
      w,
      agent,
      kids: [],
    };
  };
  const branchOf = (w: Workstream): Node => {
    const m = managerOf(w);
    const questions = questionsOf(w, d.attention);
    const mood = questions.length ? "blocked" : m ? moodOf(m, states) : d.liveness === "known" ? "stopped" : "unknown";
    return {
      level: 2,
      id: `w/${w.name}`,
      name: plainOf(w),
      sub: phaseOf(w.status)?.label ?? "No repo, so no phases",
      word: WORDS[mood],
      ask: mood === "blocked",
      mood,
      w,
      questions,
      idle: idleOf(w, d.attention),
      kids: w.agents
        .filter((a) => a !== m)
        .sort((a, b) => (a.checkout_id ?? 0) - (b.checkout_id ?? 0) || a.role.localeCompare(b.role))
        .map((a) => workerOf(w, a)),
    };
  };
  const clients = new Map<string, Workstream[]>();
  for (const w of d.workstreams) clients.set(w.client ?? "", [...(clients.get(w.client ?? "") ?? []), w]);
  const group = { word: "", ask: false };
  return {
    ...group,
    level: 0,
    id: "root",
    name: "Supervisor",
    sub: count(d.workstreams.length),
    kids: [...clients].map(([c, all]) => ({
      ...group,
      level: 1,
      id: `c/${c}`,
      name: c ? cap(c) : "No client",
      sub: count(all.length),
      kids: all.map(branchOf),
    })),
  };
};
// Every node in reading order, with the ones above it.
export const walk = (n: Node, path: Node[] = []): { n: Node; path: Node[] }[] => [
  { n, path },
  ...n.kids.flatMap((k) => walk(k, [...path, n])),
];

// The ⌘K palette: the workstreams in page order, then what the keys do. Every word typed must match.
export type Command = { id: string; label: string; hint: string; keys: string };
export const commandsOf = (root: Node | null, query: string, chosen: boolean): Command[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const workstreams = (root ? walk(root) : []).flatMap(({ n }) =>
    n.level === 2
      ? [
          {
            id: n.id,
            label: titleOf(n.w),
            hint: `${n.sub} · ${n.word}`,
            keys: "",
            more: [n.w.name, n.w.goal, ...n.w.checkouts.flatMap((c) => [c.repo, c.ticket, c.pr])].join(" "),
          },
        ]
      : [],
  );
  const actions = [
    { id: "new", label: "New workstream", hint: "", keys: "C", more: "create start" },
    { id: "help", label: "Go to who needs you", hint: "", keys: "N", more: "" },
    { id: "next", label: "Next workstream", hint: "", keys: "J", more: "" },
    { id: "prev", label: "Previous workstream", hint: "", keys: "K", more: "" },
    { id: "fit", label: "Show everyone", hint: "", keys: "0", more: "zoom fit" },
    ...(chosen
      ? [
          { id: "jump", label: "Jump to the selected agent", hint: "", keys: "O", more: "open steer herdr" },
          { id: "history", label: "Show the log and data", hint: "", keys: "H", more: "events history raw" },
        ]
      : []),
  ];
  return [...workstreams, ...actions]
    .filter((c) => words.every((word) => `${c.label} ${c.hint} ${c.more}`.toLowerCase().includes(word)))
    .map(({ more: _, ...c }) => c);
};
