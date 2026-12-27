// An 0.11 session's touch (SPEC §9, §9.1): a drag per finger, a tap beside
// a drag, gestures on an element with `gesture`, the kind of pointer on
// events, the terminal's `pointer` event, and the wheel an element takes.
// Several fingers come from CDP, so Chromium only.

import { expect, test, type Page } from "@playwright/test";
import { delta, open, sansArea, sansMotion, send, surface, take, write } from "./helpers.ts";

type P = { x: number; y: number };

const evs = (msgs: Awaited<ReturnType<typeof take>>["msgs"]) =>
  msgs.filter((m) => m.get("a") === "ev").map((m) => [m.get("e"), m.get("t") ?? "", sansMotion(sansArea(m.body))] as [string, string, unknown]);

/** Fingers through one CDP session, each with its own id: `fingers` is
 * every finger down after the event. */
async function hand(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const down = new Map<number, P>();
  const send = (type: "touchStart" | "touchMove" | "touchEnd") =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: [...down].map(([id, p]) => ({ id, x: p.x, y: p.y })) });
  return {
    down: async (id: number, p: P) => {
      down.set(id, p);
      await send("touchStart");
    },
    /** Moves the fingers by their deltas, in steps of at most 3 pixels. */
    move: async (d: Record<number, [number, number]>) => {
      const n = Math.max(1, ...Object.values(d).map(([dx, dy]) => Math.ceil(Math.hypot(dx, dy) / 3)));
      const from = new Map([...down].map(([id, p]) => [id, { ...p }]));
      for (let i = 1; i <= n; i++) {
        for (const [k, [dx, dy]] of Object.entries(d)) {
          const f = from.get(Number(k))!;
          down.set(Number(k), { x: f.x + (dx * i) / n, y: f.y + (dy * i) / n });
        }
        await send("touchMove");
      }
    },
    /** CDP lifts the fingers an end lists. */
    up: async (id: number) => {
      const p = down.get(id)!;
      down.delete(id);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ id, x: p.x, y: p.y }] });
    },
  };
}

async function place(page: Page, html: string, rows = "8") {
  await send(page, { a: "q", n: "0", v: "0.11,0.12,0.13" });
  await send(page, { a: "doc", s: "x", q: "2" }, html);
  await send(page, { a: "place", s: "x", c: "40", r: rows, q: "2" });
  await take(page);
}

async function box(page: Page, id: string) {
  return (await surface(page, "x").locator(`#${id}`).boundingBox())!;
}

const FIELD =
  `<style>body{margin:0}#f{position:absolute;inset:0;touch-action:none}#b{position:absolute;right:0;top:0;width:60px;height:40px}</style>` +
  `<div id=f data-on="drag" data-steps="100 100"></div><button id=b>b</button>`;

test.describe("an 0.11 session's touch", () => {
  test.use({ hasTouch: true });
  test.beforeEach(async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "several fingers come from CDP");
    await open(page, "?pty=0");
  });

  test("two fingers on one element each drag it on their own, with their own finger", async ({ page }) => {
    await place(page, FIELD);
    const r = await box(page, "f");
    const h = await hand(page);
    await h.down(1, { x: r.x + 40, y: r.y + 40 });
    await h.down(2, { x: r.x + 200, y: r.y + 40 });
    await h.move({ 1: [30, 0], 2: [0, 30] });
    await h.up(1);
    await h.up(2);
    const got = evs((await take(page)).msgs).filter(([e]) => e !== "pointer");
    const starts = got.filter(([e]) => e === "dragstart").map(([, t, d]) => [t, (d as { finger: number; pointer: string }).finger, (d as { pointer: string }).pointer]);
    expect(starts).toEqual([["f", 0, "touch"], ["f", 1, "touch"]]);
    const ends = got.filter(([e]) => e === "dragend").map(([, , d]) => (d as { finger: number }).finger);
    expect(ends.sort()).toEqual([0, 1]);
    // Each finger's moves are its own.
    const moves = got.filter(([e]) => e === "drag") as [string, string, { finger: number; x: number; y: number }][];
    const f0 = moves.filter(([, , d]) => d.finger === 0);
    const f1 = moves.filter(([, , d]) => d.finger === 1);
    expect(f0.length).toBeGreaterThan(0);
    expect(f1.length).toBeGreaterThan(0);
    expect(new Set(f0.map(([, , d]) => d.y)).size).toBe(1);
    expect(new Set(f1.map(([, , d]) => d.x)).size).toBe(1);
  });

  test("under touch-action none, a first move that goes as far across as down drags", async ({ page }) => {
    await place(page, FIELD);
    const r = await box(page, "f");
    const h = await hand(page);
    await h.down(1, { x: r.x + 40, y: r.y + 20 });
    await h.move({ 1: [60, 60] });
    await h.up(1);
    const got = evs((await take(page)).msgs).map(([e]) => e);
    expect(got).toContain("dragstart");
    expect(got.at(-1)).toBe("dragend");
  });

  test("a tap beside a drag is a click of what it touched, and the drag goes on", async ({ page }) => {
    await place(page, FIELD);
    const r = await box(page, "f");
    const b = await box(page, "b");
    const h = await hand(page);
    await h.down(1, { x: r.x + 40, y: r.y + 80 });
    await h.move({ 1: [20, 0] });
    await h.down(2, { x: b.x + 10, y: b.y + 10 });
    await h.up(2);
    await h.move({ 1: [20, 0] });
    await h.up(1);
    const got = evs((await take(page)).msgs).filter(([e]) => e !== "pointer").map(([e, t]) => [e, t]);
    const click = got.findIndex(([e, t]) => e === "click" && t === "b");
    expect(click, JSON.stringify(got)).toBeGreaterThan(0);
    expect(got.slice(0, click).filter(([e]) => e === "dragend")).toEqual([]);
    expect(got.slice(click + 1).some(([e]) => e === "drag")).toBe(true);
    expect(got.at(-1)).toEqual(["dragend", "f"]);
  });

  test("two fingers on an element with gesture: the first finger's drag ends, then a gesture, with the spread and the turn", async ({ page }) => {
    await place(page, FIELD.replace(`data-on="drag"`, `data-on="drag gesture"`), "18");
    const r = await box(page, "f");
    const h = await hand(page);
    await h.down(1, { x: r.x + 100, y: r.y + 150 });
    await h.move({ 1: [20, 0] });
    await h.down(2, { x: r.x + 200, y: r.y + 150 });
    // Apart: the spread doubles.
    await h.move({ 1: [-40, 0], 2: [40, 0] });
    await page.waitForTimeout(50);
    const spread = evs((await take(page)).msgs).filter(([e]) => e !== "pointer");
    const kinds = spread.map(([e, t]) => [e, t]);
    expect(kinds.slice(0, 2)).toEqual([["dragstart", "f"], kinds[1]!]);
    const gs = kinds.findIndex(([e]) => e === "gesturestart");
    expect(gs).toBeGreaterThan(0);
    expect(kinds[gs - 1]).toEqual(["dragend", ""]);
    expect(spread[gs - 1]![2]).toMatchObject({ cut: true, finger: 0 });
    expect(spread[gs]![2]).toMatchObject({ fingers: 2, pointer: "touch" });
    const last = spread.filter(([e]) => e === "gesture").at(-1)![2] as { scale: { value: number }; rotation: { value: number } };
    expect(last.scale.value).toBeGreaterThan(1.5);
    expect(Math.abs(last.rotation.value)).toBeLessThan(5);
    // A quarter turn, clockwise: the second finger goes down, the first up.
    const d = 90;
    await h.move({ 1: [d, -d], 2: [-d, d] });
    await page.waitForTimeout(50);
    const turned = evs((await take(page)).msgs).filter(([e]) => e === "gesture").at(-1)![2] as { rotation: { value: number } };
    expect(turned.rotation.value).toBeGreaterThan(60);
    await h.up(2);
    const end = evs((await take(page)).msgs).map(([e, t]) => [e, t]);
    expect(end).toEqual([["gestureend", "f"]]);
    // One finger left: nothing more until it lifts.
    await h.move({ 1: [30, 30] });
    await h.up(1);
    expect(evs((await take(page)).msgs)).toEqual([]);
  });

  test("a second finger's quick tap inside a gesture element is a click, not a gesture", async ({ page }) => {
    await place(page, `<style>body{margin:0}#g{position:absolute;inset:0;touch-action:none}</style><div id=g data-on="gesture click"></div>`);
    const r = await box(page, "g");
    const h = await hand(page);
    await h.down(1, { x: r.x + 50, y: r.y + 50 });
    await h.down(2, { x: r.x + 150, y: r.y + 50 });
    await h.up(2);
    await h.up(1);
    const got = evs((await take(page)).msgs).filter(([e]) => e !== "pointer").map(([e, t]) => [e, t]);
    expect(got.some(([e]) => e.startsWith("gesture"))).toBe(false);
    expect(got.some(([e, t]) => e === "click" && t === "g")).toBe(true);
  });

  test("a first finger that pans beside an undecided one makes the touch the host's: the other drags nothing", async ({ page }) => {
    await place(page, `<style>body{margin:0}#d{position:absolute;right:0;top:0;width:120px;bottom:0;touch-action:none}</style><p>plain</p><div id=d data-on=drag></div>`);
    const d = await box(page, "d");
    const h = await hand(page);
    await h.down(1, { x: d.x - 200, y: d.y + 40 });
    await h.down(2, { x: d.x + 40, y: d.y + 40 });
    await h.move({ 1: [0, 40] });
    await h.move({ 2: [30, 30] });
    await h.up(2);
    await h.up(1);
    expect(evs((await take(page)).msgs).filter(([e]) => e !== "pointer")).toEqual([]);
  });

  test("a gesture is the nearest element with gesture: one without an id makes none, and each finger is its own", async ({ page }) => {
    await place(page, `<style>body{margin:0}#o{position:absolute;inset:0;touch-action:none}#i{position:absolute;inset:20px}</style><div id=o data-on=gesture><div data-on="gesture"><div id=i data-on=drag></div></div></div>`, "18");
    const r = await box(page, "i");
    const h = await hand(page);
    await h.down(1, { x: r.x + 60, y: r.y + 100 });
    await h.down(2, { x: r.x + 200, y: r.y + 100 });
    await h.move({ 1: [-30, 0], 2: [30, 0] });
    await h.up(2);
    await h.up(1);
    const got = evs((await take(page)).msgs).map(([e]) => e);
    expect(got.some((e) => e.startsWith("gesture"))).toBe(false);
    expect(got.filter((e) => e === "dragstart")).toHaveLength(2);
  });

  test("a third finger outside the element joins no gesture; after a gesture, the finger left and new ones do nothing until every finger lifts", async ({ page }) => {
    await place(page, `<style>body{margin:0}#g{position:absolute;left:0;top:0;width:300px;bottom:0;touch-action:none}#o{position:absolute;left:320px;right:0;top:0;bottom:0;touch-action:none}</style><div id=g data-on=gesture></div><div id=o data-on=drag></div>`, "18");
    const g = await box(page, "g");
    const o = await box(page, "o");
    const h = await hand(page);
    await h.down(1, { x: g.x + 60, y: g.y + 100 });
    await h.down(2, { x: g.x + 200, y: g.y + 100 });
    await h.move({ 1: [-20, 0], 2: [20, 0] });
    await h.down(3, { x: o.x + 40, y: o.y + 40 });
    await h.move({ 3: [30, 0], 2: [10, 0] });
    await page.waitForTimeout(50);
    const during = evs((await take(page)).msgs).filter(([e]) => e !== "pointer");
    expect(during.map(([e]) => e)).not.toContain("dragstart");
    expect(during.filter(([e]) => e.startsWith("gesture")).every(([, , d]) => (d as { fingers: number }).fingers === 2)).toBe(true);
    await h.up(3);
    await h.up(2);
    expect(evs((await take(page)).msgs).map(([e]) => e)).toEqual(["gestureend"]);
    // One finger left: a new second one on the element makes no gesture.
    await h.down(4, { x: g.x + 200, y: g.y + 100 });
    await h.move({ 1: [-20, 0], 4: [20, 0] });
    await h.up(4);
    await h.up(1);
    expect(evs((await take(page)).msgs).filter(([e]) => e !== "pointer")).toEqual([]);
  });

  test("the pointer event says the kind when it changes, before what the input sends, and clicks carry it", async ({ page }) => {
    await place(page, `<button id=b style="width:200px;height:60px">b</button>`, "4");
    const b = await box(page, "b");
    await page.mouse.click(b.x + 20, b.y + 20);
    await page.mouse.click(b.x + 30, b.y + 20);
    const mouse = (await take(page)).msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "focus" && m.get("e") !== "blur").map((m) => [m.get("e"), (m.body as { pointer?: string } | null)?.pointer]);
    expect(mouse).toEqual([["pointer", "mouse"], ["click", "mouse"], ["click", "mouse"]]);
    await page.touchscreen.tap(b.x + 20, b.y + 20);
    const touch = (await take(page)).msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "focus" && m.get("e") !== "blur").map((m) => [m.get("e"), (m.body as { pointer?: string } | null)?.pointer]);
    expect(touch).toEqual([["pointer", "touch"], ["click", "touch"]]);
    // From the keyboard: no pointer.
    await surface(page, "x").locator("#b").focus();
    await page.keyboard.press("Enter");
    const key = (await take(page)).msgs.filter((m) => m.get("e") === "click").map((m) => (m.body as { pointer?: string } | null)?.pointer);
    expect(key).toEqual([undefined]);
  });
});

// A lift the surface never hears (its frame hidden under the finger, a
// window above that lost it, a browser that dropped it) leaves a finger in
// its count. The next touch whose fingers are all new shows that none from
// before is down, and what was left ends as a cancelled touch does.
test.describe("a finger whose lift was never heard", () => {
  test.use({ hasTouch: true });
  test.beforeEach(async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "several fingers come from CDP");
    await open(page, "?pty=0");
  });

  /** The surface hears nothing of its next `n` lifts. The listener is the
   * page's: the frame runs no script of its own. */
  const deaf = (page: Page, n = 1) =>
    page.locator('.hotty-surface[data-surface="x"] iframe').evaluate((f: HTMLIFrameElement, n) => {
      const win = f.contentWindow!;
      const stop = (e: Event) => {
        e.stopImmediatePropagation();
        if (--n <= 0) win.removeEventListener("touchend", stop, true);
      };
      win.addEventListener("touchend", stop, true);
    }, n);
  const heard = async (page: Page) => evs((await take(page)).msgs).filter(([e]) => e !== "pointer");
  const names = async (page: Page) => (await heard(page)).map(([e, t]) => [e, t]);
  /** The drags, gestures and clicks among them, without their moves. */
  const steps = async (page: Page) => (await names(page)).filter(([e]) => ["click", "dragstart", "dragend", "gesturestart", "gestureend"].includes(e!));
  const mid = (r: { x: number; y: number; width: number; height: number }): P => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

  test("a tap on a field gives it the keyboard as a first tap does, though a second finger's lift before it was never heard", async ({ page }) => {
    const doc = `<style>body{margin:0}p{margin:0;height:60px}input{display:block}</style><p id=p>text</p><input id=t data-on=click>`;
    // With its presses told (`p=1`, SPEC §5.2).
    const place = async (page: Page, html: string) => {
      await send(page, { a: "q", n: "0", v: "0.11,0.12,0.13" });
      await send(page, { a: "doc", s: "x", q: "2" }, html);
      await send(page, { a: "place", s: "x", c: "40", r: "8", p: "1", q: "2" });
      await take(page);
    };
    await place(page, doc);
    const h = await hand(page);
    const field = surface(page, "x").locator("#t");
    // A tap with nothing before it: what the program hears of one.
    await h.down(1, mid(await box(page, "t")));
    await h.up(1);
    await expect(field).toBeFocused();
    const first = await names(page);
    expect(first.map(([e]) => e).sort()).toEqual(["click", "focus", "press"]);
    await place(page, doc);
    await expect(field).not.toBeFocused();
    const p = await box(page, "p");
    await h.down(1, { x: p.x + 40, y: p.y + 30 });
    await h.down(2, { x: p.x + 140, y: p.y + 30 });
    await h.up(1);
    await deaf(page);
    await h.up(2);
    await take(page);
    await h.down(1, mid(await box(page, "t")));
    await h.up(1);
    await expect(field).toBeFocused();
    expect(await names(page)).toEqual(first);
    await page.keyboard.type("ab");
    await expect(field).toHaveValue("ab");
  });

  test("a touch that was the host's ends with the next touch, though its last lift was never heard: a finger drags again", async ({ page }) => {
    await place(page, `<style>body{margin:0}#d{position:absolute;right:0;top:0;width:120px;bottom:0;touch-action:none}</style><p>plain</p><div id=d data-on=drag></div>`);
    const d = await box(page, "d");
    const h = await hand(page);
    await h.down(1, { x: d.x - 200, y: d.y + 40 });
    await h.down(2, { x: d.x + 40, y: d.y + 40 });
    await h.move({ 1: [0, 40] });
    await h.up(2);
    await deaf(page);
    await h.up(1);
    expect(await heard(page)).toEqual([]);
    await h.down(1, { x: d.x + 40, y: d.y + 40 });
    await h.move({ 1: [30, 0] });
    await h.up(1);
    expect(await steps(page)).toEqual([["dragstart", "d"], ["dragend", "d"]]);
  });

  test("a drag left behind ends cut, once, with the next touch, which is then a touch of its own", async ({ page }) => {
    await place(page, FIELD);
    const r = await box(page, "f");
    const b = await box(page, "b");
    const h = await hand(page);
    await h.down(1, { x: r.x + 40, y: r.y + 80 });
    await h.move({ 1: [20, 0] });
    await deaf(page);
    await h.up(1);
    expect(await steps(page)).toEqual([["dragstart", "f"]]);
    // Another finger, by its number: the one from before would be taken for
    // the same finger still down.
    await h.down(2, mid(b));
    const cut = (await heard(page)).filter(([e]) => e === "dragend");
    expect(cut.map(([e, t]) => [e, t])).toEqual([["dragend", ""]]);
    expect(cut[0]![2]).toMatchObject({ cut: true });
    await h.up(2);
    let tap: (string | undefined)[][] = [];
    await expect.poll(async () => (tap = [...tap, ...(await steps(page))])).toEqual([["click", "b"]]);
    await h.down(1, { x: r.x + 40, y: r.y + 80 });
    await h.move({ 1: [20, 0] });
    await h.up(1);
    expect(await steps(page)).toEqual([["dragstart", "f"], ["dragend", "f"]]);
  });

  test("a gesture left behind ends, once, with the next touch, and two fingers make a new one", async ({ page }) => {
    await place(page, FIELD.replace(`data-on="drag"`, `data-on="gesture"`), "18");
    const r = await box(page, "f");
    const h = await hand(page);
    const pinch = async () => {
      await h.down(1, { x: r.x + 100, y: r.y + 150 });
      await h.down(2, { x: r.x + 200, y: r.y + 150 });
      await h.move({ 1: [-30, 0], 2: [30, 0] });
      await page.waitForTimeout(50);
    };
    await pinch();
    expect(await steps(page)).toEqual([["gesturestart", "f"]]);
    await deaf(page, 2);
    await h.up(1);
    await h.up(2);
    expect(await heard(page)).toEqual([]);
    await pinch();
    expect(await steps(page)).toEqual([["gestureend", "f"], ["gesturestart", "f"]]);
    await h.up(1);
    await h.up(2);
    expect(await steps(page)).toEqual([["gestureend", "f"]]);
  });

  // The other way round: a finger that is down must stay one, whatever the
  // browser's list of fingers says of it.
  test("a finger still down on a node a delta took away is not ended by a second finger that lands: its drag goes on", async ({ page }) => {
    await place(page, FIELD.replace(`<div id=f data-on="drag" data-steps="100 100"></div>`, `<div id=f data-on="drag" data-steps="100 100"><span id=in style="position:absolute;inset:0">in</span></div>`));
    const r = await box(page, "f");
    const b = await box(page, "b");
    const h = await hand(page);
    await h.down(1, { x: r.x + 40, y: r.y + 80 });
    await h.move({ 1: [20, 0] });
    await delta(page, { s: "x", q: "2" }, { op: "remove", t: "in" });
    await expect(surface(page, "x").locator("#in")).toHaveCount(0);
    await h.move({ 1: [20, 0] });
    expect(await steps(page)).toEqual([["dragstart", "f"]]);
    await h.down(2, mid(b));
    await h.up(2);
    await h.move({ 1: [20, 0] });
    await h.up(1);
    expect(await steps(page)).toEqual([["click", "b"], ["dragend", "f"]]);
  });

  // Chromium gives a whole touch to the frame of its first finger: one
  // that lands in another frame is heard by neither.
  test("a finger that lands on another surface ends nothing of a drag on this one", async ({ page }) => {
    await place(page, FIELD);
    await write(page, "\x1b[12;1H");
    await send(page, { a: "doc", s: "y", q: "2" }, `<style>body{margin:0}</style><button id=o style="width:100px;height:40px">o</button>`);
    await send(page, { a: "place", s: "y", c: "40", r: "4", q: "2" });
    await take(page);
    const r = await box(page, "f");
    const o = (await surface(page, "y").locator("#o").boundingBox())!;
    const h = await hand(page);
    await h.down(1, { x: r.x + 40, y: r.y + 80 });
    await h.move({ 1: [20, 0] });
    await h.down(2, mid(o));
    await h.up(2);
    await h.move({ 1: [20, 0] });
    await h.up(1);
    expect((await steps(page)).filter(([e]) => e !== "click")).toEqual([["dragstart", "f"], ["dragend", "f"]]);
  });
});

test.describe("an 0.11 session's wheel", () => {
  test.beforeEach(async ({ page }) => {
    await open(page, "?pty=0");
  });

  test("a wheel over an element with wheel is the program's: its pixels once a frame, with the step and the mods, Ctrl included", async ({ page }) => {
    await place(page, `<style>body{margin:0}#w{position:absolute;inset:0}</style><div id=w data-on="wheel" data-steps="100 100"></div>`);
    const r = await box(page, "w");
    await page.mouse.move(r.x + r.width / 2, r.y + r.height / 4);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(10, 30);
    await page.waitForTimeout(100);
    const got = evs((await take(page)).msgs).filter(([e]) => e === "wheel");
    expect(got.length).toBeGreaterThan(0);
    expect(got.length).toBeLessThanOrEqual(4);
    const sum = got.reduce((a, [, , d]) => {
      const w = d as { dx: { value: number }; dy: { value: number } };
      return [a[0] + w.dx.value, a[1] + w.dy.value];
    }, [0, 0]);
    expect(sum).toEqual([40, 120]);
    expect(got[0]![1]).toBe("w");
    expect(got[0]![2]).toMatchObject({ x: 50, y: 25, pointer: "mouse" });
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -50);
    await page.keyboard.up("Control");
    await page.waitForTimeout(100);
    const zoom = evs((await take(page)).msgs).filter(([e]) => e === "wheel");
    expect(zoom.map(([, , d]) => (d as { mods: number }).mods)).toEqual([4]);
  });

  test("a wheel gesture keeps its element: one begun elsewhere does not become its, and one without an id is taken and reports nothing", async ({ page }) => {
    await place(page, `<style>body{margin:0}div{position:absolute;top:0;bottom:0;width:100px}#w{left:0}#n{left:120px}</style><div id=w data-on="wheel"></div><div data-on=wheel id=n2 style="left:240px"><i></i></div><div style="left:360px" data-on=wheel></div><p style="position:absolute;left:480px">plain</p>`);
    const w = await box(page, "w");
    // Begun over plain text, then over #w: not #w's.
    await page.mouse.move(w.x + 500, w.y + 20);
    await page.mouse.wheel(0, 10);
    await page.mouse.move(w.x + 50, w.y + 20);
    await page.mouse.wheel(0, 10);
    await page.waitForTimeout(250);
    expect(evs((await take(page)).msgs).filter(([e]) => e === "wheel")).toEqual([]);
    // Begun over #w, then on past it: #w's to the end.
    await page.mouse.wheel(0, 10);
    await page.mouse.move(w.x + 250, w.y + 20);
    await page.mouse.wheel(0, 10);
    await page.waitForTimeout(250);
    const got = evs((await take(page)).msgs).filter(([e]) => e === "wheel");
    expect(new Set(got.map(([, t]) => t))).toEqual(new Set(["w"]));
    expect(got.reduce((a, [, , d]) => a + (d as { dy: { value: number } }).dy.value, 0)).toBe(20);
    // An element with wheel and no id: nothing scrolls, nothing is heard.
    await page.mouse.move(w.x + 400, w.y + 20);
    await page.mouse.wheel(0, 10);
    await page.waitForTimeout(250);
    const { msgs, raw } = await take(page);
    expect(evs(msgs).filter(([e]) => e === "wheel")).toEqual([]);
    expect(raw).toBe("");
  });

  test("a wheel says whether it scrolls by pixels, as a touchpad does, or by a wheel's notches", async ({ page }) => {
    await place(page, `<style>body{margin:0}#w{position:absolute;inset:0}</style><div id=w data-on="wheel"></div>`);
    const r = await box(page, "w");
    await page.mouse.move(r.x + 50, r.y + 20);
    const kinds: boolean[] = [];
    for (const [dx, dy] of [[3, 7], [0, 120], [0, -240]]) {
      await page.mouse.wheel(dx, dy);
      await page.waitForTimeout(250);
      const got = evs((await take(page)).msgs).filter(([e]) => e === "wheel");
      kinds.push(...got.map(([, , d]) => (d as { precise: boolean }).precise));
    }
    expect(kinds).toEqual([true, false, false]);
  });
});
