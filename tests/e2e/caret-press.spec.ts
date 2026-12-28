// A press on one surface drops what is selected in the others (SPEC §11).
// A caret is no selection: the field that has the keyboard keeps its own
// (§10.2) while a finger rests or pans on another surface, which is the one
// press that drops selections and moves no keyboard (a click does, once
// the finger lifts: §10.1). Taking the range out of the field's document
// left the field focused and reading as [0, 0] in Chromium, so the program
// heard a `caret` the user never made, and what was selected in the field
// was not dropped by it either: the next key had it back.
import { expect, test, type Page } from "@playwright/test";
import { cmd, open, send, surface, take, write } from "./helpers.ts";

test.use({ hasTouch: true });

const A = `<style>body{margin:0}</style><p id=p>Some words</p><input id=i data-on="caret input" value="field text">`;
const B = `<style>body{margin:0}#b{position:absolute;left:0;top:0;width:200px;height:60px;touch-action:none}</style><button id=b data-on="click">b</button><p id=q>Other words</p>`;

/** Surface `a` with a paragraph and a field, and `b` below it, a button. */
async function begin(page: Page) {
  await open(page, "?pty=0");
  await write(
    page,
    cmd({ a: "doc", s: "a", q: "2" }, A) + "\x1b[H" + cmd({ a: "place", s: "a", c: "40", r: "4", q: "2" }) +
      cmd({ a: "doc", s: "b", q: "2" }, B) + "\x1b[8;1H" + cmd({ a: "place", s: "b", c: "40", r: "6", q: "2" }),
  );
  await write(page, "\x1b[13;1Hcells");
  await expect(surface(page, "b").locator("#b")).toBeVisible();
}

/** The field has the keyboard: its caret after "fie", or "ld " selected
 * from there. */
async function inField(page: Page, what: "caret" | "selection") {
  await send(page, { a: "focus", s: "a", t: "i", q: "2" });
  await page.keyboard.press("Home");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
  if (what === "selection") for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.waitForTimeout(100);
  await surface(page, "a").locator("#i").evaluate((el) => {
    const w = el.ownerDocument.defaultView as unknown as { changes: number };
    w.changes = 0;
    el.ownerDocument.addEventListener("selectionchange", () => w.changes++, true);
  });
  await take(page);
  return what === "caret" ? [3, 3] : [3, 6];
}

/** What `a`'s document says of its field and its selection. */
const field = (page: Page) =>
  surface(page, "a").locator("#i").evaluate((el: HTMLInputElement) => {
    const d = el.ownerDocument;
    return {
      ranges: d.getSelection()!.rangeCount,
      sel: [el.selectionStart, el.selectionEnd],
      focused: d.activeElement === el,
      changes: (d.defaultView as unknown as { changes: number }).changes,
    };
  });

const sent = async (page: Page) => (await take(page)).msgs.filter((m) => m.get("a") === "ev").map((m) => `${m.get("e")} ${m.get("s")} ${JSON.stringify(m.body)}`);

/** A finger's pointer on `b`'s button, as the browser would say it: a
 * finger that stays down has no other way in Firefox and WebKit here. */
const finger = (page: Page, type: "pointerdown" | "pointermove", x: number) =>
  surface(page, "b").locator("#b").evaluate((el, [type, x]) => {
    el.dispatchEvent(new PointerEvent(type as string, { bubbles: true, cancelable: true, composed: true, pointerType: "touch", pointerId: 7, isPrimary: true, button: type === "pointerdown" ? 0 : -1, buttons: 1, clientX: x as number, clientY: 30 }));
  }, [type, x] as const);

/** Real fingers, where there are some: Chromium's, through CDP. */
async function hand(page: Page) {
  const b = (await page.locator(`.hotty-surface[data-surface="b"]`).boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const at = (x: number) => [{ id: 0, x: b.x + x, y: b.y + 30 }];
  return {
    down: (x: number) => cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(x) }),
    move: (x: number) => cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(x) }),
    up: () => cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }),
  };
}

for (const what of ["caret", "selection"] as const) {
  const typed = what === "caret" ? "fieXld text" : "fieXtext";
  for (const how of ["rests", "pans"] as const) {
    test(`a finger that ${how} on another surface leaves the focused field its ${what}, and the program hears no caret`, async ({ page }) => {
      await begin(page);
      const sel = await inField(page, what);
      const before = await field(page);
      expect(before).toMatchObject({ sel, focused: true });
      await finger(page, "pointerdown", 30);
      if (how === "pans") for (const x of [50, 80, 120]) await finger(page, "pointermove", x);
      await page.waitForTimeout(150);
      expect(await field(page)).toEqual(before);
      expect(await sent(page)).toEqual([]);
      // What is typed while the finger is down goes where the caret was,
      // or in place of what was selected.
      await page.keyboard.type("X");
      expect(await surface(page, "a").locator("#i").inputValue()).toBe(typed);
      expect(await sent(page)).toEqual([`input a {"value":"${typed}","rev":1,"sel":[4,4]}`]);
    });

    test(`a real finger that ${how} on another surface leaves the focused field its ${what}`, async ({ page, browserName }) => {
      test.skip(browserName !== "chromium", "a finger that stays down comes from CDP");
      await begin(page);
      const sel = await inField(page, what);
      const before = await field(page);
      expect(before).toMatchObject({ ranges: 1, sel, focused: true });
      const h = await hand(page);
      await h.down(30);
      if (how === "pans") for (const x of [50, 80, 120]) await h.move(x);
      await page.waitForTimeout(150);
      expect(await field(page)).toEqual(before);
      expect(await sent(page)).toEqual([]);
      await page.keyboard.type("X");
      expect(await surface(page, "a").locator("#i").inputValue()).toBe(typed);
      await h.up();
    });
  }
}

// A tap is a click once it lifts, and the click moves the keyboard (SPEC
// §10.1). Between its two ends the field must not be heard to move its
// caret: however long the finger was down, the field's last word is its
// blur.
for (const ms of [0, 30, 80, 150]) {
  test(`a tap on another surface, down for ${ms} ms, sends no caret of the field before its blur`, async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "a finger that stays down comes from CDP");
    await begin(page);
    await inField(page, "caret");
    const h = await hand(page);
    await h.down(30);
    if (ms) await page.waitForTimeout(ms);
    await h.up();
    await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=click")).toBe(true);
    await page.waitForTimeout(100);
    expect((await sent(page)).map((e) => e.split(" ", 2).join(" "))).toEqual(["blur a", "focus b", "click b"]);
    // The field keeps its caret for when it has the keyboard again (§10.2).
    expect((await field(page)).sel).toEqual([3, 3]);
  });
}

test("a finger that goes down on another surface still drops what is selected in a document", async ({ page }) => {
  await begin(page);
  const selected = () => surface(page, "a").locator("#p").evaluate((p) => p.ownerDocument.getSelection()!.toString());
  await surface(page, "a").locator("#p").evaluate((p) => p.ownerDocument.getSelection()!.selectAllChildren(p));
  expect(await selected()).toBe("Some words");
  await finger(page, "pointerdown", 30);
  expect(await selected()).toBe("");
});

// There is one selection to copy (SPEC §11): the terminal's comes first,
// then a document's, then the focused field's own.
test("what is selected elsewhere is what a copy takes, while the focused field keeps its own selection", async ({ page }) => {
  await begin(page);
  await page.evaluate(() => {
    const copied: string[] = [];
    (window as unknown as { copied: string[] }).copied = copied;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
  });
  const copied = () => page.evaluate(() => (window as unknown as { copied: string[] }).copied.splice(0));
  await inField(page, "selection");
  await page.keyboard.press("Control+c");
  expect(await copied()).toEqual(["ld "]);
  // Text selected in another surface's document.
  await surface(page, "b").locator("#q").evaluate((q) => q.ownerDocument.getSelection()!.selectAllChildren(q));
  await page.keyboard.press("Control+c");
  expect(await copied()).toEqual(["Other words"]);
  expect((await field(page)).sel).toEqual([3, 6]);
  // Text selected on the cells.
  await page.evaluate(() => {
    const t = window.hotty.term as unknown as { select(c: number, r: number, n: number): void; buffer: { active: { cursorY: number; baseY: number } } };
    t.select(0, t.buffer.active.baseY + 12, 3);
  });
  await page.keyboard.press("Control+c");
  expect(await copied()).toEqual(["cel"]);
  expect((await field(page)).sel).toEqual([3, 6]);
});
