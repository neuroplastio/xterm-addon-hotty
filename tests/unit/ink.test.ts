import { strict as assert } from "node:assert";
import { test } from "node:test";
import { curve } from "../../src/ink.ts";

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
