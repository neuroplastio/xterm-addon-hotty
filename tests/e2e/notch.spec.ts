// A notched wheel with Ctrl and a touchpad's pinch, as each engine sends
// them to a page: Chromium's legacy ticks and Firefox's differ.
import { expect, test } from "@playwright/test";
import { open, send, surface, take } from "./helpers.ts";

for (const [name, deltaY, legacy, precise] of [
  ["Chromium's notch", 100, -120, false],
  ["Firefox's notch in pixels", 100, -300, false],
  ["Chromium's pinch", 4.5, -120, true],
  ["Firefox's pinch", 4.5, -13, true],
] as const) {
  test(`with Ctrl, ${name} is ${precise ? "precise" : "a notch"}`, async ({ page }) => {
    await open(page);
    await send(page, { a: "doc", s: "x", q: "2" }, `<style>body{margin:0}#w{width:100px;height:60px}</style><div id=w data-on=wheel></div>`);
    await send(page, { a: "place", s: "x", c: "20", r: "4", q: "2" });
    await take(page);
    await surface(page, "x").locator("#w").evaluate((el, [deltaY, legacy]) => {
      const e = new WheelEvent("wheel", { deltaY, ctrlKey: true, bubbles: true, cancelable: true });
      Object.defineProperty(e, "wheelDeltaY", { value: legacy });
      el.dispatchEvent(e);
    }, [deltaY, legacy]);
    await expect.poll(async () => (await take(page)).msgs.map((m) => (m.body as { precise?: boolean }).precise)).toEqual([precise]);
  });
}

test("the scale the host shows is the wheel's to six places", async ({ page }) => {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, `<style>body{margin:0}#w{width:100px;height:60px;--z:1}</style><div id=w data-on=wheel data-wheel=move data-zoom="--z minimum-scale=0.1 maximum-scale=30"></div>`);
  await send(page, { a: "place", s: "x", c: "20", r: "4", q: "2", pace: "1" });
  await surface(page, "x").locator("#w").evaluate((el) => el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true })));
  await expect.poll(() => page.evaluate(() => window.hotty.addon.look("x", "w")!.props["--hotty-scale"])).toBeCloseTo(Math.exp(0.2), 5);
});
