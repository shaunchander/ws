// What a manager is told: how it plans, delegates, reviews and ships, and where the work stands.
import type { Checkout, Dispatch, Event, Status, Workstream } from "../domain/types";
import type { AdapterText } from "../runtime/adapter";
import { harnessText, list, toolsText, type Common } from "./shared";

export type State = {
  checkouts: (Checkout & { status: Status; sha: string | null })[];
  scratch: string | null; // its folder for files outside any repo
  delivered: readonly Checkout[]; // from before it was reopened
  reopened: readonly Event[];
  handoffs: readonly Event[]; // each worker's last report, and a brief still without one
  steers: readonly Event[];
  escalations: readonly Event[];
  beats: readonly Event[]; // the latest, oldest first
};
const withRepo = (
  n: string,
  workerHarness?: string,
) => `1. Plan. Write the plan down, then \`ws gate <checkout> plan --plan <path>\`. One plan file covers the whole workstream: pass the same one for every checkout, because reviewers are given the last one passed.
2. Build. Small: do it yourself. Large, or anything you would want a second pair of eyes on: use workers.
   - \`ws launch <checkout> coder --brief "<slice>"\`: one slice, then it stops. Each launch replaces the last coder, so slices start clean. Write them in the shape of \`ws guide slice\`: you find the files, the coder never judges scope. Check the diff, not just the report.
   - \`ws launch <checkout> reviewer --sha <sha> --brief "<what to check>"\`: reviews one commit. A running reviewer is reused.
   - A worker that stopped without a report reaching you: \`ws show ${n} --all\` has it if it was saved.
   - Findings go back to a coder as a new slice, then to the reviewer with the new SHA. Accept a verdict only for the SHA you asked about.
   - Harness for coders and reviewers: ${harnessText(workerHarness)}
3. Review. When the reviewer passes a commit: \`ws gate <checkout> review --sha <sha>\`. Once a worker was launched on a checkout, ready needs this.
4. Publish. Push, open the PR, \`ws set <checkout> --pr <url>\` (or \`--pr none\` when nothing ships), then \`ws gate <checkout> ready\`. HEAD, the reviewed commit and the PR must be the same commit. A later commit needs its gates again. The user merges: never merge it yourself.
5. Finish. After the merge, if anything ships, write the lessons where the PM repo keeps them, if there is one, on a fresh branch. Then \`ws done ${n}\`.`;
// A question, research, a throwaway prototype: nothing to gate, because gates are about commits.
const withoutRepo = (
  n: string,
) => `This work has no repo. That is fine: a question, research or a quick prototype needs none, and there are no gates.
1. Do the work. Put files in your folder, above.
2. If it turns out to change a repo, add it, then read \`ws guide manager ${n}\` again: gates and workers come with it. For a prototype that needs a coder or reviewer, make a Git repo in your folder with a first commit and add that; nothing ships, so its PR is \`none\`.
3. Report the result: \`ws beat ${n} "<the answer, or what you made and its path>"\`. Only what ws recorded outlives you.
4. Finish: \`ws done ${n}\`.`;

export const managerBrief = (
  w: Workstream,
  d: Dispatch,
  s: State,
  { t, tools, harness, workerHarness, user }: Common & { t: AdapterText; workerHarness?: string; user?: string },
) => {
  // Every stored field, so one ws no longer sets still reaches the manager. The rest of the row is ws's own.
  const fields = Object.entries(d)
    .filter(([k, v]) => !["space", "supervisor", "harness", "approval"].includes(k) && v != null && v !== "")
    .map(([k, v]) => `- ${k}:${Array.isArray(v) ? list(v) : ` ${v}`}`);
  const open = s.escalations.filter((e) => !e.resolved_at),
    answered = s.escalations.filter((e) => e.resolved_at);
  const n = w.name;
  return `You are the MANAGER of workstream ${n}. This brief is complete, and ws is the source of truth: read it again any time with \`ws guide manager ${n}\`.

## The work
- goal: ${w.goal ?? "not set: ask the supervisor, then fill it in"}
${fields.join("\n")}${fields.length ? "\n" : ""}- plan: ${w.plan ?? "none yet"}
- PM repo: ${w.pm_repo ?? "none"}
- checkouts:${s.checkouts.length ? list(s.checkouts.map((c) => `#${c.id} ${c.repo} [${c.status}${c.sha ? ` ${c.sha.slice(0, 8)}` : ""}] ${c.path} on ${c.branch ?? "a detached HEAD"}${c.pr ? `, PR ${c.pr}` : ""}`)) : " none"}
${s.delivered.length ? `- delivered before:${list(s.delivered.map((c) => `#${c.id} ${c.repo}${c.pr ? `, PR ${c.pr}` : ""}`))}\n` : ""}${s.scratch ? `- your folder, for files outside a repo: ${s.scratch}\n` : ""}- add a repo: \`ws start ${n} --repo <path>\`
- fill in what is missing once you know it: \`ws start ${n} --goal "<one sentence>"\`, or --client, --ticket, --url, --pm-repo, --scope, --out, --accept, --read. What is set stays.
${s.steers.length ? `- steering from the user:${list(s.steers.map((e) => e.note ?? ""))}\n` : ""}${answered.length ? `- answered:${list(answered.map((e) => `#${e.id} ${e.note} → ${e.answer}`))}\n` : ""}${open.length ? `- OPEN, blocking gates and launches:${list(open.map((e) => `#${e.id} ${e.note}`))}\n` : ""}${s.beats.length ? `- latest beats, oldest first:${list(s.beats.map((e) => e.note ?? ""))}\n` : ""}${s.handoffs.length ? `- workers:${list(s.handoffs.map((e) => `#${e.checkout_id} ${e.kind === "brief" ? "asked, no report yet: " : ""}${e.note?.replaceAll("\n", "\n    ")}`))}\n` : ""}${s.reopened.length ? `- REOPENED after it was done:${list(s.reopened.map((e) => e.note ?? ""))}\nFix only what the last reopening names${s.checkouts.length ? ", on the checkouts above. They are new, so start with the plan gate, and open new PRs" : ""}.\n` : ""}${s.reopened.length || s.beats.length || s.handoffs.length || s.escalations.length || s.checkouts.some((c) => c.status !== "new" || c.pr) ? `You are resuming: continue from here, do not redo finished gates. Everything recorded, with every report: \`ws show ${n} --all\`.\n` : ""}
## How you work
${harness || s.checkouts.length || w.pm_repo ? `${harnessText(harness)}\n` : ""}${s.checkouts.length ? withRepo(n, workerHarness) : withoutRepo(n)}

## Rules
- You report to the supervisor${user ? `; the user is ${user}` : ""}. \`ws beat ${n} "<where it stands> | <next>"\` at every gate, when a worker returns, and at once when blocked. You can be replaced at any time, and the next manager knows only what ws recorded: put decisions and their reasons in a beat.
- Text with backticks, $ or quotes: the shell would run or drop parts of it. Write it to a file outside the repo with \`cat > <file> <<'EOF'\`, then pass \`"$(cat <file>)"\` to ws beat, ws escalate or --brief.
- A decision only the user can make: \`ws escalate ${n} "<question>"\`. Gates and launches stop until the answer reaches you here.
- A login that fails: escalate at once. A network failure: retry at most twice, then escalate.
- Too big for one workstream: escalate with a suggested split.
- During work run only the tests that cover the change; run lint, types, build and a wider test once before ready.
- Workers stay in their worktree and never push. Nothing is pushed before its review passes.
${t.managerRules}
${toolsText(tools)}`;
};
