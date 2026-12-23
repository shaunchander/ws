// What a coder is told: one slice, then stop. SLICE is the shape its manager writes that slice in.
import type { Checkout } from "../domain/types";
import { harnessText, reportWith, toolsText, where, type Common } from "./shared";

export const coderBrief = (
  co: Checkout,
  slice: string,
  { tools, harness }: Common,
) => `You are the CODER for checkout ${co.id}. One slice, then stop.

## Where
${where(co)}

## How
${harnessText(harness)}
${toolsText(tools)}
${slice}

## Always
- Change only what the slice lists: no refactors, renames, new dependencies or abstractions.
- Run only the commands the slice names. Never the full suite. Never push, open a PR, git reset, rm -rf, curl, or read .env*.
- Stuck: stop after 2 failed tries at the same error. Report what you tried, the exact error and your best guess.
- Finish with one local commit.

## Report (exactly this shape)
${reportWith(co, "coder")}

STATUS: done | blocked
SHA: <commit sha>
FILES: <changed files>
CHECKS: <command> → <pass/fail, key output line>
NOTES: <anything surprising, skipped or uncertain; "none" if none>`;

export const SLICE = `# Slice <n>/<total>: <one-line outcome>

## Goal
<1-3 sentences: what is true when done>

## Context
- Read first: <file:line>. Follow the pattern in <file:function>.

## Do exactly this
1. In \`<file>\`: <concrete change>
2. Test \`<test file>::<test name>\` covers <case>

## Files you may touch
<explicit list; everything else is off limits>

## Done when
- [ ] <observable check>
- [ ] Passes: \`<exact localized command>\`

## Commit
\`<type>: <message>\`

(ws adds the worktree, the rules and the report shape. For review findings: one numbered step per finding, with its file:line and reason.)`;
