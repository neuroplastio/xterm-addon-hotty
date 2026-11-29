// A gesture's transform (0.10): the centre, the spread and the angle of
// the fingers, and a turn that keeps counting across ±180°.
import { test } from "node:test";
import assert from "node:assert/strict";
import { transform, turn } from "../../src/fingers.ts";

test("transform: the centre of every finger, the first two's spread and their line's angle, clockwise", () => {
  assert.deepEqual(transform([{ x: 0, y: 0 }, { x: 10, y: 0 }]), { cx: 5, cy: 0, spread: 10, angle: 0 });
  assert.equal(transform([{ x: 0, y: 0 }, { x: 0, y: 10 }]).angle, 90);
  const three = transform([{ x: 0, y: 0 }, { x: 6, y: 8 }, { x: 3, y: 1 }]);
  assert.deepEqual([three.cx, three.cy, three.spread], [3, 3, 10]);
  assert.deepEqual(transform([{ x: 4, y: 2 }]), { cx: 4, cy: 2, spread: 0, angle: 0 });
});

test("turn: the shorter way, across ±180° too", () => {
  assert.equal(turn(10, 30), 20);
  assert.equal(turn(170, -170), 20);
  assert.equal(turn(-170, 170), -20);
  assert.equal(turn(0, 180), 180);
});
