// Pacing (SPEC §9.10): a surface placed with pace=1 has its frequent events
// paced by the program's answers. While a surface has its window of rounds
// out, its next drag, move, wheel, gesture, hover, caret, view, fit and
// input are held, and merged, until a command to the surface carries an
// `ack` that covers a round (`a=ready` when nothing changed). The terminal's
// stream, the events with no surface, is paced the same way after an
// `a=edit` with pace=1: its held kind is a held key's repeated `command`,
// merged with `times`. Every other event, and anything the host writes to
// the program's input (`flush`), sends what is held first, for every
// surface and the stream, so a merged event never jumps one.
//
// The pacer counts the events it sends each surface, and the stream, as the
// program's acks count them: every event with the surface's `s` from the
// `a=doc` that creates it, paced or not, a merged event as one. So every
// event the addon sends goes through `pace`.
//
// On a far link one round out bounds the input rate by the round trip, so a
// surface keeps up to a window of rounds out (`Window`, HOST.md §6).
// Locally, or for a program slower than its link, that is one.
//
// Times are milliseconds, always passed in: nothing here reads the clock.

import { HEADING } from "./release.ts";
import { Float, float, type Body, type Value } from "./msgpack.ts";

/** A frame at 60 Hz: the frame of a pacer told none, and the longest it
 * counts (HOST.md §6: a slow display counts 16.7 ms). */
export const DEFAULT_FRAME = 1000 / 60;

/** An event for the program, as the pacer holds and merges it. */
export interface PaceEvent {
  /** The surface; "" for the terminal's stream. */
  s: string;
  /** The kind (`e`). */
  e: string;
  /** The element (`t`); "" for none. */
  t: string;
  detail?: Body;
  /** A touch drag's finger; -1 for none. */
  finger: number;
  /** A `command` that is a held key's repeat (SPEC §10.6). */
  repeat?: boolean;
  /** It goes in the round of the event before it, where that one just
   * went. */
  follows?: boolean;
  /** Called with the surface's count when the event goes, a merged event's
   * every one. */
  marks?: ((count: number) => void)[];
}

/** The kinds a paced surface holds while its window is full. A hover and a
 * move with `out` are never held. */
const HELD = new Set(["drag", "move", "wheel", "gesture", "hover", "caret", "view", "fit", "input", HEADING]);

/** Whether `e` is of a held kind: on a surface, one of HELD; on the stream,
 * a repeated command. */
export function isHeld(e: PaceEvent): boolean {
  if (e.s === "") return e.e === "command" && e.repeat === true;
  if ((e.e === "hover" || e.e === "move") && e.detail?.out === true) return false;
  return HELD.has(e.e);
}

interface Held {
  event: PaceEvent;
  /** How many events it stands for. */
  merged: number;
}

interface Paced {
  /** The rounds out that the program hasn't answered. */
  win: Window;
  held: Held[];
  /** The `t` of the last hover sent, which a merged hover that ends where
   * it began does not repeat. */
  hovered: string;
}

export class Pacer {
  /** How long a frame of the display shows, in ms: a surface sends at most
   * one round a frame while another is out. */
  frame = DEFAULT_FRAME;
  /** When above 0, the most rounds a surface keeps out, as a test keeps it
   * at one (SPEC §16). */
  limit = 0;

  /** The paced surfaces, by name; the stream is "". */
  private readonly surfaces = new Map<string, Paced>();
  /** The events sent each surface, and the stream under "": what an ack
   * counts. */
  private readonly counts = new Map<string, number>();
  /** The surface whose event the last one to be paced was, where it went. */
  private went: string | null = null;
  /** What answers released, to go out first at the next `pace`, counted. */
  private released: PaceEvent[] = [];

  /** Whether surface `s` is paced; "" is the terminal's stream. */
  paced(s: string): boolean {
    return this.surfaces.has(s);
  }

  /** Whether anything is paced, or released and still to go. */
  any(): boolean {
    return this.surfaces.size > 0 || this.released.length > 0;
  }

  /** How many events surface `s` has been sent, "" for the stream: what the
   * program's ack counts. */
  sent(s: string): number {
    return this.counts.get(s) ?? 0;
  }

  /** When the earliest surface holding events may send them without an
   * answer, for a frame to call `pace(at, [])` at; null when none waits on
   * time. Events already released go at the next `pace`, so that is now. */
  next(now: number): number | null {
    if (this.released.length) return now;
    let at: number | null = null;
    for (const s of this.surfaces.values()) {
      if (!s.held.length) continue;
      const t = s.win.next(now, this.frame, this.limit);
      if (t !== null && (at === null || t < at)) at = t;
    }
    return at;
  }

  /** Surface `s` was created (its `a=doc`), or the stream heard a query's
   * reply: its count starts again at 0, with its last ack 0 and no round
   * out. */
  restart(s: string) {
    this.counts.set(s, 0);
    const p = this.surfaces.get(s);
    if (p) p.win.restart();
  }

  /** Surface `s` went: its count and its pacing with it. */
  forget(s: string) {
    this.counts.delete(s);
    this.surfaces.delete(s);
  }

  /** Every surface went; the stream keeps its count and its pacing. */
  forgetSurfaces() {
    for (const s of [...this.surfaces.keys()]) if (s !== "") this.surfaces.delete(s);
    for (const s of [...this.counts.keys()]) if (s !== "") this.counts.delete(s);
  }

  /** Pacing on or off for surface `s` ("" the stream). Off, what it holds
   * goes at the next `pace` as one round that needs no answer. */
  setPaced(now: number, s: string, on: boolean) {
    const p = this.surfaces.get(s);
    if (on) {
      if (!p) this.surfaces.set(s, { win: new Window(), held: [], hovered: "" });
      return;
    }
    if (!p) return;
    this.surfaces.delete(s);
    this.released = this.flushOne(now, s, p, this.released, false);
  }

  /** What surface `s` ("" the stream) holds goes at the next `pace`, as a
   * round: a switch of screen, or an `a=edit` that changes `take`. */
  release(now: number, s: string) {
    const p = this.surfaces.get(s);
    if (p) this.released = this.flushOne(now, s, p, this.released, true);
  }

  /**
   * An answer: a command to surface `s` ("" the stream) with `ack`. It
   * answers every round out that the ack covers, which releases what is
   * held to the next `pace` when the window has room. On a surface that is
   * not paced it does nothing.
   */
  answer(now: number, s: string, ack: number) {
    const p = this.surfaces.get(s);
    if (!p) return;
    p.win.answer(now, this.frame, ack, this.sent(s));
    if (p.held.length && p.win.room(now, this.frame, this.limit)) this.released = this.flushOne(now, s, p, this.released, true);
  }

  /** Everything released and held, at `now`, for what the host writes to
   * the program that must not overtake it: a reply, a key's bytes, a paste,
   * a mouse report. */
  flush(now: number): PaceEvent[] {
    const out = this.released;
    this.released = [];
    return this.flushEvery(now, out);
  }

  /** The events the host made, at `now`, paced: what a paced surface holds
   * stays here until the program answers, or the window has room at a later
   * `pace`. With none, what may go now. */
  pace(now: number, events: readonly PaceEvent[]): PaceEvent[] {
    let out = this.released;
    this.released = [];
    if (this.surfaces.size === 0) {
      for (const e of events) this.emit(out, e);
      return out;
    }
    // What waited out a frame goes now, before anything newer.
    for (const name of this.names()) {
      const p = this.surfaces.get(name)!;
      if (p.held.length && p.win.room(now, this.frame, this.limit)) out = this.flushOne(now, name, p, out, true);
    }
    for (const e of events) {
      const held = isHeld(e);
      // Anything not held goes after what every paced surface and the
      // stream hold, so that order is kept across them.
      if (!held) out = this.flushEvery(now, out);
      const p = this.surfaces.get(e.s);
      if (!p) {
        this.emit(out, e);
        continue;
      }
      const along = e.follows === true && !p.held.length && this.went === e.s;
      this.went = null;
      if (held && !along && (p.held.length || !p.win.room(now, this.frame, this.limit))) {
        hold(p, e);
        continue;
      }
      this.emit(out, e);
      if (e.e === "hover") p.hovered = e.t;
      this.went = e.s;
      p.win.send(now, this.frame, this.limit, this.sent(e.s));
    }
    return out;
  }

  private emit(out: PaceEvent[], e: PaceEvent) {
    const count = this.sent(e.s) + 1;
    this.counts.set(e.s, count);
    out.push(e);
    for (const mark of e.marks ?? []) mark(count);
  }

  private names(): string[] {
    return [...this.surfaces.keys()].sort();
  }

  private flushEvery(now: number, out: PaceEvent[]): PaceEvent[] {
    for (const name of this.names()) {
      const p = this.surfaces.get(name)!;
      if (p.held.length) out = this.flushOne(now, name, p, out, true);
    }
    return out;
  }

  /** What `p` holds, appended to `out` in the order each first came, as a
   * round out when `round` is true. */
  private flushOne(now: number, s: string, p: Paced, out: PaceEvent[], round: boolean): PaceEvent[] {
    if (!p.held.length) return out;
    const before = out.length;
    for (const h of p.held) {
      if (h.event.e === "hover") {
        // Merged back to where the program last heard the pointer is no
        // news.
        if (h.merged > 1 && h.event.t === p.hovered) continue;
        p.hovered = h.event.t;
      }
      this.emit(out, h.event);
    }
    p.held = [];
    if (round && out.length > before) p.win.send(now, this.frame, this.limit, this.sent(s));
    return out;
  }
}

/** Holds `e` on `p`: merged into the newest event held for its finger when
 * that one is of its kind and element, with the same modifiers (SPEC
 * §9.10), else after it. */
function hold(p: Paced, e: PaceEvent) {
  for (let i = p.held.length - 1; i >= 0; i--) {
    const h = p.held[i]!;
    if (h.event.finger !== e.finger) continue;
    if (mergeable(h.event, e)) {
      const marks = [...(h.event.marks ?? []), ...(e.marks ?? [])];
      h.event = merge(h.event, e);
      if (marks.length) h.event = { ...h.event, marks };
      h.merged++;
      return;
    }
    break;
  }
  p.held.push({ event: e, merged: 1 });
}

/** Whether `next` merges into `h`: the same kind and element with the same
 * modifiers, a wheel of the same precision, a repeat of the same command
 * and key; or a caret into its field's input. */
export function mergeable(h: PaceEvent, next: PaceEvent): boolean {
  if (h.e === "input" && next.e === "caret") return h.t === next.t;
  if (h.e === "hover" && next.e === "hover") return true; // a hover says a state, whatever its element
  if (h.e !== next.e || h.t !== next.t || h.detail?.mods !== next.detail?.mods) return false;
  if (h.e === "wheel") return h.detail?.precise === next.detail?.precise;
  if (h.e === "command") return h.detail?.name === next.detail?.name && h.detail?.key === next.detail?.key;
  return true;
}

/** `next` merged into `h`: a precise drag's points add up, with their
 * pressures while every one has one, a wheel's moves sum, a command's times
 * add up, a caret becomes its input's selection, and of everything else the
 * last one stands. */
export function merge(h: PaceEvent, next: PaceEvent): PaceEvent {
  const a = h.detail ?? {};
  const b = next.detail ?? {};
  if (h.e === "input" && next.e === "caret") return { ...h, detail: { ...a, sel: b.sel } };
  if (h.e === "drag") {
    const d: Record<string, Value | null | undefined> = { ...b };
    if (Array.isArray(a.pts)) d.pts = [...(a.pts as Value[]), ...((b.pts as Value[] | undefined) ?? [])];
    d.pressure = Array.isArray(a.pressure) && Array.isArray(b.pressure) ? [...(a.pressure as Value[]), ...(b.pressure as Value[])] : undefined;
    return { ...next, detail: d };
  }
  if (h.e === "wheel") {
    const sum = (k: string) => float(Math.round((((a[k] as Float | undefined)?.value ?? 0) + ((b[k] as Float | undefined)?.value ?? 0)) * 100) / 100);
    return { ...next, detail: { ...b, dx: sum("dx"), dy: sum("dy") } };
  }
  if (h.e === "command") {
    const times = (x: Value | null | undefined) => Math.max(typeof x === "number" ? x : 1, 1);
    return { ...next, detail: { ...b, times: times(a.times) + times(b.times) } };
  }
  return next;
}

/** How many latencies the base is taken over, and how many of the quickest
 * it leaves out once it has them all (HOST.md §6). */
const LATENCY_COUNT = 32;
const QUICKEST_LEFT_OUT = 3;
/** How many paces the median is taken over, and how many it needs: one slow
 * read is not the program's pace. */
const PACE_COUNT = 8;
const PACES_TRUSTED = 3;
/** The most rounds out. */
const WINDOW_MAX = 16;
/** When a pace is old enough to be measured again, in ms. */
const GAP_STALE = 5000;

interface Round {
  at: number;
  /** The surface's count with the round's last event. */
  end: number;
  /** Whether the window was full with it. */
  full: boolean;
}

/**
 * The rounds a surface has out, and how many it may have (HOST.md §6).
 *
 * Each round ends at a count of the surface's events, and an answer's ack
 * answers every round it covers: the count pairs them exactly, however the
 * program reads and writes. A round's latency is from when it went to the
 * answer that covers it. The window is that latency lately over the
 * program's pace, or a frame if that is longer: a far link holds that many
 * rounds, and more would only queue in the program. The pace is measured
 * from rounds out together: the gap between two answers while rounds waited
 * for the second is how fast the program reads them (the median of the
 * latest). With no pace measured lately, the window is the latency over a
 * frame (two at least, so a round that waits shows), or one if the latency
 * is under a frame. It grows by one on an answer to a round that went while
 * the window was full, and only then, and shrinks at once. A round out
 * stays out until an answer covers it.
 */
export class Window {
  /** The rounds out, oldest first. */
  sentRounds: Round[] = [];
  /** The highest ack heard. */
  private acked = 0;
  /** The rounds that may be out; 0 counts as 1. */
  private w = 0;
  private latencies: number[] = [];
  private paces: number[] = [];
  private gap = 0;
  private gapAt = 0;
  private hasGap = false;
  /** When the last answer came, and whether its round waited at the
   * program. */
  private lastAt: number | null = null;
  private waited = false;

  /** The rounds that may be out, at least 1. */
  get size(): number {
    return Math.max(this.w, 1);
  }

  /** Counting starts again: no round out, the last ack 0. */
  restart() {
    this.acked = 0;
    this.sentRounds = [];
  }

  private most(limit: number): number {
    return limit > 0 ? Math.min(this.size, limit) : this.size;
  }

  /** Whether a round may go at `now`: fewer than the window are out, and
   * while one is, the gate passed since the last went. */
  room(now: number, frame: number, limit = 0): boolean {
    const n = this.sentRounds.length;
    if (n === 0) return true;
    return n < this.most(limit) && since(now, this.sentRounds[n - 1]!.at) >= this.gate(frame);
  }

  /** How far apart rounds go while one is out: a frame, or the round trip
   * when it is shorter, so a near program that answers in less than a
   * frame isn't held for one. Never under a quarter frame: what comes at
   * once is one round. */
  private gate(frame: number): number {
    if (!this.latencies.length) return frame;
    return Math.max(Math.min(frame, this.base()), frame / 4);
  }

  /** The earliest `room` may be true without an answer: now with nothing
   * out, the gate after the last round with room in the window; null when
   * only an answer can make room. */
  next(now: number, frame: number, limit = 0): number | null {
    const n = this.sentRounds.length;
    if (n === 0) return now;
    if (n < this.most(limit)) return this.sentRounds[n - 1]!.at + this.gate(frame);
    return null;
  }

  /** Events went at `now`, the surface's count at `end` after them: a
   * round, or part of the last one when it went within the gate. */
  send(now: number, frame: number, limit: number, end: number) {
    if (end <= this.acked) return; // answered already: an ack past what was sent
    const n = this.sentRounds.length;
    if (n > 0 && since(now, this.sentRounds[n - 1]!.at) < this.gate(frame)) {
      this.sentRounds[n - 1]!.end = end;
      return;
    }
    this.sentRounds.push({ at: now, end, full: n + 1 >= this.most(limit) });
  }

  /** An answer at `now` with its ack: it answers every round out the ack
   * covers, and one past `sent`, the surface's count, covers them all. An
   * ack no greater than the last answers nothing. Returns whether the
   * window changed. */
  answer(now: number, frame: number, ack: number, sent: number): boolean {
    ack = Math.min(ack, sent); // past what was sent is all of it, and kept as that
    if (ack <= this.acked) return false;
    this.acked = ack;
    let n = 0;
    while (n < this.sentRounds.length && this.sentRounds[n]!.end <= ack) n++;
    if (n === 0) return false;
    const answered = this.sentRounds.slice(0, n);
    this.sentRounds = this.sentRounds.slice(n);
    let full = false;
    for (const r of answered) {
      this.latencies = push(this.latencies, since(now, r.at), LATENCY_COUNT);
      full ||= r.full;
    }
    // A round waited at the program when its latency passes the base by
    // more than half a frame. Between two answers whose rounds both
    // waited, the program was busy: their gap is its pace. A round that
    // went while the window was full and did not wait was read at once: 0.
    // Any other gap is the host's own spacing, which says nothing of the
    // program. The median of the latest needs a few, so one slow read, or
    // a late answer on a jittery link, does not set the pace.
    const waited = since(now, answered[0]!.at) > this.base() + frame / 2;
    const sample = this.lastAt !== null && waited && this.waited ? since(now, this.lastAt) : full && !waited ? 0 : null;
    this.waited = waited;
    if (sample !== null) {
      this.paces = push(this.paces, sample, PACE_COUNT);
      if (this.paces.length >= PACES_TRUSTED) {
        const sorted = [...this.paces].sort((x, y) => x - y);
        this.gap = sorted[Math.floor(sorted.length / 2)]!;
        this.gapAt = now;
        this.hasGap = true;
      }
    }
    this.lastAt = now;
    const target = this.target(now, frame);
    const next = full ? Math.min(target, this.size + 1) : Math.min(target, this.size);
    if (next === this.w) return false;
    this.w = next;
    return true;
  }

  /** The answer latency: the shortest of the latest, but the quickest few
   * once there are all of them. */
  base(): number {
    if (!this.latencies.length) return 0;
    const sorted = [...this.latencies].sort((x, y) => x - y);
    return sorted[sorted.length >= LATENCY_COUNT ? QUICKEST_LEFT_OUT : 0]!;
  }

  private target(now: number, frame: number): number {
    const base = this.base();
    const over = (d: number, least: number) => {
      const v = Math.round(base / d);
      if (!(v >= least)) return least;
      return Math.min(v, WINDOW_MAX);
    };
    // A program that keeps up has a round waiting while it renders the
    // last, as it would unpaced: it never waits for the host.
    // The pace counts as a frame at least: a program that keeps up reads
    // each round as it comes.
    if (this.hasGap && since(now, this.gapAt) < GAP_STALE) return over(Math.max(this.gap, frame), this.gap <= frame ? 2 : 1);
    return over(frame, 2);
  }
}

/** `xs` with `x` after them, the last `n` kept. */
function push(xs: number[], x: number, n: number): number[] {
  const out = [...xs, x];
  return out.length > n ? out.slice(out.length - n) : out;
}

/** now − at, never negative. */
function since(now: number, at: number): number {
  return Math.max(now - at, 0);
}

/** An `ack` (SPEC §9.10): a whole number from 0 to 2^53 − 1 in decimal,
 * without leading zeros; null for anything else. */
export function readAck(v: string): number | null {
  if (!/^(0|[1-9][0-9]*)$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}
