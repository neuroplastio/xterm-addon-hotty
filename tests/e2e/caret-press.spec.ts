// A press on one surface drops what is selected in the others, and on the
// cells (SPEC §11). A finger is no press when it goes down (§9.1): it
// presses when it lifts as a tap, when it becomes a drag, and when the
// browser's long press selects text with it; a pan and a long press that
// is a `contextmenu` press nothing, and drop nothing.
//
// A caret is no selection, and what is selected in a field is the field's
// own (§10.2): where a text field has the focus, a press elsewhere leaves
// its document alone. Taking the range out of it left the field focused
// and reading as [0, 0] in Chromium and WebKit, so the program heard a
// `caret` the user never made, and a phone put its on-screen keyboard
// away; and what was selected in the field was not dropped by it either:
// the next key had it back.
import { expect, test, type Page } from "@playwright/test";
import { cmd, open, send, surface, take, write } from "./helpers.ts";

test.use({ hasTouch: true });

const A = `<style>body{margin:0}</style><p id=p>Some words</p><input id=i data-on="caret input" value="field text">`;
const B =
  `<style>body{margin:0}#b,#d,#m{position:absolute;top:0;height:40px;touch-action:none}#b{left:0;width:200px}#d{left:210px;width:60px}#m{left:280px;width:60px}#q{position:absolute;left:0;top:48px;margin:0}</style>` +
  `<button id=b data-on="click">b</button><div id=d data-on="drag">d</div><div id=m data-on="contextmenu">m</div><p id=q>Other words</p>`;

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

/** A finger's pointer on `b`'s button, or on `on`, as the browser would
 * say it: a finger that stays down has no other way in Firefox and WebKit
 * here. */
const finger = (page: Page, type: "pointerdown" | "pointermove", x: number, on = "#b") =>
  surface(page, "b").locator(on).evaluate((el, [type, x]) => {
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

/** `a`'s paragraph is selected. */
const select = (page: Page) => surface(page, "a").locator("#p").evaluate((p) => p.ownerDocument.getSelection()!.selectAllChildren(p));
const selected = (page: Page, s = "a") => surface(page, s).locator("body").evaluate((b) => b.ownerDocument.getSelection()!.toString());
/** Three cells of the row written under the surfaces are selected. */
const selectCells = (page: Page) =>
  page.evaluate(() => {
    const t = window.hotty.term as unknown as { select(c: number, r: number, n: number): void; buffer: { active: { baseY: number } } };
    t.select(0, t.buffer.active.baseY + 12, 3);
  });
const cellsSelected = (page: Page) => page.evaluate(() => (window.hotty.term as unknown as { getSelection(): string }).getSelection());
const names = async (page: Page) => (await sent(page)).map((e) => e.split(" ", 2).join(" "));

test.describe("a finger presses when it lifts as a tap, or becomes a drag, and not when it goes down", () => {
  test("a tap on another surface drops what is selected in a document", async ({ page }) => {
    await begin(page);
    await select(page);
    const b = (await page.locator(`.hotty-surface[data-surface="b"]`).boundingBox())!;
    await page.touchscreen.tap(b.x + 30, b.y + 20);
    await expect.poll(() => selected(page)).toBe("");
  });

  test("a tap on a surface drops what is selected on the cells", async ({ page }) => {
    await begin(page);
    await selectCells(page);
    expect(await cellsSelected(page)).toBe("cel");
    const b = (await page.locator(`.hotty-surface[data-surface="b"]`).boundingBox())!;
    await page.touchscreen.tap(b.x + 30, b.y + 20);
    await expect.poll(() => cellsSelected(page)).toBe("");
  });

  test("a finger that goes down on another surface and pans drops nothing: a document's selection and the cells' stay", async ({ page }) => {
    await begin(page);
    for (const kind of ["document", "cells"] as const) {
      if (kind === "document") await select(page);
      else await selectCells(page);
      const has = () => (kind === "document" ? selected(page) : cellsSelected(page));
      const text = await has();
      expect(text).not.toBe("");
      await finger(page, "pointerdown", 30);
      await page.waitForTimeout(100);
      expect(await has()).toBe(text);
      for (const x of [50, 80, 120]) await finger(page, "pointermove", x);
      await page.waitForTimeout(100);
      expect(await has()).toBe(text);
    }
  });

  test.describe("with a real finger", () => {
    test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "a finger that stays down comes from CDP"));

    test("a tap drops the document's selection and the cells' at its lift, not before", async ({ page }) => {
      await begin(page);
      const h = await hand(page);
      for (const kind of ["document", "cells"] as const) {
        if (kind === "document") await select(page);
        else await selectCells(page);
        const has = () => (kind === "document" ? selected(page) : cellsSelected(page));
        const text = await has();
        expect(text).not.toBe("");
        await h.down(30);
        await page.waitForTimeout(150);
        expect(await has()).toBe(text);
        await h.up();
        await expect.poll(has).toBe("");
        await page.waitForTimeout(100);
        await take(page);
      }
    });

    test("a pan drops nothing, to its end", async ({ page }) => {
      await begin(page);
      await select(page);
      await take(page);
      const h = await hand(page);
      await h.down(30);
      for (const x of [50, 80, 120]) await h.move(x);
      await page.waitForTimeout(100);
      expect(await selected(page)).toBe("Some words");
      await h.up();
      await page.waitForTimeout(200);
      expect(await selected(page)).toBe("Some words");
      // It was no tap either.
      expect(await names(page)).toEqual([]);
    });

    test("a touch that becomes a drag drops the selection then, and not when it went down", async ({ page }) => {
      await begin(page);
      await select(page);
      await take(page);
      const h = await hand(page);
      await h.down(230);
      await page.waitForTimeout(100);
      expect(await selected(page)).toBe("Some words");
      expect(await names(page)).toEqual([]);
      for (const x of [240, 255, 265]) await h.move(x);
      await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=dragstart")).toBe(true);
      expect(await selected(page)).toBe("");
      await h.up();
    });

    test("a long press that is a contextmenu drops nothing", async ({ page }) => {
      await begin(page);
      await select(page);
      await take(page);
      const h = await hand(page);
      await h.down(300);
      await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=contextmenu"), { timeout: 3000 }).toBe(true);
      expect(await selected(page)).toBe("Some words");
      await h.up();
      await page.waitForTimeout(200);
      expect(await selected(page)).toBe("Some words");
      expect(await names(page)).toEqual(["contextmenu b"]);
    });
  });

  // A selection that stood in the finger's own surface when it went down
  // is no press of this finger, whatever becomes of it.
  test("a finger that pans on a surface with a selection of its own drops nothing elsewhere", async ({ page }) => {
    await begin(page);
    // Two at once only a test can make: the one elsewhere is what a wrong
    // press would drop.
    await surface(page, "b").locator("#q").evaluate((q) => q.ownerDocument.getSelection()!.selectAllChildren(q));
    await select(page);
    await take(page);
    await finger(page, "pointerdown", 30);
    for (const x of [50, 80, 120]) await finger(page, "pointermove", x);
    await page.waitForTimeout(150);
    expect(await selected(page)).toBe("Some words");
    expect(await selected(page, "b")).toBe("Other words");
    expect(await names(page)).toEqual([]);
  });

  // A touch that pressed nothing leaves nothing owed: a mouse's secondary
  // press drops no selection (a menu may offer to copy it), also where
  // the browser selects the word under it, as some do.
  test("a pan that ended owes no press to what a mouse selects later", async ({ page }) => {
    await begin(page);
    await select(page);
    await finger(page, "pointerdown", 30);
    for (const x of [50, 80, 120]) await finger(page, "pointermove", x);
    await surface(page, "b").locator("#b").evaluate((el) => {
      el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, composed: true, pointerType: "touch", pointerId: 7, isPrimary: true, button: 0, buttons: 0, clientX: 120, clientY: 30 }));
    });
    await page.waitForTimeout(100);
    const q = (await surface(page, "b").locator("#q").boundingBox())!;
    await page.mouse.move(q.x + 10, q.y + q.height / 2);
    await page.mouse.down({ button: "right" });
    await surface(page, "b").locator("#q").evaluate((q) => q.ownerDocument.getSelection()!.selectAllChildren(q));
    await page.waitForTimeout(150);
    await page.mouse.up({ button: "right" });
    expect(await selected(page)).toBe("Some words");
  });

  // The browser makes a long press's selection itself, where it makes one
  // (a phone does). Here the test makes it for the browser, while the
  // finger is down.
  test("text that a finger's long press selects is the one selection: the other document's and the cells' go", async ({ page }) => {
    await begin(page);
    for (const kind of ["document", "cells"] as const) {
      if (kind === "document") await select(page);
      else await selectCells(page);
      const has = () => (kind === "document" ? selected(page) : cellsSelected(page));
      expect(await has()).not.toBe("");
      await finger(page, "pointerdown", 30, "#q");
      await page.waitForTimeout(100);
      expect(await has()).not.toBe("");
      await surface(page, "b").locator("#q").evaluate((q) => q.ownerDocument.getSelection()!.selectAllChildren(q));
      await expect.poll(has).toBe("");
      expect(await selected(page, "b")).toBe("Other words");
      await surface(page, "b").locator("#q").evaluate((q) => q.ownerDocument.getSelection()!.removeAllRanges());
    }
  });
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
