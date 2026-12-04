// A touchpad, as Chromium gives its pinch and its scroll: the canvas moves as
// the platform would (data-wheel="move"). At a device pixel ratio of 1.6,
// forced on the browser: an emulated one scales the deltas.

import { expect, test, type Page } from "@playwright/test";
import { open, send, surface } from "./helpers.ts";

test.use({ viewport: null, deviceScaleFactor: undefined, launchOptions: { args: ["--force-device-scale-factor=1.6", "--window-size=1200,900"] } });
test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "the gestures come from CDP"));

async function board(page: Page) {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2", scroll: "1" }, `<style>body{margin:0}#b,#s{width:400px;height:150px}#s{overflow:auto}#s>i{display:block;height:2000px}</style><div id=b data-on=wheel data-wheel=move></div><div id=s><i></i></div>`);
  await send(page, { a: "place", s: "x", c: "60", r: "18", q: "2", pace: "1" });
  const cdp = await page.context().newCDPSession(page);
  const over = async (id: string) => {
    const b = (await surface(page, "x").locator(`#${id}`).boundingBox())!;
    return { x: b.x + 200, y: b.y + 75, gestureSourceType: "mouse" as const };
  };
  const shown = () => page.evaluate(() => window.hotty.addon.look("x", "b", [])!.props);
  return { cdp, over, shown };
}

for (const s of [0.5, 2]) {
  test(`a touchpad's pinch of ${s} scales by ${s}`, async ({ page }) => {
    const { cdp, over, shown } = await board(page);
    await cdp.send("Input.synthesizePinchGesture", { ...(await over("b")), scaleFactor: s });
    await expect.poll(async () => (await shown())["--hotty-scale"]).toBeCloseTo(s, 2);
  });
}

test("a touchpad's scroll moves the canvas as far as it scrolls a box", async ({ page }) => {
  const { cdp, over, shown } = await board(page);
  for (const id of ["b", "s"]) {
    await cdp.send("Input.synthesizeScrollGesture", { ...(await over(id)), yDistance: -300, speed: 600, preventFling: true });
    await page.waitForTimeout(500);
  }
  const top = await surface(page, "x").locator("#s").evaluate((el) => el.scrollTop);
  expect(top).toBeGreaterThan(100);
  expect((await shown())["--hotty-translate-y"]).toBeCloseTo(-top, 0);
});
