// Local feedback (SPEC §9.11) on a phone: a touch screen of a
// phone's size, fingers from CDP. The shared vectors check the rest
// (conformance.spec.ts).

import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { delta, holdRests, letRest, open, send, surface, take } from "./helpers.ts";
import type { Float } from "../../src/msgpack.ts";

// Headless Chromium gives no touch `:active`, on any page: it is checked on
// a phone, by hand.
test.use({ hasTouch: true, viewport: { width: 390, height: 780 }, deviceScaleFactor: 3 });

const touches = () => test.skip(test.info().project.name !== "chromium", "Playwright gives Firefox no touch moves");

type Look = { props: Record<string, number | null>; attrs: Record<string, string | null>; active: boolean; ink: boolean };

async function place(page: Page, html: string, rows = "12", scroll = "0") {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2", scroll }, `<style>body{margin:0}</style>${html}`);
  await send(page, { a: "place", s: "x", c: "30", r: rows, q: "2", pace: "1" });
  await take(page);
}

const look = (page: Page, id: string) =>
  page.evaluate((id) => (window.hotty as unknown as { addon: { look(s: string, id: string): Look } }).addon.look("x", id), id);

const events = async (page: Page) =>
  (await take(page)).msgs.filter((m) => m.get("a") === "ev").map((m) => [m.get("e"), m.get("t") ?? "", m.body] as const);

async function finger(page: Page) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  let at = { x: 0, y: 0 };
  const send = (type: "touchStart" | "touchMove" | "touchEnd") =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [at] });
  const frame = () => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
  return {
    async down(x: number, y: number) {
      at = { x, y };
      await send("touchStart");
      await frame();
    },
    async move(x: number, y: number, steps = 8) {
      const from = at;
      for (let i = 1; i <= steps; i++) {
        at = { x: from.x + ((x - from.x) * i) / steps, y: from.y + ((y - from.y) * i) / steps };
        await send("touchMove");
        await frame();
      }
    },
    async up() {
      await send("touchEnd");
      await frame();
    },
  };
}

const centre = async (page: Page, id: string) => {
  const b = (await surface(page, "x").locator(`#${id}`).boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};

const TOAST =
  `<style>#t{width:200px;height:40px;touch-action:pan-y;translate:calc(var(--hotty-translate-x,0)*1px) 0;transition:translate .1s}#t:active{transition:none}</style>` +
  `<div id=t data-on="drag" data-release="dismiss(x 40%)">toast</div>`;

test("a touch drag follows the finger, and a flick dismisses", async ({ page }) => {
  touches();
  await place(page, TOAST);
  const f = await finger(page);
  const t = await centre(page, "t");
  await f.down(t.x - 50, t.y);
  await f.move(t.x + 10, t.y);
  const during = await look(page, "t");
  expect(during.props["--hotty-translate-x"]).toBeCloseTo(60, 0);
  expect(during.attrs["data-hotty-moving"]).toBe("");
  // Nothing of it is in the program's document.
  const attrs = await page.evaluate(() => (window.hotty as unknown as { addon: { inspect(s: string, id: string): { attrs: Record<string, string> } } }).addon.inspect("x", "t").attrs);
  expect(attrs.style).toBeUndefined();
  // A delta mid-drag keeps what the host shows, and sets the program's own.
  await delta(page, { s: "x" }, { op: "var", t: "t", k: "--mine", v: "1" });
  expect((await look(page, "t")).props["--hotty-translate-x"]).toBeCloseTo(60, 0);
  await f.move(t.x + 90, t.y);
  await f.up();
  const after = await look(page, "t");
  expect(after.attrs).toEqual({ "aria-busy": "true", "data-hotty-moving": null });
  const end = (await events(page)).find(([e]) => e === "dragend")![2] as { to: string; translation: Float[]; velocity: Float[] };
  expect(end.to).toBe("right");
  expect(end.translation[0]!.value).toBeCloseTo(140, 0);
  expect(end.velocity[0]!.value).toBeGreaterThan(0);
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  expect((await look(page, "t")).props["--hotty-translate-x"]).toBeNull();
  expect(await surface(page, "x").locator("#t").getAttribute("style")).toBe("--mine: 1;");
});

test("ink follows a finger over a canvas and goes with the answer", async ({ page }) => {
  touches();
  await place(page, `<div id=k data-on="drag" data-ink style="--hotty-ink: 4px red;height:200px;touch-action:none"></div>`);
  const f = await finger(page);
  const k = await centre(page, "k");
  await f.down(k.x - 60, k.y - 40);
  await f.move(k.x + 60, k.y + 40);
  expect((await look(page, "k")).ink).toBe(true);
  const painted = () => page.evaluate(() => {
    const c = document.querySelector<HTMLCanvasElement>("canvas.hotty-ink");
    if (!c) return 0;
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
    return n;
  });
  expect(await painted()).toBeGreaterThan(500);
  await f.up();
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  expect((await look(page, "k")).ink).toBe(false);
  expect(await painted()).toBe(0);
});

test("ink is as wide as the transforms around its element draw it", async ({ page }) => {
  touches();
  await place(page, `<style>html{transform-origin:0 0;transform:scale(1.5)}</style><div id=k data-on="drag" data-ink style="--hotty-ink: 4px red;width:200px;height:60px;touch-action:none"></div>`);
  const f = await finger(page);
  const k = await centre(page, "k");
  await f.down(k.x - 60, k.y);
  await f.move(k.x + 60, k.y);
  const thick = await page.evaluate(() => {
    const c = document.querySelector<HTMLCanvasElement>("canvas.hotty-ink")!;
    const d = c.getContext("2d")!.getImageData(c.width >> 1, 0, 1, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) n += d[i]! / 255;
    return n / devicePixelRatio;
  });
  expect(thick).toBeCloseTo(6, 0);
  await f.up();
});

// Sentinels past the edges of a stage that clips: one 50 px right of it, one
// 150 px right, and one that asks with a margin.
const STAGE =
  `<style>body{margin:0}#stage{position:relative;overflow:hidden;width:200px;height:100px}#c{position:absolute;left:0;top:0;width:200px;height:100px;translate:calc(var(--hotty-translate-x,0)*1px) 0;touch-action:none}i{position:absolute;top:0;width:10px;height:10px}</style>` +
  `<div id=stage><div id=c data-on="drag gesture"><i id=near style="left:250px" data-on=view data-view-margin="0 50%"></i><i id=far style="left:350px" data-on=view data-view-margin="0 50%"></i></div></div>`;

const views = async (page: Page) => (await take(page)).msgs.filter((m) => m.get("e") === "view").map((m) => Object.keys((m.body as { in: object }).in).sort().join());

test("data-view-margin counts what is near, and view is sent while a drag moves it there", async ({ page }) => {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, STAGE);
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  await expect.poll(() => views(page)).toEqual(["near"]);
  const c = (await surface(page, "x").locator("#stage").boundingBox())!;
  // Playwright's own mouse stalls here in Chromium (drag.spec.ts).
  const cdp = test.info().project.name === "chromium" ? await page.context().newCDPSession(page) : null;
  const mouse = async (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number) => {
    if (cdp) await cdp.send("Input.dispatchMouseEvent", { type, x: c.x + x, y: c.y + 50, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
    else if (type === "mousePressed") await page.mouse.move(c.x + x, c.y + 50).then(() => page.mouse.down());
    else if (type === "mouseMoved") await page.mouse.move(c.x + x, c.y + 50, { steps: 4 });
    else await page.mouse.up();
  };
  await mouse("mousePressed", 150);
  await mouse("mouseMoved", 110);
  await mouse("mouseMoved", 70);
  // A held kind: it goes once the drag's round is answered (SPEC §9.10).
  await page.waitForTimeout(200);
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  await expect.poll(() => views(page)).toEqual(["far,near"]);
  await mouse("mouseReleased", 70);
});

test("a gesture also moves: the centre's travel and where it began", async ({ page }) => {
  touches();
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, STAGE);
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  const c = (await surface(page, "x").locator("#stage").boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const at = (type: "touchStart" | "touchMove" | "touchEnd", dx: number, spread: number) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [0, 1].map((id) => ({ id, x: c.x + 60 + dx + id * spread, y: c.y + 40 })) });
  await at("touchStart", 0, 40);
  for (let i = 1; i <= 5; i++) await at("touchMove", i * 6, 40);
  const got = await look(page, "c");
  expect(got.props["--hotty-translate-x"]).toBeCloseTo(30, 0);
  expect(got.props["--hotty-origin-x"]).toBeCloseTo(80, 0);
  expect(got.props["--hotty-origin-y"]).toBeCloseTo(40, 0);
  await at("touchEnd", 0, 0);
});

test("a gesture composes with the drag it takes over, and holds both until its end is answered", async ({ page }) => {
  touches();
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, STAGE);
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  const c = (await surface(page, "x").locator("#stage").boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", points: [number, number][]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ id, x: c.x + x, y: c.y + y })) });
  // Drag up 30, then two fingers about (100, 40) spread to twice.
  await touch("touchStart", [[80, 70]]);
  for (let i = 1; i <= 3; i++) await touch("touchMove", [[80, 70 - 10 * i]]);
  await touch("touchStart", [[80, 40], [120, 40]]);
  await touch("touchMove", [[60, 40], [140, 40]]);
  expect((await look(page, "c")).attrs["data-hotty-moving"]).toBe("");
  const got = (await look(page, "c")).props;
  expect(got["--hotty-scale"]).toBeCloseTo(2, 1);
  expect(got["--hotty-origin-x"]).toBeCloseTo(100, 0);
  expect(got["--hotty-translate-x"]).toBeCloseTo(0, 0);
  expect(got["--hotty-translate-y"]).toBeCloseTo(-60, 0);
  await touch("touchEnd", []);
  expect((await look(page, "c")).attrs["aria-busy"]).toBe("true");
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  expect((await look(page, "c")).props["--hotty-translate-y"]).toBeNull();
});

const COAST = `<style>body{margin:0}#d{width:40px;height:40px;background:#a40;touch-action:none;translate:calc(var(--hotty-translate-x,0)*1px) 0}</style><div id=d data-on="drag click" data-release=coast></div>`;

/** A flick of `#d` to the right, by the mouse. */
async function flick(page: Page) {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, COAST);
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  touches();
  const f = await finger(page);
  const d = await centre(page, "d");
  await f.down(d.x, d.y);
  for (let i = 1; i <= 5; i++) await f.move(d.x + 12 * i, d.y, 1);
  await f.up();
  const end = (await events(page)).find(([e]) => e === "dragend")![2] as { translation: Float[]; velocity: Float[] };
  return { f, d, rest: end.translation[0]!.value + end.velocity[0]!.value / -Math.log(0.998) };
}

const x = async (page: Page) => (await look(page, "d")).props["--hotty-translate-x"];

test("a coast carries a flick to the point the program can tell from dragend, and holds it for the answer", async ({ page }) => {
  const { rest } = await flick(page);
  expect((await look(page, "d")).attrs["data-hotty-moving"]).toBe("");
  await expect.poll(() => x(page), { timeout: 8000 }).toBeCloseTo(rest, 0);
  expect((await events(page)).filter(([e]) => e === "coastcancel")).toEqual([]);
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  expect(await x(page)).toBeNull();
});

test("an answer during a coast takes the rest point out of what is shown, which comes to nothing", async ({ page }) => {
  const { rest } = await flick(page);
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  const during = await x(page);
  expect(during!).toBeLessThan(0);
  expect(during!).toBeGreaterThan(-rest);
  await expect.poll(() => x(page), { timeout: 8000 }).toBeNull();
});

test("a press stops a coast, says where, and makes no click", async ({ page }) => {
  const { f, d } = await flick(page);
  await page.waitForTimeout(100);
  const at = (await centre(page, "d"));
  await f.down(at.x, d.y);
  const stopped = await x(page);
  await f.up();
  await page.waitForTimeout(200);
  expect(await x(page)).toBeCloseTo(stopped!, 0);
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  const got = await events(page);
  const end = got.find(([e]) => e === "coastcancel")!;
  expect(end[1]).toBe("d");
  expect((end[2] as { translation: Float[] }).translation[0]!.value).toBeCloseTo(stopped!, 0);
  expect(got.map(([e]) => e)).not.toContain("click");
});

const BOARD = `<style>body{margin:0}#b{width:200px;height:100px;translate:calc(var(--hotty-translate-x,0)*1px) calc(var(--hotty-translate-y,0)*1px)}</style><div id=b data-on=wheel data-wheel=move></div>`;

test("data-wheel=move: the wheel moves and Ctrl scales about the pointer, until its round is answered", async ({ page }) => {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, BOARD);
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  const b = (await surface(page, "x").locator("#b").boundingBox())!;
  const wheel = (dx: number, dy: number, ctrl = false) =>
    surface(page, "x").locator("#b").evaluate((el, [dx, dy, ctrl]) => {
      const r = el.getBoundingClientRect();
      // Where the element was laid out: its host translation taken off.
      const t = (n: string) => Number((el as HTMLElement).style.getPropertyValue(n) || 0);
      const left = (el as HTMLElement).offsetLeft;
      const top = (el as HTMLElement).offsetTop;
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: dx, deltaY: dy, ctrlKey: !!ctrl, clientX: left + 100, clientY: top + 40 }));
      return [r.left, t("--hotty-translate-x")];
    }, [dx, dy, Number(ctrl)]);
  expect(b.width).toBe(200);
  // Past the gesture's gap, so the two are apart.
  await wheel(0, 30);
  let got = (await look(page, "b")).props;
  expect([got["--hotty-translate-x"], got["--hotty-translate-y"]]).toEqual([0, -30]);
  expect((await look(page, "b")).attrs).toEqual({ "aria-busy": null, "data-hotty-moving": "" });
  await page.waitForTimeout(300);
  await wheel(0, -100 * Math.log(2), true);
  got = (await look(page, "b")).props;
  expect(got["--hotty-scale"]).toBeGreaterThan(1.1);
  expect(got["--hotty-origin-x"]).toBeCloseTo(100, 0);
  await page.waitForTimeout(100);
  const sent = (await events(page)).filter(([e]) => e === "wheel");
  expect((sent[0]![2] as { offset: Float[] }).offset.map((f) => Math.round(f.value))).toEqual([100, 40]);
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  await page.waitForTimeout(100);
  await send(page, { a: "ready", s: "x", ack: "2000", q: "2" });
  expect((await look(page, "b")).props["--hotty-translate-y"]).toBeNull();
});

/** A wheel over #b at (100, 40) of where it is laid out. */
const wheelAt = (page: Page, dy: number, ctrl = false) =>
  surface(page, "x").locator("#b").evaluate((el, [dy, ctrl]) => {
    const [left, top] = [(el as HTMLElement).offsetLeft, (el as HTMLElement).offsetTop];
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: dy, ctrlKey: !!ctrl, clientX: left + 100, clientY: top + 40 }));
  }, [dy, Number(ctrl)]);

/** The one event `e` the program hears next. */
async function sentOne(page: Page, e: string) {
  let got: (readonly [unknown, unknown, unknown])[] = [];
  await expect.poll(async () => (got = (await events(page)).filter(([name]) => name === e)).length).toBe(1);
  return got[0]![2] as Record<string, unknown>;
}

test('data-wheel="move hold": the plain wheel\'s moves stay until wheelend\'s answer, and Ctrl scales round by round beneath them', async ({ page }) => {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, BOARD.replace("data-wheel=move", 'data-wheel="move hold"'));
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  // The steps go slower than the 150 ms the wheel rests after.
  await holdRests(page);
  const wheel = (dy: number, ctrl = false) => wheelAt(page, dy, ctrl);
  const sent = (e: string) => sentOne(page, e);
  const shown = async () => {
    const { props, attrs } = await look(page, "b");
    return { x: props["--hotty-translate-x"], y: props["--hotty-translate-y"], scale: props["--hotty-scale"], moving: attrs["data-hotty-moving"], busy: attrs["aria-busy"] };
  };
  const offset = (detail: Record<string, unknown>) => (detail.offset as Float[]).map((f) => Math.round(f.value));
  await wheel(30);
  const plain = await sent("wheel");
  expect(plain.dy).toEqual(expect.objectContaining({ value: 30 }));
  expect(offset(plain)).toEqual([100, 40]);
  // The program answers the round without moving the element: what the host
  // shows stays.
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  expect(await shown()).toEqual({ x: 0, y: -30, scale: null, moving: "", busy: null });
  await wheel(-100 * Math.log(2), true);
  let got = await look(page, "b");
  expect(got.props["--hotty-scale"]).toBeGreaterThan(1.1);
  // Beneath the held move, about the point under the pointer: the pointer
  // less the translation held, which the scale adds nothing to. So the
  // point under the pointer stays put.
  expect([got.props["--hotty-origin-x"], got.props["--hotty-origin-y"]]).toEqual([100, 70]);
  expect(got.props["--hotty-translate-y"]).toBeCloseTo(-30, 6);
  const ctrl = await sent("wheel");
  expect(ctrl.mods).toBeDefined();
  expect(offset(ctrl)).toEqual([100, 70]);
  await send(page, { a: "ready", s: "x", ack: "2000", q: "2" });
  expect(await shown()).toEqual({ x: 0, y: -30, scale: null, moving: "", busy: null });
  await letRest(page);
  const end = (await sent("wheelend")) as { translation: Float[] };
  expect(end.translation.map((f) => f.value)).toEqual([0, -30]);
  expect(await shown()).toEqual({ x: 0, y: -30, scale: null, moving: null, busy: "true" });
  await send(page, { a: "ready", s: "x", ack: "3000", q: "2" });
  got = await look(page, "b");
  expect([got.props["--hotty-translate-y"], got.attrs["aria-busy"]]).toEqual([null, null]);
});

test('data-wheel="move hold" with zoom snaps: the program scales to wheelend\'s to, then moves by its translation, so the snap goes beneath the held move', async ({ page }) => {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, BOARD.replace("data-wheel=move", 'data-wheel="move hold" style="--z: 1" data-zoom="--z snap(1, 2)"'));
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  await holdRests(page);
  await wheelAt(page, 30);
  // A touchpad's pinch: Ctrl and small deltas, to about 1.8.
  for (let i = 0; i < 3; i++) await wheelAt(page, -20, true);
  await letRest(page);
  const end = (await sentOne(page, "wheelend")) as { translation: Float[]; to: string };
  expect([end.translation.map((f) => f.value), end.to]).toEqual([[0, -30], "2"]);
  const got = (await look(page, "b")).props;
  // The snap is about the point under the pointer, (100, 40 + 30), and the
  // held move goes on top of it: the pointer's point stays at (100, 40).
  expect(got["--hotty-scale"]).toBeCloseTo(2, 6);
  expect([got["--hotty-origin-x"], got["--hotty-origin-y"]]).toEqual([100, 70]);
  expect(got["--hotty-translate-x"]).toBeCloseTo(0, 6);
  expect(got["--hotty-translate-y"]).toBeCloseTo(-30, 6);
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  expect((await look(page, "b")).props["--hotty-scale"]).toBeNull();
});

// A canvas's shape: a pad with an id of its own, a world it moves, tiles
// whose ids are by position.
const pad = (tiles: string, attrs = "") => `<div id=pad data-on="drag" ${attrs}><div id=_1><i id=_2>${tiles}</i></div></div>`;
const CANVAS = `<style>body{margin:0}#pad{width:200px;height:80px;touch-action:none;translate:calc(var(--hotty-translate-x,0)*1px) 0}</style><div id=stage>${pad("a")}</div>`;

const EDITS: [string, object[]][] = [
  ["morphs its children", [{ op: "inner", t: "pad", v: "<div id=_0>new</div><div id=_1><i id=_2>b</i></div>" }]],
  ["rewrites its style and class", [{ op: "attr", t: "pad", k: "style", v: "height: 70px" }, { op: "attr", t: "pad", k: "class", v: "x" }]],
  ["morphs what holds it", [{ op: "inner", t: "stage", v: pad("b", "class=y") }]],
  ["removes it and puts it back", [{ op: "remove", t: "pad" }, { op: "append", t: "stage", v: pad("b") }]],
];

for (const [what, ops] of EDITS) {
  test(`a hold stays through a delta that ${what}`, async ({ page }) => {
    await open(page);
    await send(page, { a: "doc", s: "x", q: "2" }, CANVAS);
    await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
    // The mouse: a touch's events go to the node it began on, removed or not.
    const cdp = test.info().project.name === "chromium" ? await page.context().newCDPSession(page) : null;
    const mouse = async (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) => {
      if (cdp) await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
      else if (type === "mousePressed") await page.mouse.move(x, y).then(() => page.mouse.down());
      else if (type === "mouseMoved") await page.mouse.move(x, y);
      else await page.mouse.up();
      await page.waitForTimeout(50);
    };
    const f = { down: (x: number, y: number) => mouse("mousePressed", x, y), move: (x: number, y: number) => mouse("mouseMoved", x, y), up: () => mouse("mouseReleased", at.x + 50, at.y) };
    const at = await centre(page, "pad");
    await f.down(at.x, at.y);
    await f.move(at.x + 30, at.y);
    await delta(page, { s: "x" }, ...(ops as Parameters<typeof delta>[2][]));
    const shown = async () => {
      const got = await look(page, "pad");
      return [Math.round(got.props["--hotty-translate-x"] ?? NaN), got.attrs["data-hotty-moving"], got.attrs["aria-busy"]];
    };
    expect(await shown()).toEqual([30, "", null]);
    await f.move(at.x + 50, at.y);
    expect(await shown()).toEqual([50, "", null]);
    await f.up();
    await delta(page, { s: "x" }, ...(ops as Parameters<typeof delta>[2][]));
    expect(await shown()).toEqual([50, null, "true"]);
    await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
    expect(await shown()).toEqual([NaN, null, null]);
  });
}

for (const dpr of [1, 1.5, 2]) {
  test.describe(`at a device pixel ratio of ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test("a wheel's notch is no touchpad's", async ({ page }) => {
      touches();
      await open(page);
      await send(page, { a: "doc", s: "x", q: "2" }, BOARD);
      await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2" });
      const b = (await surface(page, "x").locator("#b").boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: b.x + 100, y: b.y + 40, deltaX: 0, deltaY: 100, modifiers: 2 });
      await expect.poll(async () => (await events(page)).map(([, , d]) => (d as { precise: boolean }).precise)).toEqual([false]);
    });
  });
}

test("a touch drag goes on, and ends, though a delta takes away the node under the finger", async ({ page }) => {
  touches();
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, `<style>body{margin:0}#pad{width:200px;height:80px;touch-action:none}#_1{height:80px}</style><div id=pad data-on=drag><div id=_1>a</div></div>`);
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  const f = await finger(page);
  const at = await centre(page, "pad");
  await f.down(at.x, at.y);
  await f.move(at.x + 30, at.y);
  await delta(page, { s: "x" }, { op: "inner", t: "pad", v: "<p id=_9>b</p>" });
  await f.move(at.x + 50, at.y);
  expect((await look(page, "pad")).props["--hotty-translate-x"]).toBeCloseTo(50, 0);
  await f.up();
  expect((await events(page)).map(([e]) => e)).toContain("dragend");
});

test("notches(scale) settles a pinch on the notch nearest the program's scale times what is shown, about the fingers' centre", async ({ page }) => {
  touches();
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, `<style>body{margin:0}#c{width:200px;height:100px;touch-action:none}</style><div id=c data-on=gesture style="--z: 1" data-zoom="--z snap(0.25, 0.5, 1, 2, 4)"></div>`);
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  const c = (await surface(page, "x").locator("#c").boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", spread: number, dx = 0) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [-1, 1].map((side, id) => ({ id, x: c.x + 100 + dx + side * spread, y: c.y + 40 })) });
  await touch("touchStart", 20);
  await touch("touchMove", 30);
  await touch("touchMove", 34, 10);
  const shown = (await look(page, "c")).props;
  await touch("touchEnd", 0);
  const got = (await look(page, "c")).props;
  expect(got["--hotty-scale"]).toBe(2);
  // The centre stays where it is shown.
  expect(got["--hotty-translate-x"]).toBeCloseTo(shown["--hotty-translate-x"]!, 2);
  expect(got["--hotty-origin-x"]).toBeCloseTo(100, 0);
  const end = (await events(page)).find(([e]) => e === "gestureend")![2] as { to: string };
  expect(end.to).toBe("2");
});

// data-zoom from 0.5 to 2, with the program at --z: 1.
const BOUNDED = (zoom: string) =>
  `<style>body{margin:0}#c{width:200px;height:100px;touch-action:none}</style><div id=c data-on="gesture wheel" data-wheel=move style="--z: 1" data-zoom="--z minimum-scale=0.5 maximum-scale=2 ${zoom}"></div>`;

/** Where the host shows what the document lays out at (x, y) of #c. */
async function shownAt(page: Page, x: number, y: number) {
  const p = (await look(page, "c")).props;
  const [s, ox, oy] = [p["--hotty-scale"] ?? 1, p["--hotty-origin-x"] ?? 0, p["--hotty-origin-y"] ?? 0];
  return [ox + s * (x - ox) + (p["--hotty-translate-x"] ?? 0), oy + s * (y - oy) + (p["--hotty-translate-y"] ?? 0), s].map((v) => Math.round(v * 10) / 10);
}

async function bounded(page: Page, attrs = "") {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, BOUNDED(attrs));
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  const c = (await surface(page, "x").locator("#c").boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const wheel = (dy: number) => cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: c.x + 60, y: c.y + 30, deltaX: 0, deltaY: dy, modifiers: 2 });
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", spread: number) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [-1, 1].map((side, id) => ({ id, x: c.x + 60 + side * spread, y: c.y + 30 })) });
  return { wheel, touch };
}

test("data-zoom: Ctrl and the wheel past the floor move nothing", async ({ page }) => {
  touches();
  const { wheel } = await bounded(page);
  for (let i = 0; i < 10; i++) await wheel(30);
  await page.waitForTimeout(100);
  const floor = await shownAt(page, 60, 30);
  expect(floor).toEqual([60, 30, 0.5]);
  const before = await shownAt(page, 0, 0);
  for (let i = 0; i < 10; i++) await wheel(30);
  await page.waitForTimeout(100);
  expect(await shownAt(page, 0, 0)).toEqual(before);
});

for (const [name, attrs, spreads, scale] of [
  ["a pinch past the floor", "", [40, 25, 10, 4], 0.5],
  ["a pinch past the ceiling", "", [10, 20, 40, 60], 2],
  ["notches at the floor", "snap(0.25, 0.5, 1)", [40, 20, 8, 4], 0.5],
] as const) {
  test(`data-zoom: ${name} keeps the point under the fingers, at the release too`, async ({ page }) => {
    touches();
    const { touch } = await bounded(page, attrs);
    await touch("touchStart", spreads[0]);
    for (const spread of spreads.slice(1)) await touch("touchMove", spread);
    expect(await shownAt(page, 60, 30)).toEqual([60, 30, scale]);
    const before = await shownAt(page, 0, 0);
    await touch("touchEnd", 0);
    expect(await shownAt(page, 0, 0)).toEqual(before);
  });
}

test("a notch settles about the fingers' centre though the pinch grew from a drag: what is under them stays", async ({ page }) => {
  touches();
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, `<style>body{margin:0}#c{width:250px;height:100px;touch-action:none}</style><div id=c data-on="drag gesture" style="--z: 1" data-zoom="--z snap(1, 2, 4)"></div>`);
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  const c = (await surface(page, "x").locator("#c").boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", points: [number, number][]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ id, x: c.x + x, y: c.y + y })) });
  await touch("touchStart", [[40, 40]]);
  for (let x = 60; x <= 140; x += 20) await touch("touchMove", [[x, 40]]);
  await touch("touchStart", [[140, 40], [180, 40]]);
  await touch("touchMove", [[128, 40], [192, 40]]);
  const p = (await look(page, "c")).props;
  const [s, ox, tx] = [p["--hotty-scale"]!, p["--hotty-origin-x"]!, p["--hotty-translate-x"]!];
  expect(s).toBeCloseTo(1.6, 1);
  // What the document lays out here is shown under the centre, at 160.
  const under = ox + (160 - tx - ox) / s;
  await touch("touchEnd", []);
  const q = (await look(page, "c")).props;
  expect(q["--hotty-scale"]).toBe(2);
  expect(q["--hotty-origin-x"]! + 2 * (under - q["--hotty-origin-x"]!) + q["--hotty-translate-x"]!).toBeCloseTo(160, 0);
});

for (const [name, attrs, spreads, past, bound] of [
  ["past the floor", "", [40, 25, 10, 5], 0.5 * (0.125 / 0.5) ** 0.3, 0.5],
  ["past the ceiling", "", [10, 20, 30, 40], 2 * (4 / 2) ** 0.3, 2],
  ["past the floor, with notches", "snap(0.25, 0.5, 1)", [40, 20, 8, 5], 0.5 * (0.125 / 0.5) ** 0.3, 0.5],
] as const) {
  test(`bounce: a pinch ${name} resists, and eases back about the fingers, answered or not`, async ({ page }) => {
    touches();
    const { touch } = await bounded(page, attrs);
    await surface(page, "x").locator("#c").evaluate((el) => el.setAttribute("data-zoom", el.getAttribute("data-zoom") + " bounce"));
    await touch("touchStart", spreads[0]);
    for (const spread of spreads.slice(1)) await touch("touchMove", spread);
    const [x, y, s] = await shownAt(page, 60, 30);
    expect([x, y]).toEqual([60, 30]);
    expect(s).toBeCloseTo(past, 1);
    await touch("touchEnd", 0);
    await page.waitForTimeout(400);
    expect(await shownAt(page, 60, 30)).toEqual([60, 30, bound]);
  });
}

test("bounce: a touchpad's Ctrl wheel past the floor resists, and eases back once it rests", async ({ page }) => {
  touches();
  const { wheel } = await bounded(page);
  await surface(page, "x").locator("#c").evaluate((el) => el.setAttribute("data-zoom", "--z minimum-scale=0.5 maximum-scale=2 bounce"));
  for (let i = 0; i < 14; i++) await wheel(30);
  const [x, y, s] = await shownAt(page, 60, 30);
  expect([x, y]).toEqual([60, 30]);
  expect(s).toBeLessThan(0.45);
  await page.waitForTimeout(600);
  expect(await shownAt(page, 60, 30)).toEqual([60, 30, 0.5]);
});

test("a precise Ctrl wheel's rest settles on a zoom snap about the pointer, and wheelend says which", async ({ page }) => {
  touches();
  const { wheel } = await bounded(page, "snap(0.5, 1, 2)");
  for (let i = 0; i < 8; i++) await wheel(30);
  await page.waitForTimeout(600);
  expect(await shownAt(page, 60, 30)).toEqual([60, 30, 0.5]);
  const end = (await events(page)).find(([e]) => e === "wheelend")!;
  expect((end[2] as { to?: string }).to).toBe("0.5");
});
