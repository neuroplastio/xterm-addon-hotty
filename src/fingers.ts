// Fingers, for a surface's document (SPEC §9.1, §9.8):
// each finger is decided on its own, as a first finger is, while every
// other finger down drags or is still undecided. A pan scrolls, as a wheel
// does, and keeps going after the finger lifts; a tap and a long press stay
// where they land. Two fingers that touch inside an element with `gesture`
// in its `data-on` are a gesture once either moves past the tap slop since
// the second touched. Once a finger pans beside another that is not part
// of a gesture, the touch is the host's: the surface hears nothing more
// until every finger lifts. So it is after a gesture.
//
// The cells keep `Touch` (touch.ts), one finger at a time.

import { DRAG_SLOP, glassOffset, reducedMotion, type TouchBegin } from "./touch.ts";

/** WebKit can report the same pen as both a pointer and a stylus touch.
 * Leave it to the pen pointer, which carries pressure. Keep real fingers
 * even in a mixed list, and touches from browsers without touchType. */
export function fingerContacts(list: TouchList): TouchList | Touch[] {
  for (let i = 0; i < list.length; i++) {
    const t = list[i]; // fromPointers supplies only a count for touches
    if (t && !isFinger(t)) return list.length === 1 ? [] : Array.from(list).filter(isFinger);
  }
  return list;
}

function isFinger(t: Touch & { touchType?: string }): boolean {
  return t.touchType !== "stylus";
}

/** A fling's speed is multiplied by this every millisecond. */
const FLING_DECAY = 0.996;
/** A finger that rested this long before lifting does not fling. */
const REST_MS = 80;

/** A point of the listened-to document. */
export interface Point {
  x: number;
  y: number;
}

export interface FingersHost {
  /** Scroll by dx, dy pixels, at a point in the page. */
  scroll(dx: number, dy: number, pageX: number, pageY: number): void;
  /** The listened-to document's point in the page (an iframe's offset). */
  toPage(x: number, y: number): [number, number];
  /** Whether the only finger down, which has just gone past the slop,
   *  scrolling by dx, dy pixels so far, is this host's. `false`: the
   *  browser's to its end. `"drag"`: a drag of `finger` (`dragStart` was
   *  done). `true`: a pan, given to `scroll`. */
  claim(dx: number, dy: number, e: TouchEvent, begin: TouchBegin, finger: number, at: Point): boolean | "drag";
  /** A finger beside others went past the slop: whether it drags (and
   *  started the drag of `finger`). Otherwise it does nothing to its lift. */
  claimDrag(dx: number, dy: number, e: TouchEvent, begin: TouchBegin, finger: number, at: Point): boolean;
  dragMove(finger: number, at: Point, e: TouchEvent): void;
  dragEnd(finger: number, at: Point, e: TouchEvent): void;
  /** A drag lost its finger before the lift; every drag when `finger` is
   *  undefined. */
  dragCancel(finger?: number, gesture?: boolean): void;
  /** A finger beside others lifted before the slop: a tap, which the
   *  browser makes no click of. */
  tap(finger: number, at: Point, e: TouchEvent, begin: TouchBegin): void;
  /** The element with `gesture` (and an id) that two fingers starting at
   *  `a` then `b` make a gesture on, if any. `pa` and `pb` are where they
   *  touched in the page. `screen`: the gesture is measured on the screen,
   *  as a zone's (SPEC §9.13), not in the document. */
  gestureFor(a: TouchBegin, b: TouchBegin, pa: Point, pb: Point): { el: Element; screen: boolean } | null;
  /** `points` are in the document; `pages`, the same fingers in the page,
   *  each where it was at its own last event, so a document that moved
   *  under a still finger leaves it where it is on the screen. */
  gestureStart(el: Element, points: Point[], e: TouchEvent, pages: Point[]): void;
  gestureMove(points: Point[], e: TouchEvent, pages: Point[]): void;
  gestureEnd(): void;
}

type Mode = "wait" | "pan" | "drag" | "idle" | "taken";

interface Finger {
  id: number;
  slot: number;
  /** Alone when it touched: the only finger down. */
  alone: boolean;
  mode: Mode;
  begin: TouchBegin;
  /** On the glass (`glassOffset`), for the slop and for pans: where it
   * touched, and where it was at its last step. */
  x0: number;
  y0: number;
  x: number;
  y: number;
  /** In the document. */
  at: Point;
  /** Where it was when a gesture became pending. */
  g0: Point;
  /** `at` and `g0` in the page, as they were then. */
  pg: Point;
  pg0: Point;
  /** And on the glass, for a gesture's slop on the screen. */
  gl: Point;
  gl0: Point;
  t: number;
  t0: number;
  vx: number;
  vy: number;
}

export class Fingers {
  private readonly fingers = new Map<number, Finger>();
  private gesture: { el: Element; ids: number[]; pending: boolean; screen: boolean } | null = null;
  /** The host's (or the browser's) until every finger lifts. */
  private over = false;
  /** A gesture ended with fingers left: they, and any that touch, do
   * nothing until every finger lifts. */
  private spent = false;
  private fling = 0;
  private readonly off: (() => void)[] = [];
  /** The nodes touches began on, listened to for once they are taken out of
   * the document. */
  private readonly touched = new WeakSet<EventTarget>();
  private relay: (node: EventTarget) => void = () => {};

  private readonly win: Window;
  private readonly host: FingersHost;
  private readonly engage?: (e: TouchEvent) => boolean;

  constructor(target: EventTarget, win: Window, host: FingersHost, engage?: (e: TouchEvent) => boolean) {
    this.win = win;
    this.host = host;
    this.engage = engage;
    const on = (type: string, f: (e: TouchEvent) => void, passive: boolean) => {
      const l = (e: Event) => f(e as TouchEvent);
      target.addEventListener(type, l, { capture: true, passive });
      this.off.push(() => target.removeEventListener(type, l, { capture: true }));
    };
    on("touchstart", (e) => this.start(e), true);
    on("touchmove", (e) => this.move(e), false);
    // Not passive: a drag's lift is cancelled, so the browser makes no
    // tap's mouse events of it.
    on("touchend", (e) => this.end(e), false);
    on("touchcancel", () => this.cancel(), true);
    // Gecko with touch events off tells of a touchscreen by pointer events
    // alone.
    if (typeof (win as Window & { TouchEvent?: unknown }).TouchEvent === "undefined") this.fromPointers(target, on);
    // A touch's events go to the node it began on, and from one taken out of
    // the document (a delta's) they reach nothing else.
    this.relay = (node) => {
      if (this.touched.has(node)) return;
      this.touched.add(node);
      const gone = (type: string, f: (e: TouchEvent) => void) => {
        const l = (e: Event) => {
          if ((node as Node).isConnected) return;
          const ev = e as TouchEvent;
          if (!ev.changedTouches.length || fingerContacts(ev.changedTouches).length) f(ev);
        };
        node.addEventListener(type, l, { passive: false });
        this.off.push(() => node.removeEventListener(type, l));
      };
      gone("touchmove", (e) => this.move(e));
      gone("touchend", (e) => this.end(e));
      gone("touchcancel", () => this.cancel());
    };
  }

  /** Touch pointers, taken as the touch events they stand for. The root
   * captures each, so one whose node goes is still heard. */
  private fromPointers(target: EventTarget, on: (type: string, f: (e: TouchEvent) => void, passive: boolean) => void) {
    // Each pointer down, and the path it went down along.
    const down = new Map<number, EventTarget[]>();
    const as = (e: PointerEvent): TouchEvent => {
      const path = down.get(e.pointerId)!;
      const touch = { identifier: e.pointerId, clientX: e.clientX, clientY: e.clientY, target: path[0] };
      // The fingers left down, as a TouchEvent's `touches` counts them.
      const lifted = e.type === "pointerup" || e.type === "pointercancel";
      return {
        type: e.type.replace("pointer", "touch").replace("down", "start").replace("up", "end"),
        changedTouches: [touch], touches: { length: down.size - (lifted ? 1 : 0) }, composedPath: () => path, timeStamp: e.timeStamp, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey,
        cancelable: e.cancelable, preventDefault: () => e.preventDefault(),
      } as unknown as TouchEvent;
    };
    const pointer = (type: string, f: (e: TouchEvent) => void) =>
      on(type, (event) => {
        const e = event as unknown as PointerEvent;
        if (e.pointerType !== "touch") return;
        if (type === "pointerdown") {
          // The primary touch pointer is the only one down: any still
          // counted here lost its release, as a finger loses its lift
          // (`start`), and `touches` would count it for ever.
          if (e.isPrimary) down.clear();
          down.set(e.pointerId, e.composedPath());
          try {
            (target as Document).documentElement.setPointerCapture(e.pointerId);
          } catch {
            /* the browser keeps it with the node */
          }
        }
        if (!down.has(e.pointerId)) return;
        f(as(e));
        if (type === "pointerup" || type === "pointercancel") down.delete(e.pointerId);
      }, false);
    pointer("pointerdown", (e) => this.start(e));
    pointer("pointermove", (e) => this.move(e));
    pointer("pointerup", (e) => this.end(e));
    pointer("pointercancel", () => this.cancel());
  }

  dispose() {
    this.stopFling();
    for (const f of this.off) f();
  }

  /** The touch under way is the host's to its lift (a long press it took):
   * it scrolls nothing, and its lift is cancelled. */
  take() {
    for (const f of this.fingers.values()) if (f.mode === "wait") f.mode = "taken";
  }

  /** Finger `id`, alone and still undecided, is held as a long press that
   * drags (SPEC §9.1): `start` begins its drag, and says whether it did.
   * It is a drag to its lift then. */
  hold(id: number, start: (finger: number, begin: TouchBegin, at: Point) => boolean): boolean {
    const f = this.fingers.get(id);
    if (!f || f.mode !== "wait" || this.gesture || this.over || !start(f.slot, f.begin, f.at)) return false;
    f.mode = "drag";
    return true;
  }

  private slot(): number {
    const used = new Set([...this.fingers.values()].map((f) => f.slot));
    let n = 0;
    while (used.has(n)) n++;
    return n;
  }

  private start(e: TouchEvent) {
    this.stopFling();
    // Every finger down has just touched, so none from before is down: what
    // is still held of one is over, its lift never heard (its frame was
    // hidden under it, a window above lost it, the browser dropped it). It
    // ends as a touch the browser cancels does. Left alone, a finger in the
    // map makes every later tap one beside another, which gives no focus
    // and no keyboard, and a touch that stayed the host's takes no finger
    // at all, until the page is loaded again.
    const fresh = fingerContacts(e.changedTouches).length;
    if (fresh && fresh === fingerContacts(e.touches).length) this.cancel();
    if (this.over) return;
    if (!this.fingers.size && this.engage && !this.engage(e)) {
      this.over = true; // the browser's
      return;
    }
    for (const t of fingerContacts(e.changedTouches)) {
      if (this.fingers.has(t.identifier)) continue;
      this.relay(t.target);
      const [px, py] = this.host.toPage(t.clientX, t.clientY);
      const [x, y] = this.glass(px, py);
      const at = { x: t.clientX, y: t.clientY };
      const begin: TouchBegin = {
        target: t.target,
        x: t.clientX,
        y: t.clientY,
        time: e.timeStamp,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
      };
      const others = [...this.fingers.values()];
      const f: Finger = { id: t.identifier, slot: this.slot(), alone: !others.length, mode: "wait", begin, x0: x, y0: y, x, y, at, g0: at, pg: { x: px, y: py }, pg0: { x: px, y: py }, gl: { x, y }, gl0: { x, y }, t: e.timeStamp, t0: e.timeStamp, vx: 0, vy: 0 };
      this.fingers.set(f.id, f);
      if (this.spent) {
        f.mode = "idle";
        continue;
      }
      if (f.alone) continue;
      const g = this.gesture;
      if (g && !g.pending) {
        // A finger outside the element does nothing until it lifts.
        f.mode = "idle";
        if (t.target instanceof Node && g.el.contains(t.target)) {
          g.ids.push(f.id);
          this.host.gestureMove(this.points(), e, this.pages());
        }
        continue;
      }
      const first = others[0]!;
      const on = !g && others.length === 1 && first.mode !== "taken" ? this.host.gestureFor(first.begin, begin, this.page(first.x0, first.y0), { x: px, y: py }) : null;
      if (on) {
        // The first goes on as it was until the gesture starts.
        first.g0 = first.at;
        first.pg0 = first.pg;
        first.gl0 = first.gl;
        this.gesture = { el: on.el, ids: [first.id, f.id], pending: true, screen: on.screen };
        continue;
      }
      if (others.some((o) => o.mode === "pan" || o.mode === "taken")) {
        // A pan with a second finger: the host's.
        this.host.dragCancel();
        this.fingers.clear();
        this.gesture = null;
        this.over = true;
        return;
      }
    }
  }

  private points(): Point[] {
    return (this.gesture?.ids ?? []).map((id) => this.fingers.get(id)!.at);
  }

  private pages(): Point[] {
    return (this.gesture?.ids ?? []).map((id) => this.fingers.get(id)!.pg);
  }

  /** `t`, which `f` follows, as it is now: in the document, in the page
   * and on the glass. */
  private follow(f: Finger, t: globalThis.Touch) {
    f.at = { x: t.clientX, y: t.clientY };
    const [x, y] = this.host.toPage(t.clientX, t.clientY);
    f.pg = { x, y };
    const [gx, gy] = this.glass(x, y);
    f.gl = { x: gx, y: gy };
  }

  /** A point of the page on the glass (`glassOffset`). */
  private glass(x: number, y: number): [number, number] {
    const [ox, oy] = glassOffset(this.win);
    return [x - ox, y - oy];
  }

  /** The point of the page that is at a place on the glass now. */
  private page(x: number, y: number): Point {
    const [ox, oy] = glassOffset(this.win);
    return { x: x + ox, y: y + oy };
  }

  private move(e: TouchEvent) {
    if (this.over) return;
    let moved = false;
    for (const t of Array.from(e.changedTouches)) {
      const f = this.fingers.get(t.identifier);
      if (!f) continue;
      this.follow(f, t);
      const g = this.gesture;
      if (g?.ids.includes(f.id)) {
        if (e.cancelable) e.preventDefault();
        if (!g.pending) {
          moved = true;
          continue;
        }
        // On the screen, a finger that stays put while the document moves
        // under it has not moved, nor one that the page moves under.
        const [p, p0] = g.screen ? [f.gl, f.gl0] : [f.at, f.g0];
        if (Math.hypot(p.x - p0.x, p.y - p0.y) >= DRAG_SLOP) {
          // It takes over: a drag ends cut, a pan stops with no momentum.
          for (const id of g.ids) {
            const o = this.fingers.get(id)!;
            if (o.mode === "drag") this.host.dragCancel(o.slot, true);
            o.mode = "idle";
          }
          g.pending = false;
          const begun = g.ids.map((id) => this.fingers.get(id)!);
          this.host.gestureStart(g.el, begun.map((o) => o.g0), e, begun.map((o) => o.pg0));
          moved = true;
        } else if (f.mode === "drag") this.host.dragMove(f.slot, f.at, e);
        else if (f.mode === "pan") this.pan(f, t, e);
        continue;
      }
      switch (f.mode) {
        case "drag":
          if (e.cancelable) e.preventDefault();
          this.host.dragMove(f.slot, f.at, e);
          break;
        case "idle":
        case "taken":
          if (e.cancelable) e.preventDefault();
          break;
        case "pan":
          this.pan(f, t, e);
          break;
        case "wait": {
          const { x, y } = f.gl;
          if (Math.hypot(x - f.x0, y - f.y0) < DRAG_SLOP) break;
          // A first finger is decided as one while no other drags: it may
          // pan, and then every other finger is the host's, as the pan is.
          if (f.alone && ![...this.fingers.values()].some((o) => o.mode === "drag")) {
            const claimed = this.host.claim(f.x0 - x, f.y0 - y, e, f.begin, f.slot, f.at);
            if (claimed === "drag") {
              f.mode = "drag";
              if (e.cancelable) e.preventDefault();
              break;
            }
            if (!claimed || this.fingers.size > 1) {
              if (this.fingers.size > 1 && e.cancelable) e.preventDefault();
              this.fingers.clear();
              this.over = true; // the browser's, or the host's with every finger
              return;
            }
            f.mode = "pan";
            this.pan(f, t, e);
            break;
          }
          if (e.cancelable) e.preventDefault();
          f.mode = this.host.claimDrag(f.x0 - x, f.y0 - y, e, f.begin, f.slot, f.at) ? "drag" : "idle";
          break;
        }
      }
    }
    if (moved) this.host.gestureMove(this.points(), e, this.pages());
  }

  private pan(f: Finger, t: globalThis.Touch, e: TouchEvent) {
    if (e.cancelable) e.preventDefault();
    // In the page: a surface moves as the terminal scrolls, and the finger,
    // in its own coordinates, with it. And of the page, on the glass: the
    // page's coordinates move under a finger that stands still when the
    // visual viewport does. The scroll goes to where the finger is in the
    // page.
    const { x, y } = f.gl;
    const dx = x - f.x;
    const dy = y - f.y;
    const dt = Math.max(1, e.timeStamp - f.t);
    f.vx = 0.7 * (dx / dt) + 0.3 * f.vx;
    f.vy = 0.7 * (dy / dt) + 0.3 * f.vy;
    f.x = x;
    f.y = y;
    f.t = e.timeStamp;
    this.host.scroll(-dx, -dy, f.pg.x, f.pg.y);
  }

  private end(e: TouchEvent) {
    if (this.over) {
      if (!fingerContacts(e.touches).length) this.over = false;
      return;
    }
    for (const t of Array.from(e.changedTouches)) {
      const f = this.fingers.get(t.identifier);
      if (!f) continue;
      this.fingers.delete(f.id);
      this.follow(f, t);
      const g = this.gesture;
      if (g?.ids.includes(f.id)) {
        if (e.cancelable) e.preventDefault();
        // Before it started, each finger lifts as it would have: a quick
        // second finger is a tap, and the first goes on as it was.
        if (g.pending) this.gesture = null;
        else {
          g.ids = g.ids.filter((id) => id !== f.id);
          if (g.ids.length < 2) {
            this.gesture = null;
            this.host.gestureEnd();
            this.spent = true;
          } else this.host.gestureMove(this.points(), e, this.pages());
          continue;
        }
      }
      switch (f.mode) {
        case "drag":
          if (e.cancelable) e.preventDefault();
          this.host.dragEnd(f.slot, f.at, e);
          break;
        case "pan":
          if (e.timeStamp - f.t < REST_MS && !reducedMotion(this.win)) {
            const at = this.page(f.x, f.y);
            this.startFling(-f.vx, -f.vy, at.x, at.y);
          }
          break;
        case "wait":
          if (!f.alone || this.fingers.size) {
            if (e.cancelable) e.preventDefault();
            this.host.tap(f.slot, f.at, e, f.begin);
          }
          break;
        case "idle":
        case "taken":
          if (e.cancelable) e.preventDefault();
          break;
      }
    }
    if (!this.fingers.size) this.spent = false;
  }

  private cancel() {
    if (this.gesture && !this.gesture.pending) this.host.gestureEnd();
    this.gesture = null;
    if ([...this.fingers.values()].some((f) => f.mode === "drag")) this.host.dragCancel();
    this.fingers.clear();
    this.over = false;
    this.spent = false;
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

/** A gesture's transform: the centre of the fingers, their spread
 * (the first two's distance) and the angle of the line from the first to
 * the second, in degrees, clockwise (y grows down). */
export function transform(points: readonly Point[]): { cx: number; cy: number; spread: number; angle: number } {
  const n = points.length || 1;
  const cx = points.reduce((s, p) => s + p.x, 0) / n;
  const cy = points.reduce((s, p) => s + p.y, 0) / n;
  const [a, b] = points;
  if (!a || !b) return { cx, cy, spread: 0, angle: 0 };
  return { cx, cy, spread: Math.hypot(b.x - a.x, b.y - a.y), angle: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI };
}

/** The turn from `from` to `to` degrees, in (-180, 180]: an angle that
 * crosses ±180 between two moves keeps counting. */
export function turn(from: number, to: number): number {
  let d = (to - from) % 360;
  if (d <= -180) d += 360;
  if (d > 180) d -= 360;
  return d;
}
