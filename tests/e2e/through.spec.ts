// A touch where the upper of two windows takes no pointer (SPEC §9.3): it
// passes through to the topmost window below that takes the pointer
// there, as a mouse's press does, and is that surface's touch from then
// on: a tap, a long press, a pan and a drag. The finger is the browser's
// own, from CDP, so these run in Chromium.
import { expect, test, type Page } from "@playwright/test";
import { mouseReports, open, screenPoint, send, surface, take, write, type Report } from "./helpers.ts";

test.use({ hasTouch: true });
test.skip(({ browserName }) => browserName !== "chromium", "a touch inside a surface's frame needs the browser's own finger, from CDP");

/** Surface `lo`, 20×10 cells at the screen's top left, a row or two for
 * each thing a touch does. */
const LO =
  "<style>body{margin:0}body>*{display:block;box-sizing:border-box;width:calc(12*var(--hotty-cell-w));height:var(--hotty-cell-h);border:0;padding:0}" +
  "#b{height:calc(2*var(--hotty-cell-h))}#box{height:calc(3*var(--hotty-cell-h));overflow:auto}#tall{height:calc(12*var(--hotty-cell-h))}</style>" +
  "<div id=b data-on=\"click contextmenu\">b</div>" + // rows 0–1
  "<input id=in>" + // row 2
  "<div id=d data-on=\"drag drop click\" data-steps=12 style=\"touch-action:none\">d</div>" + // row 3
  "<div id=h data-on=\"drag click\" data-drag=hold>h</div>" + // row 4
  "<div id=box><div id=tall>tall</div></div>"; // rows 5–7

/** Surface `hi`, over the same cells and ten columns more: it takes no
 * pointer but over its own #t, right of `lo`. */
const HI =
  "<style>html{pointer-events:none}body{margin:0}#t{pointer-events:auto;position:absolute;top:0;left:calc(24*var(--hotty-cell-w));" +
  "width:calc(4*var(--hotty-cell-w));height:var(--hotty-cell-h)}</style><div id=t data-on=click>t</div>";

async function stacked(page: Page) {
  await open(page);
  await write(page, "\x1b[?1000h\x1b[?1006h\x1b[H");
  await send(page, { a: "doc", s: "lo", scroll: "1", q: "2" }, LO);
  await send(page, { a: "place", s: "lo", c: "20", r: "10", q: "2" });
  await write(page, "\x1b[H");
  await send(page, { a: "doc", s: "hi", q: "2" }, HI);
  await send(page, { a: "place", s: "hi", c: "30", r: "10", q: "2" });
  await take(page);
}

/** One finger, on the screen's cells. */
async function finger(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  let at = { x: 0, y: 0 };
  const fire = (type: "touchStart" | "touchMove" | "touchEnd", points: { x: number; y: number }[]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  const point = async (c: number, r: number) => {
    const [x, y] = await screenPoint(page, [c, r]);
    return { x, y };
  };
  return {
    down: async (c: number, r: number) => {
      at = await point(c, r);
      await fire("touchStart", [at]);
    },
    /** To the centre of [c, r], in steps of 3 pixels. */
    move: async (c: number, r: number) => {
      const from = at;
      const to = await point(c, r);
      const n = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 3));
      for (let i = 1; i <= n; i++) await fire("touchMove", [{ x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n }]);
      at = to;
    },
    up: () => fire("touchEnd", []),
  };
}

/** What the program heard and read since the last look: each surface event
 * as "event surface target", but the terminal's `pointer`, and the mouse's
 * reports. */
async function look(page: Page): Promise<{ events: string[]; mouse: Report[] }> {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const { msgs, raw } = await take(page);
  const events = msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer").map((m) => `${m.get("e")} ${m.get("s") ?? ""} ${m.get("t") ?? ""}`.trim());
  return { events, mouse: mouseReports(raw) };
}

/** Everything heard until `want` is. */
async function until(page: Page, want: string): Promise<string[]> {
  let all: string[] = [];
  await expect.poll(async () => (all = [...all, ...(await look(page)).events])).toContain(want);
  return all;
}

test("a tap is the lower window's where it takes the pointer, the upper one's where that does, and the cells' where neither does", async ({ page }) => {
  await stacked(page);
  const f = await finger(page);
  await f.down(2, 0);
  await f.up();
  expect(await until(page, "click lo b")).toEqual(["click lo b"]);
  await page.waitForTimeout(300);
  expect(await look(page)).toEqual({ events: [], mouse: [] });

  await f.down(25, 0);
  await f.up();
  expect(await until(page, "click hi t")).toEqual(["click hi t"]);

  await f.down(22, 4);
  await f.up();
  await page.waitForTimeout(300);
  expect(await look(page)).toEqual({ events: [], mouse: [["down", 22, 4], ["up", 22, 4]] });
});

test("a tap on a field below gives it the keyboard", async ({ page }) => {
  await stacked(page);
  const f = await finger(page);
  await f.down(2, 2);
  await f.up();
  expect(await until(page, "focus lo in")).toEqual(["focus lo in"]);
  await page.keyboard.type("ab");
  await expect(surface(page, "lo").locator("#in")).toHaveValue("ab");
  expect((await look(page)).mouse).toEqual([]);
});

test("a long press is the lower window's contextmenu, and its lift is no click", async ({ page }) => {
  await stacked(page);
  const f = await finger(page);
  await f.down(2, 1);
  await page.waitForTimeout(700);
  expect((await look(page)).events).toEqual(["contextmenu lo b"]);
  await f.up();
  await page.waitForTimeout(300);
  expect(await look(page)).toEqual({ events: [], mouse: [] });
});

test("a pan scrolls the box under the finger in the lower window", async ({ page }) => {
  await stacked(page);
  const f = await finger(page);
  const box = surface(page, "lo").locator("#box");
  await f.down(2, 7);
  await f.move(2, 5);
  await f.up();
  await expect.poll(() => box.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  expect(await look(page)).toEqual({ events: [], mouse: [] });
});

test("a touch drags an element of the lower window, and one held there drags an element with hold in its data-drag", async ({ page }) => {
  await stacked(page);
  const f = await finger(page);
  await f.down(2, 3);
  await f.move(8, 3);
  let got = (await look(page)).events;
  expect(got[0]).toBe("dragstart lo d");
  expect(got.length).toBeGreaterThan(1);
  expect(new Set(got.slice(1))).toEqual(new Set(["drag lo d"]));
  await f.up();
  // Lifted on the element it began on, the drag is a click too (§9.1).
  expect((await look(page)).events).toEqual(["dragend lo d", "click lo d"]);

  // Swiped, the element a long press drags pans; held, it is dragged.
  await f.down(2, 4);
  await f.move(8, 4);
  await f.up();
  await page.waitForTimeout(700);
  expect((await look(page)).events).toEqual([]);
  await f.down(2, 4);
  await page.waitForTimeout(700);
  expect((await look(page)).events).toEqual(["dragstart lo h"]);
  await f.move(2, 3);
  expect((await look(page)).events).toEqual(["drag lo d"]);
  await f.up();
  await page.waitForTimeout(300);
  expect(await look(page)).toEqual({ events: ["dragend lo d"], mouse: [] });
});

test("the upper window goes while a touch passes through it: the lower one's drag ends cut, and the next touch is its own", async ({ page }) => {
  await stacked(page);
  const f = await finger(page);
  await f.down(2, 3);
  await f.move(8, 3);
  await look(page);
  await send(page, { a: "del", s: "hi" });
  await expect.poll(async () => (await look(page)).events).toEqual(["dragend lo"]);
  await f.up();
  await f.down(2, 0);
  await f.up();
  expect(await until(page, "click lo b")).toEqual(["click lo b"]);
});

/** `hi` over the right of `lo` only, from column 6: a finger left of it
 * lands on `lo` itself. Fingers by number, as CDP has them. */
async function beside(page: Page) {
  await open(page);
  await write(page, "\x1b[?1000h\x1b[?1006h\x1b[H");
  await send(page, { a: "doc", s: "lo", scroll: "1", q: "2" }, LO);
  await send(page, { a: "place", s: "lo", c: "20", r: "10", q: "2" });
  await write(page, "\x1b[1;7H");
  await send(page, { a: "doc", s: "hi", q: "2" }, HI);
  await send(page, { a: "place", s: "hi", c: "30", r: "10", q: "2" });
  await take(page);
  const cdp = await page.context().newCDPSession(page);
  const down = new Map<number, { x: number; y: number }>();
  const all = () => [...down].map(([id, p]) => ({ id, ...p }));
  const at = async (c: number, r: number) => {
    const [x, y] = await screenPoint(page, [c, r]);
    return { x, y };
  };
  return {
    down: async (id: number, c: number, r: number) => {
      down.set(id, await at(c, r));
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: all() });
    },
    move: async (id: number, c: number, r: number) => {
      const from = down.get(id)!;
      const to = await at(c, r);
      const n = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 3));
      for (let i = 1; i <= n; i++) {
        down.set(id, { x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: all() });
      }
    },
    up: async (id: number) => {
      const p = down.get(id)!;
      down.delete(id);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ id, ...p }] });
    },
  };
}

test("a touch passed down whose end the window above never heard is over with the next touch on the lower window itself: its drag ends cut, once", async ({ page }) => {
  const f = await beside(page);
  await f.down(1, 8, 3);
  await f.move(1, 10, 3);
  expect((await look(page)).events[0]).toBe("dragstart lo d");
  // The window above hears nothing of the lift, and tells of none.
  // (These listeners are the page's: a surface's frame runs no script.)
  const frame = (s: string) => page.locator(`.hotty-surface[data-surface="${s}"] iframe`);
  await frame("hi").evaluate((f: HTMLIFrameElement) => {
    f.contentWindow!.addEventListener("touchend", (e) => e.stopImmediatePropagation(), { capture: true, once: true });
  });
  // The lower one is told of a touch that is lost as the browser tells it.
  await frame("lo").evaluate((f: HTMLIFrameElement) => {
    const w = window as unknown as { cancels: number };
    w.cancels = 0;
    f.contentWindow!.addEventListener("touchcancel", () => w.cancels++, true);
  });
  await f.up(1);
  expect((await look(page)).events).toEqual([]);
  await f.down(2, 2, 0);
  expect((await look(page)).events).toEqual(["dragend lo"]);
  await f.up(2);
  expect(await until(page, "click lo b")).toEqual(["click lo b"]);
  expect(await page.evaluate(() => (window as unknown as { cancels: number }).cancels)).toBe(1);
  // And the next one through the window above is a touch of its own.
  await f.down(1, 8, 2);
  await f.up(1);
  expect(await until(page, "focus lo in")).toEqual(["focus lo in"]);
});

test("WebKit touch quirks: click with pointerType=mouse keeps touch, Text Touch.target is not swallowed, and passthrough to cells works without TouchEvent constructor", async ({ page }) => {
  await open(page);
  await write(page, "\x1b[?1000h\x1b[?1006h\x1b[H");
  await send(
    page,
    { a: "doc", s: "nav", q: "2" },
    `<style>html,body{margin:0;pointer-events:none}#settings{pointer-events:auto;position:absolute;top:0;left:0;width:calc(4*var(--hotty-cell-w));height:var(--hotty-cell-h)}</style>` +
      `<button id="settings" type="button" data-on="click drag drop secondary contextmenu"><span id="ic">⚙</span></button>`,
  );
  await send(page, { a: "place", s: "nav", c: "20", r: "4", q: "2" });
  await take(page);

  // 1. WebKit sets click.pointerType === "mouse" after a touch pointerdown:
  //    the reported click must still carry pointer: "touch".
  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('.hotty-surface[data-surface="nav"] iframe')!;
    const doc = frame.contentDocument!;
    const win = frame.contentWindow as Window & typeof globalThis;
    const btn = doc.getElementById("settings")!;
    const r = btn.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, composed: true, button: 0, clientX: r.left + 4, clientY: r.top + 4 };
    btn.dispatchEvent(new win.PointerEvent("pointerdown", { ...at, pointerId: 1, pointerType: "touch", isPrimary: true, buttons: 1 }));
    btn.dispatchEvent(new win.PointerEvent("pointerup", { ...at, pointerId: 1, pointerType: "touch", isPrimary: true, buttons: 0 }));
    btn.dispatchEvent(new win.MouseEvent("mousedown", { ...at, detail: 1, buttons: 1 }));
    btn.dispatchEvent(new win.MouseEvent("mouseup", { ...at, detail: 1, buttons: 0 }));
    btn.dispatchEvent(new win.PointerEvent("click", { ...at, detail: 1, pointerId: 1, pointerType: "mouse", isPrimary: true }));
  });
  let { msgs } = await take(page);
  const touchClick = msgs.find((m) => m.get("e") === "click" && m.get("t") === "settings");
  expect((touchClick?.body as { pointer?: string } | undefined)?.pointer).toBe("touch");

  // A subsequent real mouse click (with a mouse pointerdown) reports "mouse".
  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('.hotty-surface[data-surface="nav"] iframe')!;
    const doc = frame.contentDocument!;
    const win = frame.contentWindow as Window & typeof globalThis;
    const btn = doc.getElementById("settings")!;
    const r = btn.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, composed: true, button: 0, clientX: r.left + 4, clientY: r.top + 4 };
    btn.dispatchEvent(new win.PointerEvent("pointerdown", { ...at, pointerId: 2, pointerType: "mouse", isPrimary: true, buttons: 1 }));
    btn.dispatchEvent(new win.PointerEvent("pointerup", { ...at, pointerId: 2, pointerType: "mouse", isPrimary: true, buttons: 0 }));
    btn.dispatchEvent(new win.PointerEvent("click", { ...at, detail: 1, pointerId: 2, pointerType: "mouse", isPrimary: true }));
  });
  ({ msgs } = await take(page));
  const mouseClick = msgs.find((m) => m.get("e") === "click" && m.get("t") === "settings");
  expect((mouseClick?.body as { pointer?: string } | undefined)?.pointer).toBe("mouse");

  // 2. WebKit sets Touch.target to a Text node when tapping an icon glyph:
  //    passTouches must recognize its parent Element and NOT swallow it.
  const prevented = await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('.hotty-surface[data-surface="nav"] iframe')!;
    const doc = frame.contentDocument!;
    const win = frame.contentWindow as Window & typeof globalThis;
    const text = doc.getElementById("ic")!.firstChild!;
    const r = doc.getElementById("settings")!.getBoundingClientRect();
    const touch = { identifier: 7, target: text, clientX: r.left + 4, clientY: r.top + 4, screenX: 0, screenY: 0 };
    const ev = new win.Event("touchstart", { bubbles: true, cancelable: true, composed: true });
    for (const [k, v] of Object.entries({ touches: [touch], targetTouches: [touch], changedTouches: [touch] })) {
      Object.defineProperty(ev, k, { value: v });
    }
    text.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(prevented).toBe(false);

  // 3. Passthrough touches onto terminal cells still work when TouchEvent is
  //    not constructible (as on Safari/iOS WebKit).
  await page.evaluate(() => {
    (window as unknown as { TouchEvent?: unknown }).TouchEvent = undefined;
  });
  const f = await finger(page);
  await f.down(12, 2);
  await f.up();
  await page.waitForTimeout(200);
  expect((await look(page)).mouse).toEqual([["down", 12, 2], ["up", 12, 2]]);
});
