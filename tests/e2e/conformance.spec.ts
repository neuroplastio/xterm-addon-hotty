// The shared protocol vectors (conformance/README.md), run in the browser.
// hotty-blitz runs the same file (crates/hotty-blitz/tests/conformance.rs).

import { execFileSync } from "node:child_process";
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { readVectors } from "../hotty.ts";
import { Float, Writer, type Body } from "../../src/msgpack.ts";
import { LONG_PRESS_MS } from "../../src/touch.ts";
import { mistyped, show, type Type } from "../msgpack.ts";
import { cmd, collapseMoves, holdRests, letRest, mouseReports, open, read, screenCell, screenPoint, take, write, type Msg, type Report } from "./helpers.ts";

type Expected = Record<string, unknown>;
type Step = {
  send?: Record<string, string>;
  payload?: string;
  /** A payload that is not UTF-8, its bytes in base64 (conformance/README.md). */
  payload_b64?: string;
  /** A msgpack body, as JSON (conformance/README.md): a delta's ops, a menu. */
  body?: unknown;
  reply?: Record<string, string | Type | Expected> | null;
  inspect?: [string, string];
  /** What the host shows of an element, which `inspect` never does
   * (conformance/README.md, Look). */
  look?: [string, string];
  /** A Look waits for what is shown to come to rest; a wheel step with
   * false leaves its gesture going. */
  rest?: boolean;
  /** An `up` while the pointer still moves, or after holding still. */
  moving?: boolean;
  expect?: Record<string, unknown> | null;
  pointer?: "move" | "down" | "up" | "wheel" | "leave";
  touch?: "down" | "move" | "hold" | "up";
  /** A touch step's finger, a label of the vector's own; 0 when absent. */
  finger?: number;
  /** A wheel step as a device that scrolls by pixels (true) or a notched
   * wheel's lines (false); the runner's choice when absent. */
  precise?: boolean;
  s?: string;
  at?: string | [number, number];
  by?: [number, number] | [number, number][];
  key?: string;
  keys?: string[];
  menu?: "shown" | "pick";
  name?: string;
  count?: number;
  primary?: string;
  /** The button of a pointer step's down and up, as the DOM numbers it; 0 when absent. */
  button?: number;
  terminal?: boolean;
  /** Whether a pointer step passed through the surface (SPEC §9.3). */
  through?: boolean;
  /** Mouse reports by button for pointer steps, by cell for touch steps. */
  mouse?: Report[] | [kind: "down" | "up", button: number][];
  /** Bytes the program writes to the terminal, not hotty's. */
  write?: string;
  events?: Expected[];
};
const vectors = readVectors() as {
  vectors: { name: string; requires?: string | string[]; steps: Step[] }[];
};

/** What a send step sends: text, bytes that are not UTF-8, or a msgpack body
 * written from JSON, a number with a fraction a float. */
function payload(step: Step): string | Uint8Array {
  if (step.body !== undefined) return new Writer().body(step.body as Body);
  if (step.payload_b64 !== undefined) return Uint8Array.from(Buffer.from(step.payload_b64, "base64"));
  return step.payload ?? "";
}

/** An event as the runner compares it: a run merged (`perFrame`). */
type Event = { get(k: string): string | undefined; body: unknown };

/**
 * How many frames a step spans is the runner's (conformance/README.md): a
 * run of `gesture` events of one surface and `t` is its last, and a run of
 * `wheel` events of one surface, `t`, `mods` and `precise` is one, its
 * `dx` and `dy` summed and the rest its last's.
 */
function perFrame(events: Msg[]): Event[] {
  const out: Event[] = [];
  for (const m of events) {
    const prev = out.at(-1);
    const e = m.get("e");
    const same = prev !== undefined && prev.get("e") === e && prev.get("s") === m.get("s") && prev.get("t") === m.get("t");
    if (same && e === "gesture") {
      out[out.length - 1] = m;
      continue;
    }
    if (same && e === "wheel") {
      const a = prev.body as Record<string, unknown>;
      const b = m.body as Record<string, unknown>;
      if (a.mods === b.mods && a.precise === b.precise) {
        const sum = (k: string) => new Float(((a[k] as Float | undefined)?.value ?? 0) + ((b[k] as Float | undefined)?.value ?? 0));
        out[out.length - 1] = { get: (k) => m.get(k), body: { ...b, dx: sum("dx"), dy: sum("dy") } };
        continue;
      }
    }
    out.push(m);
  }
  return out;
}

/** A vector's detail as the host's: a `wheel`'s pixels are written in
 * cells, times the host's `cellcss` (conformance/README.md). */
function inPixels(e: Expected, cell: [number, number]): unknown {
  const d = e.detail as Record<string, unknown> | null | undefined;
  if (e.e !== "wheel" || !d) return d;
  const px = (v: unknown, n: number) => (v instanceof Float ? new Float(v.value * n) : v);
  return { ...d, dx: px(d.dx, cell[0]), dy: px(d.dy, cell[1]) };
}

/** Equal as values, each of its type, but a float within 1% of the
 * vector's, or 0.01 of it where it is under 1 (conformance/README.md). */
function near(got: unknown, want: unknown): boolean {
  if (want instanceof Float) {
    if (!(got instanceof Float)) return false;
    return Math.abs(got.value - want.value) <= Math.max(Math.abs(want.value) < 1 ? 0.01 : Math.abs(want.value) * 0.01, 1e-9);
  }
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((w, i) => near(got[i], w));
  if (want !== null && typeof want === "object") {
    if (got === null || typeof got !== "object" || got instanceof Float || Array.isArray(got)) return false;
    const g = got as Record<string, unknown>;
    const w = want as Record<string, unknown>;
    const keys = new Set([...Object.keys(g), ...Object.keys(w)]);
    return [...keys].every((k) => near(g[k], w[k]));
  }
  return got === want;
}

/**
 * A precise drag's points (conformance/README.md, Points): arrays of three
 * ints, the vector's `[x, y]` among them in that order, the last the
 * vector's last, each `ms` 0 or more and none less than the one before it,
 * in this event or an earlier one of the drag (`ms`, the drag's last).
 */
function checkPoints(where: string, got: unknown, want: [number, number][], ms: { last: number }) {
  expect(Array.isArray(got), `${where}: pts is an array, in ${show(got)}`).toBe(true);
  const pts = got as unknown[];
  for (const p of pts) {
    expect(Array.isArray(p) && p.length === 3 && p.every((n) => Number.isSafeInteger(n)), `${where}: a point is three ints, in ${show(got)}`).toBe(true);
    const t = (p as number[])[2]!;
    expect(t >= 0 && t >= ms.last, `${where}: ms ${t} is 0 or more and none less than the one before (${ms.last}), in ${show(got)}`).toBe(true);
    ms.last = t;
  }
  let at = 0;
  for (const [x, y] of want) {
    while (at < pts.length && !((pts[at] as number[])[0] === x && (pts[at] as number[])[1] === y)) at++;
    expect(at < pts.length, `${where}: [${x}, ${y}] in order among ${show(got)}`).toBe(true);
    at++;
  }
  const last = pts.at(-1) as number[] | undefined;
  expect([last?.[0], last?.[1]], `${where}: the last point, in ${show(got)}`).toEqual(want.at(-1));
}

/**
 * Every event a step sent, against its `events`, in order and nothing more.
 * A detail is compared decoded: equal as values, each of its type, so an
 * int is not a float (a `Float`, in the vectors as read and as decoded). A
 * precise drag's `pts` is checked, not compared (`checkPoints`), its times
 * against the drag's earlier ones in `ms`.
 */
function checkEvents(where: string, msgs: Msg[], want: Expected[] | undefined, cell: [number, number] = [1, 1], ms = { last: 0 }) {
  if (want === undefined) return;
  const got = perFrame(msgs.filter((m) => m.get("a") === "ev"));
  const all = got.map((m) => `${m.get("e")}:${m.get("t")} ${show(m.body)}`).join(", ");
  expect(got.length, `${where}: events [${all}]`).toBe(want.length);
  want.forEach((w, i) => {
    if (w.e === "dragstart") ms.last = 0;
    for (const [k, v] of Object.entries(w)) {
      // `null`: the event has none of it (`t`: it names no element, SPEC §9;
      // `detail`: no payload).
      if (k === "detail") {
        let d = inPixels(w, cell) as Record<string, unknown> | null | undefined;
        let body = got[i]!.body as Record<string, unknown> | null;
        if (w.e === "dragend" && body?.velocity) released = body as unknown as NonNullable<typeof released>;
        // A field the vector gives as null is one the event leaves out.
        for (const [key, v] of Object.entries(d ?? {})) {
          if (v !== null) continue;
          expect(body?.[key], `${where}: ${key} is left out, in ${show(body)}`).toBeUndefined();
          const { [key]: _, ...others } = d!;
          d = others;
        }
        // A drag's speed is the runner's own, and where it was let go is
        // written in cells (conformance/README.md).
        // What a vector leaves out of a gestureend is two floats all the same.
        // So is a swipe's speed, and one that was cut has none.
        if (w.e === "swipeend" && body?.cut) expect(body.velocity, `${where}: velocity, in ${show(body)}`).toBeUndefined();
        if ((w.e === "gestureend" || w.e === "wheelend" || w.e === "coastcancel" || w.e === "swipeend") && body) {
          for (const key of w.e === "swipeend" ? ["velocity"] : ["translation", "origin"]) {
            if (!(key in body) || (d && key in d)) continue;
            const v = body[key];
            expect(Array.isArray(v) && v.length === 2 && v.every((n) => n instanceof Float), `${where}: ${key} is two floats, in ${show(body)}`).toBe(true);
            const { [key]: _, ...rest } = body;
            body = rest;
          }
        }
        // Points in the element's box are written in cells too.
        for (const [e, key] of [["gestureend", "translation"], ["gestureend", "origin"], ["coastcancel", "translation"], ["wheelend", "translation"], ["wheel", "offset"], ["swipestart", "translation"], ["swipe", "translation"], ["swipeend", "translation"]] as const) {
          const want = (w.e === e ? d?.[key] : undefined) as Float[] | undefined;
          if (!want) continue;
          const at = (body as Record<string, Float[]> | null)?.[key];
          want.forEach((n, a) => expect(Math.abs((at?.[a]?.value ?? NaN) - n.value * cell[a]!), `${where}: ${key}, in ${show(body)}`).toBeLessThanOrEqual(1));
          const { [key]: _, ...others } = d!;
          const { [key]: __, ...rest } = body as Record<string, unknown>;
          [d, body] = [others, rest];
        }
        if (w.e === "dragend" && body && ("velocity" in body || "translation" in body || d?.translation)) {
          const { velocity, translation, ...rest } = body;
          for (const [name, v] of Object.entries({ velocity, translation })) {
            expect(Array.isArray(v) && v.length === 2 && v.every((n) => n instanceof Float), `${where}: ${name} is two floats, in ${show(body)}`).toBe(true);
          }
          const want = d?.translation as Float[] | undefined;
          if (want) {
            const got = translation as Float[] | undefined;
            want.forEach((n, a) => expect(Math.abs((got?.[a]?.value ?? NaN) - n.value * cell[a]!), `${where}: translation, in ${show(body)}`).toBeLessThanOrEqual(1));
            const { translation: _, ...others } = d!;
            d = others;
          }
          // A velocity the vector writes is a drag's held still.
          if (d?.velocity) {
            const still = d.velocity as Float[];
            expect((velocity as Float[]).map((n) => n.value), `${where}: velocity, in ${show(got[i]!.body)}`).toEqual(still.map((n) => n.value));
            const { velocity: _, ...others } = d;
            d = others;
          }
          body = rest;
        }
        if (d && Array.isArray(d.pts) && body && typeof body === "object") {
          const { pts: wantPts, ...rest } = d;
          const { pts: gotPts, ...gotRest } = body;
          checkPoints(`${where}: event ${i + 1}`, gotPts, wantPts as [number, number][], ms);
          [d, body] = [rest, gotRest];
        }
        if (!near(body, d)) expect(body, `${where}: event ${i + 1} detail`).toStrictEqual(d);
      } else if (v === null) expect(got[i]!.get(k), `${where}: event ${i + 1} ${k}`).toBeUndefined();
      else expect(got[i]!.get(k), `${where}: event ${i + 1} ${k}`).toBe(v);
    }
  });
}

/**
 * What a send step made the host send. Some events follow the command by a
 * frame or a load (`fit`, SPEC §5.2): a step that checks its events waits
 * for as many as it expects (two seconds at most), then two frames more,
 * so that one too many is seen too.
 */
async function sent(page: Page, want: Expected[] | undefined): Promise<Msg[]> {
  const msgs = (await take(page)).msgs;
  if (want === undefined) return msgs;
  const events = () => msgs.filter((m) => m.get("a") === "ev").length;
  const until = Date.now() + 2000;
  while (events() < want.length && Date.now() < until) {
    await frames(page, 1);
    msgs.push(...(await take(page)).msgs);
  }
  await frames(page, 2);
  msgs.push(...(await take(page)).msgs);
  return msgs;
}

/** Waits for the page to draw `n` frames. */
async function frames(page: Page, n: number) {
  await page.evaluate(
    (n) =>
      new Promise<void>((done) => {
        const next = (k: number) => (k ? requestAnimationFrame(() => next(k - 1)) : done());
        next(n);
      }),
    n,
  );
}

/**
 * The vectors' mouse (pointer steps), in the page's coordinates. In
 * Chromium through CDP: Playwright's own mouse stalls on a press that moves
 * inside a frame without scripts (detach.spec.ts). Keys are held as the
 * event's modifiers there, and pressed on the keyboard in Firefox, whose
 * mouse events carry the keyboard's modifiers. A wheel step is one gesture
 * (conformance/README.md).
 */
class Mouse {
  x = 0;
  y = 0;
  s = "";
  buttons = 0;
  constructor(
    private readonly page: Page,
    private readonly browser: string,
  ) {}

  /** Where the pointer was last moved to, on its surface: a press with no
   * button held is there, though the surface has moved since. */
  private at: string | [number, number] | null = null;

  async step(step: Step) {
    // A surface that is hidden has no point: the pointer stays where it was,
    // over what lies there now.
    const to = async (s: string | undefined, at: string | [number, number]) => {
      // Without a surface, `at` is a cell of the screen (zones, SPEC §9.13).
      const [x, y] = s === undefined || s === "" ? await screenPoint(this.page, at as [number, number]) : await point(this.page, s, at);
      if (Number.isFinite(x) && Number.isFinite(y)) [this.x, this.y] = [x, y];
    };
    if (step.pointer === "move") {
      await to(step.s, step.at!);
      this.s = step.s ?? "";
      this.at = step.at!;
    }
    if (step.pointer === "down" && this.buttons === 0 && this.s && this.at !== null) {
      const was = [this.x, this.y];
      await to(this.s, this.at);
      // Playwright's mouse presses where it last moved.
      if (this.browser !== "chromium" && (was[0] !== this.x || was[1] !== this.y)) await this.page.mouse.move(this.x, this.y);
    }
    if (step.pointer === "leave") {
      // Out of the terminal's window: the page's margin around it.
      [this.x, this.y] = [2, 2];
      this.s = "";
      this.at = null;
      if (this.browser !== "chromium") {
        await this.page.mouse.move(this.x, this.y);
        return;
      }
    }
    const keys = step.keys ?? [];
    const button = step.button ?? 0;
    const buttonNames = ["left", "middle", "right", "back", "forward"] as const;
    const buttonName = buttonNames[button]!;
    const flag = [1, 4, 2, 8, 16][button]!;
    if (step.pointer === "down") this.buttons |= flag;
    if (step.pointer === "up") this.buttons &= ~flag;
    const by = step.by;
    const moves = !by ? [] : typeof by[0] === "number" ? [by as [number, number]] : by as [number, number][];
    if (this.browser === "chromium") {
      const bits = { alt: 1, ctrl: 2, meta: 4, super: 4, shift: 8 } as Record<string, number>;
      const modifiers = keys.reduce((m, k) => m | (bits[k] ?? 0), 0);
      // Chromium takes a dispatched wheel as a notch, whatever its pixels
      // (its wheelDeltaY is 120 a step), and a synthesized scroll gesture
      // as pixels, but that holds no keys: a notched wheel, or a precise one
      // with keys, is dispatched in the frame (`synthetic`).
      if (step.pointer === "wheel" && (step.precise === false || (step.precise && modifiers))) {
        await this.synthetic(moves, keys, step.precise);
        return;
      }
      if (step.pointer === "wheel") {
        // A wheel gesture as the browser has one from a device, latched to
        // what it scrolls: wheels from dispatchMouseEvent are each one of
        // their own to Chromium.
        const [w, h] = await cellOf(this.page, this.s);
        const cdp = await this.page.context().newCDPSession(this.page);
        if (moves.length === 1 && (moves[0]![0] === 0 || moves[0]![1] === 0)) {
          const [dx, dy] = moves[0]!;
          await cdp.send("Input.synthesizeScrollGesture", { x: this.x, y: this.y, xDistance: -dx * w, yDistance: -dy * h, gestureSourceType: "mouse", speed: 5000, preventFling: true });
        } else {
          // Send diagonal events in their ratio and keep the intervals in
          // the addon's gesture window, including when an axis changes.
          for (const [dx, dy] of moves) {
            await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: this.x, y: this.y, deltaX: dx * w, deltaY: dy * h, modifiers });
          }
        }
        await cdp.detach();
        return;
      }
      const type = step.pointer === "move" || step.pointer === "leave" ? "mouseMoved" : step.pointer === "down" ? "mousePressed" : "mouseReleased";
      const cdp = await this.page.context().newCDPSession(this.page);
      // A move with no button held names none: Chromium takes a named one as
      // held, whatever `buttons` says.
      const held = buttonNames[[1, 4, 2, 8, 16].findIndex((bit) => this.buttons & bit)] ?? "none";
      await cdp.send("Input.dispatchMouseEvent", {
        type, x: this.x, y: this.y, button: step.pointer === "move" || step.pointer === "leave" ? held : buttonName,
        buttons: this.buttons, clickCount: step.count ?? 1, modifiers,
      });
      await cdp.detach();
      return;
    }
    if (step.pointer === "wheel" && step.precise === false) {
      await this.synthetic(moves, keys, false);
      return;
    }
    const names = { shift: "Shift", ctrl: "Control", alt: "Alt", super: "Meta" } as Record<string, string>;
    for (const k of keys) await this.page.keyboard.down(names[k]!);
    if (step.pointer === "move") await this.page.mouse.move(this.x, this.y);
    else if (step.pointer === "down") await this.page.mouse.down({ button: buttonName as "left" | "middle" | "right", clickCount: step.count ?? 1 });
    else if (step.pointer === "wheel") await this.firefoxWheel(moves);
    else await this.page.mouse.up({ button: buttonName as "left" | "middle" | "right", clickCount: step.count ?? 1 });
    for (const k of [...keys].reverse()) await this.page.keyboard.up(names[k]!);
  }

  /**
   * A wheel event made in the frame, on what is under the pointer: a
   * notched wheel's lines (`DOM_DELTA_LINE`, one event a line), which
   * neither CDP nor Playwright makes, or a touchpad's pixels with keys
   * held, one event a move.
   */
  private async synthetic(moves: [number, number][], keys: string[], precise: boolean) {
    const [w, h] = precise ? await cellOf(this.page, this.s) : [1, 1];
    await this.page.evaluate(([s, x, y, moves, keys, w, h, precise]) => {
      // Without a surface, over the cells, in the page itself.
      const frame = s ? document.querySelector(`.hotty-surface[data-surface="${s}"] iframe`) as HTMLIFrameElement : null;
      const f = frame?.getBoundingClientRect() ?? { left: 0, top: 0 };
      const win = (frame?.contentWindow ?? window) as Window & typeof globalThis;
      const doc = frame?.contentDocument ?? document;
      const [cx, cy] = [x - f.left, y - f.top];
      const at = doc.elementFromPoint(cx, cy) ?? doc.documentElement;
      for (const [dx, dy] of moves) {
        const n = precise ? 1 : Math.max(Math.abs(dx), Math.abs(dy));
        for (let i = 0; i < n; i++) {
          const event = new win.WheelEvent("wheel", {
            deltaX: (dx / n) * w, deltaY: (dy / n) * h, deltaMode: precise ? 0 : 1, clientX: cx, clientY: cy, bubbles: true, cancelable: true, composed: true,
            ctrlKey: keys.includes("ctrl"), shiftKey: keys.includes("shift"), altKey: keys.includes("alt"), metaKey: keys.includes("super"),
          });
          // Chromium gives an event made in the page its deltaY as its
          // legacy ticks, so one a notch's 120 divides, by the cell's
          // height, would read as a notch: a touchpad's ticks are none.
          if (precise) Object.defineProperty(event, "wheelDeltaY", { value: 7 });
          at.dispatchEvent(event);
        }
      }
    }, [this.s, this.x, this.y, moves, keys, w, h, precise] as const);
  }

  private async firefoxWheel(moves: [number, number][]) {
    // A vector step denotes one gesture. Driver round trips under load
    // can otherwise introduce a new gesture between two of its notches.
    const clock = await this.page.evaluateHandle(() => {
      const own = Object.getOwnPropertyDescriptor(performance, "now");
      const now = performance.now();
      Object.defineProperty(performance, "now", { configurable: true, value: () => now });
      return () => {
        if (own) Object.defineProperty(performance, "now", own);
        else Reflect.deleteProperty(performance, "now");
      };
    });
    try {
      for (const move of moves) {
        const [w, h] = await cellOf(this.page, this.s);
        for (const [dx, dy] of await this.notches(move)) await this.page.mouse.wheel(dx, dy);
      }
      await frames(this.page, 2);
    } finally {
      await clock.evaluate((restore) => restore());
      await clock.dispose();
    }
  }

  /** A wheel step as one gesture of wheel events, a cell's worth of pixels
   * each (of the surface the pointer is on): Firefox scrolls no more than a
   * page for one event. */
  private async notches(by: [number, number]): Promise<[number, number][]> {
    const [w, h] = await cellOf(this.page, this.s);
    const n = Math.max(Math.abs(by[0]), Math.abs(by[1]));
    return Array.from({ length: n }, () => [(by[0] / n) * w, (by[1] / n) * h]);
  }
}

/**
 * The vectors' finger (touch steps), in the page's coordinates, through
 * CDP: Chromium only. A move is one move, straight to its cell: it passes
 * the slop in its own direction (conformance README), and an element it
 * reaches is reached at that cell, as a pointer step's move reaches it. A
 * step without `s` touches the screen's cells (SPEC §9.6).
 */
/** How long a "hold" step keeps the finger still: past a long press (the
 * addon's 500 ms, and the platform's). */
const LONG_PRESS_WAIT = 800;
/** How long after a finger went down a long press has not come yet, by
 * the page's own timers (`armHold`). */
const BEFORE_LONG_PRESS = 450;

/**
 * Before a finger goes down to be held (a `down` step with a `hold` after
 * it): the page itself keeps what was sent before the long press, and says
 * when the hold is over, by timers of its own. The host's timer for the
 * long press is set while the touch's first event is handled. The first of
 * these is set before that, from the window, where the event begins, and
 * the second after it, in a task of its own: so in the page's one queue of
 * timers the host's fires after the first and before the second, however
 * late they all are. The runner's own clock says neither. On a busy
 * machine its `down` step alone can last the long press's time, and what
 * the long press sends then falls to that step, or is cleared away as the
 * `hold` step begins.
 */
async function armHold(page: Page) {
  await page.evaluate(([before, wait]) => {
    const h = window.hotty as unknown as { sent: string[]; held?: { seen: boolean; before: Promise<string>; done: Promise<void> } };
    const wins = [window, ...Array.from(document.querySelectorAll("iframe"), (f) => f.contentWindow).filter((w) => w !== null)];
    let early!: (raw: string) => void;
    let end!: () => void;
    const held = { seen: false as boolean, before: new Promise<string>((r) => (early = r)), done: new Promise<void>((r) => (end = r)) };
    h.held = held;
    const down = () => {
      for (const w of wins) w.removeEventListener("touchstart", down, true);
      held.seen = true;
      setTimeout(() => early(h.sent.splice(0).join("")), before);
      setTimeout(() => setTimeout(end, wait), 0);
    };
    for (const w of wins) w.addEventListener("touchstart", down, true);
  }, [BEFORE_LONG_PRESS, LONG_PRESS_WAIT]);
}

/** What the page notes of a touch: when its first finger went down, and how
 * long after that its next event reached the page. */
type Touched = { at: number; next: number | null };

/** Has the page note that (`Touched`), in every window there is now: where
 * a touch's events begin, before the host hears them. */
async function watchTouch(page: Page) {
  await page.evaluate(() => {
    const h = window.hotty as unknown as { touched?: { at: number; next: number | null }; watched?: WeakSet<Window> };
    const watched = (h.watched ??= new WeakSet());
    const note = (e: TouchEvent) => {
      if (e.type === "touchstart" && e.touches.length === e.changedTouches.length) h.touched = { at: performance.now(), next: null };
      else if (h.touched && h.touched.next === null) h.touched.next = performance.now() - h.touched.at;
    };
    for (const w of [window, ...Array.from(document.querySelectorAll("iframe"), (f) => f.contentWindow)]) {
      if (!w || watched.has(w)) continue;
      watched.add(w);
      for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) w.addEventListener(type, note as unknown as EventListener, true);
    }
  });
}

/** How long after a finger went down the touch's next event reached the
 * page, or how long ago it went down when none has, in milliseconds. */
const sinceTouch = (page: Page) =>
  page.evaluate(() => {
    const t = (window.hotty as unknown as { touched?: { at: number; next: number | null } }).touched;
    return t ? Math.round(t.next ?? performance.now() - t.at) : 0;
  });

/** A vector's step failed where the runner was too late for what the vector
 * says: it runs again. */
class Late extends Error {}

class Finger {
  /** The fingers down, by the vector's label: where each is. */
  private readonly down = new Map<number, { x: number; y: number }>();
  /** One session for every step: a touch is the session's, from its start
   * to its end. */
  private cdp: CDPSession | null = null;
  constructor(private readonly page: Page) {}

  async step(step: Step) {
    const bits = { alt: 1, ctrl: 2, meta: 4, super: 4, shift: 8 } as Record<string, number>;
    const modifiers = (step.keys ?? []).reduce((m, k) => m | (bits[k] ?? 0), 0);
    this.cdp ??= await this.page.context().newCDPSession(this.page);
    const cdp = this.cdp;
    const label = step.finger ?? 0;
    // CDP keeps a finger by its id; an end lifts the fingers it lists.
    const points = (only?: number) =>
      [...this.down].filter(([l]) => only === undefined || l === only).map(([l, p]) => ({ id: l + 1, x: p.x, y: p.y }));
    const send = (type: string, touchPoints: { id: number; x: number; y: number }[]) =>
      cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints, modifiers });
    const at = async () => {
      const [x, y] = step.s === undefined ? await screenPoint(this.page, step.at as [number, number]) : await point(this.page, step.s, step.at!);
      return { x, y };
    };
    if (step.touch === "down") {
      this.down.set(label, await at());
      await watchTouch(this.page);
      await send("touchStart", points());
    } else if (step.touch === "move") {
      this.down.set(label, await at());
      await send("touchMove", points());
    } else if (step.touch === "hold") {
      // The finger stays where it is, for the long-press time and a good
      // margin over it: the browser's own gesture, not one told to the host.
      // Counted by the page from when the touch reached it (`armHold`).
      // A hold with no `down` step before it is counted from here.
      await this.page.evaluate((ms) => {
        const h = window.hotty as unknown as { held?: { done: Promise<void> } };
        const done = h.held?.done ?? new Promise<void>((r) => setTimeout(r, ms));
        h.held = undefined;
        return done;
      }, LONG_PRESS_WAIT);
    } else {
      const lifted = points(label);
      this.down.delete(label);
      await send("touchEnd", lifted);
    }
  }

  /** The fingers still down are taken off: the vector is over, or begins
   * again. */
  async lift() {
    if (this.down.size) await this.cdp?.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    this.down.clear();
  }
}

/** Long enough for a velocity to be nothing. */
const HELD_STILL_MS = 150;

const num = (v: unknown) => (v instanceof Float ? v.value : (v as number));

/** Where and how fast the last `dragend` let go. */
let released: { translation: Float[]; velocity: Float[] } | null = null;

/** Waits until what the host shows of an element has stayed the same longer
 * than a wheel's rest or an ease takes. */
async function comeToRest(page: Page, s: string, id: string) {
  const shown = () => page.evaluate(([s, id]) => JSON.stringify((window as unknown as { hotty: { addon: { look(s: string, id: string, props: string[]): unknown } } }).hotty.addon.look(s, id, [])), [s, id] as const);
  let last = await shown();
  for (let since = Date.now(); Date.now() - since < 600;) {
    await page.waitForTimeout(50);
    const now = await shown();
    if (now !== last) [last, since] = [now, Date.now()];
  }
}

/** A surface's cell, in CSS pixels, from its host stylesheet. */
async function cellOf(page: Page, s: string): Promise<[number, number]> {
  if (!s) return screenCell(page);
  return page.evaluate((s) => {
    const doc = (document.querySelector(`.hotty-surface[data-surface="${s}"] iframe`) as HTMLIFrameElement).contentDocument!;
    const css = getComputedStyle(doc.documentElement);
    return [parseFloat(css.getPropertyValue("--hotty-cell-w")), parseFloat(css.getPropertyValue("--hotty-cell-h"))];
  }, s);
}

/** Pointer steps check the button number, independently of the cell. */
function buttonReports(raw: string): [string, number][] {
  const reports: [string, number][] = [];
  for (const [, code, final] of raw.matchAll(/\x1b\[<(\d+);\d+;\d+([Mm])/g)) {
    const button = Number(code) & ~(4 | 8 | 16);
    if (button & (32 | 64)) continue;
    reports.push([final === "m" ? "up" : "down", button & 128 ? 3 + (button & 3) : button]);
  }
  return reports;
}

/**
 * After a wheel step: the scroll it started has finished (no offset in any
 * surface moved for three frames), and its gesture is over, so the next
 * wheel begins another (conformance/README.md).
 */
async function settle(page: Page) {
  await page.waitForTimeout(200);
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        const offsets = () =>
          Array.from(document.querySelectorAll<HTMLIFrameElement>(".hotty-surface iframe"), (f) =>
            Array.from(f.contentDocument!.querySelectorAll("*"), (el) => `${el.scrollLeft},${el.scrollTop}`).join(" "),
          ).join("|");
        let last = offsets();
        let still = 0;
        const next = () =>
          requestAnimationFrame(() => {
            const now = offsets();
            still = now === last ? still + 1 : 0;
            last = now;
            if (still >= 3) done();
            else next();
          });
        next();
      }),
  );
}

/** Wheels that reached the terminal (xterm.js's element) since the last call. */
/**
 * Whether the last pointer step passed through the surface (SPEC §9.3): a
 * press or a release reached the cells, as a mouse event on the terminal's
 * element; a move left the pointer over the cells, or another window, at
 * its point, for what comes next. The counts start again with each call.
 */
async function passedThrough(page: Page, step: Step, s: string, x: number, y: number): Promise<boolean> {
  return page.evaluate(([kind, s, x, y]) => {
    const w = window as unknown as { cellMouse?: { down: number; up: number } };
    const el = (window.hotty.term as unknown as { element: HTMLElement }).element;
    if (!w.cellMouse) {
      const n = (w.cellMouse = { down: 0, up: 0 });
      el.addEventListener("mousedown", () => n.down++, true);
      el.ownerDocument.addEventListener("mouseup", () => n.up++, true);
    }
    const n = w.cellMouse;
    const through = kind === "down" ? n.down > 0 : kind === "up" ? n.up > 0
      : !document.elementFromPoint(x, y)?.closest(`.hotty-surface[data-surface="${s}"]`);
    n.down = n.up = 0;
    return through;
  }, [step.pointer, s, x, y] as const);
}

async function terminalWheels(page: Page): Promise<number> {
  return page.evaluate(() => {
    const w = window as unknown as { termWheels?: number };
    if (w.termWheels === undefined) {
      w.termWheels = 0;
      (window.hotty.term as unknown as { element: HTMLElement }).element.addEventListener("wheel", () => w.termWheels!++, true);
    }
    const n = w.termWheels;
    w.termWheels = 0;
    return n;
  });
}

/** Where a pointer step's `at` is in the page: the centre of an element's
 * box, or of a cell of the surface, from its top left (the frame's). */
async function point(page: Page, s: string, at: string | [number, number]): Promise<[number, number]> {
  return page.evaluate(
    ([s, at]) => {
      const frame = document.querySelector(`.hotty-surface[data-surface="${s}"] iframe`) as HTMLIFrameElement;
      const f = frame.getBoundingClientRect();
      const doc = frame.contentDocument!;
      if (typeof at === "string") {
        const r = doc.getElementById(at)!.getBoundingClientRect();
        return [f.left + r.left + r.width / 2, f.top + r.top + r.height / 2];
      }
      const css = getComputedStyle(doc.documentElement);
      const w = parseFloat(css.getPropertyValue("--hotty-cell-w"));
      const h = parseFloat(css.getPropertyValue("--hotty-cell-h"));
      return [f.left + (at[0] + 0.5) * w, f.top + (at[1] + 0.5) * h];
    },
    [s, at] as const,
  );
}

// What the vectors may require (conformance/README.md) that this addon has:
// the features `passthrough`, `count`, `menu` and `hover` (SPEC §4), all a 0.11 host does (`scroll`,
// `steps`, `drop`, `view`), a history in its fields (`undo`), edit commands
// (`commands`, §10.6), a terminal that reports the mouse (`mouse`, §9.6),
// `speaks-0.11` (HOST.md §5), and `touch` (§9.1, §16) where this runner can touch it, in Chromium,
// through CDP: Playwright gives Firefox no touch moves. `motion` and `cells`
// (§5.6) are its DOM renderer's, and `zones` (§9.13) its terminal's. It draws no
// backdrop (§5.2, `backdrop`). A browser reports no
// touchpad pinch but as Ctrl and the wheel, so `pinch` and `pinch-pan`
// (§9.8) are not its, nor where a touchpad scroll starts and stops, so
// `padswipe` (§9.13) is not either.
const primaryDisplay = process.platform === "linux" ? process.env.HOTTY_PRIMARY_DISPLAY : undefined;
const reported = (browser: string) => new Set([
  "passthrough", "scroll", "steps", "drop", "view", "count", "menu", "hover", "undo", "commands",
  "pressed", "mouse", "layout", "menu-key", "speaks-0.11", "feedback", "motion", "cells", "zones", "keep",
  ...(browser === "chromium" ? ["touch"] : []),
  ...(primaryDisplay ? ["middle-paste"] : []),
]);

const needs = (v: { requires?: string | string[] }) => (v.requires === undefined ? [] : [v.requires].flat());

for (const vector of vectors.vectors.filter((v) => !needs(v).some((r) => r === "touch" || r === "middle-paste"))) define(vector);

if (primaryDisplay) test.use({
  headless: false,
  launchOptions: async ({ browserName }, use) => {
    await use({
      args: browserName === "chromium" ? ["--ozone-platform=x11"] : [],
      env: { ...process.env, DISPLAY: primaryDisplay, MOZ_ENABLE_WAYLAND: "0" },
    });
  },
});

test.describe("Linux primary selection", () => {
  for (const vector of vectors.vectors.filter((v) => needs(v).includes("middle-paste"))) define(vector);
});

// A touch screen for the vectors that touch: touch events are on.
test.describe("touch", () => {
  test.use({ hasTouch: true });
  for (const vector of vectors.vectors.filter((v) => needs(v).includes("touch"))) define(vector);
});

function define(vector: { name: string; requires?: string | string[]; steps: Step[] }) {
  // A vector the runner was too late for (`Late`) is run again, from a new
  // page: twice at most, and the third time it fails as it is.
  test(vector.name, async ({ page, browserName }) => {
    for (let n = 1; ; n++) {
      try {
        return await run({ page, browserName });
      } catch (e) {
        if (!(e instanceof Late) || n === 3) throw e;
        console.log(`run again (${n}): ${e.message.split("\n")[0]}`);
      }
    }
  });
  const run = async ({ page, browserName }: { page: Page; browserName: string }) => {
    const requires = needs(vector);
    const has = reported(browserName);
    const missing = requires.filter((r) => !has.has(r));
    test.skip(missing.length > 0, `needs ${missing.join(", ")}, which this runner can't give in ${browserName}`);
    test.skip(browserName !== "chromium" && vector.steps.some((s) => (s.button ?? 0) > 2),
      "Playwright can dispatch back and forward buttons through Chromium CDP");
    test.skip(browserName === "webkit" && vector.name.startsWith("a gesture scrolls the innermost element"),
      "Playwright's wheels in WebKit have no phases, so it holds a gesture to no box");
    // A paced surface keeps one round out (SPEC §16, conformance/README.md).
    await open(page, "?pty=0&pace-window=1");
    // A precise drag's times so far (checkPoints).
    const ms = { last: 0 };
    // The terminal has the keyboard, as in a page that gave it focus: a key
    // goes to the cells until a surface takes it.
    await page.evaluate(() => window.hotty.term.focus());
    const mouse = new Mouse(page, browserName);
    // The pointer's surface's cell, read while it is shown: a command may
    // hide it, and cut a drag whose translation is written in cells.
    let cell: [number, number] = [1, 1];
    const finger = new Finger(page);
    for (const [i, step] of vector.steps.entries()) {
      const where = `step ${i + 1}`;
      if (step.primary !== undefined) {
        execFileSync("xclip", ["-display", primaryDisplay!, "-selection", "primary", "-i"], {
          input: step.primary, stdio: ["pipe", "ignore", "inherit"],
        });
      } else if (step.touch) {
        if (step.moving === false) await page.waitForTimeout(HELD_STILL_MS);
        // A finger that goes down to be held: its step ends where the page
        // says the long press has not come yet, and the hold's begins there,
        // with nothing cleared away between the two.
        const held = step.touch === "down" && vector.steps[i + 1]?.touch === "hold";
        if (!(step.touch === "hold" && vector.steps[i - 1]?.touch === "down")) {
          await take(page);
          await terminalWheels(page);
        }
        // A finger that went down and is not held is to move or lift
        // before the long press. A step that fails where the page says its
        // event came after that time, or that the finger has been down that
        // long, failed by the runner's lateness: on a busy machine the steps
        // of one tap can take it. The page's clock says so, not the runner's.
        const quick = step.touch === "down" ? !held : step.touch !== "hold" && vector.steps[i - 1]?.touch === "down";
        try {
          if (held) await armHold(page);
          await finger.step(step);
          if (held) await expect.poll(() => page.evaluate(() => (window.hotty as unknown as { held?: { seen: boolean } }).held?.seen), { message: `${where}: the touch reached the page` }).toBe(true);
          await frames(page, 2);
          const { msgs, raw } = held ? await read(await page.evaluate(() => (window.hotty as unknown as { held: { before: Promise<string> } }).held.before)) : await take(page);
          cell = await cellOf(page, step.s ?? "");
          checkEvents(where, msgs, step.events, cell, ms);
          if (step.terminal !== undefined) expect((await terminalWheels(page)) > 0, `${where}: the terminal got the touch`).toBe(step.terminal);
          if (step.mouse !== undefined) expect(collapseMoves(mouseReports(raw)), `${where}: the mouse reported (${JSON.stringify(raw)})`).toEqual(collapseMoves(step.mouse as Report[]));
        } catch (e) {
          const late = quick ? await sinceTouch(page) : 0;
          if (late < LONG_PRESS_MS) throw e;
          await finger.lift();
          throw new Late(`${where}: ${late} ms from the finger's touch to this step's, past a long press (${LONG_PRESS_MS} ms), which the vector does not hold for: ${(e as Error).message}`);
        }
      } else if (step.pointer) {
        if (step.moving === false) await page.waitForTimeout(HELD_STILL_MS);
        await take(page);
        await terminalWheels(page);
        if (has.has("passthrough")) await passedThrough(page, step, mouse.s, mouse.x, mouse.y);
        if (step.rest === false) await holdRests(page);
        await mouse.step(step);
        if (step.pointer === "wheel" && step.rest !== false) await settle(page);
        await frames(page, 2);
        const { msgs, raw } = await take(page);
        cell = await cellOf(page, mouse.s);
        checkEvents(where, msgs, step.events, cell, ms);
        if (step.mouse !== undefined) expect(buttonReports(raw), `${where}: mouse reports (${JSON.stringify(raw)})`).toEqual(step.mouse);
        if (step.terminal !== undefined) expect((await terminalWheels(page)) > 0, `${where}: the terminal got the wheel`).toBe(step.terminal);
        if (step.through !== undefined) expect(await passedThrough(page, step, mouse.s, mouse.x, mouse.y), `${where}: passed through`).toBe(step.through);
      } else if (step.key !== undefined) {
        // Where the keyboard is: the surface that has it, else the terminal.
        // A character typed with Shift on a US keyboard is pressed with it
        // held, as a keyboard would: xterm.js encodes Alt with a key from
        // its key code and Shift, not from the character.
        await take(page);
        const names = { shift: "Shift", ctrl: "Control", alt: "Alt", super: "Meta" } as Record<string, string>;
        const keys = [...(step.keys ?? [])];
        if (/^[A-Z~!@#$%^&*()_+{}|:"<>?]$/.test(step.key) && !keys.includes("shift")) keys.unshift("shift");
        for (const k of keys) await page.keyboard.down(names[k]!);
        await page.keyboard.press(step.key);
        for (const k of [...keys].reverse()) await page.keyboard.up(names[k]!);
        await frames(page, 2);
        const { msgs, raw } = await take(page);
        checkEvents(where, msgs, step.events);
        // xterm.js sends nothing for Meta with an arrow, Home or End (the
        // browser's line keys on a Mac): that such a key went on to the
        // terminal cannot be seen, only that the surface did not use it.
        const silent = keys.includes("super") && /^(Arrow.*|Home|End)$/.test(step.key) && raw === "";
        if (step.terminal !== undefined && !(silent && step.terminal)) expect(raw !== "", `${where}: the program got ${JSON.stringify(step.key)} (${JSON.stringify(raw)})`).toBe(step.terminal);
      } else if (step.send) {
        await take(page);
        await write(page, cmd(step.send, payload(step)));
        const msgs = await sent(page, step.events);
        // A command can cut a drag, or answer a wheel under way, whose pixels
        // are written in cells.
        checkEvents(where, msgs, step.events, cell);
        const replies = msgs.filter((m) => m.get("a") !== "ev");
        if (step.reply === undefined) continue;
        if (step.reply === null) {
          expect(replies, where).toHaveLength(0);
          continue;
        }
        expect(replies.length, where).toBeGreaterThan(0);
        const got = replies[0]!;
        const body = (got.body ?? {}) as Record<string, unknown>;
        for (const [k, v] of Object.entries(step.reply)) {
          // `types` (conformance/README.md): the body decoded as an SDK
          // reads it (`take`), and each field it has is of its type, but
          // those `types` does not name.
          if (k === "types") expect(mistyped(got.body, v as Type, "skip"), `${where}: types, in ${show(got.body)}`).toBeNull();
          // `body`: the fields an `a=ok`'s body must have, equal as values,
          // each of its type (a `Float` a float, as the vectors are read).
          else if (k === "body") {
            expect(got.get("a"), `${where}: a body is an a=ok's`).toBe("ok");
            for (const [f, want] of Object.entries(v as Expected)) {
              if (want === null) expect(body[f], `${where}: body ${f} is absent`).toBeUndefined();
              else expect(body[f], `${where}: body ${f}, in ${show(got.body)}`).toStrictEqual(want);
            }
          } else if (v === null) expect(k === "code" || k === "detail" ? body[k] : got.get(k), `${where}: ${k} is absent`).toBeUndefined();
          else expect(k === "code" || k === "detail" ? body[k] : got.get(k), `${where}: ${k}`).toBe(v);
        }
      } else if (step.write !== undefined) {
        // The program's own bytes (§9.6: mouse reporting, the alternate
        // screen), parsed before the next step.
        await write(page, step.write);
      } else if (step.menu === "shown") {
        // The level the host shows (SPEC §10.7), as the program sent it.
        const got = await page.evaluate(() => (window.hotty as unknown as { addon: { shownMenu(): unknown } }).addon.shownMenu());
        expect(got, `${where}: the level shown`).toEqual(step.expect);
      } else if (step.menu === "pick") {
        await take(page);
        const picked = await page.evaluate((n) => (window.hotty as unknown as { addon: { pick(n: string): boolean } }).addon.pick(n), step.name!);
        const msgs = await sent(page, step.events);
        checkEvents(where, msgs, step.events);
        if (step.events !== undefined) expect(picked, `${where}: picked`).toBe(step.events.length > 0);
      } else if (step.look) {
        const [s, id] = step.look;
        await frames(page, 2);
        if (step.rest) {
          await letRest(page);
          await comeToRest(page, s, id);
        }
        const want = step.expect as { props?: Record<string, unknown>; attrs?: Record<string, unknown>; active?: boolean; ink?: boolean };
        const got = await page.evaluate(([s, id, props]) => (window as unknown as { hotty: { addon: { look(s: string, id: string, props: string[]): { props: Record<string, number | null>; attrs: Record<string, string | null>; active: boolean; ink: boolean } | null } } }).hotty.addon.look(s, id, props), [s, id, Object.keys(want.props ?? {}).filter((k) => !k.startsWith("--hotty-"))] as const);
        expect(got, `${where}: #${id}`).not.toBeNull();
        const [cw, ch] = await cellOf(page, s);
        if (step.rest || step.events !== undefined) {
          const { msgs } = await take(page);
          checkEvents(where, msgs, step.events, [cw, ch], ms);
        }
        for (const [name, v] of Object.entries(want.props ?? {})) {
          const at = got!.props[name];
          if (v === null) expect(at, `${where}: ${name}`).toBeNull();
          else if (v === true) expect(at, `${where}: ${name}`).not.toBeNull();
          else if ((v as { rest?: unknown }).rest !== undefined) {
            const axis = name.endsWith("-x") ? 0 : 1;
            const k = -Math.log(num((v as { rest: unknown }).rest));
            const to = num(released!.translation[axis]) + num(released!.velocity[axis]) / k;
            expect(Math.abs(at! - to), `${where}: ${name} is ${at}, want the rest ${to}`).toBeLessThanOrEqual(1);
          } else {
            const n = v instanceof Float ? v.value : (v as number);
            const [times, within] = /^--hotty-(translate|origin)-x$/.test(name) ? [cw, 1] : /^--hotty-(translate|origin)-y$/.test(name) ? [ch, 1] : [1, 0.01];
            expect(at, `${where}: ${name}`).not.toBeNull();
            expect(Math.abs(at! - n * times), `${where}: ${name} is ${at}, want ${n * times}`).toBeLessThanOrEqual(within);
          }
        }
        for (const [name, v] of Object.entries(want.attrs ?? {})) expect(got!.attrs[name], `${where}: ${name}`).toBe(v);
        if (want.active !== undefined) expect(got!.active, `${where}: active`).toBe(want.active);
        if (want.ink !== undefined) expect(got!.ink, `${where}: ink`).toBe(want.ink);
      } else if (step.inspect) {
        const [s, id] = step.inspect;
        const got = await page.evaluate(([s, id]) => (window as unknown as { hotty: { addon: { inspect(s: string, id: string): unknown } } }).hotty.addon.inspect(s, id), [s, id] as const);
        if (step.expect === null) {
          expect(got, `${where}: #${id}`).toBeNull();
          continue;
        }
        expect(got, `${where}: #${id}`).not.toBeNull();
        for (const [k, v] of Object.entries(step.expect!)) expect((got as Record<string, unknown>)[k], `${where}: #${id} ${k}`).toEqual(v);
      }
    }
  };
}
