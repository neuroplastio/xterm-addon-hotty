import { expect, test, type Page } from "@playwright/test";
import { open, send, surface, take } from "./helpers.ts";

test.use({ launchOptions: { firefoxUserPrefs: { "dom.w3c_touch_events.enabled": 0 } } });
test.beforeEach(({ browserName }) => test.skip(browserName !== "firefox", "only Gecko leaves touch events out"));

const events = async (page: Page) => (await take(page)).msgs.filter((m) => m.get("a") === "ev").map((m) => [m.get("e")] as const);
const look = (page: Page, id: string) => page.evaluate((id) => window.hotty.addon.look("x", id, [])!, id);

// Gecko with touch events off: a touchscreen is pointer events alone.
test("a finger drags and two pinch from pointer events alone, where there are no touch events", async ({ page }) => {
  await open(page);
  expect(await page.evaluate(() => typeof (window as Window & { TouchEvent?: unknown }).TouchEvent)).toBe("undefined");
  await send(page, { a: "doc", s: "x", q: "2" }, `<style>body{margin:0}#d,#g{width:200px;height:40px;touch-action:none}</style><div id=d data-on=drag><span id=in>drag</span></div><div id=g data-on=gesture>pinch</div>`);
  await send(page, { a: "place", s: "x", c: "34", r: "8", q: "2", pace: "1" });
  const pointer = (id: string, type: string, pointerId: number, x: number, y: number) =>
    surface(page, "x").locator(`#${id}`).evaluate((el, [type, pointerId, x, y]) => {
      el.dispatchEvent(new PointerEvent(type as string, { bubbles: true, cancelable: true, pointerType: "touch", pointerId: pointerId as number, clientX: x as number, clientY: y as number, isPrimary: pointerId === 1 }));
    }, [type, pointerId, x, y] as const);
  await pointer("in", "pointerdown", 1, 20, 10);
  await pointer("in", "pointermove", 1, 40, 10);
  await pointer("in", "pointermove", 1, 50, 10);
  expect((await look(page, "d")).props["--hotty-translate-x"]).toBe(30);
  await pointer("in", "pointerup", 1, 50, 10);
  await pointer("g", "pointerdown", 2, 60, 60);
  await pointer("g", "pointerdown", 3, 100, 60);
  await pointer("g", "pointermove", 2, 40, 60);
  await pointer("g", "pointermove", 3, 120, 60);
  expect((await look(page, "g")).props["--hotty-scale"]).toBe(2);
  await pointer("g", "pointerup", 2, 40, 60);
  await pointer("g", "pointerup", 3, 120, 60);
  await page.waitForTimeout(100);
  await send(page, { a: "ready", s: "x", ack: "1000", q: "2" });
  const kinds = (await events(page)).map(([e]) => e);
  for (const kind of ["dragstart", "dragend", "gesturestart", "gestureend"]) expect(kinds).toContain(kind);
});
