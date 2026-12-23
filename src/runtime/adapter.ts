// What ws needs from the runtime agents run in. herdr.ts implements it, main.ts picks it, and services only see this.
import { Context, type Effect } from "effect";
import type { WsError } from "../domain/errors";
import type { AgentState, Worker } from "../domain/types";

export class Adapter extends Context.Service<
  Adapter,
  {
    readonly text: AdapterText;
    readonly self: Effect.Effect<string | undefined>; // the terminal ws was called from
    readonly live: Effect.Effect<Set<string> | null>; // null = unknown: never treat it as dead
    readonly states: Effect.Effect<Record<string, AgentState>, WsError>; // by terminal; one it does not know is absent
    readonly usage: Effect.Effect<Record<string, Usage>, WsError>; // by terminal; one it cannot read is absent
    readonly health: Effect.Effect<Check[]>;
    send(terminal: string, text: string): Effect.Effect<void, WsError>;
    stop(terminal: string): Effect.Effect<boolean>; // true only when the stop is confirmed
    stuck(terminal: string): Effect.Effect<string | null>; // the startup question a new agent waits on
    readonly spaces: Effect.Effect<string[], WsError>; // by name
    show(terminal: string): Effect.Effect<void, WsError>; // moves the user's view to this agent: only when they ask
    hasSpace(space: string): Effect.Effect<boolean, WsError>;
    openManager(o: { space: string; name: string; cwd: string; argv: string[] }): Effect.Effect<string, WsError>;
    openWorker(o: {
      manager?: string;
      workers: string[];
      role: Worker;
      cwd: string;
      argv: string[];
    }): Effect.Effect<string, WsError>;
    markDone(manager: string, name: string): Effect.Effect<boolean>;
  }
>()("ws/Adapter") {}

export type Usage = { tokens: number; window: number }; // how full an agent's context is
export type Check = { name: string; ok: boolean; detail: string };
export type AdapterText = {
  readonly name: string;
  readonly space: string;
  readonly pane: string;
  readonly down: string; // why liveness is unknown, and the fix
  readonly managerRules: string; // lines for the manager's brief
  readonly supervisorRules: string; // lines for the supervisor's guide
  read(terminal: string): string;
};
