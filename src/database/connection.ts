// Opens the SQLite database, creating its tables or upgrading an old one. The queries are in models.ts.
import { existsSync, linkSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { fail, firstLine, home } from "../lib/helpers";

const TABLES = [
  `workstream(id integer primary key, name text unique not null, client text, plan text,
    pm_repo text, goal text, created_at integer not null, closed_at integer, brief text)`,
  `checkout(id integer primary key, workstream_id integer not null references workstream,
    repo text not null, path text not null, branch text, base text, ticket text, pr text, unique(workstream_id, repo, branch))`,
  `agent(id integer primary key, workstream_id integer not null references workstream,
    checkout_id integer references checkout, role text not null, model text, terminal text, started_at integer not null, ended_at integer)`,
  `event(id integer primary key, workstream_id integer not null references workstream,
    checkout_id integer references checkout, kind text not null, sha text, note text, answer text, at integer not null, resolved_at integer)`,
  `project(name text primary key, harness text not null, updated_at integer not null)`,
  `supervisor(id integer primary key check (id = 1), terminal text not null, at integer not null)`,
  `launching(job text primary key, pid integer not null, at integer not null)`,
];

// Version 1 has one review gate and no plan approval. Older history keeps its meaning under the new names: only the
// final review counts, and a fix after it needs a new one, as it did then.
const TO_V1 = [
  "update event set kind='review' where kind='review2'",
  "update event set kind='plan' where kind='fix'",
  "update event set kind='escalation' where kind='approval'",
  "pragma user_version=1",
];

// Linked into place whole, and never over another ws's copy, which was made before any upgrade.
const backUp = Effect.fnUntraced(function* (from: string, to: string) {
  const sql = yield* SqlClient.SqlClient;
  const copy = `${to}.${process.pid}`;
  const link = Effect.sync(() => {
    try {
      linkSync(copy, to);
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
    }
  });
  yield* sql`vacuum into ${copy}`.pipe(
    Effect.andThen(link),
    Effect.catchCause((c) => fail(`cannot save a copy of ${from} to ${to}, so it was not upgraded: ${firstLine(c)}`)),
    Effect.ensuring(Effect.sync(() => rmSync(copy, { force: true }))),
  );
});

const prepare = Effect.fnUntraced(function* (file: string) {
  const sql = yield* SqlClient.SqlClient;
  const isOld = sql<{ user_version: number }>`pragma user_version`.pipe(Effect.map(([v]) => v.user_version === 0));
  yield* sql`pragma foreign_keys=on`;
  for (const table of TABLES) yield* sql.unsafe(`create table if not exists ${table}`);
  if (!(yield* isOld)) return;

  const backup = `${file}.before-v1`;
  const hasData = (yield* sql`select 1 from workstream limit 1`).length > 0;
  if (hasData && !existsSync(backup)) yield* backUp(file, backup);
  // Asked again under the write lock, so two commands at once upgrade it once.
  const upgrade = Effect.gen(function* () {
    if (yield* isOld) for (const step of TO_V1) yield* sql.unsafe(step);
  });
  yield* sql.withTransaction(upgrade);
});

export const DbLive = Layer.unwrap(
  Effect.sync(() => {
    const filename = process.env.WS_DB ?? home("workstreams.db");
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 }); // it holds client work
    const client = SqliteClient.layer({ filename, busyTimeout: 60_000 });
    return Layer.effectDiscard(prepare(filename)).pipe(Layer.provideMerge(client));
  }),
);
