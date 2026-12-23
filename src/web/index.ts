// The web dashboard's server: one page, its reads, and the few actions a person may take from it.
import { get } from "node:http";
import { Effect } from "effect";
import { WsError } from "../domain/errors";
import { absolute, fail } from "../lib/helpers";
import { background } from "../lib/shell";
import { showAgent } from "../services/agents";
import { resolveEscalation, tell, windDown } from "../services/messages";
import { ls, spaces, states, usage } from "../services/reports";
import { create, show, start } from "../services/workstreams";
import page from "./index.html";

// No auth, so only this page on this machine may ask: loopback keeps other machines out, the Host check keeps out
// DNS-rebinding pages, and Sec-Fetch-Site other websites (each read starts processes). An action must also prove it
// comes from this page, and app.ts refuses to run in a frame, where another site could trick the user into a click.
const LOCAL = new Set(["localhost", "127.0.0.1"]);
export type Reads = {
  ls(): Promise<unknown>;
  show(ws: string): Promise<unknown>;
  states(): Promise<unknown>;
  usage(): Promise<unknown>;
  spaces(): Promise<unknown>;
};
type Body = Record<string, unknown>;
export type Actions = Record<
  "start" | "revive" | "close" | "tell" | "resolve" | "open",
  (body: Body) => Promise<unknown>
>;
const answer = (read: (query: URLSearchParams) => Promise<unknown>) => async (req: Request) => {
  const url = new URL(req.url);
  if (!LOCAL.has(url.hostname) || /^(cross|same)-site$/.test(req.headers.get("sec-fetch-site") ?? ""))
    return Response.json({ error: "ws web only answers on localhost" }, { status: 403 });
  try {
    return Response.json(await read(url.searchParams));
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
};
const act = (run: (body: Body) => Promise<unknown>) => async (req: Request, server: Bun.Server<undefined>) => {
  const json = req.headers.get("content-type")?.split(";")[0] === "application/json";
  if (req.headers.get("sec-fetch-site") !== "same-origin" || !json)
    return Response.json({ error: "actions only come from the ws web page" }, { status: 403 });
  server.timeout(req, 0); // a big worktree takes a while, and a dropped answer would look like a failure
  return answer(async () => {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") throw new WsError({ message: "expected a JSON object" });
    return run(body as Body);
  })(req);
};
const optional = (body: Body, key: string) => {
  const v = body[key] ?? "";
  if (typeof v !== "string") throw new WsError({ message: `${key} must be text` });
  return v.trim() || undefined;
};
const need = (body: Body, key: string) => {
  const v = optional(body, key);
  if (!v) throw new WsError({ message: `${key} is needed` });
  return v;
};
const paths = (body: Body) => {
  const repo = (optional(body, "repos") ?? "")
    .split("\n")
    .map((p) => p.trim())
    .filter(Boolean);
  const bad = repo.find((p) => !/^(\/|~\/)/.test(p)); // relative to where ws web happens to run
  if (bad) throw new WsError({ message: `"${bad}" must be a full path, starting with / or ~/` });
  return repo;
};

export const listen = (port: number, reads: Reads, actions: Actions) =>
  Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    reusePort: false, // with development off, Bun would let a second ws web share the port
    idleTimeout: 90, // a read can wait 60s on a locked database
    routes: {
      "/": page,
      "/api/ping": { GET: answer(async () => ({ ws: process.pid })) },
      "/api/ls": { GET: answer(() => reads.ls()) },
      "/api/show": { GET: answer((query) => reads.show(query.get("ws") ?? "")) },
      "/api/states": { GET: answer(() => reads.states()) },
      "/api/usage": { GET: answer(() => reads.usage()) },
      "/api/spaces": { GET: answer(() => reads.spaces()) },
      ...Object.fromEntries(Object.entries(actions).map(([name, run]) => [`/api/${name}`, { POST: act(run) }])),
    },
    fetch: () => new Response("not found", { status: 404 }),
  });

// Always the same address, so there is one dashboard. WS_PORT is for tests; PORT is not read, because shells export it.
const portOf = Effect.suspend(() => {
  const port = Number(process.env.WS_PORT || 4747);
  return Number.isInteger(port) && port > 0 && port < 65536
    ? Effect.succeed(port)
    : fail(`WS_PORT must be 1-65535, not "${process.env.WS_PORT}"`);
});

// The process id of the dashboard on this port, or undefined when nothing listens there.
// node:http, because Bun's fetch sends even 127.0.0.1 through HTTP_PROXY.
const running = (port: number) =>
  Effect.tryPromise({
    try: () =>
      new Promise<number | undefined>((found, failed) => {
        const signal = AbortSignal.timeout(3000);
        get({ host: "127.0.0.1", port, path: "/api/ping", signal, agent: false }, async (r) => {
          try {
            const pid = ((await new Response(r as any).json()) as any).ws;
            if (!Number.isInteger(pid) || pid < 2) throw new Error("not ws"); // 0 and below would stop a whole group
            found(pid);
          } catch (e) {
            failed(e);
          }
        }).on("error", (e: any) => (e.code === "ECONNREFUSED" ? found(undefined) : failed(e)));
      }),
    catch: () =>
      new WsError({
        message: `port ${port} is taken by another program, or by a hung or older ws web: find it with lsof -i :${port}, stop it, then run ws web again`,
      }),
  });
// Waits up to 10 seconds for a dashboard to be up, or for this one to be gone.
const until = (port: number, ok: (pid?: number) => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 100; i++) {
      // A server that is closing can drop the connection: ask again.
      const now = yield* Effect.option(running(port));
      if (now._tag === "Some" && ok(now.value)) return { done: true, pid: now.value };
      yield* Effect.sleep("100 millis");
    }
    return { done: false, pid: undefined };
  });

// ws web: one dashboard in the background. Run again, it points to the one that is up. Nothing starts it at login.
export const web = Effect.gen(function* () {
  const port = yield* portOf,
    url = `http://localhost:${port}`;
  const up = yield* running(port);
  if (up) return { url, pid: up, text: `Workstreams: ${url} (already running)` };
  // Two commands at once both get here: the port lets only one serve, and both then find that one.
  yield* background("web", "--foreground");
  const { pid } = yield* until(port, (now) => now !== undefined);
  if (!pid) return yield* fail("the dashboard did not start: run ws web --foreground to see why");
  return { url, pid, text: `Workstreams: ${url} (runs until ws web --stop)` };
});

export const stopWeb = Effect.gen(function* () {
  const port = yield* portOf,
    pid = yield* running(port);
  if (!pid) return { stopped: false, text: "the dashboard is not running" };
  yield* Effect.sync(() => {
    try {
      process.kill(pid);
    } catch {
      // it ended by itself
    }
  });
  if (!(yield* until(port, (now) => now !== pid)).done)
    return yield* fail(`the dashboard (process ${pid}) did not stop`);
  return { stopped: true, text: "stopped the dashboard" };
});

// Serves here until it is stopped.
export const serve = Effect.gen(function* () {
  const port = yield* portOf;
  const list = ls(false);
  const run = Effect.runPromiseWith(
    yield* Effect.context<Effect.Services<typeof list> | Effect.Services<ReturnType<typeof start>>>(),
  );
  // Stopping ws web waits for these, so an agent it is opening is always recorded.
  const underway = new Set<Promise<unknown>>();
  const doing = (e: Parameters<typeof run>[0]) => {
    const p = run(e);
    underway.add(p);
    const end = () => void underway.delete(p);
    p.then(end, end);
    return p;
  };
  const actions: Actions = {
    start: async (b) =>
      doing(
        create(need(b, "name"), {
          space: need(b, "space"),
          client: optional(b, "client"),
          goal: optional(b, "goal"),
          repo: paths(b),
        }),
      ),
    revive: async (b) => doing(start(need(b, "ws"), {})),
    close: async (b) => doing(windDown(need(b, "ws"))),
    tell: async (b) => doing(tell(need(b, "ws"), need(b, "message"))),
    resolve: async (b) => doing(resolveEscalation(need(b, "id"), need(b, "answer"), true)),
    open: async (b) => doing(showAgent(need(b, "ws"), need(b, "terminal"))),
  };
  // The page gives up on states after 6 seconds and asks again: a hung runtime must not collect one call per try.
  let asked: Promise<unknown> | undefined;
  const reads: Reads = {
    ls: () => run(list),
    show: (ws) => run(show(ws, true)),
    states: () => (asked ??= run(states).finally(() => (asked = undefined))),
    usage: () => run(usage),
    spaces: () => run(spaces),
  };
  const server = yield* Effect.try({
    try: () => listen(port, reads, actions),
    catch: (e: any) =>
      new WsError({
        message: `cannot serve on port ${port}: ${e.message} (ws web says whether the dashboard is already up)`,
      }),
  });
  for (const k of ["WS_CONFIG", "WS_AGENTS"]) if (process.env[k]) process.env[k] = absolute(process.env[k]);
  process.chdir("/"); // the folder it started in may be a worktree that ws or the user removes
  console.log(`Workstreams: http://localhost:${port}`);
  return yield* Effect.never.pipe(
    Effect.ensuring(
      Effect.promise(async () => {
        await server.stop(true);
        await Promise.allSettled(underway);
      }),
    ),
  );
});
