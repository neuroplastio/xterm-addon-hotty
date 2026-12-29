// Touch, for a terminal with surfaces in it (SPEC §9): a drag scrolls, as a
// wheel does, and keeps going after the finger lifts; a tap and a long press
// stay where they land. A Touch listens on one document or element and turns
// its drags into wheel events at the finger, for the terminal. On the cells it
// also turns a tap into a click. On a surface, a drag its host claims as one
// (SPEC §9.1: an element whose touch-action allows no pan its way) is the
// host's to the lift instead, and on the cells one in an area the program
// named (§9.6), which the host gives the program as its mouse.

import { read } from "./msgpack.ts";
import type { Point } from "./fingers.ts";
import { Motion } from "./motion.ts";

/** How far a touch moves, in CSS pixels, before it is a drag, not a tap. */
export const DRAG_SLOP = 8;
/** A touch held still this long before it moves is a long press, which
 * becomes a drag only where an element asks (`data-drag="hold"`, SPEC
 * §9.1); as long as a tap may last. */
export const LONG_PRESS_MS = 500;
/** A fling's speed is multiplied by this every millisecond. */
const FLING_DECAY = 0.996;
/** A finger that rested this long before lifting does not fling. */
const REST_MS = 80;

/** Whether the user asked for less motion (SPEC §8): a fling then ends with
 * the finger, and nothing coasts or bounces (§5.3). */
export function reducedMotion(win: Window): boolean {
  return !!win.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** The pans a `touch-action` value allows, horizontal and vertical (SPEC
 * §9.1): `auto` and `manipulation` both, a `pan-` keyword its axis, and
 * any other value (`none`, `pinch-zoom`) neither. */
export function touchPans(value: string): [boolean, boolean] {
  const v = value.trim();
  if (!v || v === "auto" || v === "manipulation") return [true, true];
  const words = v.split(/\s+/);
  return [words.some((w) => /^pan-(x|left|right)$/.test(w)), words.some((w) => /^pan-(y|up|down)$/.test(w))];
}

/** Whether a touch whose first move past the slop is dx, dy goes the way
 * its touch-action allows no pan, so that it drags (SPEC §9.1): its way is
 * the larger delta, and a tie counts as a pan. */
export function panBlocked(pans: { x: boolean; y: boolean }, dx: number, dy: number): boolean {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  return ax > ay ? !pans.x : ay > ax ? !pans.y : false;
}

/** Cells of the screen where a finger drags as the mouse (SPEC §9.6):
 * columns `c` to `c + w - 1` and rows `r` to `r + h - 1`, from 0 at the
 * screen's top left, and the ways it drags. */
export interface TouchArea {
  c: number;
  r: number;
  w: number;
  h: number;
  x: boolean;
  y: boolean;
}

/** The most areas one `a=touch` names (SPEC §9.6). */
export const MAX_TOUCH_AREAS = 256;

/**
 * The areas of an `a=touch` body (SPEC §9.6): `{"areas": [{"c", "r", "w",
 * "h", "drag"}]}`, none for no body. Throws on a body that does not decode,
 * or is no such map: no `areas`, an area without a field or with one of
 * another type, `c` or `r` under 0, `w` or `h` under 1, a `drag` that is
 * not `x`, `y` or `xy`, or more than `MAX_TOUCH_AREAS`. Fields it does not
 * know are left alone.
 */
export function readTouchAreas(bytes: Uint8Array): TouchArea[] {
  if (!bytes.length) return [];
  const v = read(bytes);
  if (!isMap(v)) throw new Error("a=touch's body is a map");
  const areas = v.areas;
  if (!Array.isArray(areas)) throw new Error("areas are an array");
  if (areas.length > MAX_TOUCH_AREAS) throw new Error(`at most ${MAX_TOUCH_AREAS} areas`);
  return areas.map((a): TouchArea => {
    if (!isMap(a)) throw new Error("an area is a map");
    const int = (k: string, least: number): number => {
      const n = a[k];
      if (typeof n !== "number" || !Number.isInteger(n)) throw new Error(`an area's ${k} is an int`);
      if (n < least) throw new Error(`an area's ${k} is at least ${least}`);
      return n;
    };
    const drag = a.drag;
    if (drag !== "x" && drag !== "y" && drag !== "xy") throw new Error("an area's drag is x, y or xy");
    return { c: int("c", 0), r: int("r", 0), w: int("w", 1), h: int("h", 1), x: drag !== "y", y: drag !== "x" };
  });
}

/** The area that decides at a cell of the screen (SPEC §9.6): of those that
 * cover it, the last listed; null where none does. */
export function areaAt(areas: readonly TouchArea[], col: number, row: number): TouchArea | null {
  for (let i = areas.length - 1; i >= 0; i--) {
    const a = areas[i]!;
    if (col >= a.c && col - a.c < a.w && row >= a.r && row - a.r < a.h) return a;
  }
  return null;
}

/** Whether a touch whose first move past the slop is dx, dy goes a way the
 * area drags (SPEC §9.6): as on a surface (§9.1), its way is the larger
 * delta, and a tie counts as a pan. */
export function areaDrags(area: TouchArea, dx: number, dy: number): boolean {
  return panBlocked({ x: !area.x, y: !area.y }, dx, dy);
}

const isMap = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === null;

/** A drag claimed as a swipe, measured from its press: by the embedding
 * page, or by a zone (`zone`, SPEC §9.13). At the lift, `velocity` is how
 * fast the finger moved, in pixels per ms by its touches' own times. */
export type Swipe = ((phase: "update" | "end" | "cancel", dx: number, dy: number, velocity?: [number, number]) => void) & { zone?: boolean };

/** Two fingers a zone takes as a gesture (SPEC §9.13), in the page. */
export interface CellGesture {
  /** It begins, the fingers where they were when the last touched. */
  start(points: Point[], mods: number | undefined): void;
  move(points: Point[]): void;
  /** Fewer than two fingers are left, or, `cut`, something else ended it. */
  end(cut?: boolean): void;
  /** Whether a finger that touches at a point of the page joins it. */
  joins(x: number, y: number): boolean;
}

/** How far the page's visual viewport lies from its layout viewport, in
 * CSS pixels: nothing where the browser has none. A point of the page less
 * this is its place on the glass.
 *
 * A finger's client coordinates are the layout viewport's. They change
 * under a finger that stands still when the visual viewport moves in the
 * page: a phone's keyboard that goes, a zoomed page that pans. So how far
 * a finger went (the slop, a pan's step, its speed, a swipe) is measured
 * on the glass, and where it is (a hit test, the point a scroll goes to)
 * in the page. Not by `screenX` and `screenY`, whose unit differs from a
 * CSS pixel by browser and zoom. */
export function glassOffset(win: Window): [number, number] {
  const v = win.visualViewport;
  return v ? [v.offsetLeft, v.offsetTop] : [0, 0];
}

/** The modifier keys of an event as bits (SPEC §9): none is absent. */
export function modBits(e: { shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }): number | undefined {
  const m = (e.shiftKey ? 1 : 0) | (e.altKey ? 2 : 0) | (e.ctrlKey ? 4 : 0) | (e.metaKey ? 8 : 0);
  return m || undefined;
}

export interface TouchHost {
  /** Scroll by dx, dy pixels, at a point in the page (a wheel event for the
   *  terminal). */
  scroll(dx: number, dy: number, pageX: number, pageY: number): void;
  /** A finger has rested where it touched, at a point in the page, for
   *  LONG_PRESS_MS: whether the host takes the touch as a long press. One
   *  it takes is the host's to its lift: it scrolls and swipes nothing, no
   *  second finger makes a gesture of it, and its lift is no tap. */
  longPress?(pageX: number, pageY: number, begin: TouchBegin): boolean;
  /** A tap at a point in the page, for a Touch that owns taps too, with
   *  the lift that made it. */
  tap?(pageX: number, pageY: number, e: TouchEvent): void;
  /** The listened-to document's point in the page (an iframe's offset). */
  toPage(x: number, y: number): [number, number];
  /** Whether a drag that has just begun, scrolling by dx, dy pixels so far,
   *  is this Touch's. One it declines is the browser's to its end. Absent:
   *  every drag is. `"drag"`: it is, as the host's own drag (SPEC §9.1):
   *  its moves and its lift go to `dragMove` and `dragEnd`, never to
   *  `scroll`, and a second finger to `dragCancel`.
   *  A function takes the drag as a swipe instead. */
  claim?(dx: number, dy: number, e: TouchEvent, begin: TouchBegin): boolean | "drag" | Swipe;
  /** The finger of a claimed drag moved, to (x, y) of the listened-to
   *  document. */
  dragMove?(x: number, y: number, e: TouchEvent): void;
  /** The finger of a claimed drag lifted at (x, y). */
  dragEnd?(x: number, y: number, e: TouchEvent): void;
  /** A claimed drag lost its finger before the lift: a second finger, or
   *  the browser cancelled the touch. */
  dragCancel?(): void;
  /** Whether a second finger, touching at `b` while the first, which
   *  touched at `a`, is still down and drags nothing but a zone's swipe,
   *  makes a zone's gesture (SPEC §9.13). Points are in the page. */
  gestureFor?(a: [number, number], b: [number, number], e: TouchEvent): CellGesture | null;
}

/** Where and how a touch began, in the listened-to document. */
export interface TouchBegin {
  target: EventTarget | null;
  x: number;
  y: number;
  /** The time of its touchstart, as event time stamps count it. */
  time: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export class Touch {
  private touch: {
    id: number;
    /** Where it touched and where it is, on the glass (`glassOffset`). */
    x0: number;
    y0: number;
    x: number;
    y: number;
    t: number;
    t0: number;
    vx: number;
    vy: number;
    dragging: boolean;
    /** The host's own drag (`claim` said "drag"). */
    held: boolean;
    /** It stopped a fling: lifted where it touched, it is no tap. */
    caught: boolean;
    /** The host took it as a long press (`longPress`). */
    taken: boolean;
    swipe?: Swipe;
    begin: TouchBegin;
    /** Every move of the finger, those within the slop too. */
    motion: Motion;
  } | null = null;
  /** Fingers a zone may take as a gesture: pending until one of them goes
   * past the slop from where it was when the second touched. Points are in
   * the page. */
  private gest: { g: CellGesture; ids: number[]; at: Map<number, Point>; g0: Map<number, Point>; pending: boolean; source: EventTarget | null } | null = null;
  /** A gesture ended, or was cut, with fingers left: they do nothing until
   * every finger lifts. */
  private spent = false;
  private fling = 0;
  private readonly off: (() => void)[] = [];
  private readonly win: Window;
  private readonly host: TouchHost;
  private readonly exclusive: boolean;
  private readonly engage?: (e: TouchEvent) => boolean;

  /**
   * `exclusive`: every touch here is this Touch's (the cells: xterm.js's own
   * touch handling, which listens on the document, never sees it). Otherwise
   * (a surface) a touch is left alone until it moves. `engage`, if given,
   * says on a touch's start whether it is this Touch's at all: one it
   * declines is the browser's, from start to end.
   */
  constructor(
    target: EventTarget,
    win: Window,
    host: TouchHost,
    exclusive = false,
    engage?: (e: TouchEvent) => boolean,
  ) {
    this.win = win;
    this.host = host;
    this.exclusive = exclusive;
    this.engage = engage;
    const on = (type: string, f: (e: TouchEvent) => void, passive: boolean) => {
      const l = (e: Event) => f(e as TouchEvent);
      target.addEventListener(type, l, { capture: true, passive });
      this.off.push(() => target.removeEventListener(type, l, { capture: true }));
    };
    on("touchstart", (e) => this.start(e), true);
    on("touchmove", (e) => this.move(e), false);
    // Not passive: a drag the host holds cancels its lift, so the browser
    // makes no tap's mouse events of it.
    on("touchend", (e) => this.end(e), false);
    on("touchcancel", (e) => {
      this.keep(e);
      this.drop();
      this.spent = false;
    }, true);
  }

  /** A frame that passed a touch to the cells can disappear before lift.
   * `pageOnly`: only the embedding page's swipe, not a zone's. */
  cancelSwipe(source?: EventTarget, pageOnly = false) {
    const s = this.touch;
    const g = this.gest;
    if (!pageOnly && g && (!source || g.source === source)) {
      this.dropGesture(true);
      return;
    }
    if (s?.swipe && !(pageOnly && s.swipe.zone) && (!source || s.begin.target === source)) this.drop();
  }

  dispose() {
    this.cancelSwipe();
    this.stopFling();
    for (const f of this.off) f();
  }

  /** The touch under way is the host's from now to its lift (a long press
   * it took, SPEC §9.1): it scrolls nothing, and its lift is cancelled, so
   * the browser makes no click of it. */
  take() {
    if (this.touch) this.touch.held = true;
  }

  private keep(e: TouchEvent) {
    if (this.exclusive) e.stopPropagation();
  }

  /** The touch under way ends without its lift: a drag the host holds
   * hears it. */
  private drop() {
    this.dropGesture(true);
    const s = this.touch;
    this.touch = null;
    if (s?.swipe) s.swipe("cancel", s.x - s.x0, s.y - s.y0);
    if (s?.held) this.host.dragCancel?.();
  }

  /** The zone's gesture ends, `cut` or by its fingers; the fingers left
   * are spent. */
  private dropGesture(cut: boolean) {
    const g = this.gest;
    if (!g) return;
    this.gest = null;
    this.spent = true;
    if (!g.pending) g.g.end(cut);
  }

  private gesturePoints(): Point[] {
    const g = this.gest;
    return g ? g.ids.map((id) => g.at.get(id)!) : [];
  }

  private at(t: { clientX: number; clientY: number }): Point {
    const [x, y] = this.host.toPage(t.clientX, t.clientY);
    return { x, y };
  }

  /** A touch's place on the glass (`glassOffset`). */
  private glass(t: { clientX: number; clientY: number }): [number, number] {
    const [x, y] = this.host.toPage(t.clientX, t.clientY);
    const [ox, oy] = glassOffset(this.win);
    return [x - ox, y - oy];
  }

  /** The point of the page that is at a place on the glass now. */
  private page(x: number, y: number): [number, number] {
    const [ox, oy] = glassOffset(this.win);
    return [x + ox, y + oy];
  }

  /** Whether a finger this Touch follows is down. */
  get touching(): boolean {
    return this.touch !== null;
  }

  /** The last touch was taken as a long press (`longPress`): until the
   *  next one begins or the host says another pointer has come (`forget`),
   *  so past its lift, where some browsers only then ask for their menu. */
  get longPressed(): boolean {
    return this.pressed;
  }

  /** Another kind of pointer has pressed: what the last touch was is over. */
  forget() {
    this.pressed = false;
  }

  private pressed = false;

  private start(e: TouchEvent) {
    this.keep(e);
    this.pressed = false;
    const caught = this.fling !== 0;
    this.stopFling();
    if (this.spent) return;
    const g = this.gest;
    if (g) {
      // A finger that touches in the zone joins a gesture under way; any
      // other does nothing until it lifts.
      for (const t of Array.from(e.changedTouches)) {
        if (g.at.has(t.identifier)) continue;
        const p = this.at(t);
        if (g.pending || !g.g.joins(p.x, p.y)) continue;
        g.ids.push(t.identifier);
        g.at.set(t.identifier, p);
        g.g.move(this.gesturePoints());
      }
      return;
    }
    const s = this.touch;
    if (s && e.touches.length === 2 && this.host.gestureFor && !s.held && !s.taken && (!s.dragging || s.swipe?.zone)) {
      const second = Array.from(e.changedTouches).find((t) => t.identifier !== s.id);
      const first = Array.from(e.touches).find((t) => t.identifier === s.id);
      if (second && first) {
        const b = this.at(second);
        const g = this.host.gestureFor(this.page(s.x0, s.y0), [b.x, b.y], e);
        if (g) {
          // The first goes on as it was until the gesture starts.
          const at = new Map([[s.id, this.at(first)], [second.identifier, b]]);
          this.gest = { g, ids: [s.id, second.identifier], at, g0: new Map(at), pending: true, source: s.begin.target };
          return;
        }
      }
    }
    this.cancelSwipe();
    const t = e.touches.length === 1 ? e.touches[0] : undefined;
    if (!t || (this.engage && !this.engage(e))) {
      // A second finger: a pinch, the browser's, and the end of a drag.
      this.drop();
      return;
    }
    const [x, y] = this.glass(t);
    const begin: TouchBegin = {
      target: t.target ?? e.target,
      x: t.clientX,
      y: t.clientY,
      time: e.timeStamp,
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
    };
    this.touch = { id: t.identifier, x0: x, y0: y, x, y, t: e.timeStamp, t0: e.timeStamp, vx: 0, vy: 0, dragging: false, held: false, caught, taken: false, begin, motion: new Motion(x, y, e.timeStamp) };
    const s1 = this.touch;
    if (!this.host.longPress) return;
    // Still this touch, still within the slop, and no second finger beside
    // it: it has rested.
    this.win.setTimeout(() => {
      if (this.touch !== s1 || s1.dragging || s1.held || s1.caught || this.gest) return;
      if (this.host.longPress!(...this.page(s1.x0, s1.y0), s1.begin)) s1.taken = this.pressed = true;
    }, LONG_PRESS_MS);
  }

  /** A move of a zone's gesture's fingers, pending or under way. */
  private moveGesture(e: TouchEvent) {
    const g = this.gest!;
    if (e.cancelable) e.preventDefault();
    let moved = false;
    // Where the first finger is on the glass, as its swipe counts.
    let own: [number, number] | undefined;
    for (const t of Array.from(e.changedTouches)) {
      if (!g.at.has(t.identifier)) continue;
      g.at.set(t.identifier, this.at(t));
      if (g.pending && t.identifier === this.touch?.id) {
        own = this.glass(t);
        this.touch.motion.add(own[0], own[1], e.timeStamp);
      }
      moved = true;
    }
    if (g.pending) {
      const s = this.touch;
      const crossed = g.ids.some((id) => {
        const [a, b] = [g.at.get(id)!, g.g0.get(id)!];
        return Math.hypot(a.x - b.x, a.y - b.y) >= DRAG_SLOP;
      });
      if (!crossed) {
        // A swipe under way follows its finger until the gesture starts.
        if (s?.swipe && s.dragging && own) {
          [s.x, s.y] = own;
          s.swipe("update", s.x - s.x0, s.y - s.y0);
        }
        return;
      }
      // It takes over: a swipe is cut first.
      if (s?.swipe) s.swipe("cancel", s.x - s.x0, s.y - s.y0);
      this.touch = null;
      g.pending = false;
      g.g.start(g.ids.map((id) => g.g0.get(id)!), modBits(e));
    }
    if (moved) g.g.move(this.gesturePoints());
  }

  private move(e: TouchEvent) {
    this.keep(e);
    if (this.spent) {
      if (e.cancelable) e.preventDefault();
      return;
    }
    if (this.gest) return this.moveGesture(e);
    const s = this.touch;
    if (!s) return;
    if (e.touches.length !== 1) {
      this.drop(); // two fingers: the browser's (a pinch)
      return;
    }
    const t = [...e.changedTouches].find((c) => c.identifier === s.id);
    if (!t) return;
    if (s.taken) {
      e.preventDefault();
      return;
    }
    if (s.held) {
      e.preventDefault();
      this.host.dragMove?.(t.clientX, t.clientY, e);
      return;
    }
    // In the page, not in the listened-to document: a surface moves as the
    // terminal scrolls, and the finger, in its own coordinates, with it.
    // Measured there, each step of the scroll would read as the finger
    // moving back, and scroll again. And of the page, on the glass: the
    // page's own coordinates move under a finger that stands still when
    // the visual viewport does (`glassOffset`).
    const [x, y] = this.glass(t);
    s.motion.add(x, y, e.timeStamp);
    if (!s.dragging && Math.hypot(x - s.x0, y - s.y0) < DRAG_SLOP) return;
    if (!s.dragging && this.host.claim) {
      const claimed = this.host.claim(s.x0 - x, s.y0 - y, e, s.begin);
      if (!claimed) {
        this.touch = null;
        return;
      }
      if (typeof claimed === "function") s.swipe = claimed;
      if (claimed === "drag") {
        s.held = true;
        e.preventDefault();
        return;
      }
    }
    s.dragging = true;
    e.preventDefault();
    if (s.swipe) {
      s.x = x;
      s.y = y;
      s.swipe("update", x - s.x0, y - s.y0);
      return;
    }
    const dx = x - s.x;
    const dy = y - s.y;
    const dt = Math.max(1, e.timeStamp - s.t);
    s.vx = 0.7 * (dx / dt) + 0.3 * s.vx;
    s.vy = 0.7 * (dy / dt) + 0.3 * s.vy;
    s.x = x;
    s.y = y;
    s.t = e.timeStamp;
    this.host.scroll(-dx, -dy, ...this.page(x, y));
  }

  private end(e: TouchEvent) {
    this.keep(e);
    if (this.spent) {
      if (e.cancelable) e.preventDefault();
      if (!e.touches.length) this.spent = false;
      return;
    }
    const g = this.gest;
    if (g) {
      for (const t of Array.from(e.changedTouches)) {
        if (!g.at.has(t.identifier)) continue;
        if (g.pending) {
          // A quick second finger is a tap, and the first goes on as it
          // was; a first that lifts leaves the second nothing to do.
          this.gest = null;
          if (t.identifier !== this.touch?.id) {
            if (e.cancelable) e.preventDefault();
            return;
          }
          if (e.touches.length) this.spent = true;
          break;
        }
        if (e.cancelable) e.preventDefault();
        g.ids = g.ids.filter((id) => id !== t.identifier);
        g.at.delete(t.identifier);
        if (g.ids.length < 2) {
          this.gest = null;
          g.g.end();
          if (e.touches.length) this.spent = true;
          return;
        }
        g.g.move(this.gesturePoints());
      }
      if (this.gest) return;
    }
    const s = this.touch;
    const t = s && [...e.changedTouches].find((c) => c.identifier === s.id);
    if (!s || !t) return;
    this.touch = null;
    if (s.taken) {
      // Its lift is no click: the browser makes no mouse events of it.
      e.preventDefault();
      return;
    }
    if (s.swipe) {
      e.preventDefault();
      const [x, y] = this.glass(t);
      s.motion.add(x, y, e.timeStamp);
      s.swipe("end", x - s.x0, y - s.y0, s.motion.velocity(e.timeStamp));
      return;
    }
    if (s.held) {
      e.preventDefault();
      this.host.dragEnd?.(t.clientX, t.clientY, e);
      return;
    }
    if (s.dragging) {
      if (e.timeStamp - s.t < REST_MS && !reducedMotion(this.win)) this.startFling(-s.vx, -s.vy, ...this.page(s.x, s.y));
      return;
    }
    if (this.host.tap && e.timeStamp - s.t0 < LONG_PRESS_MS) {
      // The tap is the click: not the browser's own mouse events as well.
      // One that stopped a fling did that and nothing else.
      e.preventDefault();
      if (!s.caught) this.host.tap(...this.page(s.x, s.y), e);
    }
  }

  private startFling(vx: number, vy: number, x: number, y: number) {
    let last = this.win.performance.now();
    const step = (now: number) => {
      const dt = now - last;
      last = now;
      const decay = Math.pow(FLING_DECAY, dt);
      vx *= decay;
      vy *= decay;
      if (Math.abs(vx) < 0.02 && Math.abs(vy) < 0.02) {
        this.fling = 0;
        return;
      }
      this.host.scroll(vx * dt, vy * dt, x, y);
      this.fling = this.win.requestAnimationFrame(step);
    };
    this.fling = this.win.requestAnimationFrame(step);
  }

  /** A key or a program's scroll op takes over from this momentum. */
  stopFling() {
    if (this.fling) this.win.cancelAnimationFrame(this.fling);
    this.fling = 0;
  }
}
