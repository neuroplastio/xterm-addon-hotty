import { strict as assert } from "node:assert";
import { test } from "node:test";
import { at, coastFor, done, rest } from "../../src/coast.ts";

test("a coast rests at the release plus velocity over the rate, the same however it is sampled", () => {
  const coast = coastFor("", [10, 0], [1, -0.5], 0)!;
  const k = -Math.log(0.998);
  assert.deepEqual(rest(coast), [10 + 1 / k, -0.5 / k]);
  assert.ok(Math.abs(at(coast, 100)[0] - (10 + (1 - 0.998 ** 100) / k)) < 1e-9);
  const end = Math.ceil(Math.log(0.5 * k) / Math.log(0.998));
  assert.equal(done(coast, end - 1), false);
  assert.deepEqual(at(coast, end), rest(coast));
});

test("no coast without data-coast, for another value, or for a release that barely moves", () => {
  assert.equal(coastFor(null, [0, 0], [1, 1], 0), null);
  assert.equal(coastFor("slow", [0, 0], [1, 1], 0), null);
  assert.equal(coastFor("fast", [0, 0], [0.001, 0], 0), null);
  assert.ok(coastFor("fast", [0, 0], [1, 0], 0));
});
