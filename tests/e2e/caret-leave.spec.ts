// A text field's caret as its focus leaves (SPEC §9, `caret`; §10.2). As a
// field loses the focus a browser sends its `change` before its
// `focusout`, and by then the field is no longer the document's active
// element. A check of its caret still waiting (one waits for a frame after
// every key) is made before that `change`, and it must read the field's own
// selection, not the one the field kept from before it had the focus: the
// program heard the place its own `a=field` had put the caret, in the
// middle of what the user typed since, and put its next text there.
import { expect, test, type Page } from "@playwright/test";
import { delta, open, send, surface, take } from "./helpers.ts";
import { Writer } from "../../src/msgpack.ts";

const STYLE = "<style>body{margin:0}input,textarea,button{font:16px monospace;display:block}</style>";
const REST = `<input id=o value=other><button id=b data-on=click>b</button>`;
const TEXT = "one two three";

/** The frames the page asks for wait until `frames(page, false)`: what a
 * test does meanwhile is within one frame, as fast hands and a busy page
 * make it. */
async function frames(page: Page, held: boolean) {
  await page.evaluate((held) => {
    const w = window as unknown as { letFrames?: () => void };
    if (!held) return w.letFrames?.();
    if (w.letFrames) return;
    const [ask, drop] = [window.requestAnimationFrame, window.cancelAnimationFrame];
    const waiting = new Map<number, FrameRequestCallback>();
    let id = 1e9;
    window.requestAnimationFrame = (f) => (waiting.set(++id, f), id);
    window.cancelAnimationFrame = (i) => (waiting.delete(i) ? undefined : drop.call(window, i));
    w.letFrames = () => {
      [window.requestAnimationFrame, window.cancelAnimationFrame] = [ask, drop];
      for (const f of waiting.values()) ask.call(window, f);
      delete w.letFrames;
    };
  }, held);
}

type Heard = { e: string; sel?: number[]; rev?: number; value?: string };

/** What the program heard of the field since the last call. */
async function heard(page: Page): Promise<Heard[]> {
  return (await take(page)).msgs
    .filter((m) => m.get("a") === "ev" && m.get("t") === "t")
    .map((m) => ({ e: m.get("e")!, ...(m.body as object) }));
}

/** The field `html` with the program's text, its caret put after "one "
 * while it has no focus, then focused, and "ab" typed there. */
async function begin(page: Page, html: string) {
  await open(page, "?pty=0");
  await send(page, { a: "doc", s: "f", q: "2" }, STYLE + html + REST);
  await send(page, { a: "place", s: "f", c: "40", r: "6", q: "2" });
  await expect(surface(page, "f").locator("#t")).toBeVisible();
  await send(page, { a: "field", s: "f", t: "t", q: "2" }, new Writer().body({ rev: 0, value: TEXT, sel: [4, 4] }));
  await send(page, { a: "focus", s: "f", t: "t", q: "2" });
  await page.keyboard.type("ab");
  await page.waitForTimeout(100);
  await take(page);
}

const own = (page: Page) =>
  surface(page, "f").locator("#t").evaluate((el: HTMLInputElement) => [el.value, el.selectionStart, el.selectionEnd]);

/** The middle of an element of the surface, in the page. */
async function middle(page: Page, id: string): Promise<[number, number]> {
  const box = (await surface(page, "f").locator(id).boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2];
}

/** The ways a field's focus leaves it for somewhere else in its document. */
const LEAVES: [string, (page: Page) => Promise<void>][] = [
  ["a=blur", (page) => send(page, { a: "blur", s: "f", q: "2" })],
  ["a=focus on another field", (page) => send(page, { a: "focus", s: "f", t: "o", q: "2" })],
  ["Tab", (page) => page.keyboard.press("Tab")],
  ["a press on a button", async (page) => page.mouse.click(...(await middle(page, "#b")))],
];

const FIELDS: [string, string][] = [
  ["a textarea", `<textarea id=t data-on="caret input change"></textarea>`],
  ["an input", `<input id=t data-on="caret input change">`],
];

for (const [what, html] of FIELDS) {
  for (const [how, leave] of LEAVES) {
    test(`${what} left by ${how} within the frame of its last letter says no caret where it is not (SPEC §9)`, async ({ page }) => {
      await begin(page, html);
      const at = how === "a press on a button" ? await middle(page, "#b") : null;
      await frames(page, true);
      await page.keyboard.type("c");
      if (at) await page.mouse.click(...at);
      else await leave(page);
      await frames(page, false);
      await page.waitForTimeout(100);
      const value = "one abc" + TEXT.slice(4);
      expect(await own(page)).toEqual([value, 7, 7]);
      // The `input` said where the caret is, so no `caret` follows.
      expect(await heard(page)).toEqual([
        { e: "input", value, rev: 3, sel: [7, 7] },
        { e: "change", value, rev: 3 },
      ]);
    });
  }
}

test("a field that sends no input, left within the frame of its last letter, says its caret once, where it is, before its change", async ({ page }) => {
  for (const [how, leave] of LEAVES) {
    await begin(page, `<textarea id=t data-on="caret change"></textarea>`);
    const at = how === "a press on a button" ? await middle(page, "#b") : null;
    await frames(page, true);
    await page.keyboard.type("c");
    if (at) await page.mouse.click(...at);
    else await leave(page);
    await frames(page, false);
    await page.waitForTimeout(100);
    const value = "one abc" + TEXT.slice(4);
    expect(await heard(page), how).toEqual([
      { e: "caret", sel: [7, 7], rev: 3 },
      { e: "change", value, rev: 3 },
    ]);
  }
});

test("a field whose caret the browser hides, left within the frame of its last letter, says no caret where it is not", async ({ page }) => {
  // An email field is text while it has the focus, and still is as its
  // `change` comes.
  await open(page, "?pty=0");
  await send(page, { a: "doc", s: "f", q: "2" }, STYLE + `<input id=t type=email data-on="caret input change">` + REST);
  await send(page, { a: "place", s: "f", c: "40", r: "6", q: "2" });
  await expect(surface(page, "f").locator("#t")).toBeVisible();
  await send(page, { a: "field", s: "f", t: "t", q: "2" }, new Writer().body({ rev: 0, value: "ab@c", sel: [2, 2] }));
  await send(page, { a: "focus", s: "f", t: "t", q: "2" });
  await page.keyboard.type("x");
  await page.waitForTimeout(100);
  await take(page);
  await frames(page, true);
  await page.keyboard.type("y");
  await send(page, { a: "blur", s: "f", q: "2" });
  await frames(page, false);
  await page.waitForTimeout(100);
  expect(await heard(page)).toEqual([
    { e: "input", value: "abxy@c", rev: 2, sel: [4, 4] },
    { e: "change", value: "abxy@c", rev: 2 },
  ]);
});

test("a field taken out of its document within the frame of its last letter says no caret", async ({ page }) => {
  await begin(page, `<textarea id=t data-on="caret input change"></textarea>`);
  await frames(page, true);
  await page.keyboard.type("c");
  await delta(page, { s: "f", q: "2" }, { op: "remove", t: "t" });
  await frames(page, false);
  await page.waitForTimeout(100);
  expect((await heard(page)).filter((m) => m.e === "caret")).toEqual([]);
});

test("a change that is no leaving keeps the selection the program gave a field without the focus", async ({ page }) => {
  // What a browser fills in by itself: the value set and `input` and
  // `change` sent, in a field that never had the focus.
  await open(page, "?pty=0");
  await send(page, { a: "doc", s: "f", q: "2" }, STYLE + `<input id=t data-on="caret input change">` + REST);
  await send(page, { a: "place", s: "f", c: "40", r: "6", q: "2" });
  await expect(surface(page, "f").locator("#t")).toBeVisible();
  await send(page, { a: "field", s: "f", t: "t", q: "2" }, new Writer().body({ rev: 0, value: TEXT, sel: [4, 7] }));
  await take(page);
  await surface(page, "f").locator("#t").evaluate((el: HTMLInputElement) => {
    el.value = "one two three four";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForTimeout(100);
  const value = "one two three four";
  expect(await heard(page)).toEqual([
    { e: "input", value, rev: 1, sel: [4, 7] },
    { e: "change", value, rev: 1 },
  ]);
  await send(page, { a: "focus", s: "f", t: "t", q: "2" });
  expect(await own(page)).toEqual([value, 4, 7]);
});
