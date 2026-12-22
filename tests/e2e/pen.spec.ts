// A pen on the cells while the program reads the mouse: its primary press,
// moves and release reach the program as the mouse's, whether or not the
// browser makes compatibility mouse events of them (iPadOS's Apple Pencil
// makes none for a drag), and once. Pointer events are dispatched in the
// page, as a pen's capture would deliver them, so every browser runs these;
// a pen with the browser's own compatibility events is Chromium's, by CDP.

import { expect, test, type Page } from "@playwright/test";
import { Writer, type Body } from "../../src/msgpack.ts";
import { collapseMoves, mouseReports, open, screenPoint, send, take, write } from "./helpers.ts";

test.use({ hasTouch: true });

/** A divider program: all motion reported in SGR, a touch area on the
 * divider's row, and a surface below it. */
async function start(page: Page, divider = 5) {
  await open(page);
  await send(page, { a: "q", n: "1", v: "0.13" });
  await write(page, "\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[H");
  await touchArea(page, divider);
  await write(page, "\x1b[9;1H");
  await send(page, { a: "doc", s: "pane" }, '<body style="margin:0"><button id=b data-on="click" style="width:100%;height:4em">pane</button>');
  await send(page, { a: "place", s: "pane", c: "40", r: "5" });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await take(page);
}

const touchArea = (page: Page, row: number) => send(page, { a: "touch" }, new Writer().body({ areas: [{ c: 0, r: row, w: 80, h: 1, drag: "y" }] } as Body));

type PenInit = { shift?: boolean; alt?: boolean; button?: number; primary?: boolean; stylus?: boolean };

/**
 * A pen's pointer event at a cell, as the browser delivers one: a press to
 * the element under it, the rest to that element, as its capture would,
 * wherever they are. With `stylus`, the touch event iPadOS sends beside it.
 * Whether the page cancelled the press.
 */
async function pen(page: Page, type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel", at: [number, number], init: PenInit = {}): Promise<boolean> {
  const [x, y] = await screenPoint(page, at);
  return page.evaluate(([type, x, y, init]) => {
    const w = window as unknown as { penAt?: Element };
    const target = type === "pointerdown" ? document.elementFromPoint(x, y)! : w.penAt ?? document.elementFromPoint(x, y)!;
    if (type === "pointerdown") w.penAt = target;
    const button = init.button ?? 0;
    const held = type === "pointerup" || type === "pointercancel" ? 0 : button === 0 ? 1 : 1 << button;
    const ev = new PointerEvent(type, {
      pointerId: 7, pointerType: "pen", isPrimary: init.primary ?? true, button: type === "pointermove" ? -1 : button, buttons: held,
      clientX: x, clientY: y, pressure: held ? 0.5 : 0, shiftKey: !!init.shift, altKey: !!init.alt, bubbles: true, cancelable: true, composed: true,
    });
    const taken = !target.dispatchEvent(ev);
    if (init.stylus) {
      const kind = { pointerdown: "touchstart", pointermove: "touchmove", pointerup: "touchend", pointercancel: "touchcancel" }[type];
      const t = { identifier: 3, target, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y, radiusX: 0, radiusY: 0, rotationAngle: 0, force: 0.5, touchType: "stylus" };
      const touch = new Event(kind, { bubbles: true, cancelable: true, composed: true });
      const down = kind === "touchend" || kind === "touchcancel" ? [] : [t];
      for (const [k, v] of Object.entries({ touches: down, targetTouches: down, changedTouches: [t] })) Object.defineProperty(touch, k, { value: v });
      target.dispatchEvent(touch);
    }
    return taken;
  }, [type, x, y, init] as const);
}

/** Two frames on: what the program read, with the hotty messages in it. */
async function heard(page: Page): Promise<{ all: string; raw: string; reports: ReturnType<typeof mouseReports> }> {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const all = await page.evaluate(() => window.hotty.sent.join(""));
  const { raw } = await take(page);
  return { all, raw, reports: mouseReports(raw) };
}

const presses = (r: ReturnType<typeof mouseReports>) => r.filter(([k]) => k !== "move");

test("a pen's drag with no compatibility mouse: the pen kind first, then one press, its moves and one release, past the touch area and over a surface", async ({ page }) => {
  await start(page);
  expect(await pen(page, "pointerdown", [10, 5], { stylus: true })).toBe(true);
  for (const r of [6, 7, 9, 11]) await pen(page, "pointermove", [10, r], { stylus: true });
  await pen(page, "pointerup", [10, 11], { stylus: true });
  const got = await heard(page);
  expect(collapseMoves(got.reports)).toEqual([["down", 10, 5], ["move", 10, 11], ["up", 10, 11]]);
  expect(got.reports.filter(([k]) => k === "move").map(([, , r]) => r)).toEqual([6, 7, 9, 11]);
  const kind = got.all.indexOf("a=ev:e=pointer");
  expect(kind).toBeGreaterThanOrEqual(0);
  expect(kind).toBeLessThan(got.all.indexOf("\x1b[<0;11;6M"));
  // No scroll or wheel of it, and no hotty event of the surface's.
  expect(got.raw).not.toMatch(/\x1b\[<6[4-7];/);
  expect(got.all).not.toContain("s=pane");
});

test("the touch area and a new surface follow the divider during the drag", async ({ page }) => {
  await start(page);
  await pen(page, "pointerdown", [20, 5], { stylus: true });
  await pen(page, "pointermove", [20, 6], { stylus: true });
  // The program moves the divider, its touch area, and places a surface
  // where the pen is going.
  await touchArea(page, 6);
  await write(page, "\x1b[8;1H");
  await send(page, { a: "doc", s: "late" }, '<body style="margin:0"><p>late</p>');
  await send(page, { a: "place", s: "late", c: "40", r: "3" });
  await pen(page, "pointermove", [20, 7], { stylus: true });
  await pen(page, "pointermove", [20, 8], { stylus: true });
  await pen(page, "pointerup", [20, 8], { stylus: true });
  const got = await heard(page);
  expect(got.reports).toEqual([["down", 20, 5], ["move", 20, 6], ["move", 20, 7], ["move", 20, 8], ["up", 20, 8]]);
});

test("pointer-only taps, on the header row and off any touch area, are one press and one release each", async ({ page }) => {
  await start(page);
  for (const at of [[3, 0], [40, 2], [79, 6]] as [number, number][]) {
    expect(await pen(page, "pointerdown", at)).toBe(true);
    await pen(page, "pointerup", at);
  }
  expect((await heard(page)).reports).toEqual([["down", 3, 0], ["up", 3, 0], ["down", 40, 2], ["up", 40, 2], ["down", 79, 6], ["up", 79, 6]]);
});

test("a cancelled pen, the page's focus lost, or the mouse's reporting turned off releases once, where the pen last was", async ({ page }) => {
  await start(page);
  await pen(page, "pointerdown", [10, 5]);
  await pen(page, "pointermove", [10, 7]);
  await pen(page, "pointercancel", [10, 7]);
  await pen(page, "pointermove", [10, 8]);
  await pen(page, "pointerup", [10, 8]);
  expect((await heard(page)).reports).toEqual([["down", 10, 5], ["move", 10, 7], ["up", 10, 7]]);
  await pen(page, "pointerdown", [12, 5]);
  await pen(page, "pointermove", [12, 6]);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await pen(page, "pointermove", [12, 7]);
  await pen(page, "pointerup", [12, 7]);
  expect((await heard(page)).reports).toEqual([["down", 12, 5], ["move", 12, 6], ["up", 12, 6]]);
  await pen(page, "pointerdown", [14, 5]);
  await write(page, "\x1b[?1003l");
  await pen(page, "pointermove", [14, 6]);
  await pen(page, "pointerup", [14, 6]);
  expect((await heard(page)).reports).toEqual([["down", 14, 5]]);
  // Without the mouse's reporting the pen is the page's again.
  expect(await pen(page, "pointerdown", [14, 5])).toBe(false);
  await pen(page, "pointerup", [14, 5]);
});

test("a move with the tip up, a lost capture, or the addon's disposal releases a press once", async ({ page }) => {
  await start(page);
  await pen(page, "pointerdown", [10, 5]);
  await pen(page, "pointermove", [10, 6]);
  // The tip up with no pointerup: hover moves are the mouse's, no button.
  const [x, y] = await screenPoint(page, [10, 7]);
  await page.evaluate(([x, y]) => {
    const t = (window as unknown as { penAt: Element }).penAt;
    t.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, pointerType: "pen", isPrimary: true, button: -1, buttons: 0, clientX: x, clientY: y, bubbles: true }));
  }, [x, y] as const);
  await pen(page, "pointerup", [10, 7]);
  expect((await heard(page)).reports).toEqual([["down", 10, 5], ["move", 10, 6], ["up", 10, 6]]);
  await pen(page, "pointerdown", [11, 5]);
  await page.evaluate(() => (window as unknown as { penAt: Element }).penAt.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: 7, pointerType: "pen", bubbles: true })));
  await pen(page, "pointermove", [11, 8]);
  await pen(page, "pointerup", [11, 8]);
  expect((await heard(page)).reports).toEqual([["down", 11, 5], ["up", 11, 5]]);
  await pen(page, "pointerdown", [12, 5]);
  await page.evaluate(() => (window.hotty as unknown as { addon: { dispose(): void } }).addon.dispose());
  expect(presses((await heard(page)).reports)).toEqual([["down", 12, 5], ["up", 12, 5]]);
});

test("Shift selects as with the mouse, mouseEventsRequireAlt keeps the pen without Alt the page's, and another button or pen is left alone", async ({ page }) => {
  await start(page);
  await pen(page, "pointerdown", [2, 1], { shift: true });
  await pen(page, "pointermove", [9, 1], { shift: true });
  await pen(page, "pointerup", [9, 1], { shift: true });
  expect((await heard(page)).reports).toEqual([]);
  expect(await page.evaluate(() => (window.hotty.term as unknown as { hasSelection(): boolean }).hasSelection())).toBe(true);
  expect(await pen(page, "pointerdown", [3, 3], { button: 5 })).toBe(false);
  await pen(page, "pointerup", [3, 3], { button: 5 });
  expect(await pen(page, "pointerdown", [3, 3], { primary: false })).toBe(false);
  await pen(page, "pointerup", [3, 3], { primary: false });
  expect((await heard(page)).reports).toEqual([]);
  await page.evaluate(() => {
    (window.hotty.term as unknown as { options: { mouseEventsRequireAlt: boolean } }).options.mouseEventsRequireAlt = true;
  });
  expect(await pen(page, "pointerdown", [3, 3])).toBe(false);
  await pen(page, "pointerup", [3, 3]);
  expect((await heard(page)).reports).toEqual([]);
  expect(await pen(page, "pointerdown", [3, 3], { alt: true })).toBe(true);
  await pen(page, "pointerup", [3, 3], { alt: true });
  expect(presses((await heard(page)).reports)).toEqual([["down", 3, 3], ["up", 3, 3]]);
});

test("a pen in a swipe zone is the mouse's, never a swipe", async ({ page }) => {
  await start(page);
  await send(page, { a: "zones", n: "9" }, new Writer().body({ areas: [{ id: "bar", c: 0, r: 5, w: 80, h: 1, swipe: true, gesture: true }] } as Body));
  await take(page);
  await pen(page, "pointerdown", [10, 5], { stylus: true });
  await pen(page, "pointermove", [30, 5], { stylus: true });
  await pen(page, "pointerup", [30, 5], { stylus: true });
  const got = await heard(page);
  expect(got.all).not.toMatch(/e=swipe|e=gesture/);
  expect(collapseMoves(got.reports)).toEqual([["down", 10, 5], ["move", 30, 5], ["up", 30, 5]]);
});

test("Chromium's own pen, with its compatibility mouse: once; a mouse right after is the mouse's; a pen on a surface is the surface's", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP pen");
  await start(page);
  const cdp = await page.context().newCDPSession(page);
  const at = async (c: number, r: number) => {
    const [x, y] = await screenPoint(page, [c, r]);
    return { x, y };
  };
  const pen = async (type: "mousePressed" | "mouseMoved" | "mouseReleased", c: number, r: number) =>
    cdp.send("Input.dispatchMouseEvent", { type, ...(await at(c, r)), button: type === "mouseMoved" ? "none" : "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, pointerType: "pen", force: 0.5 });
  await pen("mousePressed", 10, 5);
  for (const r of [6, 8, 10]) await pen("mouseMoved", 10, r);
  await pen("mouseReleased", 10, 10);
  let got = await heard(page);
  expect(got.reports).toEqual([["down", 10, 5], ["move", 10, 6], ["move", 10, 8], ["move", 10, 10], ["up", 10, 10]]);
  expect(got.all).toContain("a=ev:e=pointer");
  // A page button beside the terminal takes the mouse at once.
  await page.evaluate(() => {
    const b = document.createElement("button");
    b.id = "beside";
    b.textContent = "beside";
    Object.assign(b.style, { position: "fixed", right: "0", bottom: "0", width: "80px", height: "40px", zIndex: "100" });
    (window as unknown as { besides: number }).besides = 0;
    b.addEventListener("click", () => (window as unknown as { besides: number }).besides++);
    document.body.append(b);
  });
  await pen("mousePressed", 12, 3);
  await pen("mouseReleased", 12, 3);
  await page.click("#beside");
  expect(await page.evaluate(() => (window as unknown as { besides: number }).besides)).toBe(1);
  // A pen tap and, right after, a pen's compatibility click elsewhere in the
  // page are the page's too.
  await pen("mousePressed", 13, 3);
  await pen("mouseReleased", 13, 3);
  const box = (await page.locator("#beside").boundingBox())!;
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x + 10, y: box.y + 10, button: "left", buttons: 1, clickCount: 1, pointerType: "pen" });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x + 10, y: box.y + 10, button: "left", buttons: 0, clickCount: 1, pointerType: "pen" });
  expect(await page.evaluate(() => (window as unknown as { besides: number }).besides)).toBe(2);
  expect(presses((await heard(page)).reports)).toEqual([["down", 12, 3], ["up", 12, 3], ["down", 13, 3], ["up", 13, 3]]);
  // The mouse, at once, on the cells.
  const m = await at(30, 2);
  await page.mouse.move(m.x, m.y);
  await page.mouse.down();
  await page.mouse.up();
  got = await heard(page);
  expect(presses(got.reports)).toEqual([["down", 30, 2], ["up", 30, 2]]);
  // On the surface's button: its click, with the pen, and nothing on the cells.
  await pen("mousePressed", 10, 9);
  await pen("mouseReleased", 10, 9);
  got = await heard(page);
  expect(presses(got.reports)).toEqual([]);
  expect(got.all).toMatch(/a=ev:e=click:s=pane:t=b|a=ev:s=pane:e=click:t=b|e=click[^\x1b]*t=b/);
});
