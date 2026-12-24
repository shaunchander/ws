// Who hears what: managers report up to the supervisor, the user's words go down to managers.
// Every message is saved before it is sent, so one that does not arrive is still in ws ls or the manager's brief.
import { Effect } from "effect";
import { Adapter } from "../runtime/adapter";
import { argvOf, programOf, settings } from "../config/settings";
import type { Worker, Workstream } from "../domain/types";
import { fail } from "../lib/helpers";
import {
  addEvent,
  agentIn,
  answerEscalation,
  checkout,
  openEscalations,
  openWorkstream,
  setSupervisor,
  supervisor,
  workstream,
} from "../database/models";
import { attach, isTty, stdin } from "../lib/shell";
import { which } from "./reports";

// Sends one message. If it cannot arrive, the result says what the caller should do instead.
const notify = Effect.fnUntraced(function* (terminal: string | undefined, text: string, otherwise: string) {
  const adapter = yield* Adapter;
  const live = yield* adapter.live;
  const missed = { sent_to: null, warning: otherwise };
  if (!terminal || live?.(terminal) !== true) return missed; // unknown may be a shell, where a message runs as commands
  return yield* adapter.send(terminal, text).pipe(
    Effect.as({ sent_to: terminal }),
    Effect.catch(() => Effect.succeed(missed)),
  );
});

const managerOf = (w: Workstream) => agentIn(w.id, "manager", null).pipe(Effect.map((a) => a?.terminal));

export const beat = Effect.fnUntraced(function* (ref: string, message: string) {
  const w = yield* openWorkstream(ref);
  yield* addEvent({ workstream_id: w.id, kind: "beat", note: message });
  const sent = yield* notify(
    yield* supervisor,
    `[${w.name}] ${message}`,
    "recorded, but not delivered: no supervisor is running, or it is waiting at a prompt, or ws cannot tell (ws doctor)",
  );
  return { beat: true, ...sent };
});

// A worker's report: kept, so whoever replaces its reader can still read it.
export const report = Effect.fnUntraced(function* (id: string, role: Worker) {
  const w = yield* openWorkstream((yield* checkout(id)).workstream_id);
  if (yield* isTty) yield* fail(`pipe the report in: ws report ${id} ${role} < report.md`);
  const message = (yield* stdin).trim();
  if (!message) yield* fail("a report cannot be empty");
  yield* addEvent({ workstream_id: w.id, checkout_id: Number(id), kind: "report", note: `${role}: ${message}` });
  const sent = yield* notify(
    yield* managerOf(w),
    `[ws] Report from the ${role} of checkout #${id}:\n${message}`,
    "saved, but not delivered: your manager is not running, or is waiting at a prompt. It is in ws show and in the next manager's brief, so you are finished",
  );
  return { report: true, ...sent };
});

export const escalate = Effect.fnUntraced(function* (ref: string, question: string) {
  const w = yield* openWorkstream(ref);
  const id = yield* addEvent({ workstream_id: w.id, kind: "escalation", note: question });
  const sent = yield* notify(
    yield* supervisor,
    `[${w.name}] ESCALATION #${id}: ${question}`,
    "recorded and shown in ws ls, but not delivered: no supervisor is running, or it is waiting at a prompt, or ws cannot tell (ws doctor). Tell the user directly",
  );
  return { escalation: id, ...sent };
});

export const tell = Effect.fnUntraced(function* (ref: string, message: string) {
  const w = yield* openWorkstream(ref);
  yield* addEvent({ workstream_id: w.id, kind: "steer", note: message });
  const sent = yield* notify(
    yield* managerOf(w),
    `[ws] Steering from the user: ${message}\nIt is in your brief. Acknowledge with ws beat.`,
    `the manager did not get it, but it is in its brief: ws start ${w.name} if it is not running`,
  );
  return { steer: true, ...sent };
});

// Closing is the manager's job: it knows what is unfinished, and ws done checks what was delivered.
export const windDown = Effect.fnUntraced(function* (ref: string) {
  const { name } = yield* openWorkstream(ref);
  return yield* tell(
    name,
    `Wind this workstream down and close it. Start nothing new. Commit and push what is worth keeping. Record the result with ws beat, then run ws done ${name}. If it refuses, do not force it: say what is unfinished with ws escalate ${name}, and ask whether to finish it or drop it (ws done ${name} --force).`,
  );
});

// Works on a closed workstream too: ws done --force can leave a question open.
// The dashboard passes `fromPage`: it runs under the terminal that started it, which may be the supervisor's.
export const resolveEscalation = Effect.fnUntraced(function* (id: string, answer: string, fromPage = false) {
  if (!answer.trim()) yield* fail("an answer cannot be empty");
  const event =
    (yield* answerEscalation(id, answer)) ??
    (yield* fail(`no open escalation ${id}: it may be answered already, and ws ls shows what is open`));
  const w = yield* workstream(event.workstream_id);
  const [next] = yield* openEscalations(w.id);
  const state = next ? `Still blocked by #${next.id}.` : "Gates and launches are open again.";
  const sent = yield* notify(
    yield* managerOf(w),
    `[ws] Escalation #${id} answered: ${answer}\nYou asked: ${event.note}\n${state}`,
    w.closed_at
      ? `recorded, but ${w.name} is closed: ws reopen it if the answer means more work`
      : `the manager did not get it, but it is in its brief: ws start ${w.name} if it is not running`,
  );
  // The supervisor was asked to get this answer. If it did not bring it, it would go on asking.
  // If it misses this, ws ls no longer shows the question.
  const relay = yield* supervisor;
  if (fromPage || relay !== (yield* (yield* Adapter).self))
    yield* notify(
      relay,
      `[${w.name}] Escalation #${id} is answered: ${answer}\nDo not ask the user about it again.`,
      "",
    );
  return { resolved: Number(id), ...sent };
});

// The user's words for the supervisor, which works out the ws commands.
export const ask = Effect.fnUntraced(function* (words: string) {
  const { text } = yield* Adapter;
  const sent = yield* notify(yield* supervisor, `[from the user] ${words}`, "");
  if (!sent.sent_to)
    yield* fail(
      `no live supervisor that ws can reach: ws doctor says why. If none is running, type ws supervisor in a ${text.pane}`,
    );
  return sent;
});

// Registers this terminal as the supervisor. Typed by a person, it also starts the supervisor agent here.
export const startSupervisor = Effect.gen(function* () {
  const adapter = yield* Adapter;
  const me = yield* adapter.self;
  if (!me) return yield* fail(`ws supervisor must run inside a ${adapter.text.pane}`);
  if (!(yield* isTty)) {
    yield* setSupervisor(me);
    return { supervisor: me };
  }
  // Checked before registering, so a mistake does not point messages at a pane with no supervisor in it.
  const agent = (yield* settings).agents.supervisor;
  const program = programOf(agent.command);
  yield* which(program);
  yield* setSupervisor(me);
  yield* attach(...argvOf(agent), "You are the supervisor. Run `ws guide supervisor` and follow it.");
  return { supervisor: me, ran: program };
});
