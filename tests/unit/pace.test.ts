// Pacing (SPEC §9.10, HOST.md §6): what a paced surface holds and merges,
// how answers pair with rounds by their count, and the window's estimate.
// The browser's side, and the vectors, are in the e2e tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_FRAME, merge, Pacer, readAck, Window, type PaceEvent } from "../../src/pace.ts";
import { Float, float } from "../../src/msgpack.ts";

const frame = DEFAULT_FRAME;

/** The window over the last 2 s of `run` ms (its median: a window probes up
 * and back), rounds sent whenever there is room, at most one a frame, to a
 * program `oneway` ms away that reads every round arrived, handles them in
 * `service(at)` ms, and answers once; and the longest a round waited in
 * it. */
function settle(oneway: number, run: number, service: (at: number) => number, jitter: (k: number) => number = () => 0): [number, number] {
  type Arrival = { at: number; count: number };
  const w = new Window();
  let arriving: Arrival[] = [];
  let answers: Arrival[] = [];
  let busyUntil = 0;
  let worst = 0;
  let count = 0;
  let reads = 0;
  const windows: number[] = [];
  for (let now = 0; now < run; now++) {
    while (answers.length && answers[0]!.at <= now) {
      w.answer(now, frame, answers[0]!.count, count);
      answers = answers.slice(1);
    }
    if (now >= busyUntil && arriving.length && arriving[0]!.at <= now) {
      // Everything arrived is read at once; the oldest waited longest.
      worst = Math.max(worst, now - arriving[0]!.at);
      let read = 0;
      while (arriving.length && arriving[0]!.at <= now) {
        read = arriving[0]!.count;
        arriving = arriving.slice(1);
      }
      busyUntil = now + service(now);
      reads++;
      // The link keeps order: a late answer holds those behind it.
      let back = busyUntil + oneway + jitter(reads);
      const last = answers.at(-1);
      if (last && last.at > back) back = last.at;
      answers.push({ at: back, count: read });
    }
    if (w.room(now, frame)) {
      count++;
      w.send(now, frame, 0, count);
      arriving.push({ at: now + oneway, count });
    }
    if (now + 2000 >= run) windows.push(w.size);
  }
  windows.sort((a, b) => a - b);
  return [windows[Math.floor(windows.length / 2)]!, worst];
}

/** Up to `max` ms late each way back, the same lateness for the same read. */
const late = (max: number) => (k: number) => Number((BigInt(k) * 2_654_435_761n) % BigInt(max + 1));

test("one slow read does not hold a far window shut", () => {
  const [w] = settle(80, 2000, (at) => (at >= 300 && at < 310 ? 120 : 4));
  assert.ok(w >= 9 && w <= 11, String(w));
});

test("a jittery far link is not the program's pace", () => {
  const [w] = settle(80, 5000, () => 4, late(20));
  assert.ok(w >= 8, String(w));
});

test("a link jittering past two frames is not the program's pace", () => {
  // Answers that come late together with the ones behind them are the
  // link's, not the program's: the window still fills the link.
  let [w] = settle(80, 8000, () => 4, late(40));
  assert.ok(w >= 9 && w <= 11, String(w));
  [w] = settle(20, 8000, () => 4, late(40));
  assert.equal(w, 3);
});

test("a far window grows back once the program keeps up", () => {
  // 50 ms a read for 2 s, then 3 ms: answers that no longer wait are the
  // program keeping up, though they come as the host sent.
  const service = (at: number) => (at < 2000 ? 50 : 3);
  let [w] = settle(80, 5000, service);
  assert.ok(w >= 9 && w <= 11, String(w));
  [w] = settle(80, 5000, service, late(20));
  assert.ok(w >= 9 && w <= 11, String(w));
});

test("a far window shrinks once the program slows", () => {
  const [w, worst] = settle(80, 5000, (at) => (at < 2000 ? 3 : 50));
  assert.ok(w >= 3 && w <= 5, String(w));
  assert.ok(worst < 50 * 2 + 17, String(worst));
});

test("a near program is not held a frame", () => {
  const w = new Window();
  for (let k = 0; k < 40; k++) {
    w.send(4 * k, frame, 0, k + 1);
    w.answer(4 * k + 4, frame, k + 1, k + 1);
  }
  w.send(200, frame, 0, 41);
  assert.ok(w.room(205, frame));
});

test("what goes in one frame is one round", () => {
  const w = new Window();
  for (let i = 0; i < 4; i++) w.send(i, frame, 0, i + 1);
  w.answer(11, frame, 4, 4);
  assert.ok(w.room(12, frame));
});

test("one answer covers every round its ack does", () => {
  const w = new Window();
  w.send(0, frame, 0, 1);
  w.answer(11, frame, 1, 1);
  w.send(20, frame, 0, 2);
  w.send(40, frame, 0, 3);
  // An ack within the first answers only it; one no greater than the last
  // answers nothing.
  w.answer(50, frame, 2, 3);
  w.answer(51, frame, 2, 3);
  assert.deepEqual(w.sentRounds.map((r) => r.end), [3]);
  // One past what was sent answers all of it.
  w.answer(52, frame, 9, 3);
  assert.equal(w.sentRounds.length, 0);
});

test("a round out stays out until an ack covers it", () => {
  const w = new Window();
  w.send(0, frame, 0, 1);
  w.answer(11, frame, 1, 1);
  w.send(20, frame, 0, 2);
  w.send(40, frame, 0, 3);
  assert.ok(!w.room(5000, frame));
  assert.equal(w.next(5000, frame), null);
});

test("sparse rounds do not grow the window", () => {
  const w = new Window();
  for (let k = 0; k < 40; k++) {
    if (w.room(200 * k, frame)) w.send(200 * k, frame, 0, k + 1);
    w.answer(200 * k + 163, frame, k + 1, k + 1);
  }
  assert.ok(w.size <= 2, String(w.size));
});

test("a near program that keeps up has a round waiting", () => {
  assert.equal(settle(1, 3000, () => 3)[0], 2);
});

test("a near slow program has one round out", () => {
  assert.equal(settle(1, 3000, () => 50)[0], 1);
});

test("a program slower than its link queues at most a round", () => {
  const [w, worst] = settle(20, 5000, () => 60);
  assert.ok(w <= 2, String(w));
  assert.ok(worst < 60 * 2 + 17, String(worst));
});

test("a far program that keeps up fills the link a round a frame", () => {
  const [w] = settle(80, 5000, () => 3);
  assert.ok(w >= 9 && w <= 11, String(w));
});

test("a far slow program gets what the link holds at its pace", () => {
  const [w, worst] = settle(80, 5000, () => 50);
  assert.ok(w >= 3 && w <= 5, String(w));
  assert.ok(worst < 50 * 2 + 17, String(worst));
});

const drag = (s: string, t: string, c: number, finger = -1): PaceEvent => ({ s, e: "drag", t, finger, detail: { c, r: 0, x: c, y: 1 } });
const wheel = (s: string, dx: number, dy: number): PaceEvent => ({ s, e: "wheel", t: "w", finger: -1, detail: { dx: float(dx), dy: float(dy), c: 0, r: 0, precise: true } });
const kinds = (es: PaceEvent[]) => es.map((e) => `${e.e}:${e.t}`).join(" ");
const col = (e: PaceEvent | undefined) => e?.detail?.c;

function paced(...surfaces: string[]): Pacer {
  const p = new Pacer();
  for (const s of surfaces) {
    p.restart(s);
    p.setPaced(0, s, true);
  }
  return p;
}

test("held events merge into the newest held only, until the program answers", () => {
  const p = paced("s");
  assert.ok(p.paced("s") && p.any());
  assert.equal(kinds(p.pace(0, [drag("s", "a", 1)])), "drag:a");
  // The drag of b goes after the wheels, and the drag of a after it does
  // not merge into the first.
  assert.deepEqual(p.pace(1, [drag("s", "a", 2), drag("s", "a", 3), wheel("s", 1, 2), wheel("s", 3, 4), drag("s", "b", 4), drag("s", "a", 5)]), []);
  p.answer(10, "s", p.sent("s"));
  const out = p.pace(10, []);
  assert.equal(kinds(out), "drag:a wheel:w drag:b drag:a");
  assert.equal(col(out[0]), 3);
  assert.equal((out[1]!.detail!.dx as Float).value, 4);
  assert.equal((out[1]!.detail!.dy as Float).value, 6);
  assert.equal(p.sent("s"), 5);
});

test("an event not of a held kind sends what is held first; one of no paced surface goes as it comes", () => {
  const p = paced("s");
  p.pace(0, [drag("s", "a", 1)]);
  const out = p.pace(1, [drag("s", "a", 2), drag("t", "a", 9), { s: "s", e: "click", t: "k", finger: -1 }]);
  assert.equal(kinds(out), "drag:a drag:a click:k");
  assert.equal(out[0]!.s, "t");
  assert.equal(out[1]!.s, "s");
  assert.equal(col(out[1]), 2);
});

test("fingers are held apart", () => {
  const p = paced("s");
  p.pace(0, [drag("s", "a", 1)]);
  p.pace(1, [drag("s", "a", 2, 0), drag("s", "a", 3, 1), drag("s", "a", 4, 0)]);
  p.answer(10, "s", p.sent("s"));
  const out = p.pace(10, []);
  assert.deepEqual(out.map((e) => [e.finger, col(e)]), [[0, 4], [1, 3]]);
});

test("a precise drag's points add up, with their pressures while every one has one", () => {
  const pt = (c: number, ms: number, pressure?: number): PaceEvent => ({
    s: "s", e: "drag", t: "a", finger: -1,
    detail: { c, r: 0, x: c, y: 1, pts: [[c, 1, ms]], pressure: pressure === undefined ? undefined : [float(pressure)] },
  });
  const p = paced("s");
  p.pace(0, [{ s: "s", e: "dragstart", t: "a", finger: -1 }]);
  p.pace(1, [pt(1, 16, 0.5)]);
  p.pace(2, [pt(2, 32, 0.75)]);
  p.answer(20, "s", p.sent("s"));
  let out = p.pace(20, []);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0]!.detail!.pts, [[1, 1, 16], [2, 1, 32]]);
  assert.deepEqual((out[0]!.detail!.pressure as Float[]).map((f) => f.value), [0.5, 0.75]);
  p.pace(21, [pt(3, 40, 1)]);
  p.pace(22, [pt(4, 42)]);
  p.pace(23, [pt(5, 50, 1)]);
  out = p.pace(24, [{ s: "s", e: "dragend", t: "a", finger: -1, detail: { c: 6, pts: [[6, 1, 52]] } }]);
  assert.equal(kinds(out), "drag:a dragend:a");
  assert.deepEqual(out[0]!.detail!.pts, [[3, 1, 40], [4, 1, 42], [5, 1, 50]]);
  assert.equal(out[0]!.detail!.pressure, undefined);
});

test("held events wait for an ack that covers their round", () => {
  const p = paced("s");
  p.limit = 1;
  p.pace(0, [drag("s", "a", 1)]);
  p.answer(10, "s", p.sent("s"));
  p.pace(30, [drag("s", "a", 2)]);
  assert.deepEqual(p.pace(31, [drag("s", "a", 3)]), []);
  assert.deepEqual(p.pace(2000, []), []);
  // An ack of the round before answers nothing.
  p.answer(2001, "s", 1);
  assert.deepEqual(p.pace(2002, []), []);
  p.answer(2003, "s", 2);
  const out = p.pace(2003, []);
  assert.equal(out.length, 1);
  assert.equal(col(out[0]), 3);
});

test("pacing off releases what is held as a round that needs no answer", () => {
  const p = paced("s");
  p.pace(0, [drag("s", "a", 1)]);
  p.pace(1, [drag("s", "a", 2)]);
  p.answer(2, "s", 1);
  const out = p.pace(3, [drag("s", "a", 3)]);
  assert.equal(kinds(out), "drag:a");
  assert.equal(col(out[0]), 2);
  p.setPaced(4, "s", false);
  assert.ok(!p.paced("s") && p.any());
  const after = p.pace(4, [drag("s", "a", 4)]);
  assert.deepEqual(after.map(col), [3, 4]);
  assert.ok(!p.any());
  // An answer to a surface not paced does nothing.
  p.answer(5, "s", p.sent("s"));
  p.answer(5, "", 0);
});

test("merge: a wheel without moves, and a hover out, stand as the last", () => {
  const h: PaceEvent = { s: "s", e: "hover", t: "a", finger: -1, detail: { c: 1, r: 0 } };
  assert.deepEqual(merge(h, { s: "s", e: "hover", t: "", finger: -1, detail: { out: true } }).detail, { out: true });
  const w = merge({ s: "s", e: "wheel", t: "w", finger: -1 }, wheel("s", 1, 2));
  assert.equal((w.detail!.dx as Float).value, 1);
  assert.equal((w.detail!.dy as Float).value, 2);
});

test("next is when held events may go", () => {
  const p = new Pacer();
  assert.equal(p.next(0), null);
  p.restart("s");
  p.setPaced(0, "s", true);
  p.pace(0, [drag("s", "a", 1)]);
  p.pace(1, [drag("s", "a", 2)]);
  // One round out and no latency yet: only an answer makes room.
  assert.equal(p.next(1), null);
  p.answer(10, "s", p.sent("s"));
  assert.equal(p.next(10), 10);
  assert.equal(p.pace(10, []).length, 1);
  p.pace(11, [drag("s", "a", 3)]);
  const at = p.next(11);
  assert.ok(at !== null && at > 11, String(at));
  assert.deepEqual(p.pace(at - 0.001, []), []);
  const out = p.pace(at, []);
  assert.equal(out.length, 1);
  assert.equal(col(out[0]), 3);
});

test("an event of no paced surface goes after what is held", () => {
  const p = paced("x");
  assert.equal(kinds(p.pace(0, [drag("x", "c", 1)])), "drag:c");
  assert.deepEqual(p.pace(0, [drag("x", "c", 2)]), []);
  assert.equal(kinds(p.pace(0, [{ s: "", e: "command", t: "", finger: -1, detail: { name: "undo" } }])), "drag:c command:");
});

test("counts start at the doc that creates a surface; every surface going keeps the stream's", () => {
  const p = new Pacer();
  p.pace(0, [drag("s", "a", 1), drag("s", "a", 2)]);
  assert.equal(p.sent("s"), 2);
  p.forget("s");
  p.restart("s");
  p.pace(0, [drag("s", "a", 3), { s: "", e: "caps", t: "", finger: -1 }]);
  assert.equal(p.sent("s"), 1);
  assert.equal(p.sent(""), 1);
  p.forgetSurfaces();
  assert.equal(p.sent("s"), 0);
  assert.equal(p.sent(""), 1);
});

test("held repeats merge with times; a key that is no repeat sends them first", () => {
  const p = paced("");
  const cmd = (name: string, key: string, repeat = false): PaceEvent => ({ s: "", e: "command", t: "", finger: -1, repeat, detail: { name, key } });
  assert.equal(p.pace(0, [cmd("undo", "ctrl+z")]).length, 1);
  assert.deepEqual(p.pace(1, [cmd("undo", "ctrl+z", true), cmd("undo", "ctrl+z", true), cmd("undo", "ctrl+z", true), cmd("redo", "ctrl+y", true)]), []);
  p.answer(10, "", p.sent(""));
  const out = p.pace(10, []);
  assert.deepEqual(out.map((e) => [e.detail!.name, e.detail!.times]), [["undo", 3], ["redo", undefined]]);
  p.pace(11, [cmd("undo", "ctrl+z", true)]);
  const next = p.pace(12, [cmd("redo", "ctrl+y")]);
  assert.deepEqual(next.map((e) => e.detail!.name), ["undo", "redo"]);
});

test("an out is never held", () => {
  const p = paced("s");
  const move = (c: number): PaceEvent => ({ s: "s", e: "move", t: "m", finger: -1, detail: { c, r: 0 } });
  p.pace(0, [move(1)]);
  const out = p.pace(1, [move(2), { s: "s", e: "move", t: "m", finger: -1, detail: { out: true } }, { s: "s", e: "hover", t: "", finger: -1, detail: { out: true } }]);
  assert.equal(kinds(out), "move:m move:m hover:");
  assert.equal(out[1]!.detail!.out, true);
});

test("a caret merges into its input, and flush releases everything", () => {
  const p = paced("s");
  p.pace(0, [drag("s", "a", 1)]);
  p.pace(1, [{ s: "s", e: "input", t: "f", finger: -1, detail: { value: "ab", rev: 1 } }, { s: "s", e: "caret", t: "f", finger: -1, detail: { sel: [1, 2], rev: 1 } }]);
  const out = p.flush(2);
  assert.equal(kinds(out), "input:f");
  assert.deepEqual(out[0]!.detail, { value: "ab", rev: 1, sel: [1, 2] });
  assert.equal(p.sent("s"), 2);
});

test("hovers merge across elements; one back where the program last heard is not sent", () => {
  const p = paced("s");
  const hover = (t: string): PaceEvent => ({ s: "s", e: "hover", t, finger: -1, detail: { c: 0, r: 0 } });
  p.pace(0, [hover("a")]);
  p.pace(1, [hover("b"), hover("c")]);
  p.answer(10, "s", p.sent("s"));
  assert.equal(kinds(p.pace(10, [])), "hover:c");
  p.pace(11, [hover("d"), hover("c")]);
  p.answer(20, "s", p.sent("s"));
  assert.deepEqual(p.pace(20, []), []);
  assert.equal(p.sent("s"), 2);
});

test("counts restart with no round out; an over-ack is kept as the count sent", () => {
  const p = paced("s");
  p.limit = 1;
  p.pace(0, [drag("s", "a", 1)]);
  p.answer(10, "s", 50);
  p.pace(30, [drag("s", "a", 2)]);
  p.pace(31, [drag("s", "a", 3)]);
  p.answer(40, "s", 2);
  assert.equal(p.pace(40, []).length, 1);
  // Deleted and created again, the surface counts from 0 with nothing out.
  p.forget("s");
  p.restart("s");
  p.setPaced(41, "s", true);
  assert.equal(p.pace(42, [drag("s", "a", 4)]).length, 1);
  assert.equal(p.sent("s"), 1);
  // The stream counts from each reply to a query.
  p.pace(43, [{ s: "", e: "caps", t: "", finger: -1 }]);
  p.restart("");
  assert.equal(p.sent(""), 0);
});

test("ack: a whole number from 0 to 2^53 − 1 in decimal, without leading zeros", () => {
  assert.equal(readAck("0"), 0);
  assert.equal(readAck("42"), 42);
  assert.equal(readAck("9007199254740991"), 9007199254740991);
  for (const v of ["", "x", "-1", "+1", "1.5", "0x1", "07", "00", " 1", "1e3", "9007199254740992"]) assert.equal(readAck(v), null, v);
});
