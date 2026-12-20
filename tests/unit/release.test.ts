// What `data-wheel` says (SPEC §9.11, Wheel moves).
import { test } from "node:test";
import assert from "node:assert/strict";
import { panGain, parseWheel } from "../../src/release.ts";

test("data-wheel is `move` alone, or `move hold`, as whitespace-separated words", () => {
  assert.equal(parseWheel("move"), "move");
  assert.equal(parseWheel(" move "), "move");
  assert.equal(parseWheel("move hold"), "hold");
  assert.equal(parseWheel("move\t\n hold "), "hold");
  for (const other of [null, "", "hold", "hold move", "move move", "move hold hold", "move other", "Move", "moves"]) {
    assert.equal(parseWheel(other), null, String(other));
  }
});

test("data-pan-gain is a plain decimal from 0.1 to 10, and 1 for anything else", () => {
  for (const [text, n] of [["2", 2], [" 0.5 ", 0.5], [".1", 0.1], ["10.", 10], ["10", 10]] as const) assert.equal(panGain(text), n, text);
  for (const text of [null, "", "0", "0.09", "10.1", "-2", "+2", "2x", "1e1", "NaN", "Infinity", "2 2"]) assert.equal(panGain(text), 1, String(text));
});
