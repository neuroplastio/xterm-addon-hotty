// What `data-wheel` says (SPEC §9.11, Wheel moves).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWheel } from "../../src/release.ts";

test("data-wheel is `move` alone, or `move hold`, as whitespace-separated words", () => {
  assert.equal(parseWheel("move"), "move");
  assert.equal(parseWheel(" move "), "move");
  assert.equal(parseWheel("move hold"), "hold");
  assert.equal(parseWheel("move\t\n hold "), "hold");
  for (const other of [null, "", "hold", "hold move", "move move", "move hold hold", "move other", "Move", "moves"]) {
    assert.equal(parseWheel(other), null, String(other));
  }
});
