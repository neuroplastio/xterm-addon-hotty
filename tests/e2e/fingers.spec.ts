// A 0.10 session's touch (SPEC §9, §9.1): a drag per finger, a tap beside
// a drag, gestures on an element with `gesture`, the kind of pointer on
// events, the terminal's `pointer` event, and the wheel an element takes.
// A 0.9 session hears none of it. Several fingers come from CDP, so
// Chromium only.

import { expect, test, type Page } from "@playwright/test";
import { open, sansArea, send, surface, take } from "./helpers.ts";

type P = { x: number; y: number };

const evs = (msgs: Awaited<ReturnType<typeof take>>["msgs"]) =>
  msgs.filter((m) => m.get("a") === "ev").map((m) => [m.get("e"), m.get("t") ?? "", sansArea(m.body)] as [string, string, unknown]);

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

async function place(page: Page, html: string, rows = "8", v = "0.10") {
  await send(page, { a: "q", n: "0", v });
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

test.describe("a 0.10 session's touch", () => {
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
    const last = spread.filter(([e]) => e === "gesture").at(-1)![2] as { scale: { value: number }; angle: { value: number } };
    expect(last.scale.value).toBeGreaterThan(1.5);
    expect(Math.abs(last.angle.value)).toBeLessThan(5);
    // A quarter turn, clockwise: the second finger goes down, the first up.
    const d = 90;
    await h.move({ 1: [d, -d], 2: [-d, d] });
    await page.waitForTimeout(50);
    const turned = evs((await take(page)).msgs).filter(([e]) => e === "gesture").at(-1)![2] as { angle: { value: number } };
    expect(turned.angle.value).toBeGreaterThan(60);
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

test.describe("a 0.10 session's wheel", () => {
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

// A 0.9 session is as 0.9 had it (HOST.md §5): none of the above leaks.
test.describe("a 0.9 session", () => {
  test.use({ hasTouch: true });
  test.beforeEach(async ({ page }) => {
    await open(page, "?pty=0");
  });

  test("hears no pointer event and no pointer on a click, from a mouse or a touch", async ({ page }) => {
    await place(page, `<button id=b style="width:200px;height:60px">b</button>`, "4", "0.9");
    const b = await box(page, "b");
    await page.mouse.click(b.x + 20, b.y + 20);
    await page.touchscreen.tap(b.x + 30, b.y + 20);
    // Over the cells too: a press there is no `pointer` event.
    const screen = (await page.locator(".xterm-screen").boundingBox())!;
    await page.mouse.click(screen.x + screen.width - 20, screen.y + screen.height - 20);
    await page.touchscreen.tap(screen.x + screen.width - 20, screen.y + screen.height - 20);
    const got = (await take(page)).msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "focus" && m.get("e") !== "blur").map((m) => [m.get("e"), (m.body as { pointer?: string } | null)?.pointer]);
    expect(got).toEqual([["click", undefined], ["click", undefined]]);
  });

  test("a drag has no finger and no pointer, a second finger ends it with no cut, and nothing more is heard", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "several fingers come from CDP");
    await place(page, FIELD, "8", "0.9");
    const r = await box(page, "f");
    const h = await hand(page);
    await h.down(1, { x: r.x + 40, y: r.y + 40 });
    await h.move({ 1: [30, 0] });
    await h.down(2, { x: r.x + 200, y: r.y + 40 });
    await h.move({ 1: [20, 0], 2: [0, 30] });
    await h.up(2);
    await h.up(1);
    const got = evs((await take(page)).msgs);
    expect(got.map(([e]) => e).filter((e) => e !== "drag")).toEqual(["dragstart", "dragend"]);
    for (const [, , d] of got) {
      expect(d).not.toHaveProperty("finger");
      expect(d).not.toHaveProperty("pointer");
      expect(d).not.toHaveProperty("cut");
    }
    expect(got.at(-1)![1]).toBe("");
  });

  test("under touch-action none, a tie pans as 0.9 has it: no drag", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "several fingers come from CDP");
    await place(page, FIELD, "8", "0.9");
    const r = await box(page, "f");
    const h = await hand(page);
    await h.down(1, { x: r.x + 40, y: r.y + 20 });
    await h.move({ 1: [60, 60] });
    await h.up(1);
    expect(evs((await take(page)).msgs).map(([e]) => e)).not.toContain("dragstart");
  });

  test("two fingers on an element with gesture make no gesture", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "several fingers come from CDP");
    await place(page, FIELD.replace(`data-on="drag"`, `data-on="drag gesture"`), "18", "0.9");
    const r = await box(page, "f");
    const h = await hand(page);
    await h.down(1, { x: r.x + 100, y: r.y + 150 });
    await h.down(2, { x: r.x + 200, y: r.y + 150 });
    await h.move({ 1: [-40, 0], 2: [40, 0] });
    await h.up(2);
    await h.up(1);
    await page.waitForTimeout(50);
    expect(evs((await take(page)).msgs).filter(([e]) => e.startsWith("gesture"))).toEqual([]);
  });

  test("a wheel over an element with wheel is no event: the terminal's, as 0.9 has it", async ({ page }) => {
    await place(page, `<style>body{margin:0}#w{position:absolute;inset:0}</style><div id=w data-on="wheel"></div>`, "8", "0.9");
    const r = await box(page, "w");
    await page.mouse.move(r.x + 50, r.y + 20);
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(100);
    expect(evs((await take(page)).msgs).filter(([e]) => e === "wheel")).toEqual([]);
  });
});
