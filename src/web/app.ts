/// <reference lib="dom" />
// The dashboard's browser code: polls the server, sends the user's actions, and hands the view helpers to Alpine.
// @ts-expect-error no types
import alpine from "alpinejs";
import { mount, type Canvas, type Details } from "./canvas";
import {
  PANES,
  briefOf,
  commandsOf,
  factsOf,
  iconOf,
  linkOf,
  nameOf,
  ordersOf,
  repoOf,
  saidOf,
  timeOf,
  titleOf,
  toneOf,
  treeOf,
  walk,
  type Command,
  type Detail,
  type Ls,
  type Node,
  type Order,
  type Pane,
  type States,
  type Usage,
} from "./view";

// It has no types of its own.
const Alpine = alpine as {
  start(): void;
  data<T extends object>(
    name: string,
    component: () => T & ThisType<T & { $refs: Record<string, HTMLDialogElement>; $nextTick(f: () => void): void }>,
  ): void;
};

const LS_MS = 5000;
const STATES_MS = 2000;
const USAGE_MS = 15000;

// Another site could put this page in a frame and trick the user into a click that acts.
if (window.top !== window) throw new Error("ws web does not run inside another page");

const read = async (path: string, signal?: AbortSignal, init?: RequestInit) => {
  const r = await fetch(path, { signal, ...init });
  const body = await r.json();
  if (!r.ok) throw new Error(body.error);
  return body;
};
// One request at a time, none while the tab is hidden, and one as soon as it is shown again. `f` must not reject.
const poll = (f: () => Promise<void>, ms: number) => {
  let busy = false;
  const go = async () => {
    if (busy || document.hidden) return;
    busy = true;
    await f();
    busy = false;
  };
  setInterval(go, ms);
  document.addEventListener("visibilitychange", go);
  go();
};

const dark = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => document.documentElement.classList.toggle("dark", dark.matches);
dark.addEventListener("change", applyTheme);
applyTheme();

let canvas: Canvas;
const asked: Record<string, number> = {}; // the latest request for each workstream

Alpine.data("workstreams", () => ({
  data: null as Ls | null,
  error: "",
  states: {} as States,
  usage: {} as Usage,
  details: {} as Details,
  at: "root", // the chosen card
  zoom: 1,
  resting: 0, // the timer that waits for the camera to stop
  pane: "log" as Pane,
  detailError: "",
  query: "",
  picked: "", // the highlighted command's id: the list can change under it
  pressed: false, // whether the last press began on a backdrop: a text selection dragged out of the panel must not close it
  order: "", // the open order's id, "" when none is
  draft: "",
  busy: "", // the action being sent
  said: "", // what came of the last one
  failed: false,
  spaces: [] as string[],
  fresh: { name: "", space: "", client: "", goal: "", repos: "" }, // the new workstream's form
  PANES,
  briefOf,
  factsOf,
  iconOf,
  linkOf,
  nameOf,
  ordersOf,
  repoOf,
  timeOf,
  titleOf,
  toneOf,
  init() {
    canvas = mount(
      document.getElementById("tree")!,
      () => document.querySelector(".top")!.getBoundingClientRect().bottom,
      (id) => this.go(id),
      (z) => {
        this.zoom = z;
        clearTimeout(this.resting);
        this.resting = setTimeout(() => this.load(), 200) as unknown as number;
      },
    );
    poll(async () => {
      try {
        const first = !this.data;
        this.data = await read("/api/ls");
        this.error = "";
        this.draw();
        if (first) canvas.show("root", 0);
        else await this.load();
      } catch (e) {
        this.error = (e as Error).message;
      }
    }, LS_MS);
    poll(async () => {
      try {
        this.states = await read("/api/states", AbortSignal.timeout(6000));
      } catch {
        this.states = {};
      } // unknown, never a stale "working"
      this.draw();
    }, STATES_MS);
    poll(async () => {
      try {
        this.usage = await read("/api/usage");
      } catch {
        /* keep the last reading */
      }
    }, USAGE_MS);
  },
  root(): Node | null {
    return this.data && treeOf(this.data, this.states);
  },
  // The chosen card and the ones above it, from the top.
  trail(): Node[] {
    const root = this.root();
    const found = root && walk(root).find(({ n }) => n.id === this.at);
    return found ? [...found.path, found.n] : root ? [root] : [];
  },
  here(): Node | undefined {
    return this.trail().at(-1);
  },
  // The chosen card's workstream, "" above that level. From the id, because the card may have just gone. Names have no slash.
  ws() {
    return /^[wa]\//.test(this.at) ? this.at.split("/")[1] : "";
  },
  detail(): Detail | undefined {
    return this.details[this.ws()];
  },
  draw() {
    const root = this.root();
    if (!root) return;
    // Its agent or workstream is gone: stay as close as the tree allows.
    if (this.at !== "root" && !walk(root).some(({ n }) => n.id === this.at)) {
      const up = this.at.startsWith("a/") ? `w/${this.at.split("/")[1]}` : "root";
      const to = walk(root).some(({ n }) => n.id === up) ? up : "root";
      if (to === "root") this.$refs.panel.close();
      this.go(to);
    } else canvas.draw(root, this.at, this.details, this.usage);
  },
  // The full rows of the workstreams that are open far enough to read.
  async load() {
    const names = new Set([...canvas.reading(), ...(this.ws() ? [this.ws()] : [])]);
    await Promise.all(
      [...names].map(async (ws) => {
        const turn = (asked[ws] = (asked[ws] ?? 0) + 1);
        try {
          const d = await read(`/api/show?ws=${encodeURIComponent(ws)}`);
          if (turn !== asked[ws]) return; // a slow answer must not replace a newer one
          // Rewriting the same text would drop what is selected.
          if (JSON.stringify(d) !== JSON.stringify(this.details[ws])) this.details[ws] = d;
          if (ws !== this.ws()) return;
          this.detailError = "";
          // The question was answered elsewhere: its draft must not become another order.
          if (this.order && !ordersOf(d).some((o) => o.id === this.order)) this.order = this.draft = "";
        } catch (e) {
          if (ws === this.ws() && turn === asked[ws]) this.detailError = (e as Error).message;
        }
      }),
    );
    this.draw();
  },
  // Chooses a card and flies to it.
  go(id: string) {
    const before = this.ws();
    this.at = id;
    if (this.ws() !== before) this.order = this.draft = this.detailError = "";
    this.draw();
    canvas.show(id);
    this.load();
  },
  // Moves with the keyboard: the focus follows.
  walkTo(n: Node | undefined) {
    if (!n) return;
    this.go(n.id);
    canvas.focus(n.id);
  },
  beside(by: number) {
    const row = this.trail().at(-2)?.kids ?? [];
    this.walkTo(row[row.findIndex((n) => n.id === this.at) + by]);
  },
  all() {
    const root = this.root();
    return root ? walk(root).map(({ n }) => n) : [];
  },
  step(by: number) {
    const rows = this.all().filter((n) => n.level === 2);
    if (!rows.length) return;
    const open = rows.findIndex((n) => n.id === `w/${this.ws()}`);
    this.walkTo(rows[open < 0 ? (by > 0 ? 0 : rows.length - 1) : (open + by + rows.length) % rows.length]);
  },
  waiting() {
    return this.all().filter((n) => n.ask);
  },
  // The next card that waits for a person, after the chosen one.
  help() {
    const all = this.all();
    const from = all.findIndex((n) => n.id === this.at) + 1;
    this.walkTo([...all.slice(from), ...all.slice(0, from)].find((n) => n.ask));
  },
  zoomBy: (by: number) => canvas.zoom(by),
  actual: () => canvas.actual(),
  history() {
    if (!this.ws()) return;
    this.pane = "log";
    this.$refs.panel.showModal();
  },
  orders(): Order[] {
    const d = this.detail();
    return d ? ordersOf(d) : [];
  },
  chosen() {
    return this.orders().find((o) => o.id === this.order);
  },
  openOrder(id: string) {
    this.order = this.order === id ? "" : id;
    this.draft = "";
    this.$nextTick(() => document.querySelector<HTMLElement>(".dock textarea:not([hidden]), .dock .send")?.focus());
  },
  // Sends one action at a time. True when it worked.
  async act(ws: string, path: string, body: object, done: string) {
    if (this.busy) return false;
    this.busy = path;
    this.said = "";
    this.failed = false;
    try {
      const r = await read(`/api/${path}`, undefined, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      this.said = `${ws}: ${saidOf(r, done)}`; // named, because another one may be open by now
      return true;
    } catch (e) {
      this.said = `${ws}: ${(e as Error).message}`;
      this.failed = true;
      return false;
    } finally {
      this.busy = "";
    }
  },
  async sendOrder(o: Order) {
    const ws = this.ws();
    const done = o.id === "revive" ? "The manager is back." : "Sent to the manager.";
    if (!(await this.act(ws, o.path, o.body(this.draft), done)) || ws !== this.ws()) return;
    this.order = this.draft = "";
    this.load();
  },
  // Who Jump in shows: the chosen agent, or the workstream's manager.
  agent() {
    const n = this.here();
    const a = n?.level === 3 ? n.agent : n?.level === 2 ? n.w.agents.find((a) => a.role === "manager") : undefined;
    return a?.live === false ? undefined : a;
  },
  async jump() {
    const a = this.agent();
    if (a) await this.act(this.ws(), "open", { ws: this.ws(), terminal: a.terminal }, `Showing the ${a.role}.`);
  },
  async compose() {
    if (!this.busy) this.said = "";
    this.$refs.create.showModal();
    try {
      this.spaces = await read("/api/spaces");
    } catch (e) {
      this.said = (e as Error).message;
      this.failed = true;
    }
  },
  async create() {
    const name = this.fresh.name.trim();
    if (!(await this.act(name, "start", this.fresh, "The manager is on it."))) {
      // The workstream is saved before its manager opens, so it can exist without one.
      const known = (d: Ls | null) => d?.workstreams.some((w) => w.name === name);
      const before = known(this.data);
      this.data = await read("/api/ls").catch(() => this.data);
      if (!before && known(this.data)) this.said += ". The workstream was created: open it and press Revive manager.";
      this.draw();
      return;
    }
    this.fresh = { name: "", space: this.fresh.space, client: "", goal: "", repos: "" };
    const waited = this.$refs.create.open; // or the user went elsewhere meanwhile
    this.$refs.create.close();
    this.data = await read("/api/ls").catch(() => this.data);
    if (waited && this.all().some((n) => n.id === `w/${name}`)) this.go(`w/${name}`);
  },
  commands(): Command[] {
    return commandsOf(this.root(), this.query, !!this.ws());
  },
  index() {
    return Math.max(
      0,
      this.commands().findIndex((c) => c.id === this.picked),
    );
  },
  togglePalette() {
    if (this.$refs.palette.open) return this.$refs.palette.close();
    this.query = "";
    this.picked = "";
    this.$refs.palette.showModal();
  },
  pick(by: number) {
    const all = this.commands();
    this.picked = all[(this.index() + by + all.length) % all.length]?.id ?? "";
    this.$nextTick(() => document.getElementById(`command-${this.index()}`)?.scrollIntoView({ block: "nearest" }));
  },
  run(id: string | undefined) {
    if (!id) return;
    this.$refs.palette.close();
    this.$refs.panel.close();
    if (id !== "new") this.$refs.create.close(); // it keeps what was typed
    if (id.startsWith("w/")) this.go(id);
    else if (id === "help") this.help();
    else if (id === "new") this.compose();
    else if (id === "jump") this.jump();
    else if (id === "history") this.history();
    else if (id === "fit") this.go("root");
    else this.step(id === "next" ? 1 : -1);
  },
  onKey(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      return this.togglePalette();
    }
    if (e.metaKey || e.ctrlKey || e.altKey || [...document.querySelectorAll("dialog")].some((d) => d.open)) return;
    if (e.key === "Escape") {
      if (this.order) {
        if (!this.busy) this.order = this.draft = ""; // else a failed send would lose the text
      } else this.walkTo(this.trail().at(-2));
      return;
    }
    if ((e.target as Element).closest("textarea, input, select")) return; // typing an order
    const keys: Record<string, () => void> = {
      ArrowUp: () => this.walkTo(this.trail().at(-2)),
      ArrowDown: () => this.walkTo(this.here()?.kids[0]),
      ArrowLeft: () => this.beside(-1),
      ArrowRight: () => this.beside(1),
      "+": () => canvas.zoom(1.4),
      "=": () => canvas.zoom(1.4),
      "-": () => canvas.zoom(1 / 1.4),
      "0": () => this.go("root"),
      PageUp: () => canvas.scroll(-1),
      PageDown: () => canvas.scroll(1),
      j: () => this.step(1),
      k: () => this.step(-1),
      n: () => this.help(),
      c: () => this.compose(),
      o: () => this.jump(),
      h: () => this.history(),
    };
    if (!Object.hasOwn(keys, e.key)) return;
    e.preventDefault(); // or the form's first field gets the letter
    keys[e.key]();
  },
}));
Alpine.start();
