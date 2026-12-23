// The ladder: plan -> review -> ready -> done. Each gate binds to real commits, and an open escalation blocks them all.
import { existsSync } from "node:fs";
import { Effect } from "effect";
import { NO_PR, type Checkout, type Gate, type Workstream } from "../domain/types";
import { absolute, fail } from "../lib/helpers";
import {
  addEvent,
  checkout,
  currentCheckouts,
  hadWorkers,
  lastGate,
  lastReview,
  openEscalations,
  openWorkstream,
  savePlan,
  savePr,
  statusOf,
  tx,
} from "../database/models";
import { sh } from "../lib/shell";

// One full commit id. --end-of-options keeps "--foo" from being read as a flag; ranges fail --verify.
export const commit = Effect.fnUntraced(function* (path: string, ref: string) {
  return (yield* sh("git", "-C", path, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).pipe(
    Effect.catch(() => fail(`"${ref}" is not a commit in ${path}`)),
  )).trim();
});
const short = (sha: string | null) => sha?.slice(0, 8) ?? "none";
type Pr = { state: string; head: string };
// ws asks GitHub itself: a gate that took the agent's word for the merge would not be a gate.
export const pullRequest = Effect.fnUntraced(function* (url: string) {
  const answer = sh("gh", "pr", "view", url, "--json", "state,headRefOid").pipe(
    Effect.catch((e) =>
      e.message.startsWith("cannot run gh")
        ? fail(
            `cannot check ${url} without gh: install it (https://cli.github.com), run gh auth login, then run this again. Only if the user agrees to skip the merge check: ws set <checkout> --pr none`,
          )
        : Effect.fail(e),
    ),
  );
  const d = JSON.parse(yield* answer);
  return { state: d.state, head: d.headRefOid } as Pr;
});

export const refuseEscalated = Effect.fnUntraced(function* (w: Workstream) {
  const [e] = yield* openEscalations(w.id);
  if (e) yield* fail(`${w.name} waits for the user's answer to escalation #${e.id}: ${e.note}`);
});

export const recordGate = Effect.fnUntraced(function* (
  id: string,
  gate: Gate,
  o: { sha?: string; plan?: string; note?: string },
) {
  // GitHub is asked before the transaction, so a slow answer never holds the database.
  const url = gate === "ready" ? (yield* checkout(id)).pr : null;
  const pr = url && url !== NO_PR ? yield* pullRequest(url) : null;
  return yield* tx(
    Effect.gen(function* () {
      const co = yield* checkout(id),
        w = yield* openWorkstream(co.workstream_id);
      yield* refuseEscalated(w);
      if (gate !== "plan" && (yield* statusOf(co.id)) === "new")
        yield* fail(`checkout ${id} has no plan yet: ws gate ${id} plan --plan <path>`);
      let sha: string | null = null;
      if (gate === "plan" && o.plan) {
        const path = absolute(o.plan);
        if (!existsSync(path)) yield* fail(`no plan at ${path}`);
        yield* savePlan(w.id, path);
      }
      if (gate === "review")
        sha = yield* commit(co.path, o.sha ?? (yield* fail("review needs --sha: the commit the reviewer passed")));
      if (gate === "ready") {
        if (co.pr !== url) yield* fail(`checkout ${id}'s PR changed while GitHub was answering: run this again`);
        sha = yield* readyCommit(co, pr);
      }
      yield* addEvent({ workstream_id: w.id, checkout_id: co.id, kind: gate, sha, note: o.note ?? null });
      return { checkout: co.id, status: gate, ...(sha && { sha }) };
    }),
  );
});

// HEAD, the reviewed commit and the PR must be one commit. Work done by the manager alone needs no review.
const readyCommit = Effect.fnUntraced(function* (co: Checkout, pr: Pr | null) {
  if (!co.pr) return yield* fail(`record the PR first: ws set ${co.id} --pr <url> (or --pr none when nothing ships)`);
  const head = yield* commit(co.path, "HEAD"),
    review = yield* lastReview(co.id);
  if (!review && (yield* hadWorkers(co.id)))
    return yield* fail(
      `checkout ${co.id} was built with workers: it needs a review of this plan's work first (ws gate ${co.id} review --sha <sha>)`,
    );
  if (review && (yield* commit(co.path, review.sha ?? "")) !== head)
    return yield* fail(
      `HEAD ${short(head)} is not the reviewed commit ${short(review.sha)}: review it, then ready again`,
    );
  if (pr && pr.head !== head)
    return yield* fail(`PR ${co.pr} points at ${short(pr.head)}, not HEAD ${short(head)}: push the reviewed commit`);
  return head;
});

export const setPr = Effect.fnUntraced(function* (id: string, pr: string) {
  return yield* tx(
    Effect.gen(function* () {
      const co = yield* checkout(id);
      yield* openWorkstream(co.workstream_id);
      // ready vouched for the old PR.
      if (co.pr && co.pr !== pr && (yield* statusOf(co.id)) === "ready")
        yield* fail(
          `checkout ${id} is ready with PR ${co.pr}: ws gate ${id} plan first, then review and ready with the new one`,
        );
      yield* savePr(co.id, pr);
      return yield* checkout(id);
    }),
  );
});

// ws done: every checkout is ready, and what was made ready is what merged. Without a repo there is nothing to check.
export const checkDelivered = Effect.fnUntraced(function* (w: Workstream, prs: Map<string, Pr>) {
  yield* refuseEscalated(w);
  for (const co of yield* currentCheckouts(w.id)) {
    const gate = yield* lastGate(co.id);
    if (gate?.kind !== "ready") yield* fail(`checkout ${co.id} (${co.repo}) is ${gate?.kind ?? "new"}, not ready`);
    if (!co.pr) yield* fail(`checkout ${co.id} has no PR: ws set ${co.id} --pr <url>|none`);
    if (co.pr === NO_PR) continue;
    const pr = prs.get(co.pr!) ?? (yield* fail(`checkout ${co.id} changed while GitHub was answering: run this again`));
    if (pr.state !== "MERGED") yield* fail(`PR ${co.pr} is not merged`);
    if (pr.head !== gate!.sha)
      yield* fail(
        `PR ${co.pr} merged ${short(pr.head)}, not the commit made ready (${short(gate!.sha)}): the shipped code was not the reviewed code. Pull that commit into the worktree, look at what changed, then gate ${co.id} review and ready again`,
      );
  }
});
