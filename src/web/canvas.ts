/// <reference lib="dom" />
// The tree on a canvas: where each card sits, what it says, and the camera. Cards are page elements, so text stays sharp and keys work.
import {
  PHASES,
  contextOf,
  phaseOf,
  sliceOf,
  spanOf,
  updateOf,
  verdictOf,
  walk,
  type Detail,
  type Event as Logged,
  type Mood,
  type Node,
  type Usage,
} from "./view";

export type Details = Record<string, Detail>;
type Box = { x: number; y: number; w: number; h: number; left: number; right: number };
type Camera = { x: number; y: number; z: number };

// ---- What a card says. Everything from the database goes through `text`.
const text = (s: string | null | undefined) =>
  (s ?? "")
    .replace(/\b([0-9a-f]{8})[0-9a-f]{32}\b/g, "$1") // a full commit hash
    .replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const para = (s: string | null | undefined, cls = "") => (s ? `<p class="${cls}">${text(s)}</p>` : "");
// The first sentence in full strength, the rest quieter.
const gist = (s: string) => {
  const m = s.match(/^([^]{12,}?[.;:?!])\s+([^]+)$/);
  return `<p class="gist">${m ? `<b>${text(m[1])}</b> <span>${text(m[2])}</span>` : `<b>${text(s)}</b>`}</p>`;
};
const part = (title: string, body: string, cls = "", at?: number) =>
  body ? `<section class="${cls}"><h3>${title}${at ? ` <i>· ${ago(at)}</i>` : ""}</h3>${body}</section>` : "";
const ago = (at: number) => (Date.now() - at < 60_000 ? "just now" : `${spanOf(Date.now() - at)} ago`);
// A half means between two: the ones before are done and the next has not begun.
const stage = (i: number, on: number) => (i < on ? "past" : i === on ? "now" : "next");
const bars = (cls: string, n: number, on: number) =>
  `<div class="${cls}" aria-hidden="true">${Array.from({ length: n }, (_, i) => `<i data-at="${stage(i, on)}"></i>`).join("")}</div>`;
const context = (c: ReturnType<typeof contextOf>) =>
  c ? `<p class="when" data-hot="${c.hot}">Context ${c.pct}% used${c.hot ? ", nearly full" : ""}</p>` : "";

const branchBody = (n: Node & { level: 2 }, details: Details, usage: Usage) => {
  const { w } = n;
  const phase = phaseOf(w.status);
  const beat = details[w.name]?.events.find((e) => e.kind === "beat" && e.note);
  const u = beat && updateOf(beat.note!);
  const manager = w.agents.find((a) => a.role === "manager");
  return [
    phase &&
      `<div class="phase"><h3>Phase</h3><p class="lead">${phase.label}</p><ol class="track">${PHASES.map((p, i) => `<li data-at="${stage(i, phase.step)}">${p}</li>`).join("")}</ol></div>`,
    ...n.questions.map((q) => part("Waiting for your answer", gist(q.note ?? ""), "ask")),
    u && part("Now", gist(u.now), "", beat.at) + part("Next", para(u.next)),
    part("Details", para(u?.more, "clip"), "quiet more"),
    part("Goal", para(w.goal), "quiet"),
    w.checkouts.length > 1 &&
      part(
        "Repos",
        `<ul class="repos">${w.checkouts.map((c) => `<li><span>${text(c.repo)}</span><b>${text(phaseOf(c.status ?? "")?.label)}</b></li>`).join("")}</ul>`,
        "quiet more",
      ),
    para(n.idle, "when"),
    manager && context(contextOf(manager, usage)),
  ];
};
const workerBody = (n: Node & { level: 3 }, details: Details, usage: Usage) => {
  const { agent: a, w } = n;
  const d = details[w.name];
  if (!d) return [];
  const last = (kind: string) =>
    d.events.find((e) => e.kind === kind && e.checkout_id === a.checkout_id && e.note?.startsWith(`${a.role}:`));
  const said = (e: Logged) => e.note!.slice(a.role.length + 1).trim();
  const [brief, report] = [last("brief"), last("report")];
  const fresh = !!report && (!brief || report.id > brief.id); // an older report is about the work before this brief
  const v = report && verdictOf(said(report));
  const reported =
    v &&
    part(
      fresh ? "Report" : "Previous report",
      (v.status
        ? `<p class="chips"><span data-ok="${/^(done|pass)/i.test(v.status)}">${text(v.status)}</span>${v.checks ? `<span data-ok="${v.passed === v.checks}">${v.passed} of ${v.checks} checks passed</span>` : ""}</p>`
        : "") + `<div class="more">${para(v.notes || v.raw)}</div>`,
      fresh ? "" : "quiet",
      report.at,
    );
  if (!brief)
    return [
      reported || part("Working on", para("ws has no brief stored for this agent."), "quiet"),
      context(contextOf(a, usage)),
    ];
  const s = sliceOf(said(brief));
  return [
    `<div class="phase"><h3>${s.of ? `Slice ${s.n} of ${s.of}` : "Working on"}</h3>${para(s.title || s.goal || s.steps[0] || said(brief).split("\n")[0], "lead")}${s.of > 1 && s.of < 13 ? bars("slices", s.of, fresh ? s.n - 0.5 : s.n - 1) : ""}<p class="when">Briefed ${ago(brief.at)}, ${fresh ? `reported ${ago(report.at)}` : "no report yet"}</p></div>`,
    fresh && reported,
    s.title && part("Goal", para(s.goal)),
    part(
      "Steps",
      s.steps.length ? `<ol class="steps">${s.steps.map((x) => `<li>${gist(x)}</li>`).join("")}</ol>` : "",
      "more",
    ),
    part("Done when", para(s.done), "more"),
    part("Whole brief", para(s.raw), "more"),
    !fresh && reported,
    context(contextOf(a, usage)),
  ];
};

// One lopsided blob per role, and eyes only: the eyes say the state.
const BLOBS: Record<string, string> = {
  manager: "M21 2C31 1 38 8 38 18C38 25 39 37 27 38C20 39 15 36 9 36C1 35 1 26 3 19C5 10 11 3 21 2Z",
  coder: "M15 4C22 0 29 5 34 10C40 16 39 24 36 30C33 37 25 39 18 38C10 38 3 34 2 26C1 17 7 8 15 4Z",
  reviewer: "M12 5C18 1 24 5 30 5C38 6 40 14 38 21C36 27 37 34 29 37C21 40 13 38 7 33C1 28 1 20 4 14C6 10 8 7 12 5Z",
};
const eyes = (one: (x: number) => string) => one(13.5) + one(26.5);
const line = (d: (x: number) => string) => eyes((x) => `<path class="stroke" d="${d(x)}"/>`);
const EYES: Record<Mood, string> = {
  working: eyes((x) => `<ellipse cx="${x}" cy="19" rx="3.2" ry="4.6"/>`),
  done: line((x) => `M${x - 4} 21q4-6 8 0`),
  idle: line((x) => `M${x - 4} 19q4 4 8 0`),
  blocked: eyes((x) => `<circle cx="${x}" cy="18" r="5.6"/><circle class="pupil" cx="${x}" cy="16.5" r="2.4"/>`),
  error: line((x) => `M${x - 3} 16l6 6m0-6l-6 6`),
  stopped: line((x) => `M${x - 3.5} 20h7`),
  unknown: eyes((x) => `<circle cx="${x}" cy="19" r="2"/>`),
};
const blob = (mood: Mood, role: string) =>
  `<svg class="blob" viewBox="0 0 40 40" aria-hidden="true"><path class="skin" d="${BLOBS[role] ?? BLOBS.coder}"/><g class="eyes">${EYES[mood]}</g></svg>`;

const cardOf = (n: Node, details: Details, usage: Usage) => {
  const phase = n.level === 2 ? phaseOf(n.w.status) : undefined;
  const body = n.level === 2 ? branchBody(n, details, usage) : n.level === 3 ? workerBody(n, details, usage) : [];
  return `<div class="size"><div class="in"><div class="who">${n.level > 1 && "mood" in n ? blob(n.mood, n.level === 2 ? "manager" : n.agent.role) : ""}<div><div class="name">${text(n.name)}</div>${n.word ? `<div class="state">${n.word}</div>` : ""}${phase ? bars("pips", PHASES.length, phase.step) : ""}${n.level === 2 ? "" : `<div class="sub">${text(n.sub)}</div>`}</div></div><div class="body">${body.filter(Boolean).join("")}</div></div></div>`;
};

// ---- Where cards sit. The layout never depends on the zoom.
const SIZE = [
  [1400, 300],
  [1400, 300],
  [440, 620],
  [340, 440],
];
const ROW = [0, 480, 960, 1670];
const GAP = [84, 28, 14, 0]; // between the cards under one of each level
const layout = (root: Node) => {
  const boxes = new Map<string, Box>();
  const place = (n: Node, left: number): number => {
    let x = left;
    for (const k of n.kids) x = place(k, x) + GAP[n.level];
    const inner = n.kids.length ? x - GAP[n.level] - left : 0;
    const [most, h] = SIZE[n.level];
    const w = n.level < 2 ? Math.max(620, Math.min(most, inner)) : most;
    const span = Math.max(inner, w);
    if (inner && inner < w)
      for (const { n: k } of n.kids.flatMap((k) => walk(k))) {
        const b = boxes.get(k.id)!;
        for (const side of ["x", "left", "right"] as const) b[side] += (w - inner) / 2;
      }
    boxes.set(n.id, { x: left + (span - w) / 2, y: ROW[n.level], w, h, left, right: left + span });
    return left + span;
  };
  place(root, 0);
  return boxes;
};

const [MIN, MAX] = [0.06, 2];
// `top` is where the bars above the canvas end.
export const mount = (
  view: HTMLElement,
  top: () => number,
  choose: (id: string) => void,
  moved: (z: number) => void,
) => {
  const world = view.querySelector<HTMLElement>("#world")!;
  const lines = view.querySelector<SVGPathElement>("#lines path")!;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const cards = new Map<string, { el: HTMLButtonElement; html: string }>();
  const cam: Camera = { x: 0, y: 0, z: 1 };
  let nodes: { n: Node; path: Node[] }[] = [];
  let boxes = new Map<string, Box>();
  let flight = 0;
  let framed = ""; // the card the camera shows, "" once the user moves it

  const look = (to: Camera) => {
    Object.assign(cam, to);
    world.style.transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.z})`;
    world.style.setProperty("--z", String(cam.z));
    const dots = 24 * 2 ** Math.round(-Math.log2(cam.z)) * cam.z; // they double or halve, so they never crowd
    view.style.setProperty("--dots", `${dots}px`);
    view.style.setProperty("--dots-x", `${cam.x % dots}px`);
    view.style.setProperty("--dots-y", `${cam.y % dots}px`);
    moved(cam.z);
  };
  const halt = () => {
    cancelAnimationFrame(flight);
    flight = 0;
  };
  const fly = (to: Camera, ms: number) => {
    halt();
    if (still.matches) return look(to);
    const [w, h, from, begin, ratio] = [
      view.clientWidth / 2,
      view.clientHeight / 2,
      { ...cam },
      performance.now(),
      to.z / cam.z,
    ];
    const middle = (c: Camera) => [(w - c.x) / c.z, (h - c.y) / c.z];
    const [[ax, ay], [bx, by]] = [middle(from), middle(to)];
    const tick = (now: number) => {
      const p = Math.min(1, Math.max(0, (now - begin) / ms));
      const e = 1 - (1 - p) ** 3;
      const z = from.z * ratio ** e;
      const q = Math.abs(ratio - 1) < 0.01 ? e : (1 / z - 1 / from.z) / (1 / to.z - 1 / from.z); // a straight line on screen
      look(p < 1 ? { z, x: w - z * (ax + (bx - ax) * q), y: h - z * (ay + (by - ay) * q) } : to);
      flight = p < 1 ? requestAnimationFrame(tick) : 0;
    };
    flight = requestAnimationFrame(tick);
  };
  // The camera that shows a card and everything under it, clear of the bars above and below.
  const frame = (id: string): Camera => {
    const at = nodes.find((x) => x.n.id === id) ?? nodes[0];
    const box = boxes.get(at.n.id)!;
    const bottom = Math.max(...walk(at.n).map(({ n }) => boxes.get(n.id)!.y + boxes.get(n.id)!.h));
    const [w, h, side, head, foot] = [
      view.clientWidth,
      view.clientHeight,
      Math.min(48, view.clientWidth * 0.05),
      top() + 24,
      view.clientWidth > 1200 ? 96 : 160,
    ];
    const room = h - head - foot;
    const most = at.n.level === 3 ? 1.5 : 1.1;
    const z = Math.max(MIN, Math.min(most, (w - 2 * side) / (box.right - box.left), room / (bottom - box.y)));
    const spare = Math.max(0, room - z * (bottom - box.y)) / (at.n.level ? 2 : 4);
    return { z, x: w / 2 - (z * (box.left + box.right)) / 2, y: head + spare - z * box.y };
  };
  const zoomed = (z: number, x = view.clientWidth / 2, y = view.clientHeight / 2): Camera => {
    const to = Math.max(MIN, Math.min(MAX, z));
    return { z: to, x: x - ((x - cam.x) * to) / cam.z, y: y - ((y - cam.y) * to) / cam.z };
  };
  const visible = (b: Box) =>
    cam.x + (b.x + b.w) * cam.z > 0 &&
    cam.x + b.x * cam.z < view.clientWidth &&
    cam.y + (b.y + b.h) * cam.z > 0 &&
    cam.y + b.y * cam.z < view.clientHeight;

  // One finger or the mouse drags, two fingers pinch. A press that moves less than 5px is still a click.
  const fingers = new Map<number, [number, number]>();
  let pressed = [0, 0];
  let dragged = false;
  view.addEventListener("pointerdown", (e) => {
    if (e.button || e.ctrlKey) return; // ctrl + click opens the menu on a Mac
    halt();
    if (!fingers.size) dragged = false;
    fingers.set(e.pointerId, [e.clientX, e.clientY]);
    pressed = [e.clientX, e.clientY];
  });
  window.addEventListener("pointermove", (e) => {
    if (!e.buttons && fingers.delete(e.pointerId)) view.classList.remove("dragging"); // its release was lost
    const was = fingers.get(e.pointerId);
    if (!was || (!dragged && Math.hypot(e.clientX - pressed[0], e.clientY - pressed[1]) < 5)) return;
    if (!dragged) {
      dragged = true;
      framed = "";
      view.setPointerCapture(e.pointerId);
      view.classList.add("dragging");
    }
    const other = [...fingers].find(([id]) => id !== e.pointerId)?.[1];
    if (other) {
      const reach = (x: number, y: number) => Math.hypot(x - other[0], y - other[1]) || 1;
      look(zoomed((cam.z * reach(e.clientX, e.clientY)) / reach(...was), ...other));
    } else look({ ...cam, x: cam.x + e.clientX - was[0], y: cam.y + e.clientY - was[1] });
    fingers.set(e.pointerId, [e.clientX, e.clientY]);
  });
  for (const end of ["pointerup", "pointercancel"] as const)
    window.addEventListener(end, (e) => {
      fingers.delete(e.pointerId);
      if (!fingers.size) view.classList.remove("dragging");
    });
  view.addEventListener(
    "click",
    (e) => {
      if (dragged && e.detail) e.stopPropagation(); // detail is 0 for a key press
    },
    true,
  );
  view.addEventListener(
    "wheel",
    (e) => {
      const zooming = e.ctrlKey || e.metaKey;
      const body = (e.target as Element).closest(".node[aria-current] .body");
      const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      if (!zooming && !sideways && body && body.scrollHeight > body.clientHeight + 1) return; // the chosen card's own text
      e.preventDefault();
      halt();
      framed = "";
      const unit = e.deltaMode ? 16 : 1;
      const by = Math.max(-60, Math.min(60, e.deltaY * unit));
      if (zooming) look(zoomed(cam.z * Math.exp(-by * 0.01), e.clientX, e.clientY));
      else look({ ...cam, x: cam.x - e.deltaX * unit, y: cam.y - e.deltaY * unit });
    },
    { passive: false },
  );

  const show = (id: string, ms = 550) => {
    if (!nodes.length) return;
    framed = id;
    if (ms) return fly(frame(id), ms);
    halt();
    look(frame(id));
  };
  window.addEventListener("resize", () => framed && show(framed, 0));
  return {
    // Draws what changed. Unchanged cards keep their scroll and animation. The camera follows only when the tree itself moved.
    draw(root: Node, at: string, details: Details, usage: Usage) {
      nodes = walk(root);
      const before = JSON.stringify([...boxes]);
      boxes = layout(root);
      const gone = new Set(cards.keys());
      let d = "";
      for (const { n } of nodes) {
        gone.delete(n.id);
        let card = cards.get(n.id);
        if (!card) {
          const el = document.createElement("button");
          el.type = "button";
          el.addEventListener("click", () => choose(n.id));
          el.addEventListener("focus", () => {
            if (el.matches(":focus-visible") && !flight && !visible(boxes.get(n.id)!)) choose(n.id);
          });
          world.append(el);
          cards.set(n.id, (card = { el, html: "" }));
        }
        const { el } = card;
        const b = boxes.get(n.id)!;
        el.style.cssText = `left: ${b.x}px; top: ${b.y}px; width: ${b.w}px; height: ${b.h}px; --w: ${b.w}; --h: ${b.h}`;
        el.className = `node level-${n.level}`;
        el.dataset.ask = String(n.ask);
        if ("mood" in n) el.dataset.mood = n.mood;
        el.title = [n.name, n.sub, n.word].filter(Boolean).join(" · ");
        el.setAttribute("aria-label", el.title);
        if (n.id === at) el.setAttribute("aria-current", "true");
        else el.removeAttribute("aria-current");
        const html = cardOf(n, details, usage);
        if (html !== card.html) {
          const read = el.querySelector(".body")?.scrollTop ?? 0;
          el.innerHTML = card.html = html;
          el.querySelector(".body")!.scrollTop = read;
        }
        const [x, y] = [b.x + b.w / 2, b.y + b.h];
        for (const k of n.kids) {
          const to = boxes.get(k.id)!;
          const [kx, half] = [to.x + to.w / 2, (y + to.y) / 2];
          d += `M${x} ${y}C${x} ${half} ${kx} ${half} ${kx} ${to.y}`;
        }
      }
      for (const id of gone) {
        cards.get(id)!.el.remove();
        cards.delete(id);
      }
      lines.setAttribute("d", d);
      if (framed && before !== JSON.stringify([...boxes])) show(boxes.has(framed) ? framed : at);
    },
    show,
    // A page of the chosen card's text, for the keyboard.
    scroll(by: number) {
      const body = world.querySelector(".node[aria-current] .body");
      body?.scrollBy({ top: by * body.clientHeight * 0.8 });
    },
    focus: (id: string) => cards.get(id)?.el.focus({ preventScroll: true }),
    zoom(by: number) {
      framed = "";
      fly(zoomed(cam.z * by), 200);
    },
    actual() {
      framed = "";
      fly(zoomed(1), 300);
    },
    // The workstreams with a card open far enough to read.
    reading: () => [
      ...new Set(
        nodes.flatMap(({ n }) => {
          const b = boxes.get(n.id)!;
          return n.level > 1 && "w" in n && b.w * cam.z > 140 && visible(b) ? [n.w.name] : [];
        }),
      ),
    ],
  };
};
export type Canvas = ReturnType<typeof mount>;
