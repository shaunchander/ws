#!/usr/bin/env bun
// The entry point: picks the runtime and the database, runs one command and prints its result.
import { Effect, Layer } from "effect";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { run } from "./cli/commands";
import { DbLive } from "./database/connection";
import { HerdrLive } from "./runtime/herdr"; // another runtime would be another layer here
import { text } from "./cli/output";

const Live = Layer.mergeAll(DbLive, HerdrLive, BunServices.layer);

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
