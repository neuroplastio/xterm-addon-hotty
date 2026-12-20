// The hold (SPEC §9.11): what the host shows for a drag or a gesture, from
// its start until the program answers the round that carried its end, on a
// paced surface. Each is a part of what an element shows; parts add up.

import { at, done, rest, type Coast } from "./coast.ts";
import type { Ink } from "./ink.ts";
import type { Live } from "./live.ts";
import { onGrid, parseZoom, rootScale, type Settled } from "./release.ts";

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
  /** A pinch past a bound with `bounce`: the fingers' own scale, where
   * the shown one resists. */
  past: number | null;
  /** What shows an overshoot over the other parts, which stop at the
   * bound: it is no event's, and outlasts the answers. */
  over: boolean;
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
  /** The count of the `coastcancel` that told where it stopped, once sent. */
  stop: number | null;
  stopped?: [number, number];
}

/** The document's clock, and a frame of the page's. */
export interface Clock {
  now(): number;
  frame(f: () => void): void;
}

/** A Ctrl wheel holding an element with `bounce`. */
interface Bounce {
  /** The scale its wheel asks for, times what was shown as it began. */
  raw: number;
  part: Part;
}

export class Hold {
  private framed = false;
  private readonly bouncing = new Map<Element, Bounce>();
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

  /** A part goes on top of what the element shows, or under `before`. */
  start(el: Element, kind: "drag" | "gesture" | "wheel", grid = 0, ink: Ink | null = null, before: Part | null = null): Part {
    const part: Part = {
      el,
      translate: [0, 0],
      transform: kind === "gesture" ? { scale: 1, rotate: 0 } : null,
      origin: null,
      about: null,
      past: null,
      over: false,
      grid, prop: null, released: false, end: null, ink, coast: null, wheel: kind === "wheel", rounds: [],
    };
    const i = before ? this.parts.indexOf(before) : -1;
    if (i < 0) this.parts.push(part);
    else this.parts.splice(i, 0, part);
    return part;
  }

  move(part: Part, x: number, y: number) {
    part.translate = [x, y];
    this.show(part.el);
  }

  transform(part: Part, scale: number, rotate: number, x: number, y: number) {
    const bounds = zoomBounds(part.el);
    const others = this.others(part);
    const hard = this.bounded(part, scale);
    part.past = bounds?.bounce && hard !== scale ? scale : null;
    part.transform = { scale: part.past === null ? hard : resist(others * scale, bounds!) / others, rotate };
    part.translate = [x, y];
    this.show(part.el);
  }

  /** The wheel scrolled `part`'s element by (dx, dy): it moves as content
   * does. */
  scrolled(part: Part, dx: number, dy: number) {
    part.translate = [part.translate[0] - dx, part.translate[1] - dy];
    this.wheeled(part);
  }

  /** Ctrl and the wheel scaled it by `k` about `q`; a `precise` one, a
   * touchpad's, may go past a bound with `bounce`, shown beneath `under`. */
  zoomed(part: Part, k: number, q: [number, number], precise: boolean, under: Part | null = null) {
    const bounds = zoomBounds(part.el);
    if (precise && bounds?.bounce) this.overshoot(part.el, k, q, bounds, under);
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

  private overshoot(el: Element, k: number, q: [number, number], bounds: Bounds, under: Part | null) {
    let b = this.bouncing.get(el);
    if (!b) {
      b = { raw: compose(this.parts.filter((p) => p.el === el)).scale, part: this.startOver(el, under) };
      this.bouncing.set(el, b);
    }
    b.raw *= k;
    const hard = Math.min(Math.max(b.raw, bounds.min), bounds.max);
    b.part.about = q;
    b.part.transform = { scale: resist(b.raw, bounds) / hard, rotate: 0 };
  }

  private startOver(el: Element, under: Part | null = null): Part {
    const part = this.start(el, "wheel", 0, null, under);
    part.over = true;
    return part;
  }

  /** The product of the scales of the element's other parts, overshoots
   * aside. */
  private others(part: Part): number {
    return this.parts.reduce((n, p) => (p !== part && !p.over && p.el === part.el ? n * (p.transform?.scale ?? 1) : n), 1);
  }

  /** Eases an overshoot away, about its centre, and drops it. */
  private easeBack(part: Part) {
    const from = part.transform!.scale;
    const start = this.clock.now();
    const step = () => {
      if (!this.parts.includes(part)) return;
      const t = Math.min((this.clock.now() - start) / BOUNCE_MS, 1);
      part.transform = { scale: from ** ((1 - t) ** 3), rotate: 0 };
      this.show(part.el);
      if (t < 1) this.clock.frame(step);
      else this.drop(part);
    };
    this.clock.frame(step);
  }

  /** `scale`, `part`'s own, as far as its element's `data-zoom` lets the
   * whole go: the program's property times the scale the host shows stays
   * within it. */
  private bounded(part: Part, scale: number): number {
    const bounds = zoomBounds(part.el);
    if (!bounds) return scale;
    const others = this.others(part);
    return Math.min(Math.max(others * scale, bounds.min), bounds.max) / others;
  }

  private wheeled(part: Part) {
    if (this.wheeling) clearTimeout(this.wheeling);
    this.wheeling = setTimeout(() => {
      this.wheeling = null;
      this.changed();
    }, WHEEL_REST_MS);
    this.show(part.el);
  }

  /** Where a gesture's end settles the scale of `el`, about where its
   * fingers' centre ended, so what is under them stays. `notch` takes the
   * whole scale of the fingers, within the bounds, to what it writes. A
   * pinch past a bound with `bounce` eases back from where it showed.
   * Both go beneath `under`. Null without a notch. */
  zoom(el: Element, notch: ((scale: number) => number) | null, pointer?: [number, number], under: Part | null = null): Part | null {
    const bounce = this.bouncing.get(el);
    this.bouncing.delete(el);
    const on = this.parts.filter((p) => p.el === el && !p.over);
    const past = on.filter((p) => p.past !== null);
    const over = bounce !== undefined && (bounce.part.transform?.scale ?? 1) !== 1;
    if (bounce && !over) this.drop(bounce.part);
    if (!notch && !past.length && !over) return null;
    const bounds = zoomBounds(el);
    let fingers = bounce?.raw ?? on.reduce((n, p) => n * (p.past ?? p.transform?.scale ?? 1), 1);
    if (bounds) fingers = Math.min(Math.max(fingers, bounds.min), bounds.max);
    // A pivot is a point as shown already: no other part moves it.
    const last = on.findLast((p) => p.origin);
    const [ox, oy] = last?.origin ?? [0, 0];
    const [tx, ty] = last && !last.wheel ? last.translate : [0, 0];
    const about: [number, number] = pointer ?? [ox + tx, oy + ty];
    const shown = compose(on).scale * (bounce?.part.transform?.scale ?? 1);
    if (over) this.drop(bounce.part);
    for (const p of past) {
      p.transform = { ...p.transform!, scale: this.bounded(p, p.past!) };
      p.past = null;
    }
    let settled: Part | null = null;
    if (notch) {
      const { scale } = compose(on);
      settled = this.start(el, "gesture", 0, null, under);
      settled.about = about;
      settled.transform = { scale: this.bounded(settled, notch(fingers) / scale), rotate: 0 };
    }
    if (past.length || over) {
      const over = this.startOver(el, under);
      over.about = about;
      over.released = true;
      over.transform = { scale: shown / compose(this.parts.filter((p) => p.el === el && !p.over)).scale, rotate: 0 };
      this.easeBack(over);
    }
    this.show(el);
    return settled;
  }

  /** The wheel over `el` rested: what it shows waits for the answers. */
  rested(el: Element) {
    for (const part of this.parts) if (part.el === el && part.wheel) part.released = true;
    this.show(el);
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
    // Set before anything is shown: `data-hotty-moving` stays on across the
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
   * `coastcancel` is answered. */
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
    this.bouncing.clear();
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
      const root = rootScale(el);
      for (const [i, name] of [[0, "--hotty-translate-x"], [1, "--hotty-translate-y"]] as const) {
        const t = (moved[i] - o[i]) / root[i];
        props.set(name, number(grid ? onGrid(t, grid) : t));
      }
      if (on.some((p) => p.transform)) {
        props.set("--hotty-scale", number(scale));
        props.set("--hotty-rotate", number(rotate));
      }
      if (origin) {
        props.set("--hotty-origin-x", number(origin[0] / root[0]));
        props.set("--hotty-origin-y", number(origin[1] / root[1]));
      }
    }
    for (const p of on) if (p.prop) props.set(...p.prop);
    const attrs = new Map<string, string>();
    if (on.some((p) => (p.wheel && !p.released) || pointed(p))) attrs.set("data-hotty-moving", "");
    if (on.some((p) => p.released && !p.over)) attrs.set("aria-busy", "true");
    this.live.set(el, props, attrs);
    this.changed();
  }
}

/** What `data-zoom` lets the host's scale be, with `--p` as the element has
 * it now (1 when unset); null without one. */
function zoomBounds(el: Element): Bounds | null {
  const zoom = parseZoom(el.getAttribute("data-zoom"));
  if (!zoom) return null;
  const p = Number(el.ownerDocument.defaultView!.getComputedStyle(el).getPropertyValue(zoom.prop)) || 1;
  return { min: zoom.min / p, max: zoom.max / p, bounce: zoom.bounce };
}

interface Bounds {
  min: number;
  max: number;
  bounce: boolean;
}

/** A scale past a bound, shown with resistance. */
function resist(scale: number, { min, max }: Bounds): number {
  if (scale < min) return min * (scale / min) ** RESISTANCE;
  return scale > max ? max * (scale / max) ** RESISTANCE : scale;
}

const RESISTANCE = 0.3;
/** The ease back to a bound. */
const BOUNCE_MS = 250;

/** A drag, a gesture or a coast under way. */
function pointed(p: Part): boolean {
  return !p.wheel && (!p.released || p.coast?.state === "moving");
}

/** A wheel this long past its last event is over. */
const WHEEL_REST_MS = 150;

function number(n: number): string {
  return String(Math.round(n * 1e6) / 1e6 + 0);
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
