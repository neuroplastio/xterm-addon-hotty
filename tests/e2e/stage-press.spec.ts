// A stage's press and the keyboard (SPEC §9.1, §10.1, §11). A pointer that
// goes down on a stage may be a pan or a pinch, which press nothing: the
// surface that has the keyboard keeps it, with its caret and what is
// selected in it, until the input turns out to press. A tap or a click
// does (the lift without a pan), a scrub and a reorder as they begin, a
// long press the stage takes, and a press with Alt, which is the
// program's, at once. Where no surface has the keyboard, the terminal has
// the focus as soon as the pointer is down: the stage's keys hang on it.

import { expect, test, type Page } from "@playwright/test";
import { float, Writer, type Body } from "../../src/msgpack.ts";
import { cell, open, send, surface, take, write } from "./helpers.ts";

const stage = (page: Page) => page.locator(".hotty-motion");

type View = Record<string, unknown>;

/** The program on the alternate screen: a stage of 60 by 16 cells with
 * `body` as its plan, over two sources, and under it a surface `f` with a
 * text field. */
async function start(page: Page, body: Record<string, unknown>) {
  await open(page);
  await write(page, "\x1b[?1049h\x1b[H");
  await send(page, { a: "q", v: "0.11,0.12,0.13" });
  await send(page, { a: "doc", s: "scene" }, "<p id=own>the stage's own</p>");
  for (const s of ["one", "two"]) await send(page, { a: "doc", s, source: "scene", c: "20", r: "10" }, `<body style="margin:0"><p id=p>${s}</p>`);
  await send(page, { a: "doc", s: "f" }, `<style>body{margin:0}</style><input id=i data-on="caret input" value="field text">`);
  await write(page, "\x1b[H");
  await send(page, { a: "place", s: "scene", c: "60", r: "16", C: "1", motion: "1", n: "1" }, new Writer().body({ rev: 1, ...body } as Body));
  await write(page, "\x1b[18;1H");
  await send(page, { a: "place", s: "f", c: "30", r: "2", n: "2" });
  const answers = (await take(page)).msgs.filter((m) => m.get("n")).map((m) => `${m.get("n")} ${m.get("a")}`);
  expect(answers).toEqual(["1 ok", "2 ok"]);
  await expect(surface(page, "f").locator("#i")).toBeVisible();
  const o = (await stage(page).boundingBox())!;
  return { o, ...(await cell(page)) };
}

/** `f`'s field has the keyboard: its caret after "fie", or "ld " selected
 * from there. */
async function inField(page: Page, what: "caret" | "selection") {
  await send(page, { a: "focus", s: "f", t: "i", q: "2" });
  await page.keyboard.press("Home");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
  if (what === "selection") for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.waitForTimeout(100);
  await take(page);
  return what === "caret" ? [3, 3] : [3, 6];
}

/** What `f`'s document says of its field. */
const field = (page: Page) =>
  surface(page, "f").locator("#i").evaluate((el: HTMLInputElement) => ({
    sel: [el.selectionStart, el.selectionEnd],
    focused: el.ownerDocument.activeElement === el && el.ownerDocument.hasFocus(),
  }));

/** The events sent since the last call: the field's surface's by name, the
 * stage's by kind and action. */
const sent = async (page: Page) =>
  (await take(page)).msgs.filter((m) => m.get("a") === "ev").map((m) => (m.get("s") === "f" ? `${m.get("e")} f` : `${m.get("e")} ${m.get("t") ?? ""}`.trim()));
const ofField = (events: string[]) => events.filter((e) => e.endsWith(" f"));
/** The field's events and the stage's actions among them, in their order:
 * what kind of pointer it is and where the camera is are told besides. */
const told = async (page: Page) => (await sent(page)).filter((e) => e.endsWith(" f") || e.startsWith("motion"));
const first = (events: string[], kind: string) => events.findIndex((e) => e.startsWith(kind));

const fingers = async (page: Page) => {
  const cdp = await page.context().newCDPSession(page);
  const o = (await stage(page).boundingBox())!;
  return (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", ...points: [number, number][]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x: o.x + x, y: o.y + y, id })) });
};

const R = [0, 0, 180, 150].map(float);
/** A camera over one view that takes a tap. */
const CAMERA = { camera: [0, 0, float(1)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }] as View[] };
/** A view that is swiped away to the left, or tapped. */
const SWIPE = { views: [{ id: "a", src: "one", r: R, hit: { left: "go", tap: "tap" } }] as View[], routes: { go: { views: [] }, tap: { views: [{ id: "a", src: "one", r: R }] } } };
/** Two views that are carried to each other's places. */
const ORDER = { views: [{ id: "a", src: "one", r: R, hit: { reorder: "a" } }, { id: "b", src: "two", r: [250, 0, 80, 80], hit: { reorder: "b" } }] as View[] };

for (const what of ["caret", "selection"] as const) {
  test(`a mouse's pan of the camera leaves the focused field its ${what} and its keyboard`, async ({ page }) => {
    const { o } = await start(page, CAMERA);
    const sel = await inField(page, what);
    const before = await field(page);
    expect(before).toEqual({ sel, focused: true });
    await page.mouse.move(o.x + 300, o.y + 60);
    await page.mouse.down();
    await page.waitForTimeout(100);
    expect(await field(page)).toEqual(before);
    await page.mouse.move(o.x + 340, o.y + 80, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const events = await sent(page);
    expect(first(events, "camera")).toBeGreaterThanOrEqual(0);
    expect(ofField(events)).toEqual([]);
    expect(await field(page)).toEqual(before);
    // The keys are the field's still.
    await page.keyboard.type("X");
    expect(await surface(page, "f").locator("#i").inputValue()).toBe(what === "caret" ? "fieXld text" : "fieXtext");
  });
}

test("a wheel on the stage moves no keyboard", async ({ page }) => {
  const { o } = await start(page, CAMERA);
  await inField(page, "caret");
  const before = await field(page);
  await page.mouse.move(o.x + 300, o.y + 60);
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(300);
  expect(ofField(await sent(page))).toEqual([]);
  expect(await field(page)).toEqual(before);
});

test("a click that activates a view takes the keyboard first: the program hears the blur, then the action", async ({ page }) => {
  const { o } = await start(page, CAMERA);
  await inField(page, "selection");
  await page.mouse.move(o.x + 150, o.y + 150);
  await page.mouse.down();
  await page.waitForTimeout(100);
  // Down is no press yet.
  expect(await told(page)).toEqual([]);
  expect((await field(page)).focused).toBe(true);
  await page.mouse.up();
  await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=motion")).toBe(true);
  expect(await told(page)).toEqual(["blur f", "motion in"]);
  // The field keeps what was selected in it (SPEC §10.2), and the keys
  // are the terminal's.
  expect(await field(page)).toEqual({ sel: [3, 6], focused: false });
  await page.keyboard.press("x");
  expect((await take(page)).raw).toBe("x");
});

test("a click on the stage where nothing takes it takes the keyboard too", async ({ page }) => {
  const { o } = await start(page, CAMERA);
  await inField(page, "caret");
  await page.mouse.click(o.x + 300, o.y + 30);
  await page.waitForTimeout(200);
  expect(ofField(await sent(page))).toEqual(["blur f"]);
  expect((await field(page)).focused).toBe(false);
});

test("a click on a stage that waits for the program is a click still: it takes the keyboard, and activates nothing", async ({ page }) => {
  const { o } = await start(page, CAMERA);
  await page.mouse.click(o.x + 150, o.y + 150);
  await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=motion")).toBe(true);
  // The program has not answered, and gives the field the keyboard.
  await inField(page, "caret");
  await page.mouse.move(o.x + 150, o.y + 150);
  await page.mouse.down();
  await page.waitForTimeout(100);
  expect(await told(page)).toEqual([]);
  await page.mouse.up();
  await page.waitForTimeout(200);
  expect(await told(page)).toEqual(["blur f"]);
  // And a pointer that went elsewhere before it lifted clicked nothing.
  await inField(page, "caret");
  await page.mouse.down();
  await page.mouse.move(o.x + 220, o.y + 190, { steps: 3 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  expect(await told(page)).toEqual([]);
  expect((await field(page)).focused).toBe(true);
});

test("a secondary button on the stage presses nothing", async ({ page }) => {
  const { o } = await start(page, CAMERA);
  await inField(page, "selection");
  await page.mouse.click(o.x + 300, o.y + 60, { button: "right" });
  await page.waitForTimeout(200);
  expect(await told(page)).toEqual([]);
  expect(await field(page)).toEqual({ sel: [3, 6], focused: true });
});

test("a scrub takes the keyboard as it begins, before its action is told", async ({ page }) => {
  const { o } = await start(page, SWIPE);
  await inField(page, "caret");
  await page.mouse.move(o.x + 150, o.y + 50);
  await page.mouse.down();
  await page.waitForTimeout(100);
  expect(await told(page)).toEqual([]);
  await page.mouse.move(o.x + 120, o.y + 50, { steps: 3 });
  expect(await told(page)).toEqual(["blur f"]);
  await page.mouse.move(o.x + 40, o.y + 50, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=motion")).toBe(true);
  expect(await told(page)).toEqual(["motion go"]);
});

test("a view held to be carried takes the keyboard when the stage takes the long press", async ({ page }) => {
  const { o } = await start(page, ORDER);
  await inField(page, "caret");
  await page.mouse.move(o.x + 50, o.y + 50);
  await page.mouse.down();
  await page.waitForTimeout(150);
  expect(await told(page)).toEqual([]);
  await page.waitForTimeout(450);
  expect(await told(page)).toEqual(["blur f"]);
  await page.mouse.move(o.x + 280, o.y + 40, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=motion")).toBe(true);
  expect(await told(page)).toEqual(["motion a"]);
});

test("a mouse that carries a view at once takes the keyboard as it begins", async ({ page }) => {
  const { o } = await start(page, ORDER);
  await inField(page, "caret");
  await page.mouse.move(o.x + 50, o.y + 30);
  await page.mouse.down();
  await page.mouse.move(o.x + 52, o.y + 70, { steps: 4 });
  await page.waitForTimeout(50);
  expect(await told(page)).toEqual(["blur f"]);
  await page.mouse.up();
});

test("a press with Alt, the program's, takes the keyboard at once", async ({ page }) => {
  const { o } = await start(page, CAMERA);
  await write(page, "\x1b[?1002h\x1b[?1006h");
  await inField(page, "caret");
  await page.keyboard.down("Alt");
  await page.mouse.move(o.x + 300, o.y + 60);
  await page.mouse.down();
  await page.waitForTimeout(100);
  expect(await told(page)).toEqual(["blur f"]);
  await page.keyboard.up("Alt");
  await page.mouse.up();
});

test("where no surface has the keyboard, the terminal has the focus as soon as a pointer is down on the stage", async ({ page }) => {
  const { o } = await start(page, CAMERA);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.mouse.move(o.x + 300, o.y + 60);
  await page.mouse.down();
  expect(await page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea"))).toBe(true);
  await page.keyboard.press("x");
  expect((await take(page)).raw).toBe("x");
  await page.mouse.up();
});

test.describe("fingers", () => {
  test.use({ hasTouch: true });
  test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "Playwright gives Firefox no touch moves"));

  for (const what of ["caret", "selection"] as const) {
    test(`a finger's pan and two fingers' pinch leave the focused field its ${what} and its keyboard`, async ({ page }) => {
      await start(page, CAMERA);
      const sel = await inField(page, what);
      const before = await field(page);
      expect(before).toEqual({ sel, focused: true });
      const touch = await fingers(page);
      await touch("touchStart", [300, 60]);
      await page.waitForTimeout(100);
      expect(await field(page)).toEqual(before);
      await touch("touchMove", [320, 70]);
      await touch("touchMove", [350, 90]);
      await touch("touchEnd");
      await page.waitForTimeout(400);
      await touch("touchStart", [200, 100]);
      await touch("touchStart", [200, 100], [300, 100]);
      await touch("touchMove", [180, 100], [320, 100]);
      await touch("touchMove", [150, 100], [350, 100]);
      await touch("touchEnd");
      await page.waitForTimeout(400);
      const events = await sent(page);
      expect(first(events, "camera")).toBeGreaterThanOrEqual(0);
      expect(ofField(events)).toEqual([]);
      expect(await field(page)).toEqual(before);
      await page.keyboard.type("X");
      expect(await surface(page, "f").locator("#i").inputValue()).toBe(what === "caret" ? "fieXld text" : "fieXtext");
    });
  }

  test("a finger's tap takes the keyboard before its action is told, and one that is cancelled takes nothing", async ({ page }) => {
    await start(page, CAMERA);
    await inField(page, "caret");
    const touch = await fingers(page);
    await touch("touchStart", [150, 150]);
    await page.waitForTimeout(100);
    await touch("touchCancel");
    await page.waitForTimeout(200);
    expect(ofField(await sent(page))).toEqual([]);
    expect((await field(page)).focused).toBe(true);
    await touch("touchStart", [150, 150]);
    await page.waitForTimeout(60);
    expect(ofField(await sent(page))).toEqual([]);
    await touch("touchEnd");
    await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).includes("e=motion")).toBe(true);
    expect(await told(page)).toEqual(["blur f", "motion in"]);
  });
});
