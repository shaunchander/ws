// Reads the agent CLIs themselves, whichever runtime they run in: a startup question on the screen, and how full Claude
// Code's context is.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { Usage } from "../domain/types";
import { sh } from "./shell";

const STARTUP_QUESTION =
  /hooks need review|do you trust|trust (this|the) (folder|directory|files|repository|workspace)|allow .* to run|^\S+:.*command not found|^error: unknown option|not available with|please run \/login|select login method|\[y\/n\]|press enter to continue/i;
// The line of a new agent's screen that says it waits for a person or could not start.
export const startupQuestion = (screen: string) =>
  screen
    .split("\n")
    .find((line) => STARTUP_QUESTION.test(line))
    ?.trim() ?? null;

// Claude models whose window is 200k unless started as [1m]. Every later one runs at 1M in Claude Code.
const SMALL_WINDOW = /claude-(3|(opus|sonnet)-4[-@]20|(opus|sonnet|haiku)-4-[0-6]\b)/;
const TAIL = 768 * 1024; // enough of a transcript's end to hold its last reply
// What the context holds now: the token usage of the transcript's last reply, or undefined before the first one.
const lastUsage = (transcript: string): Usage | undefined => {
  for (const line of transcript.split("\n").reverse()) {
    if (!line.includes('"usage"')) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // the tail can start mid-line
    }
    const u = e?.message?.usage,
      model = String(e?.message?.model ?? "");
    if (e?.type !== "assistant" || e.isSidechain || !u || model === "<synthetic>") continue;
    const tokens = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].reduce(
      (n, k) => n + (Number(u[k]) || 0),
      0,
    );
    // The transcript doesn't say the window, so it comes from the model; an older model past 200k was started as [1m].
    const small = SMALL_WINDOW.test(model) && !model.includes("[1m]") && tokens <= 200_000;
    if (tokens) return { tokens, window: small ? 200_000 : 1_000_000 };
  }
};
// A process -> Claude Code's session file for that pid -> the session's transcript.
export const usageOfProcess = (foreground: number) =>
  Effect.gen(function* () {
    const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    let pid = foreground;
    // The foreground process is claude itself, or something it started.
    for (let i = 0; i < 5 && pid > 1; i++) {
      let session: string | undefined;
      try {
        session = JSON.parse(readFileSync(join(config, "sessions", `${pid}.json`), "utf8")).sessionId;
      } catch {
        // not claude: try its parent
      }
      if (session) {
        const [path] = new Bun.Glob(`projects/*/${session}.jsonl`).scanSync({ cwd: config, absolute: true });
        if (!path) return;
        const file = Bun.file(path);
        return lastUsage(yield* Effect.promise(() => file.slice(Math.max(0, file.size - TAIL)).text())); // slice(-TAIL) reads nothing on a file
      }
      pid = Number((yield* sh("ps", "-o", "ppid=", "-p", String(pid))).trim());
    }
  }).pipe(Effect.catchCause(() => Effect.succeed(undefined))); // one unreadable agent must not hide the others
