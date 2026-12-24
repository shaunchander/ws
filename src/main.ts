#!/usr/bin/env bun
// The entry point: picks the runtime and the database, runs one command and prints its result.
import { basename } from "node:path";
import { Effect, Layer } from "effect";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { run } from "./cli/commands";
import { DbLive } from "./database/connection";
import { herdr } from "./runtime/herdr";
import { rexRuntime as rex } from "./runtime/rex";
import { text } from "./cli/output";

// The runtime ws was called from. Each passes its variables on, so when one was started inside the other both seem to be
// it: then it is the one whose server is the nearest parent. Outside both, the one that is installed, Herdr first.
const nearest = () => {
  const processes = new Map(
    Bun.spawnSync(["ps", "-axo", "pid=,ppid=,comm="])
      .stdout.toString()
      .split("\n")
      .flatMap((line) => {
        const [, pid, parent, path] = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/) ?? [];
        return pid ? [[pid, { parent, name: basename(path.trim()) }] as const] : [];
      }),
  );
  for (let p = processes.get(String(process.pid)); p; p = processes.get(p.parent)) {
    const found = [herdr, rex].find((r) => r.server === p!.name);
    if (found) return found;
  }
};
const runtime =
  herdr.here() && rex.here()
    ? (nearest() ?? herdr)
    : ([herdr, rex].find((r) => r.here()) ?? [herdr, rex].find((r) => r.installed()) ?? herdr);

const Live = Layer.mergeAll(DbLive, runtime.layer, BunServices.layer);

const argv = process.argv.slice(2);
const print = (result: unknown) => {
  if (result === undefined) return;
  console.log(argv.includes("--json") ? JSON.stringify(result) : text(result));
};
const stop = (message: string) =>
  Effect.sync(() => {
    console.error(message);
    process.exitCode = 1;
  });
BunRuntime.runMain(
  run(argv).pipe(
    Effect.map(print),
    Effect.provide(Live),
    Effect.catchTag("WsError", (e) => stop(`ws: ${e.message}`)),
    Effect.catchTag("UsageError", (e) => stop(`ws: ${e.message}\nws: see ws --help, or ws <command> --help`)),
  ),
);
