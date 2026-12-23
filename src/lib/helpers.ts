// Small helpers with no ws state.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Cause, Clock, Effect } from "effect";
import { WsError } from "../domain/errors";

export const fail = (message: string): Effect.Effect<never, WsError> => Effect.fail(new WsError({ message }));
export const now = Clock.currentTimeMillis;
export const absolute = (p: string) => resolve(p.replace(/^~(?=\/|$)/, homedir()));
// The one folder ws owns: its settings, tools table and database.
export const home = (file: string) => join(homedir(), ".ws", file);
export const firstLine = (c: Cause.Cause<unknown>): string => {
  const e: any = Cause.squash(c);
  return String(e?.message ?? e).split("\n")[0];
};
