// What a reviewer is told: judge one commit against the plan, and change nothing.
import type { Checkout, Workstream } from "../domain/types";
import { harnessText, reportWith, toolsText, where, type Common } from "./shared";

export const reviewerBrief = (
  w: Workstream,
  co: Checkout,
  sha: string,
  ask: string | undefined,
  { tools, harness, earlier }: Common & { earlier?: string },
) => `You are the REVIEWER for checkout ${co.id}.

## Where
${where(co)}
- Review exactly: ${sha}
- Plan: ${w.plan ?? "ask your manager"}

## How
${harnessText(harness)}
${toolsText(tools)}
## From your manager
${ask ?? "none"}
${earlier ? `\n## The last review of this work, by a reviewer you replace\n${earlier}\n` : ""}
## Rules
- Review the whole diff from base to that commit against the plan, reading the code around it.
- If this checkout was reviewed before, by you or another, say for each earlier finding whether it is resolved.
- Run only the tests that check a risk in this diff. CI owns the full suite.
- Do not edit files, commit, push or start anyone.

## Report (exactly this shape)
${reportWith(co, "reviewer")}

VERDICT: pass | changes
SHA: <the SHA you reviewed>
FINDINGS: <numbered: file:line, problem, why it matters, suggested fix; "none" if none>
CHECKS: <command> → <pass/fail, key output line>; then anything you did not check`;
