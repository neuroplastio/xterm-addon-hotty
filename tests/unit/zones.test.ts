// Input zones (SPEC §9.13): the list a program sends, which zone takes
// what at a cell, and what a zone that moved or changed still asks for. The
// browser's side, and the vectors, are in the e2e tests (zones.spec.ts,
// conformance.spec.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { float, Writer, type Body } from "../../src/msgpack.ts";
import { MAX_ZONES, readZones, stillAsks, zoneAt, ZoneGesture, ZoneSwipe, type ZoneOut } from "../../src/zones.ts";

const body = (areas: unknown[]) => new Writer().body({ areas } as Body);
const zone = (more: Record<string, unknown>) => ({ id: "z", c: 0, r: 0, w: 1, h: 1, ...more });

/** `{"areas": [{"id": "z", "c": n, "r": 0, "w": 1, "h": 1, "swipe": true}]}`
 * with `c` a uint64, which the addon's writer refuses past 2^53 − 1. */
function wideC(n: bigint): Uint8Array {
  const head = [0x81, 0xa5, ...Buffer.from("areas"), 0x91, 0x86, 0xa2, ...Buffer.from("id"), 0xa1, ...Buffer.from("z"), 0xa1, ...Buffer.from("c"), 0xcf];
  const c = new Uint8Array(8);
  new DataView(c.buffer).setBigUint64(0, n);
  const tail = [0xa1, ...Buffer.from("r"), 0x00, 0xa1, ...Buffer.from("w"), 0x01, 0xa1, ...Buffer.from("h"), 0x01, 0xa5, ...Buffer.from("swipe"), 0xc3];
  return Uint8Array.from([...head, ...c, ...tail]);
}

test("a list reads each zone, with false and empty opt-ins absent and fields it does not know left alone", () => {
  assert.deepEqual(readZones(new Uint8Array()), []);
  assert.deepEqual(readZones(body([])), []);
  assert.deepEqual(readZones(body([zone({ swipe: true, later: "x" }), { id: "w", c: 2, r: 1, w: 20, h: 10, gesture: true, wheel: [8, 4] }])), [
    { id: "z", c: 0, r: 0, w: 1, h: 1, swipe: true, gesture: false, wheel: [] },
    { id: "w", c: 2, r: 1, w: 20, h: 10, swipe: false, gesture: true, wheel: [8, 4] },
  ]);
  // Origins and spans as large as an SDK's int: off the screen, clipped.
  const far = 2 ** 53 - 1;
  assert.equal(readZones(body([zone({ c: far, r: far, w: far, h: far, wheel: [15] })]))[0]!.w, far);
  assert.equal(readZones(wideC(BigInt(far)))[0]!.c, far);
});

test("a bad list is refused whole", () => {
  const bad = [
    [zone({})], // asks for nothing
    [zone({ swipe: false, wheel: [] })],
    [zone({ swipe: 1 })],
    [zone({ gesture: "yes" })],
    [zone({ wheel: 8 })],
    [zone({ wheel: [0] })],
    [zone({ wheel: [16] })],
    [zone({ wheel: [8, 8] })],
    [zone({ wheel: [float(8)] })],
    [zone({ swipe: true, id: "a:b" })],
    [zone({ swipe: true, id: "" })],
    [zone({ swipe: true, id: "x".repeat(65) })],
    [zone({ swipe: true, c: -1 })],
    [zone({ swipe: true, w: 0 })],
    [zone({ swipe: true, h: float(1) })],
    [zone({ swipe: true }), zone({ wheel: [1] })], // the same id twice
    Array.from({ length: MAX_ZONES + 1 }, (_, i) => zone({ id: `z${i}`, swipe: true })),
  ];
  for (const list of bad) assert.throws(() => readZones(body(list)), Error, JSON.stringify(list).slice(0, 80));
  assert.doesNotThrow(() => readZones(body(Array.from({ length: MAX_ZONES }, (_, i) => zone({ id: `z${i}`, swipe: true })))));
  assert.throws(() => readZones(wideC(2n ** 53n)));
  assert.throws(() => readZones(new Writer().body({ zones: [] } as Body)));
  assert.throws(() => readZones(Uint8Array.of(0x90)));
});

test("at a cell, the last zone that asks for that input; a wheel by its exact mask", () => {
  const list = readZones(body([
    { id: "work", c: 2, r: 1, w: 20, h: 10, gesture: true, wheel: [8] },
    { id: "head", c: 3, r: 2, w: 8, h: 1, swipe: true },
    { id: "ctrl", c: 2, r: 1, w: 4, h: 4, wheel: [4] },
  ]));
  assert.equal(zoneAt(list, 7, 2, "swipe")?.id, "head");
  assert.equal(zoneAt(list, 7, 2, "gesture")?.id, "work");
  assert.equal(zoneAt(list, 7, 2, ["wheel", 8])?.id, "work");
  assert.equal(zoneAt(list, 3, 2, ["wheel", 4])?.id, "ctrl");
  assert.equal(zoneAt(list, 3, 2, ["wheel", 12]), null);
  assert.equal(zoneAt(list, 7, 3, "swipe"), null);
  assert.equal(zoneAt(list, 22, 1, "gesture"), null);
  assert.equal(zoneAt(list, 21, 10, "gesture")?.id, "work");
  assert.equal(stillAsks(list, "head", "swipe"), true);
  assert.equal(stillAsks(list, "head", "gesture"), false);
  assert.equal(stillAsks(list, "gone", "swipe"), false);
});

/** A frame source the test runs by hand. */
function out() {
  const sent: [string, string, Body][] = [];
  let frames: (() => void)[] = [];
  const o: ZoneOut = {
    emit: (kind, id, detail) => sent.push([kind, id, detail]),
    cell: (x, y) => [Math.floor(x / 10), Math.floor(y / 20)],
    origin: () => [0, 0],
    frame: (f) => frames.push(f),
    cancelFrame: () => {
      frames = [];
    },
  };
  const frame = () => {
    const now = frames;
    frames = [];
    for (const f of now) f();
  };
  const plain = () => sent.splice(0).map(([k, id, d]) => [k, id, JSON.parse(JSON.stringify(d, (_k, v) => (v && typeof v === "object" && "value" in v ? v.value : v)))]);
  return { o, frame, plain };
}

test("a swipe: start at zero, one signed update a frame, its last delta in one end, and a cut once, where it got to", () => {
  const { o, frame, plain } = out();
  const s = new ZoneSwipe("head", [7, 2], "touch", o);
  s.update(-3, 0);
  s.update(-88.5, 2);
  frame();
  s.update(0, 0);
  frame();
  s.update(0, 0);
  frame();
  s.update(5, 1);
  s.end(6, 1, [0.12345, -0.5]);
  frame();
  s.cut();
  const at = { c: 7, r: 2, pointer: "touch" };
  assert.deepEqual(plain(), [
    ["swipestart", "head", { ...at, translation: [0, 0] }],
    ["swipe", "head", { ...at, translation: [-88.5, 2] }],
    ["swipe", "head", { ...at, translation: [0, 0] }],
    ["swipeend", "head", { ...at, translation: [6, 1], velocity: [0.123, -0.5] }],
  ]);
  const c = new ZoneSwipe("head", [1, 1], "touch", o);
  c.update(4, 0);
  c.cut();
  c.end(9, 9);
  frame();
  assert.deepEqual(plain().slice(1), [["swipeend", "head", { c: 1, r: 1, pointer: "touch", translation: [4, 0], cut: true }]]);
  const d = new ZoneSwipe("head", [1, 1], "touch", o);
  d.discard();
  d.cut();
  assert.deepEqual(plain().map(([k]) => k), ["swipestart"]);
});

test("a gesture: the start's centre, the current centre after, the origin on the screen, and a cut", () => {
  const { o, frame, plain } = out();
  const g = new ZoneGesture("work", o);
  g.start([{ x: 30, y: 70 }, { x: 110, y: 70 }], undefined);
  g.move([{ x: 30, y: 70 }, { x: 70, y: 70 }]);
  frame();
  g.end();
  g.end(true);
  assert.deepEqual(plain(), [
    ["gesturestart", "work", { c: 7, r: 3, fingers: 2, pointer: "touch" }],
    ["gesture", "work", { scale: 0.5, rotation: 0, c: 5, r: 3, fingers: 2 }],
    ["gestureend", "work", { scale: 0.5, rotation: 0, c: 5, r: 3, fingers: 2, translation: [-20, 0], origin: [70, 70] }],
  ]);
  const cut = new ZoneGesture("work", o);
  cut.start([{ x: 0, y: 0 }, { x: 10, y: 0 }], 8);
  cut.end(true);
  assert.deepEqual(plain().map(([k, , d]) => [k, (d as { cut?: boolean; mods?: number }).cut ?? (d as { mods?: number }).mods]), [["gesturestart", 8], ["gestureend", true]]);
  const unstarted = new ZoneGesture("work", o);
  unstarted.end(true);
  unstarted.start([{ x: 0, y: 0 }, { x: 10, y: 0 }], undefined);
  assert.deepEqual(plain(), []);
});
