// How a command's result prints for a person; --json skips it.
export function text(r: any): string {
  if (typeof r.text === "string") return r.text;
  if (Array.isArray(r.checks))
    return r.checks.map((c: any) => `${c.ok ? "ok  " : "FAIL"} ${c.name.padEnd(12)} ${c.detail}`).join("\n");
  if (!r.workstreams) return JSON.stringify(r, null, 2);
  const unknown = r.workstreams.flatMap((w: any) => w.agents).filter((a: any) => a.live === null).length;
  return [
    `liveness: ${r.liveness}`,
    ...(unknown ? [`${unknown} agents ws cannot judge: in another runtime, or a pane with only a shell`] : []),
    ...(r.attention.length ? ["NEEDS ATTENTION", ...r.attention.map((a: any) => `  ${JSON.stringify(a)}`)] : []),
    ...r.workstreams.flatMap((w: any) => [
      `${w.name}  [${w.status}]`,
      ...w.checkouts.map((c: any) => `  #${c.id} ${c.repo} ${c.status}${c.pr ? ` ${c.pr}` : ""}`),
    ]),
  ].join("\n");
}
