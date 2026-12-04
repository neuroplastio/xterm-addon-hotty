// The hold (SPEC §9.11): what the host shows for a drag or a gesture, from
// its start until the program answers the round that carried its end, on a
// paced surface. Each is a part of what an element shows; parts add up.

import { at, done, rest, type Coast } from "./coast.ts";
import type { Ink } from "./ink.ts";
import type { Live } from "./live.ts";
import { onGrid, type Settled } from "./release.ts";

export interface Part {
  el: Element;
  /** A drag's offset, or the travel of a gesture's centre. */
  translate: [number, number];
  /** A gesture's; null for a drag. */
  transform: { scale: number; rotate: number } | null;
  /** Where a gesture's centre began, from the element's border box. */
  origin: [number, number] | null;
  /** A settled zoom's own centre, which is not written as the origin. */
  about: [number, number] | null;
  /** `data-release=grid(n)`; 0 for none. */
  grid: number;
  /** The property `notches` wrote. */
  prop: [string, string] | null;
  released: boolean;
  /** The count of the event that ended it, once sent. */
  end: number | null;
  ink: Ink | null;
  coast: Coasting | null;
  /** The wheel's, held until its round is answered. */
  wheel: boolean;
  /** The drag's events not yet answered: each one's count, and the ink's
   * points when it was made. */
  rounds: { count: number; points: number }[];
}

interface Coasting extends Coast {
  /** The program answered the release, and has moved the element to the
   * rest point: the coast shows less that. */
  based: boolean;
  /** At the rest, or stopped short of it. */
  state: "moving" | "rested" | "cut";
  /** The count of the `coastend` that told where it stopped, once sent. */
  stop: number | null;
  stopped?: [number, number];
}

/** The document's clock, and a frame of the page's. */
export interface Clock {
  now(): number;
  frame(f: () => void): void;
}

export class Hold {
  private framed = false;
  private wheeling: ReturnType<typeof setTimeout> | null = null;
  private parts: Part[] = [];
  private readonly live: Live;

  private readonly changed: () => void;

  private readonly clock: Clock;

  /** `changed` is called when what the host shows has changed. */
  constructor(live: Live, changed: () => void, clock: Clock) {
    this.live = live;
    this.changed = changed;
    this.clock = clock;
  }

  /** After a change of the document: what held an element that went goes on
   * with the one of its id. */
  rebind(doc: Document) {
    for (const part of this.parts) {
      if (part.el.isConnected) continue;
      const el = doc.getElementById(part.el.getAttribute("id") ?? "");
      if (!el) continue;
      part.el = el;
      part.ink?.moveTo(el);
      this.show(el);
    }
  }

  /** A drag, a gesture, a coast or a wheel is under way. */
  moving(): boolean {
    return this.wheeling !== null || this.parts.some((p) => pointed(p));
  }

  start(el: Element, kind: "drag" | "gesture" | "wheel", grid = 0, ink: Ink | null = null): Part {
    const part: Part = {
      el,
      translate: [0, 0],
      transform: kind === "gesture" ? { scale: 1, rotate: 0 } : null,
      origin: null,
      about: null,
      grid, prop: null, released: false, end: null, ink, coast: null, wheel: kind === "wheel", rounds: [],
    };
    this.parts.push(part);
    return part;
  }

  move(part: Part, x: number, y: number) {
    part.translate = [x, y];
    this.show(part.el);
  }

  transform(part: Part, scale: number, rotate: number, x: number, y: number) {
    part.transform = { scale: this.bounded(part, scale), rotate };
    part.translate = [x, y];
    this.show(part.el);
  }

  /** The wheel scrolled `part`'s element by (dx, dy): it moves as content
   * does. */
  scrolled(part: Part, dx: number, dy: number) {
    part.translate = [part.translate[0] - dx, part.translate[1] - dy];
    this.wheeled(part);
  }

  /** Ctrl and the wheel scaled it by `k` about `q`. */
  zoomed(part: Part, k: number, q: [number, number]) {
    const scale = part.transform?.scale ?? 1;
    k = this.bounded(part, scale * k) / scale;
    const o = part.origin ?? [0, 0];
    // Where the part takes (0, 0), then scaled about q.
    const to = ([0, 1] as const).map((i) => q[i] + k * (o[i] + part.translate[i] - scale * o[i] - q[i]));
    part.transform = { scale: scale * k, rotate: 0 };
    part.origin = q;
    part.translate = [to[0]! + scale * k * q[0] - q[0], to[1]! + scale * k * q[1] - q[1]];
    this.wheeled(part);
  }

  /** `scale`, `part`'s own, as far as its element's `data-zoom` lets the
   * whole go: the program's property times the scale the host shows stays
   * within it. */
  private bounded(part: Part, scale: number): number {
    const bounds = zoomBounds(part.el);
    if (!bounds) return scale;
    const others = this.parts.reduce((n, p) => (p !== part && p.el === part.el ? n * (p.transform?.scale ?? 1) : n), 1);
    return Math.min(Math.max(others * scale, bounds[0]), bounds[1]) / others;
  }

  private wheeled(part: Part) {
    if (this.wheeling) clearTimeout(this.wheeling);
    this.wheeling = setTimeout(() => {
      this.wheeling = null;
      this.changed();
    }, WHEEL_REST_MS);
    this.show(part.el);
  }

  /** Where a gesture's end settles the scale of `el`: `settle` takes the
   * whole scale shown to what it writes, about where its fingers' centre
   * ended, so what is under them stays. */
  zoom(el: Element, settle: (scale: number) => number): Part | null {
    const on = this.parts.filter((p) => p.el === el);
    if (!on.length) return null;
    const { scale } = compose(on);
    // A pivot is a point as shown already: no other part moves it.
    const last = on.findLast((p) => p.origin);
    const [ox, oy] = last?.origin ?? [0, 0];
    const [tx, ty] = last && !last.wheel ? last.translate : [0, 0];
    const about: [number, number] = [ox + tx, oy + ty];
    const part = this.start(el, "gesture");
    part.about = about;
    part.transform = { scale: this.bounded(part, settle(scale) / scale), rotate: 0 };
    return part;
  }

  /** What an event of `part` made now tells the pacer to call with its
   * count, when it goes. */
  mark(part: Part): (count: number) => void {
    const points = part.ink?.length ?? 0;
    return (count) => part.rounds.push({ count, points });
  }

  /** As `mark`, for the event that ends `part`. */
  markEnd(part: Part): (count: number) => void {
    return (count) => (part.end = count);
  }

  /** `part` was let go, and stays until answered. A `settled` release
   * moves it there at once; with `coast`, it carries on as that has it. */
  release(part: Part, settled?: Settled, coast: Coast | null = null) {
    if (!this.parts.includes(part)) return;
    part.released = true;
    // Set before anything is shown: `data-hotty-drag` stays on across the
    // release.
    if (coast) part.coast = { ...coast, based: false, state: "moving", stop: null };
    if (settled) {
      part.translate = settled.translate;
      part.prop = settled.prop ?? null;
      // A settled place is on its policy's own steps already.
      part.grid = 0;
    }
    this.show(part.el);
    this.schedule();
  }

  /** Stops every coast where it is: each stays until its `mark`ed
   * `coastend` is answered. */
  cut(): { el: Element; translation: [number, number]; mark: (count: number) => void }[] {
    return this.parts.flatMap((part) => {
      const c = part.coast;
      if (c?.state !== "moving") return [];
      c.state = "cut";
      const translation = at(c, this.clock.now());
      c.stopped = translation;
      this.carry(part, translation);
      return [{ el: part.el, translation, mark: (count: number) => (c.stop = count) }];
    });
  }

  private carry(part: Part, to: [number, number]) {
    const c = part.coast!;
    const base = c.based ? rest(c) : [0, 0];
    part.translate = [to[0] - base[0]!, to[1] - base[1]!];
    this.show(part.el);
  }

  private schedule() {
    if (this.framed || !this.parts.some((p) => p.coast?.state === "moving")) return;
    this.framed = true;
    this.clock.frame(() => {
      this.framed = false;
      const now = this.clock.now();
      for (const part of [...this.parts]) {
        const c = part.coast;
        if (c?.state !== "moving") continue;
        if (!done(c, now)) this.carry(part, at(c, now));
        else {
          c.state = "rested";
          if (c.based) this.drop(part);
          else this.carry(part, rest(c));
        }
      }
      this.schedule();
    });
  }

  /** The program answered the surface's events up to `ack`. */
  answered(ack: number) {
    for (const part of [...this.parts]) {
      const c = part.coast;
      const ended = part.end !== null && part.end <= ack;
      if (c) {
        if (ended && !c.based) {
          c.based = true;
          if (c.state !== "rested") this.carry(part, c.stopped ?? at(c, this.clock.now()));
        }
        if ((c.state === "rested" && c.based) || (c.state === "cut" && c.stop !== null && c.stop <= ack)) this.drop(part);
        continue;
      }
      if (ended) {
        this.drop(part);
        continue;
      }
      let points = 0;
      while (part.rounds.length && part.rounds[0]!.count <= ack) points = part.rounds.shift()!.points;
      if (points) part.ink?.trim(points);
    }
  }

  drop(part: Part) {
    const i = this.parts.indexOf(part);
    if (i < 0) return;
    this.parts.splice(i, 1);
    part.ink?.remove();
    this.show(part.el);
  }

  clear() {
    for (const part of this.parts) part.ink?.remove();
    this.parts = [];
    this.live.clear();
    this.changed();
  }

  /** The document moved under the ink. */
  redraw() {
    for (const part of this.parts) part.ink?.draw();
  }

  inked(el: Element): boolean {
    return this.parts.some((p) => p.el === el && p.ink !== null && p.ink.length > 0);
  }

  /** Each part moves what the ones before it show; the pivot is the latest
   * gesture's, and the translation is where that puts it. */
  private show(el: Element) {
    const on = this.parts.filter((p) => p.el === el);
    const props = new Map<string, string>();
    if (on.length) {
      const { scale, rotate, at } = compose(on);
      const origin = on.findLast((p) => p.origin)?.origin;
      const o = origin ?? [0, 0];
      const moved = at(o);
      const grid = on[on.length - 1]!.grid;
      for (const [i, name] of [[0, "--hotty-translate-x"], [1, "--hotty-translate-y"]] as const) {
        const t = moved[i] - o[i];
        props.set(name, number(grid ? onGrid(t, grid) : t));
      }
      if (on.some((p) => p.transform)) {
        props.set("--hotty-scale", number(scale));
        props.set("--hotty-rotate", number(rotate));
      }
      if (origin) {
        props.set("--hotty-origin-x", number(origin[0]));
        props.set("--hotty-origin-y", number(origin[1]));
      }
    }
    for (const p of on) if (p.prop) props.set(...p.prop);
    const attrs = new Map<string, string>();
    if (on.some((p) => p.wheel || pointed(p))) attrs.set("data-hotty-drag", "");
    if (on.some((p) => p.released)) attrs.set("aria-busy", "true");
    this.live.set(el, props, attrs);
    this.changed();
  }
}

/** What `data-zoom="--p minimum-scale=m maximum-scale=n"` lets the host's
 * scale be, with `--p` as the element has it now (1 when unset); null
 * without one. */
function zoomBounds(el: Element): [number, number] | null {
  const [prop, ...limits] = el.getAttribute("data-zoom")?.trim().split(/\s+/) ?? [];
  if (!prop?.startsWith("--")) return null;
  let [min, max] = [0, Infinity];
  for (const limit of limits) {
    const m = /^(minimum|maximum)-scale=(.+)$/.exec(limit);
    const n = Number(m?.[2]);
    if (!m || !(n > 0)) return null;
    if (m[1] === "minimum") min = n;
    else max = n;
  }
  if (!(max >= min)) return null;
  const p = Number(el.ownerDocument.defaultView!.getComputedStyle(el).getPropertyValue(prop)) || 1;
  return [min / p, max / p];
}

/** A drag, a gesture or a coast under way. */
function pointed(p: Part): boolean {
  return !p.wheel && (!p.released || p.coast?.state === "moving");
}

/** A wheel this long past its last event is over. */
const WHEEL_REST_MS = 150;

function number(n: number): string {
  return String(Math.round(n * 1000) / 1000 + 0);
}

type Point = [number, number];

/** The parts as one transform: its scale, its turn in degrees, and where it
 * takes a point. Each part scales and turns about its origin, then
 * translates, as CSS's `translate`, `rotate` and `scale` do. */
function compose(parts: Part[]) {
  let scale = 1;
  let rotate = 0;
  const steps = parts.map((part) => {
    const { scale: k, rotate: turn } = part.transform ?? { scale: 1, rotate: 0 };
    scale *= k;
    rotate += turn;
    const rad = (turn * Math.PI) / 180;
    const [cos, sin] = [Math.cos(rad) * k, Math.sin(rad) * k];
    const [ox, oy] = part.about ?? part.origin ?? [0, 0];
    const [tx, ty] = part.translate;
    return ([x, y]: Point): Point => [ox + cos * (x - ox) - sin * (y - oy) + tx, oy + sin * (x - ox) + cos * (y - oy) + ty];
  });
  return { scale, rotate, at: (p: Point) => steps.reduce((q, step) => step(q), p) };
}
