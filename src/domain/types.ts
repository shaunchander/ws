// What ws is about: roles, gates and rows. No behaviour, no I/O.

// The topology: user -> supervisor -> one manager per workstream -> one coder and one reviewer per checkout.
export const ROLES = ["supervisor", "manager", "coder", "reviewer"] as const;
export type Role = (typeof ROLES)[number];
export type Worker = "coder" | "reviewer";

// The ladder of a checkout: plan -> review -> ready, then `ws done` closes the workstream. The rules are in services/gates.ts.
export const GATES = ["plan", "review", "ready"] as const;
export type Gate = (typeof GATES)[number];
export type Status = "new" | Gate;

// What an agent is doing: done means its turn ended and nobody has looked yet; blocked means it waits for a person.
export const AGENT_STATES = ["working", "idle", "done", "blocked", "error"] as const;
export type AgentState = (typeof AGENT_STATES)[number];
export type Usage = { tokens: number; window: number }; // how full an agent's context is

export const NO_PR = "none"; // ws set <checkout> --pr none: nothing ships (research, a report)
export const WORKERS = "workers"; // the project row whose harness every coder and reviewer uses

// What the supervisor hands over with `ws start`, stored as JSON so a relaunched manager gets the same brief.
export type Dispatch = {
  ticket?: string;
  url?: string;
  scope?: string[];
  out?: string[];
  accept?: string[];
  read?: string[];
  space?: string;
};

export type Workstream = {
  id: number;
  name: string;
  client: string | null;
  plan: string | null;
  pm_repo: string | null;
  goal: string | null;
  created_at: number;
  closed_at: number | null;
  brief: string | null;
};
export type Checkout = {
  id: number;
  workstream_id: number;
  repo: string;
  path: string;
  branch: string | null;
  base: string | null;
  ticket: string | null;
  pr: string | null;
};
export type Agent = {
  id: number;
  workstream_id: number;
  checkout_id: number | null;
  role: Role;
  model: string | null;
  terminal: string;
  started_at: number;
  ended_at: number | null;
};
export type Event = {
  id: number;
  workstream_id: number;
  checkout_id: number | null;
  kind: Gate | "beat" | "steer" | "escalation" | "brief" | "report" | "reopen"; // brief and report: to and from a worker
  sha: string | null;
  note: string | null;
  answer: string | null;
  at: number;
  resolved_at: number | null;
};
