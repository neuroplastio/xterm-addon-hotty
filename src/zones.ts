// Input over cells (SPEC §9.13): rectangles of the screen where a swipe, a
// gesture or a modified wheel is the program's, reported as events of the
// terminal that name the zone. A zone draws nothing and takes no other
// input; outside a match everything stays as it was.

import { float, read, type Body } from "./msgpack.ts";
import { transform, turn, type Point } from "./fingers.ts";

/** A zone: cells `c` to `c + w - 1`, rows `r` to `r + h - 1` of the
 * screen, from 0 at its top left, and the input it asks for. */
export interface Zone {
  id: string;
  c: number;
  r: number;
  w: number;
  h: number;
  swipe: boolean;
  gesture: boolean;
  /** Modifier masks, each 1 to 15, whose wheel the zone takes. */
  wheel: number[];
}

/** The most zones one `a=zones` names (SPEC §9.13). */
export const MAX_ZONES = 256;

const isMap = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === null;

/**
 * The zones of an `a=zones` body (SPEC §9.13): `{"areas": [zone]}`, none for
 * no body. Throws on a body that does not decode or is no such list: no
 * `areas`, more than `MAX_ZONES`, an id that is no surface name (§3.5) or
 * is given twice, `c` or `r` under 0, `w` or `h` under 1, a `swipe` or
 * `gesture` that is no boolean, a `wheel` that is not distinct ints from 1
 * to 15, or a zone that asks for nothing. Fields it does not know are left
 * alone.
 */
export function readZones(bytes: Uint8Array): Zone[] {
  if (!bytes.length) return [];
  const v = read(bytes);
  if (!isMap(v)) throw new Error("a=zones's body is a map");
  const areas = v.areas;
  if (!Array.isArray(areas)) throw new Error("areas are an array");
  if (areas.length > MAX_ZONES) throw new Error(`at most ${MAX_ZONES} areas`);
  const ids = new Set<string>();
  return areas.map((a): Zone => {
    if (!isMap(a)) throw new Error("an area is a map");
    const id = a.id;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("an area's id is a surface name");
    if (ids.has(id)) throw new Error(`area ${id} is given twice`);
    ids.add(id);
    const int = (k: string, least: number): number => {
      const n = a[k];
      if (typeof n !== "number" || !Number.isSafeInteger(n)) throw new Error(`an area's ${k} is an int`);
      if (n < least) throw new Error(`an area's ${k} is at least ${least}`);
      return n;
    };
    const flag = (k: string): boolean => {
      const b = a[k];
      if (b === undefined) return false;
      if (typeof b !== "boolean") throw new Error(`an area's ${k} is a bool`);
      return b;
    };
    const masks = a.wheel ?? [];
    if (!Array.isArray(masks)) throw new Error("an area's wheel is an array");
    const wheel = masks.map((m) => {
      if (typeof m !== "number" || !Number.isInteger(m) || m < 1 || m > 15) throw new Error("a wheel mask is an int from 1 to 15");
      return m;
    });
    if (new Set(wheel).size !== wheel.length) throw new Error("an area's wheel masks are distinct");
    const zone = { id, c: int("c", 0), r: int("r", 0), w: int("w", 1), h: int("h", 1), swipe: flag("swipe"), gesture: flag("gesture"), wheel };
    if (!zone.swipe && !zone.gesture && !wheel.length) throw new Error(`area ${id} asks for no input`);
    return zone;
  });
}

/** What a zone is asked for: `["wheel", mask]` for a modified wheel. */
export type Want = "swipe" | "gesture" | ["wheel", number];

function asks(z: Zone, want: Want): boolean {
  return want === "swipe" ? z.swipe : want === "gesture" ? z.gesture : z.wheel.includes(want[1]);
}

/** The zone that takes `want` at a cell of the screen: of those that cover
 * it and ask for it, the last listed; null where none does. */
export function zoneAt(zones: readonly Zone[], col: number, row: number, want: Want): Zone | null {
  for (let i = zones.length - 1; i >= 0; i--) {
    const z = zones[i]!;
    if (col >= z.c && col - z.c < z.w && row >= z.r && row - z.r < z.h && asks(z, want)) return z;
  }
  return null;
}

/** Whether zone `id` still asks for `want` in `zones`: moved, it keeps what
 * it captured. */
export function stillAsks(zones: readonly Zone[], id: string, want: Want): boolean {
  const z = zones.find((z) => z.id === id);
  return !!z && asks(z, want);
}

/** Where zone input goes: the terminal's stream, and the screen's frame. */
export interface ZoneOut {
  emit(kind: string, id: string, detail: Body): void;
  /** The screen's cell at a point of the page, from 0, past its edges too. */
  cell(x: number, y: number): [number, number];
  /** The screen's top left in the page. */
  origin(): [number, number];
  frame(f: () => void): number;
  cancelFrame(n: number): void;
}

const round2 = (n: number) => float(Math.round(n * 100) / 100);
/** Per ms, a step of 0.001 is a pixel a second. */
const speed = (v: [number, number]) => v.map((n) => float(Math.round(n * 1000) / 1000 + 0));
const pair = (v: [number, number]) => [round2(v[0]), round2(v[1])];

/**
 * A swipe a zone took (SPEC §9.13): `swipestart` at [0, 0], `swipe` with
 * the signed cumulative translation at most once a frame, and exactly one
 * `swipeend`, cut or not. Each carries the start cell and the pointer, and
 * the end of an uncut one how fast the finger moved as it lifted.
 */
export class ZoneSwipe {
  private done = false;
  private sent: [number, number] = [0, 0];
  private now: [number, number] = [0, 0];
  private raf = 0;
  readonly id: string;
  private readonly at: [number, number];
  private readonly pointer: "touch" | "mouse";
  private readonly out: ZoneOut;

  constructor(id: string, at: [number, number], pointer: "touch" | "mouse", out: ZoneOut) {
    this.id = id;
    this.at = at;
    this.pointer = pointer;
    this.out = out;
    out.emit("swipestart", id, this.detail([0, 0]));
  }

  get over(): boolean {
    return this.done;
  }

  private detail(t: [number, number], cut = false): Body {
    return { c: this.at[0], r: this.at[1], pointer: this.pointer, translation: pair(t), cut: cut || undefined };
  }

  /** The finger is `dx`, `dy` CSS pixels from where it began. */
  update(dx: number, dy: number) {
    if (this.done) return;
    this.now = [dx, dy];
    if (this.raf) return;
    this.raf = this.out.frame(() => {
      this.raf = 0;
      this.flush();
    });
  }

  private flush() {
    if (this.done) return;
    const [a, b] = [Math.round(this.now[0] * 100), Math.round(this.now[1] * 100)];
    if (a === Math.round(this.sent[0] * 100) && b === Math.round(this.sent[1] * 100)) return;
    this.sent = this.now;
    this.out.emit("swipe", this.id, this.detail(this.now));
  }

  /** The lift, at `dx`, `dy` and `velocity` (pixels per ms): the last delta
   * goes in the end. */
  end(dx: number, dy: number, velocity?: [number, number]) {
    this.finish([dx, dy], false, velocity);
  }

  /** Something other than the lift ended it. */
  cut() {
    this.finish(this.now, true);
  }

  /** A terminal reset: nothing more is said. */
  discard() {
    this.stop();
  }

  private finish(t: [number, number], cut: boolean, velocity?: [number, number]) {
    if (this.done) return;
    this.stop();
    this.out.emit("swipeend", this.id, { ...this.detail(t, cut), velocity: velocity && speed(velocity) });
  }

  private stop() {
    this.done = true;
    if (this.raf) this.out.cancelFrame(this.raf);
    this.raf = 0;
  }
}

/**
 * A gesture a zone took (SPEC §9.13, as §9.8 with the screen for the
 * element): `gesturestart`, `gesture` at most once a frame, and one
 * `gestureend`, with `cut` where something other than the fingers ended it.
 * Points are in the page.
 */
export class ZoneGesture {
  private done = false;
  private started = false;
  private d0 = 1;
  private scale0 = 1;
  private angle0 = 0;
  private lastAngle = 0;
  private fingers = 0;
  private centre0: [number, number] = [0, 0];
  private travel0: [number, number] = [0, 0];
  private travel: [number, number] = [0, 0];
  private origin: [number, number] = [0, 0];
  private now: { scale: number; rotation: number; c: number; r: number; fingers: number } = { scale: 1, rotation: 0, c: 0, r: 0, fingers: 0 };
  private sent = "";
  private raf = 0;
  readonly id: string;
  private readonly out: ZoneOut;

  constructor(id: string, out: ZoneOut) {
    this.id = id;
    this.out = out;
  }

  get over(): boolean {
    return this.done;
  }

  /** The gesture begins, with fingers at `points` (where they were when the
   * last of them touched) and modifier bits `mods`. */
  start(points: Point[], mods: number | undefined) {
    if (this.done || this.started) return;
    this.started = true;
    const tf = transform(points);
    this.d0 = tf.spread || 1;
    this.lastAngle = tf.angle;
    this.fingers = points.length;
    this.centre0 = [tf.cx, tf.cy];
    const [ox, oy] = this.out.origin();
    this.origin = [tf.cx - ox, tf.cy - oy];
    const [c, r] = this.out.cell(tf.cx, tf.cy);
    this.now = { scale: 1, rotation: 0, c, r, fingers: points.length };
    this.sent = this.key();
    this.out.emit("gesturestart", this.id, { c, r, fingers: points.length, mods, pointer: "touch" });
  }

  move(points: Point[]) {
    if (this.done || !this.started) return;
    const tf = transform(points);
    if (points.length !== this.fingers) {
      // A finger joined or left: the count goes on from where it was.
      this.scale0 = this.now.scale;
      this.angle0 = this.now.rotation;
      this.d0 = tf.spread || 1;
      this.lastAngle = tf.angle;
      this.fingers = points.length;
      this.travel0 = this.travel;
      this.centre0 = [tf.cx, tf.cy];
    }
    this.travel = [this.travel0[0] + tf.cx - this.centre0[0], this.travel0[1] + tf.cy - this.centre0[1]];
    this.angle0 += turn(this.lastAngle, tf.angle);
    this.lastAngle = tf.angle;
    const [c, r] = this.out.cell(tf.cx, tf.cy);
    this.now = {
      scale: Math.round(this.scale0 * (tf.spread / this.d0) * 1000) / 1000,
      rotation: Math.round(this.angle0 * 10) / 10,
      c,
      r,
      fingers: points.length,
    };
    if (this.raf) return;
    this.raf = this.out.frame(() => {
      this.raf = 0;
      if (this.done || this.key() === this.sent) return;
      this.sent = this.key();
      this.out.emit("gesture", this.id, this.detail());
    });
  }

  private key(): string {
    const n = this.now;
    return `${n.scale} ${n.rotation} ${n.c} ${n.r} ${n.fingers}`;
  }

  private detail(): Body {
    const n = this.now;
    return { scale: float(n.scale), rotation: float(n.rotation), c: n.c, r: n.r, fingers: n.fingers };
  }

  /** Fewer than two fingers are left, or, `cut`, something else ended it. */
  end(cut = false) {
    if (this.done) return;
    this.stop();
    if (!this.started) return;
    this.out.emit("gestureend", this.id, { ...this.detail(), translation: pair(this.travel), origin: pair(this.origin), cut: cut || undefined });
  }

  /** A terminal reset: nothing more is said. */
  discard() {
    this.stop();
  }

  private stop() {
    this.done = true;
    if (this.raf) this.out.cancelFrame(this.raf);
    this.raf = 0;
  }
}
