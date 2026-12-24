// What ws needs from the runtime agents run in. herdr.ts and rex.ts implement it, main.ts picks one, and services only see this.
import { Context, type Effect, type Layer } from "effect";
import type { WsError } from "../domain/errors";
import type { AgentState, Worker } from "../domain/types";

export class Adapter extends Context.Service<
  Adapter,
  {
    readonly text: AdapterText;
    readonly self: Effect.Effect<string | undefined>; // the terminal ws was called from
    readonly live: Effect.Effect<Live | null>; // null = the runtime did not answer: never treat it as dead
    readonly states: Effect.Effect<Record<string, AgentState>, WsError>; // by terminal; one it does not know is absent
    readonly usage: Effect.Effect<Record<string, Usage>, WsError>; // by terminal; one it cannot read is absent
    readonly health: Effect.Effect<Check[]>;
    send(terminal: string, text: string): Effect.Effect<void, WsError>; // fails if the agent waits at a prompt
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

// Whether an agent runs in a terminal. null = it cannot be told, such as for a terminal of the other runtime: never treat
// it as dead, and never type into it.
export type Live = (terminal: string) => boolean | null;
// How main.ts tells which runtime to use.
export type Runtime = {
  readonly layer: Layer.Layer<Adapter>;
  readonly here: () => boolean; // ws was called from one of its terminals, or from something started in one
  readonly server: string; // the process its terminals run under
  readonly installed: () => boolean;
};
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
