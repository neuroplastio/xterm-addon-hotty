// A motion stage's plan (SPEC §5.6): what is read, and what is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { float, Writer, type Body } from "../../src/msgpack.ts";
import { overlap, PlanError, readPlan, uncovered, type Rect } from "../../src/plan.ts";

const names = {
  source: (name: string) => name === "src" || name === "other",
  cells: (name: string): Rect | null => (name === "grid" ? [9, 17, 90, 170] : null),
};
const plan = (body: unknown) => readPlan(new Writer().body(body as Body), names);
const view = (more: object = {}) => ({ id: "a", src: "src", r: [0, 0, 10, 10], ...more });
const refused = (body: unknown, why: string) => assert.throws(() => plan(body), (e) => e instanceof PlanError, why);

test("a plan takes ints and floats, and what it leaves out has its default", () => {
  const p = plan({ rev: 1, views: [view({ r: [float(0.5), -1, 10, float(2.25)] })], routes: { go: { views: [] } }, later: "x" });
  assert.deepEqual(p.views[0], { id: "a", src: "src", r: [0.5, -1, 10, 2.25], alpha: 1, world: false, scroll: "", clip: undefined, hit: undefined });
  assert.deepEqual([p.rev, p.ms, p.ack, p.reveal, p.shift, p.camera], [1, 300, "", "", [0, 0], undefined]);
  assert.deepEqual(p.routes.get("go"), { views: [], camera: undefined, shift: [0, 0], distance: 140, threshold: 42 });
  assert.equal(plan({ rev: Number.MAX_SAFE_INTEGER, views: [] }).routes.size, 0);
});

test("a route named as an object's own is a route like any other", () => {
  const p = plan({ rev: 1, views: [], routes: { constructor: { views: [] } } });
  assert.deepEqual([...p.routes.keys()], ["constructor"]);
  assert.equal(p.routes.get("toString"), undefined);
});

test("a plan is refused whole for one thing wrong in it", () => {
  refused([], "no map");
  refused({ views: [] }, "no rev");
  refused({ rev: float(1), views: [] }, "a float rev");
  refused({ rev: 0, views: [] }, "rev 0");
  refused({ rev: 1 }, "no views");
  for (const ms of [-1, 2001, float(3)]) refused({ rev: 1, views: [], ms }, "ms");
  for (const r of [undefined, [0, 0, 1], [0, 0, 0, 1], [0, 0, 1, -1], [1e6 + 1, 0, 1, 1], ["0", 0, 1, 1], [float(NaN), 0, 1, 1], [float(Infinity), 0, 1, 1]]) {
    const v: Record<string, unknown> = view({ r });
    if (r === undefined) delete v.r;
    refused({ rev: 1, views: [v] }, `r ${String(r)}`);
  }
  for (const id of ["", "a b", "é", "a".repeat(65), 1]) refused({ rev: 1, views: [view({ id })] }, `id ${id}`);
  refused({ rev: 1, views: [view(), view()] }, "an id twice");
  refused({ rev: 1, views: [view({ src: "none" })] }, "no such source");
  for (const alpha of [float(1.1), float(-0.1), true]) refused({ rev: 1, views: [view({ alpha })] }, "alpha");
  refused({ rev: 1, views: [view({ world: true })] }, "the world without a camera");
  for (const camera of [[0, 0, float(0.03)], [0, 0, float(1.6)], [0, 0]]) refused({ rev: 1, views: [], camera }, "camera");
  refused({ rev: 1, views: [view({ hit: { tap: "a:b" } })] }, "an action's name");
  refused({ rev: 1, views: [view({ hit: "tap" })] }, "hit");
  for (const k of ["distance", "threshold"]) refused({ rev: 1, views: [], routes: { go: { views: [], [k]: -1 } } }, k);
  refused({ rev: 1, views: [], routes: { "": { views: [] } } }, "a route without a name");
  refused({ rev: 1, views: [], routes: { go: { views: [view({ src: "none" })] } } }, "a source in a route");
  refused({ rev: 1, views: Array.from({ length: 513 }, (_, i) => view({ id: `v${i}` })) }, "513 views");
  refused({ rev: 1, views: [], routes: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`r${i}`, { views: [] }])) }, "129 routes");
  assert.throws(() => readPlan(new Uint8Array([0x81, 0xa3]), names), PlanError, "cut short");
  assert.throws(() => readPlan(new Uint8Array((1 << 20) + 1), names), PlanError, "over 1 MiB");
});

test("a view of cells is where they are placed, in the pose only, once and plain", () => {
  const cells = (more: object = {}) => ({ id: "a", cells: "grid", ...more });
  assert.deepEqual(plan({ rev: 1, views: [cells()] }).views[0]!.r, [9, 17, 90, 170]);
  assert.deepEqual(plan({ rev: 1, views: [cells({ r: [float(9.4), 17, 90, 170] })] }).views[0]!.r, [9, 17, 90, 170]);
  refused({ rev: 1, views: [cells({ r: [10, 17, 90, 170] })] }, "r elsewhere");
  refused({ rev: 1, views: [cells({ cells: ["grid"] })] }, "an array");
  refused({ rev: 1, views: [cells({ cells: "none" })] }, "not placed");
  refused({ rev: 1, views: [cells(), cells({ id: "b" })] }, "twice");
  refused({ rev: 1, views: [], routes: { go: { views: [cells()] } } }, "in a route");
  for (const more of [{ world: true }, { scroll: "s" }, { clip: [0, 0, 1, 1] }, { alpha: 0 }]) {
    refused({ rev: 1, camera: [0, 0, 1], views: [cells(more)] }, JSON.stringify(more));
  }
});

test("what covers leave of a rectangle has its area less theirs, and no two pieces overlap", () => {
  const r: Rect = [0, 0, 100, 100];
  const area = (all: Rect[]) => all.reduce((n, [, , w, h]) => n + w * h, 0);
  const left = uncovered(r, [[10, 10, 20, 20], [20, 20, 20, 20], [90, 90, 50, 50], [200, 0, 10, 10]]);
  assert.equal(area(left), 100 * 100 - (400 + 400 - 100) - 100);
  for (const [i, a] of left.entries()) for (const b of left.slice(i + 1)) assert.equal(overlap(a, b), null);
  assert.deepEqual(uncovered(r, [[-1, -1, 200, 200]]), []);
  assert.deepEqual(uncovered(r, []), [r]);
});
