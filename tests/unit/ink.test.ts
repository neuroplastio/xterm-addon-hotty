import { strict as assert } from "node:assert";
import { test } from "node:test";
import { brush, curve, inkWidth } from "../../src/ink.ts";

type P = [number, number];
const round = (pieces: P[][]) => pieces.map((c) => c.map((p) => p.map((v) => Math.round(v * 1e6) / 1e6)));

test("ink goes through every point, and turns at each without a corner", () => {
  const points: P[] = [[0, 0], [10, 0], [30, 20], [31, 40]];
  const pieces = curve(points);
  assert.deepEqual(pieces.map((c) => c[2]), points.slice(1));
  for (let i = 1; i < pieces.length; i++) {
    const p = points[i]!;
    const into = pieces[i - 1]![1];
    const out = pieces[i]![0];
    const [ax, ay, bx, by] = [p[0] - into[0], p[1] - into[1], out[0] - p[0], out[1] - p[1]];
    assert.ok(Math.abs(ax * by - ay * bx) < 1e-9 && ax * bx + ay * by > 0, `a corner at ${p}`);
  }
});

test("ink left after a trim keeps its curve", () => {
  const points: P[] = [[0, 0], [10, 0], [30, 20], [31, 40], [0, 60]];
  assert.deepEqual(round(curve(points.slice(2), points[1])), round(curve(points).slice(2)));
});

test("ink along a line stays on it", () => {
  for (const c of curve([[0, 0], [1, 2], [10, 20], [11, 22]])) for (const [x, y] of c) assert.ok(Math.abs(y - 2 * x) < 1e-9);
});

test("variable ink is a quarter to all of its width: by a pen's pressure, 0 included, else by speed", () => {
  assert.deepEqual([0, 0.5, 1, 2, -1].map((p) => inkWidth(p, 9)), [0.25, 0.625, 1, 1, 0.25]);
  assert.deepEqual([0, 1, 3].map((v) => inkWidth(null, v)), [1, 0.625, 0.4375]);
});

test("a brush has the width of each point at it, and goes between them in small steps", () => {
  const discs: [number, number, number][] = [];
  const path = { moveTo() {}, lineTo() {}, closePath() {}, arc: (x: number, y: number, r: number) => void discs.push([x, y, r]) };
  const points: P[] = [[0, 0], [30, 0], [30, 40]];
  brush(path, points[0]!, curve(points), [2, 6, 4]);
  for (const [i, r] of [1, 3, 2].entries()) {
    assert.ok(discs.some(([x, y, s]) => Math.hypot(x - points[i]![0], y - points[i]![1]) < 1e-9 && s === r), `point ${i}`);
  }
  for (let i = 1; i < discs.length; i++) assert.ok(Math.hypot(discs[i]![0] - discs[i - 1]![0], discs[i]![1] - discs[i - 1]![1]) < 6);
  discs.length = 0;
  brush(path, [1, 2], [], [5]);
  assert.deepEqual(discs, [[1, 2, 2.5]]);
});
