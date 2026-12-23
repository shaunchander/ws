// ~/.ws/agents.md: which tools each role may use. A markdown file with one table,
// | Tool | Role | When and how to use it |. Other lines are ignored.
import { existsSync, readFileSync } from "node:fs";
import { Effect } from "effect";
import { fail, home } from "../lib/helpers";

const TOOL_ROLES = ["all", "manager", "coder", "reviewer"];
export const agentsFile = Effect.sync(() => process.env.WS_AGENTS ?? home("agents.md"));

export const readTools = Effect.gen(function* () {
  const path = yield* agentsFile;
  if (!existsSync(path)) return [];
  const rows = [];
  for (const [i, line] of readFileSync(path, "utf8").split("\n").entries()) {
    if (!line.trim().startsWith("|") || /^[\s|:-]+$/.test(line)) continue; // not a row, or the |---| line
    const cells = line
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((cell) => cell.trim());
    const [tool, role, use] = cells;
    if (tool === "Tool") continue; // the header
    if (cells.length !== 3 || !tool || !use)
      yield* fail(`${path}:${i + 1}: a row needs 3 filled cells: | Tool | Role | When and how to use it |`);
    if (!TOOL_ROLES.includes(role)) yield* fail(`${path}:${i + 1}: role "${role}" must be ${TOOL_ROLES.join(", ")}`);
    rows.push({ tool, role, use });
  }
  return rows;
});
