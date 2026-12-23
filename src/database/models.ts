// Every read and write of a row. No rules here: those are in services/.
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  GATES,
  type Agent,
  type Checkout,
  type Dispatch,
  type Event,
  type Role,
  type Status,
  type Workstream,
} from "../domain/types";
import { fail, now } from "../lib/helpers";

const db = SqlClient.SqlClient;

export const tx = Effect.fnUntraced(function* <A, E, R>(work: Effect.Effect<A, E, R>) {
  const sql = yield* db;
  return yield* sql.withTransaction(work);
});

// --- Workstreams

export const findWorkstream = Effect.fnUntraced(function* (ref: string | number) {
  const sql = yield* db;
  const [w] = yield* sql<Workstream>`select * from workstream where name=${ref} or id=${ref}`;
  return w as Workstream | undefined;
});
export const workstream = Effect.fnUntraced(function* (ref: string | number) {
  return (yield* findWorkstream(ref)) ?? (yield* fail(`no workstream "${ref}"`));
});
// For every command that changes a workstream: nothing is added to a closed one.
export const openWorkstream = Effect.fnUntraced(function* (ref: string | number) {
  const w = yield* workstream(ref);
  return w.closed_at ? yield* fail(`workstream ${w.name} is closed`) : w;
});
export const listWorkstreams = Effect.fnUntraced(function* (withClosed: boolean) {
  const sql = yield* db;
  return withClosed
    ? yield* sql<Workstream>`select * from workstream order by id`
    : yield* sql<Workstream>`select * from workstream where closed_at is null order by id`;
});
export const addWorkstream = Effect.fnUntraced(function* (
  w: Pick<Workstream, "name" | "client" | "pm_repo" | "goal">,
  dispatch: Dispatch,
) {
  const sql = yield* db;
  yield* sql`insert into workstream(name,client,pm_repo,goal,created_at,brief)
    values(${w.name},${w.client},${w.pm_repo},${w.goal},${yield* now},${JSON.stringify(dispatch)})`;
});
export const dispatchOf = (w: Workstream): Dispatch => JSON.parse(w.brief ?? "{}");
// Only the space: another command may be filling in the rest.
export const saveSpace = Effect.fnUntraced(function* (ws: number, space: string) {
  const sql = yield* db;
  yield* sql`update workstream set brief=json_set(coalesce(brief,'{}'),'$.space',${space}) where id=${ws}`;
});
export const fillWorkstream = Effect.fnUntraced(function* (
  w: Pick<Workstream, "id" | "client" | "pm_repo" | "goal">,
  dispatch: Dispatch,
) {
  const sql = yield* db;
  yield* sql`update workstream set client=${w.client}, pm_repo=${w.pm_repo}, goal=${w.goal},
    brief=${JSON.stringify(dispatch)} where id=${w.id}`;
});
export const savePlan = Effect.fnUntraced(function* (ws: number, path: string) {
  const sql = yield* db;
  yield* sql`update workstream set plan=${path} where id=${ws}`;
});
export const closeWorkstream = Effect.fnUntraced(function* (ws: number) {
  const sql = yield* db;
  const at = yield* now;
  yield* sql`update workstream set closed_at=${at} where id=${ws}`;
  yield* sql`update agent set ended_at=${at} where workstream_id=${ws} and ended_at is null`;
});

export const reopenWorkstream = Effect.fnUntraced(function* (ws: number) {
  const sql = yield* db;
  yield* sql`update workstream set closed_at=null where id=${ws}`;
});

// --- Checkouts

export const checkout = Effect.fnUntraced(function* (id: string | number) {
  const sql = yield* db;
  const [co] = yield* sql<Checkout>`select * from checkout where id=${id}`;
  return co ?? (yield* fail(`no checkout ${id}: use its number, which ws ls shows after the #`));
});
export const checkoutsOf = Effect.fnUntraced(function* (ws: number) {
  const sql = yield* db;
  return yield* sql<Checkout>`select * from checkout where workstream_id=${ws} order by id`;
});
// The ones being worked on: a reopening starts new checkouts, and its event names the first. Older ones are history.
export const currentCheckouts = Effect.fnUntraced(function* (ws: number) {
  const first = (yield* eventsOf(ws, "reopen")).at(-1)?.checkout_id ?? 0;
  return (yield* checkoutsOf(ws)).filter((co) => co.id >= first);
});
export const addCheckout = Effect.fnUntraced(function* (
  co: Pick<Checkout, "workstream_id" | "repo" | "path" | "branch" | "base">,
) {
  const sql = yield* db;
  const [added] = yield* sql<Checkout>`insert into checkout(workstream_id,repo,path,branch,base)
    values(${co.workstream_id},${co.repo},${co.path},${co.branch},${co.base}) returning *`;
  return added;
});
export const savePr = Effect.fnUntraced(function* (co: number, pr: string) {
  const sql = yield* db;
  yield* sql`update checkout set pr=${pr} where id=${co}`;
});

// --- Events: gates, beats, steering and escalations

export const addEvent = Effect.fnUntraced(function* (
  e: Pick<Event, "workstream_id" | "kind" | "note"> & { checkout_id?: number; sha?: string | null },
) {
  const sql = yield* db;
  const [added] = yield* sql<Event>`insert into event(workstream_id,checkout_id,kind,sha,note,at)
    values(${e.workstream_id},${e.checkout_id ?? null},${e.kind},${e.sha ?? null},${e.note},${yield* now}) returning *`;
  return added.id;
});
export const eventsOf = Effect.fnUntraced(function* (ws: number, kind: Event["kind"]) {
  const sql = yield* db;
  return yield* sql<Event>`select * from event where workstream_id=${ws} and kind=${kind} order by id`;
});
// Newest first. A count of -1 is all of them.
export const latestEvents = Effect.fnUntraced(function* (ws: number, count: number) {
  const sql = yield* db;
  return yield* sql<Event>`select * from event where workstream_id=${ws} order by id desc limit ${count}`;
});
export const openEscalations = Effect.fnUntraced(function* (ws: number) {
  return (yield* eventsOf(ws, "escalation")).filter((e) => !e.resolved_at);
});
// The answered escalation, or undefined when no open one has this id.
export const answerEscalation = Effect.fnUntraced(function* (id: string, answer: string) {
  const sql = yield* db;
  const [e] = yield* sql<Event>`update event set resolved_at=${yield* now}, answer=${answer}
    where id=${id} and kind='escalation' and resolved_at is null returning *`;
  return e as Event | undefined;
});
export const lastGate = Effect.fnUntraced(function* (co: number) {
  const sql = yield* db;
  const [gate] = yield* sql<Event>`select * from event where checkout_id=${co} and ${sql.in("kind", GATES)}
    order by id desc limit 1`;
  return gate as Event | undefined;
});
export const statusOf = Effect.fnUntraced(function* (co: number) {
  return ((yield* lastGate(co))?.kind ?? "new") as Status;
});
// The review of the work since the last plan.
export const lastReview = Effect.fnUntraced(function* (co: number) {
  const sql = yield* db;
  const [review] = yield* sql<Event>`select * from event where checkout_id=${co} and kind='review'
    and id > coalesce((select max(id) from event where checkout_id=${co} and kind='plan'), 0)
    order by id desc limit 1`;
  return review as Event | undefined;
});

// What was asked of the workers and what they answered, since the last plan. Each note starts with the worker's role.
export const handoffsOf = Effect.fnUntraced(function* (co: number) {
  const sql = yield* db;
  return yield* sql<Event>`select * from event where checkout_id=${co} and kind in ('brief','report')
    and id > coalesce((select max(id) from event where checkout_id=${co} and kind='plan'), 0)
    order by id`;
});

// --- Agents

export const agentsOf = Effect.fnUntraced(function* (ws: number) {
  const sql = yield* db;
  return yield* sql<Agent>`select * from agent where workstream_id=${ws} and ended_at is null order by id`;
});
// Ended ones too, newest first.
export const everyAgentOf = Effect.fnUntraced(function* (ws: number) {
  const sql = yield* db;
  return yield* sql<Agent>`select * from agent where workstream_id=${ws} order by id desc`;
});
export const agentIn = Effect.fnUntraced(function* (ws: number, role: Role, co: number | null) {
  return (yield* agentsOf(ws)).findLast((a) => a.role === role && a.checkout_id === co);
});
// True once a coder or reviewer was ever launched on the checkout.
export const hadWorkers = Effect.fnUntraced(function* (co: number) {
  const sql = yield* db;
  return (yield* sql`select 1 from agent where checkout_id=${co} and role in ('coder','reviewer') limit 1`).length > 0;
});
// The new agent takes the place of the last one in its role.
export const recordAgent = Effect.fnUntraced(function* (
  a: Pick<Agent, "workstream_id" | "checkout_id" | "role" | "model" | "terminal">,
) {
  const sql = yield* db;
  const at = yield* now;
  yield* sql`update agent set ended_at=${at}
    where workstream_id=${a.workstream_id} and checkout_id is ${a.checkout_id} and role=${a.role} and ended_at is null`;
  yield* sql`insert into agent(workstream_id,checkout_id,role,model,terminal,started_at)
    values(${a.workstream_id},${a.checkout_id},${a.role},${a.model},${a.terminal},${at})`;
});

// A launch holds a claim, so two ws commands at once never open the same agent twice.
// A claim older than two minutes was left by a ws that died.
export const claimLaunch = Effect.fnUntraced(function* (job: string) {
  const sql = yield* db;
  const at = yield* now;
  yield* sql`delete from launching where job=${job} and at < ${at - 120_000}`;
  const claimed =
    yield* sql`insert or ignore into launching(job,pid,at) values(${job},${process.pid},${at}) returning job`;
  return claimed.length > 0;
});
export const releaseLaunch = Effect.fnUntraced(function* (job: string) {
  const sql = yield* db;
  yield* sql`delete from launching where job=${job}`;
});

// --- The supervisor and projects

export const supervisor = Effect.gen(function* () {
  const sql = yield* db;
  const [s] = yield* sql<{ terminal: string }>`select terminal from supervisor where id=1`;
  return s?.terminal as string | undefined;
});
export const setSupervisor = Effect.fnUntraced(function* (terminal: string) {
  const sql = yield* db;
  yield* sql`insert or replace into supervisor(id,terminal,at) values(1,${terminal},${yield* now})`;
});

export const projects = Effect.gen(function* () {
  const sql = yield* db;
  return yield* sql<{ name: string; harness: string }>`select name, harness from project order by name`;
});
export const setProject = Effect.fnUntraced(function* (name: string, harness: string) {
  const sql = yield* db;
  yield* sql`insert or replace into project(name,harness,updated_at) values(${name},${harness},${yield* now})`;
});
export const removeProject = Effect.fnUntraced(function* (name: string) {
  const sql = yield* db;
  return (yield* sql`delete from project where name=${name} returning name`).length > 0;
});
