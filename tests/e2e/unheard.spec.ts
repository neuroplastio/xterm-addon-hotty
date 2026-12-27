// A finger whose lift the surface never hears (fingers.ts): the next touch
// whose fingers are all new ends what was left of it. The touch events are
// made by hand in the surface's document, with the lists a browser would
// give, so every browser runs these; the browser's own fingers and lists
// are in fingers.spec.ts and through.spec.ts, by CDP.
//
// And a lift that is heard in one place only: a touch's events go to the
// node it began on, and once a delta has taken that node out of the
// document they reach nothing else. The long press (surface.ts) listens
// there too.

import { expect, test, type Page } from "@playwright/test";
import { delta, open, sansArea, sansMotion, send, surface, take } from "./helpers.ts";

test.use({ hasTouch: true });

type Contact = { id: number; x: number; y: number; stylus?: boolean };

const DOC =
  `<style>body{margin:0}#f{position:absolute;inset:0;touch-action:none}#b{position:absolute;right:0;top:0;width:60px;height:40px}</style>` +
  `<div id=f data-on="drag" data-steps="100 100"></div><button id=b>b</button>`;

async function placed(page: Page, doc = DOC) {
  await open(page, "?pty=0");
  await send(page, { a: "q", n: "0", v: "0.11,0.12,0.13" });
  await send(page, { a: "doc", s: "x", q: "2" }, doc);
  await send(page, { a: "place", s: "x", c: "40", r: "8", q: "2" });
  await take(page);
}

/** One touch event in the surface's document: the contacts that `changed`,
 * and all that are `down` after it. A contact keeps the element it touched. */
const fire = (page: Page, type: "touchstart" | "touchmove" | "touchend", changed: Contact[], down: Contact[]) =>
  surface(page, "x").locator("html").evaluate((root, [type, changed, down]) => {
    const doc = root.ownerDocument;
    const w = doc.defaultView as unknown as { touched?: Record<number, Element> };
    const touched = (w.touched ??= {});
    const touch = (c: Contact) => {
      const target = (touched[c.id] ??= doc.elementFromPoint(c.x, c.y)!);
      return {
        identifier: c.id, target, clientX: c.x, clientY: c.y, pageX: c.x, pageY: c.y, screenX: c.x, screenY: c.y,
        radiusX: 0, radiusY: 0, rotationAngle: 0, force: 0.5, ...(c.stylus ? { touchType: "stylus" } : {}),
      };
    };
    const lists = { touches: down.map(touch), targetTouches: down.map(touch), changedTouches: changed.map(touch) };
    const e = new Event(type, { bubbles: true, cancelable: true, composed: true });
    for (const [k, v] of Object.entries(lists)) Object.defineProperty(e, k, { value: v });
    const target = lists.changedTouches[0]!.target;
    if (type === "touchend") for (const c of changed) delete touched[c.id];
    target.dispatchEvent(e);
  }, [type, changed, down] as const);

/** The drags the program heard begin and end, without their moves: each
 * as its event, its target, and whether it was cut. */
async function drags(page: Page) {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return (await take(page)).msgs
    .filter((m) => m.get("a") === "ev" && (m.get("e") === "dragstart" || m.get("e") === "dragend"))
    .map((m) => [m.get("e"), m.get("t") ?? "", (sansMotion(sansArea(m.body)) as { cut?: boolean }).cut === true]);
}

/** A finger down at `from` that goes 30 pixels to the right: a drag. */
async function drag(page: Page, f: Contact, others: Contact[] = []) {
  await fire(page, "touchstart", [f], [...others, f]);
  for (let i = 1; i <= 5; i++) {
    f = { ...f, x: f.x + 6 };
    await fire(page, "touchmove", [f], [...others, f]);
  }
  return f;
}

test("a drag whose finger's lift was never heard ends cut, once, with the next touch whose fingers are all new, and that touch is its own", async ({ page }) => {
  await placed(page);
  await drag(page, { id: 1, x: 40, y: 80 });
  expect(await drags(page)).toEqual([["dragstart", "f", false]]);
  // No lift. Another finger, all there is in the lists.
  let f = await drag(page, { id: 2, x: 40, y: 120 });
  expect(await drags(page)).toEqual([["dragend", "", true], ["dragstart", "f", false]]);
  await fire(page, "touchend", [f], []);
  expect(await drags(page)).toEqual([["dragend", "f", false]]);
  // And the same finger's number again is a new finger.
  f = await drag(page, { id: 1, x: 40, y: 80 });
  await fire(page, "touchend", [f], []);
  expect(await drags(page)).toEqual([["dragstart", "f", false], ["dragend", "f", false]]);
});

test("a finger beside one still down ends nothing: both are in the lists", async ({ page }) => {
  await placed(page);
  const a = await drag(page, { id: 1, x: 40, y: 80 });
  const b = await drag(page, { id: 2, x: 40, y: 120 }, [a]);
  expect(await drags(page)).toEqual([["dragstart", "f", false], ["dragstart", "f", false]]);
  await fire(page, "touchend", [b], [a]);
  await fire(page, "touchend", [a], []);
  expect(await drags(page)).toEqual([["dragend", "f", false], ["dragend", "f", false]]);
});

test("a pen's contact is no finger in the count: one that lands beside a drag ends nothing, and one still down hides no finger that is gone", async ({ page }) => {
  await placed(page);
  let a = await drag(page, { id: 1, x: 40, y: 80 });
  const pen: Contact = { id: 7, x: 200, y: 100, stylus: true };
  await fire(page, "touchstart", [pen], [a, pen]);
  a = { ...a, x: a.x + 6 };
  await fire(page, "touchmove", [a], [a, pen]);
  expect(await drags(page)).toEqual([["dragstart", "f", false]]);
  // The finger's lift is never heard; the pen stays down, and a finger lands.
  const b = await drag(page, { id: 2, x: 40, y: 120 }, [pen]);
  expect(await drags(page)).toEqual([["dragend", "", true], ["dragstart", "f", false]]);
  await fire(page, "touchend", [b], [pen]);
  expect(await drags(page)).toEqual([["dragend", "f", false]]);
});

/** An element that takes a long press, under a node that a delta removes. */
const held = (on: string) =>
  `<style>body{margin:0}#m,#in{position:absolute;inset:0}#m{touch-action:none}</style><div id=m ${on}><span id=in>in</span></div>`;
const MENU = held(`data-on="contextmenu"`);
/** Past the long press (500 ms, SPEC §9.1). */
const LONG = 700;

/** What the program heard of `kinds`, each as its event and its target. */
async function heard(page: Page, ...kinds: string[]) {
  return (await take(page)).msgs
    .filter((m) => m.get("a") === "ev" && kinds.includes(m.get("e") ?? ""))
    .map((m) => [m.get("e"), m.get("t") ?? ""]);
}

async function gone(page: Page) {
  await delta(page, { s: "x", q: "2" }, { op: "remove", t: "in" });
  await expect(surface(page, "x").locator("#in")).toHaveCount(0);
}

test("a touch that lifts from a node a delta took away is no long press", async ({ page }) => {
  await placed(page, MENU);
  const f: Contact = { id: 0, x: 40, y: 60 };
  // Held on the node, it is one.
  await fire(page, "touchstart", [f], [f]);
  await page.waitForTimeout(LONG);
  expect(await heard(page, "contextmenu")).toEqual([["contextmenu", "m"]]);
  await fire(page, "touchend", [f], []);
  // Lifted from the node once it is gone, it is none.
  await fire(page, "touchstart", [f], [f]);
  await gone(page);
  await fire(page, "touchend", [f], []);
  await page.waitForTimeout(LONG);
  expect(await heard(page, "contextmenu")).toEqual([]);
});

test("a touch that moves off on a node a delta took away is no long press, and one held still there is", async ({ page }) => {
  await placed(page, MENU);
  let f: Contact = { id: 0, x: 40, y: 60 };
  await fire(page, "touchstart", [f], [f]);
  await gone(page);
  f = { ...f, x: f.x + 40 };
  await fire(page, "touchmove", [f], [f]);
  await page.waitForTimeout(LONG);
  expect(await heard(page, "contextmenu")).toEqual([]);
  await fire(page, "touchend", [f], []);
  // Held still, the element that takes the long press is still there.
  await placed(page, MENU);
  f = { id: 0, x: 40, y: 60 };
  await fire(page, "touchstart", [f], [f]);
  await gone(page);
  await page.waitForTimeout(LONG);
  expect(await heard(page, "contextmenu")).toEqual([["contextmenu", "m"]]);
  await fire(page, "touchend", [f], []);
});

test(`data-drag="hold": a touch that lifts from a node a delta took away picks nothing up`, async ({ page }) => {
  await placed(page, held(`data-on="drag" data-drag="hold" data-steps="100 100"`));
  const f: Contact = { id: 0, x: 40, y: 60 };
  await fire(page, "touchstart", [f], [f]);
  await gone(page);
  await fire(page, "touchend", [f], []);
  await page.waitForTimeout(LONG);
  expect(await heard(page, "dragstart", "dragend", "contextmenu")).toEqual([]);
});

test("the browser's own finger, lifted from a node a delta took away, is no long press", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "a finger of the browser's own is CDP's");
  await placed(page, MENU);
  const r = (await surface(page, "x").locator("#m").boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const at = [{ x: r.x + 40, y: r.y + 60, id: 0 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at });
  await gone(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(LONG);
  expect(await heard(page, "contextmenu")).toEqual([]);
  // And held there, it is one.
  await placed(page, MENU);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at });
  await gone(page);
  await page.waitForTimeout(LONG);
  expect(await heard(page, "contextmenu")).toEqual([["contextmenu", "m"]]);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
});
