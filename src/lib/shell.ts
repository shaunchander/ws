// Running other programs.
import { Effect } from "effect";
import { WsError } from "../domain/errors";

// Runs a program to its end and returns what it printed. Stopping ws waits for it, so its result is never lost.
export const sh = (...cmd: string[]): Effect.Effect<string, WsError> =>
  Effect.tryPromise({
    try: async () => {
      const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([
        Bun.readableStreamToText(p.stdout),
        Bun.readableStreamToText(p.stderr),
        p.exited,
      ]);
      return { out, err, code };
    },
    catch: () => new WsError({ message: `cannot run ${cmd[0]}: is it installed and on PATH?` }),
  }).pipe(
    Effect.flatMap(({ out, err, code }) =>
      code === 0
        ? Effect.succeed(out)
        : Effect.fail(new WsError({ message: `${cmd.slice(0, 3).join(" ")} failed: ${err.trim()}` })),
    ),
    Effect.uninterruptible,
  );

// Hands this terminal to a program until it exits. Stopping ws waits for it, so two programs never share the terminal.
export const attach = (...cmd: string[]) =>
  Effect.promise(() => Bun.spawn(cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited).pipe(
    Effect.uninterruptible,
  );

// Runs this same ws again in the background, in a session of its own, so closing the terminal does not stop it.
export const background = (...args: string[]) =>
  Effect.sync(() =>
    Bun.spawn([process.execPath, ...(Bun.isStandaloneExecutable ? [] : [Bun.main]), ...args], {
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
    }).unref(),
  );

// What was piped in.
export const stdin = Effect.promise(() => Bun.stdin.text());

// True when a person typed the command, false when an agent ran it.
export const isTty = Effect.sync(() => Boolean(process.stdin.isTTY && process.stdout.isTTY));
