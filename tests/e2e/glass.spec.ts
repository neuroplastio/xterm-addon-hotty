// A finger's distances are measured on the glass. A touch's client
// coordinates are the layout viewport's, and the visual viewport moves in
// it under a finger that stands still: on a phone, when the keyboard goes
// as the finger touches. The page keeps its terminal where it was on the
// glass by moving its layout, so the frame's place in the page jumps by the
// offset while the finger and the frame stay where they are. The slop, a
// pan's steps and the speed it is let go with must not see that jump.
//
// Headless has no keyboard. The visual viewport's offset is stubbed, and
// the page's layout moved as a page does it; a finger at a place on the
// glass is sent at that place plus the offset, as a browser gives it.

import { expect, test, type Page } from "@playwright/test";
import { float, Writer, type Body } from "../../src/msgpack.ts";
import { open, send, surface, take, write } from "./helpers.ts";

test.use({ hasTouch: true });
test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "touch input comes from CDP"));

/** How far the keyboard's going moves the visual viewport. */
const OFF = 120;

/** The visual viewport lies `offset` pixels down its layout viewport, and
 * the page has its terminal `layout` pixels down, to keep it on the glass:
 * the same, once the page has followed. */
const viewport = (page: Page, offset: number, layout = offset) =>
  page.evaluate(([offset, layout]) => {
    const w = window as unknown as { glassTop?: number };
    if (w.glassTop === undefined) Object.defineProperty(window.visualViewport!, "offsetTop", { get: () => w.glassTop, configurable: true });
    w.glassTop = offset;
    document.getElementById("term")!.style.translate = `0 ${layout}px`;
  }, [offset, layout]);

/** A document that scrolls, 3000px tall and scrolled to 300, placed 30 by
 * 16 over scrollback, with the keyboard up. A finger goes down near its
 * lower edge, where it is still over the frame once the frame lies 120
 * pixels lower on the glass: `touch(type, dy, off)` sends it `dy` pixels
 * further down the glass, where the layout viewport has it with the
 * viewport's offset `off`. */
async function scrolled(page: Page) {
  await open(page, "?pty=0");
  await write(page, Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\r\n") + "\r\n\x1b[H");
  await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, `<style>body{margin:0}#tall{height:3000px}</style><div id=tall>tall</div>`);
  await send(page, { a: "place", s: "s", c: "30", r: "16", q: "2" });
  const root = surface(page, "s").locator("html");
  await expect(surface(page, "s").locator("#tall")).toBeVisible();
  await root.evaluate((el) => {
    el.scrollTop = 300;
  });
  await viewport(page, OFF);
  const r = (await page.locator('.hotty-surface[data-surface="s"]').boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const x = r.x + r.width / 3;
  // On the glass, the finger is here.
  expect(r.height).toBeGreaterThan(OFF + 80);
  const glass = r.y - OFF + r.height - 30;
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", dy = 0, off = 0) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y: glass + dy + off }] });
  await take(page);
  return { touch, top: () => root.evaluate((el) => el.scrollTop) };
}

test("a finger that stands still while the keyboard goes scrolls nothing", async ({ page }) => {
  const { touch, top } = await scrolled(page);
  await touch("touchStart", 0, OFF);
  await viewport(page, 0);
  for (const dy of [1, 2, 1, 0]) await touch("touchMove", dy);
  await page.waitForTimeout(150);
  expect(await top()).toBe(300);
  await touch("touchEnd");
  await page.waitForTimeout(200);
  expect(await top()).toBe(300);
});

test("a pan that begins as the keyboard goes scrolls by what the finger went, as one without a keyboard does", async ({ page }) => {
  const { touch, top } = await scrolled(page);
  const pan = async () => {
    for (const dy of [-10, -20, -30, -40]) await touch("touchMove", dy);
    await page.waitForTimeout(150);
    await touch("touchEnd");
    await page.waitForTimeout(100);
  };
  await touch("touchStart", 0, OFF);
  await viewport(page, 0);
  await pan();
  expect(await top()).toBe(340);
  // And again with the viewport where it is.
  await touch("touchStart");
  await pan();
  expect(await top()).toBe(380);
});

test("the keyboard that goes in the middle of a pan moves nothing by itself", async ({ page }) => {
  const { touch, top } = await scrolled(page);
  await touch("touchStart", 0, OFF);
  for (const dy of [-10, -20]) await touch("touchMove", dy, OFF);
  expect(await top()).toBe(320);
  await viewport(page, 0);
  for (const dy of [-30, -40]) await touch("touchMove", dy);
  await page.waitForTimeout(150);
  await touch("touchEnd");
  await page.waitForTimeout(100);
  expect(await top()).toBe(340);
});

// As a phone does it: the offset is gone in one picture, and the page moves
// its layout in the next. In between the frame is not where it was on the
// glass, and the finger's place in it says so: on a Pixel it read 323
// pixels higher for one event. The finger's events are made here and given
// to the frame's document: a finger of the browser's own would have to
// move across the frame for that, and the browser would pan for it.
test("a page that moves its layout a picture after the viewport: the finger's moves in between count as they are", async ({ page }) => {
  const { top } = await scrolled(page);
  const tall = surface(page, "s").locator("#tall");
  const frame = (await page.locator('.hotty-surface[data-surface="s"]').boundingBox())!;
  // Where the finger is in the frame while the frame is where it was.
  const y0 = frame.height - 30;
  const finger = (type: "touchstart" | "touchmove" | "touchend", y: number) =>
    tall.evaluate((el, [type, y]) => {
      const t = new Touch({ identifier: 1, target: el, clientX: 40, clientY: y as number });
      const down = type === "touchend" ? [] : [t];
      el.dispatchEvent(new TouchEvent(type as string, { touches: down, targetTouches: down, changedTouches: [t], bubbles: true, cancelable: true, composed: true }));
    }, [type, y] as const);
  await finger("touchstart", y0);
  await viewport(page, 0, OFF);
  await finger("touchmove", y0 - OFF + 1);
  expect(await top()).toBe(300);
  await viewport(page, 0);
  await finger("touchmove", y0 + 2);
  expect(await top()).toBe(300);
  for (const dy of [-10, -20, -30, -40]) await finger("touchmove", y0 + dy);
  expect(await top()).toBe(340);
  await page.waitForTimeout(150);
  await finger("touchend", y0 - 40);
  await page.waitForTimeout(100);
  expect(await top()).toBe(340);
});

// The other order, which no browser was seen to give: a touch whose
// coordinates are the new viewport's while the offset reads as the old one,
// for one event. The jump comes and goes, and nothing of it stays.
test("an offset that reads one event late: the jump goes as it came", async ({ page }) => {
  const { touch, top } = await scrolled(page);
  await touch("touchStart", 0, OFF);
  await viewport(page, OFF, 0);
  await touch("touchMove", 1);
  await viewport(page, 0);
  await touch("touchMove", 2);
  for (const dy of [-10, -20, -30, -40]) await touch("touchMove", dy);
  await page.waitForTimeout(150);
  await touch("touchEnd");
  await page.waitForTimeout(100);
  expect(await top()).toBe(340);
});

test("the speed a pan is let go with has nothing of the viewport's move in it", async ({ page }) => {
  const { touch, top } = await scrolled(page);
  await touch("touchStart", 0, OFF);
  for (const dy of [-10, -12, -14, -16]) {
    await touch("touchMove", dy, OFF);
    await page.waitForTimeout(30);
  }
  await viewport(page, 0);
  await touch("touchMove", -18);
  await touch("touchEnd");
  // 2 pixels in 30 ms or more coast a few tens of pixels; the viewport's
  // 120 in one step would coast some hundreds.
  await page.waitForTimeout(900);
  const end = await top();
  expect(end).toBeGreaterThanOrEqual(318);
  expect(end).toBeLessThan(318 + 110);
});

test.describe("on the cells", () => {
  /** Mouse reports on, the keyboard up, and a finger in the middle of the
   * screen. */
  async function cells(page: Page) {
    await open(page, "?pty=0");
    await write(page, "\x1b[?1000h\x1b[?1006h");
    await viewport(page, OFF);
    await take(page);
    const r = (await page.locator(".xterm-screen").boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const x = r.x + r.width / 2;
    const glass = r.y - OFF + r.height / 2;
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", dy = 0, off = 0) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y: glass + dy + off }] });
    const raw = async () => {
      await page.waitForTimeout(250);
      return (await take(page)).raw;
    };
    return { touch, raw };
  }

  test("a tap while the keyboard goes is a tap, at the cell under the finger", async ({ page }) => {
    const { touch, raw } = await cells(page);
    // Where a tap is with the viewport at rest.
    await viewport(page, 0);
    await touch("touchStart");
    await touch("touchEnd");
    const plain = await raw();
    expect(plain).toMatch(/^\x1b\[<0;\d+;\d+M\x1b\[<0;\d+;\d+m$/);
    await viewport(page, OFF);
    await touch("touchStart", 0, OFF);
    await viewport(page, 0);
    await touch("touchMove", 1);
    await touch("touchEnd");
    expect(await raw()).toBe(plain);
  });

  test("a drag while the keyboard goes is wheel input by what the finger went", async ({ page }) => {
    const { touch, raw } = await cells(page);
    await touch("touchStart", 0, OFF);
    await viewport(page, 0);
    for (const dy of [1, 2, 1]) await touch("touchMove", dy);
    await page.waitForTimeout(150);
    await touch("touchEnd");
    // Within the slop: nothing, where the viewport's move alone would have
    // been a drag of 120 pixels.
    expect((await raw()).replace(/\x1b\[<0;\d+;\d+[Mm]/g, "")).toBe("");
  });
});

// A stage measures the same way: how far a pointer went on the glass, and
// what it is over in the stage. A page that keeps its terminal on the glass
// moves the stage with the viewport, and only the picture in between reads
// off; one that does not lets the stage slide under the finger.
test.describe("on a stage", () => {
  const R = [0, 0, 180, 150].map(float);
  /** A camera over one view that takes a tap. */
  const CAMERA = { camera: [0, 0, float(1)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }] };
  /** A view that is swiped away upward. */
  const SWIPE = { views: [{ id: "a", src: "one", r: R, hit: { up: "go" } }], routes: { go: { views: [] } } };

  /** A stage of 60 by 16 cells with `body` as its plan, and the keyboard
   * up: `follows`, the page has its terminal on the glass. `finger(id, x,
   * y, off)` is a finger at a place of the stage as it lay on the glass at
   * the start, sent where the layout viewport has it with the offset `off`. */
  async function staged(page: Page, body: Record<string, unknown>, follows: boolean) {
    await open(page);
    await write(page, "\x1b[?1049h\x1b[H");
    await send(page, { a: "q", v: "0.11,0.12,0.13" });
    await send(page, { a: "doc", s: "scene" }, "<p>the stage's own</p>");
    await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10" }, `<body style="margin:0"><p>one</p>`);
    await write(page, "\x1b[H");
    await send(page, { a: "place", s: "scene", c: "60", r: "16", C: "1", motion: "1", n: "1" }, new Writer().body({ rev: 1, ...body } as Body));
    expect((await take(page)).msgs.filter((m) => m.get("n") === "1").map((m) => m.get("a"))).toEqual(["ok"]);
    await viewport(page, OFF, follows ? OFF : 0);
    const o = (await page.locator(".hotty-motion").boundingBox())!;
    // The stage's corner on the glass.
    const top = o.y - OFF;
    // A height of the stage that is still in it once it has slid.
    const low = 2 * Math.floor((o.height - 20) / 2);
    expect(low).toBeGreaterThan(OFF + 60);
    const cdp = await page.context().newCDPSession(page);
    const down = new Map<number, { x: number; y: number }>();
    const sendAll = (type: "touchStart" | "touchMove") => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: [...down].map(([id, p]) => ({ id, ...p })) });
    return {
      low,
      finger: async (type: "touchStart" | "touchMove", points: [number, number][], off = 0) => {
        points.forEach(([x, y], id) => down.set(id, { x: o.x + x, y: top + y + off }));
        await sendAll(type);
      },
      lift: () => cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }),
      camera: async () => ((await page.evaluate(() => window.hotty.addon.motionCamera)) ?? []).map((v) => Math.round(v * 100) / 100),
      told: async () => (await take(page)).msgs.filter((m) => m.get("e") === "motion").map((m) => m.get("t")),
    };
  }

  test("a tap while the keyboard goes is a tap, in the picture before the page has followed too", async ({ page }) => {
    const { finger, lift, camera, told } = await staged(page, CAMERA, true);
    await finger("touchStart", [[150, 150]], OFF);
    // The offset is gone and the page has not moved its layout yet: the
    // finger reads 120 pixels off in the stage.
    await viewport(page, 0, OFF);
    await finger("touchMove", [[150, 151]]);
    await viewport(page, 0);
    await finger("touchMove", [[150, 150]]);
    await lift();
    await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=motion")).toBe(true);
    expect(await told()).toEqual(["in"]);
    expect(await camera()).toEqual([0, 0, 1]);
  });

  test("a pan goes by the finger's way where the page lets the stage slide under it", async ({ page }) => {
    const { finger, lift, camera, low } = await staged(page, CAMERA, false);
    await finger("touchStart", [[300, low]], OFF);
    await viewport(page, 0, 0);
    for (const dx of [10, 20, 30]) await finger("touchMove", [[300 - dx, low]]);
    await page.waitForTimeout(250);
    await lift();
    await page.waitForTimeout(200);
    expect(await camera()).toEqual([-30, 0, 1]);
  });

  test("a finger that stands still while the stage slides under it scrubs nothing and is a tap", async ({ page }) => {
    const { finger, lift } = await staged(page, { ...SWIPE, views: [{ ...SWIPE.views[0], hit: { up: "go", tap: "go" } }] }, false);
    await finger("touchStart", [[60, 140]], OFF);
    await viewport(page, 0, 0);
    await finger("touchMove", [[60, 141]]);
    await lift();
    await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=motion")).toBe(true);
    const got = (await take(page)).msgs.filter((m) => m.get("e") === "motion").map((m) => [m.get("t"), ((m.body as { travel: { value: number }[] }).travel ?? []).map((f) => Math.round(f.value))]);
    // A tap, which went nowhere: not a swipe upward of 120 pixels.
    expect(got).toEqual([["go", [0, 0]]]);
  });

  // The browser gives a finger's moves with its pictures: the camera is
  // asked for until it is there.
  test("a pinch while the stage slides under it: the camera goes by the middle's way, and zooms about where the middle is", async ({ page }) => {
    const { finger, camera, low: y } = await staged(page, CAMERA, false);
    await finger("touchStart", [[150, y]], OFF);
    await finger("touchStart", [[150, y], [350, y]], OFF);
    for (const d of [10, 20, 30, 40, 50]) await finger("touchMove", [[150 + d, y], [350 - d, y]], OFF);
    // Half as far apart, about (250, y).
    await expect.poll(camera).toEqual([125, y / 2, 0.5]);
    // The viewport moves and the fingers stand: nothing moves.
    await viewport(page, 0, 0);
    await finger("touchMove", [[200, y], [300, y]]);
    await page.waitForTimeout(150);
    expect(await camera()).toEqual([125, y / 2, 0.5]);
    // Both go 20 to the right: so does the camera.
    await finger("touchMove", [[210, y], [310, y]]);
    await finger("touchMove", [[220, y], [320, y]]);
    await expect.poll(camera).toEqual([145, y / 2, 0.5]);
    // And together, to a quarter: about the middle where it is in the stage
    // now, 120 pixels higher than the fingers found it.
    await finger("touchMove", [[232, y], [308, y]]);
    await finger("touchMove", [[245, y], [295, y]]);
    const at = y - OFF;
    await expect.poll(camera).toEqual([207.5, at + (y / 2 - at) / 2, 0.25]);
  });

  test("the speed a pan is let go with has nothing of the viewport's move in it", async ({ page }) => {
    const { finger, lift, camera, low } = await staged(page, CAMERA, false);
    await finger("touchStart", [[300, low]], OFF);
    for (const dx of [10, 12, 14, 16]) {
      await finger("touchMove", [[300 - dx, low]], OFF);
      await page.waitForTimeout(30);
    }
    await viewport(page, 0, 0);
    await finger("touchMove", [[300 - 18, low]]);
    await lift();
    await page.waitForTimeout(1200);
    const [x, y] = await camera();
    expect(Math.abs(y!)).toBeLessThan(40);
    expect(x).toBeLessThanOrEqual(-18);
    expect(x).toBeGreaterThan(-18 - 150);
  });
});
