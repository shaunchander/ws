// The lines the briefs have in common.
import type { Checkout, Worker } from "../domain/types";

export type Tool = { tool: string; use: string };
export type Common = { tools: Tool[]; harness?: string };

export const toolsText = (tools: Tool[]) =>
  tools.length ? `\n## Tools\n${tools.map((x) => `- ${x.tool}: ${x.use}`).join("\n")}\n` : "";
export const harnessText = (h?: string) => (h ? `Use the ${h} harness.` : "Follow the repo's AGENTS.md / CLAUDE.md.");
export const list = (items: string[]) => items.map((x) => `\n  - ${x}`).join("");
export const where = (co: Checkout) =>
  `- Worktree: ${co.path}   Branch: ${co.branch ?? "detached"}   Base: ${co.base ?? "the branch point"}`;
// From stdin, so no shell reads what a report quotes.
export const reportWith = (
  co: Checkout,
  role: Worker,
) => `Send it with this command. ws saves it and tells your manager.
Put every risk in the report; anything outside it is lost.
ws report ${co.id} ${role} <<'REPORT'
<the report>
REPORT`;
