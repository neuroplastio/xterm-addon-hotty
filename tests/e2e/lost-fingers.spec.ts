// A frame that leaves the document while a finger that began in it is down
// takes the page's touches with it: Chromium keeps that touch's pointer as
// down for good, and a finger that gets its number again makes touch events
// and no pointer event, until the page is loaded anew. Seen with a real
// finger in Chrome on Android and in headless Chromium. So a surface that
// goes under a finger keeps its frame, hidden, until the finger is up
// (`src/leave.ts`). Fingers that stay down come from CDP: Chromium only.

import { expect, test, type Page } from "@playwright/test";
import { float, Writer, type Body, type Float } from "../../src/msgpack.ts";
import { cmd, open, send, surface, take, write } from "./helpers.ts";

test.use({ hasTouch: true });
test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "a finger that stays down comes from CDP"));

type P = [number, number];

/** Fingers by id through one CDP session, at page coordinates. */
async function hand(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const down = new Map<number, P>();
  return {
    put: async (type: "touchStart" | "touchMove", fingers: Record<number, P>) => {
      for (const [id, p] of Object.entries(fingers)) down.set(Number(id), p);
      await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: [...down].map(([id, [x, y]]) => ({ id, x, y })) });
    },
    /** Every finger up, or `only` that one; `type` for a touch the browser takes away. */
    lift: async (only?: number, type: "touchEnd" | "touchCancel" = "touchEnd") => {
      if (only === undefined) down.clear();
      else down.delete(only);
      await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: [...down].map(([id, [x, y]]) => ({ id, x, y })) });
    },
  };
}
type Hand = Awaited<ReturnType<typeof hand>>;

/** From now on the page's window keeps the pointer and touch events that
 * reach it, and `frame`'s window its own. */
const listen = (page: Page, frame = "") =>
  page.evaluate((frame) => {
    const w = window as unknown as { heard: string[]; inner: string[] };
    w.heard = [];
    w.inner = [];
    const types = ["pointerdown", "pointerup", "pointercancel", "touchstart", "touchend", "touchcancel"];
    const name = (e: Event) => `${e.type}${"pointerType" in e ? " " + (e as PointerEvent).pointerType : ""}`;
    for (const type of types) window.addEventListener(type, (e) => w.heard.push(name(e)), true);
    const inner = frame ? document.querySelector<HTMLIFrameElement>(frame)!.contentWindow! : null;
    for (const type of types) inner?.addEventListener(type, (e) => w.inner.push(name(e)), true);
  }, frame);
const heard = (page: Page, which: "heard" | "inner" = "heard") => page.evaluate((which) => (window as unknown as Record<string, string[]>)[which]!.splice(0), which);

test.describe("the browser, with no add-on", () => {
  const PAGE =
    `<body style="margin:0"><div id=under style="position:absolute;inset:0;touch-action:none"></div>` +
    `<iframe id=fr style="position:absolute;left:0;top:0;width:400px;height:300px;border:0" srcdoc="<body style='margin:0'><div id=in style='position:absolute;inset:0;touch-action:none'></div>"></iframe>`;
  /** One finger rests in the frame; the frame goes `how`; the finger lifts,
   * and touches the page again. */
  async function run(page: Page, how: "hidden" | "removed" | "released" | "hidden, released") {
    await page.goto("about:blank");
    await page.setContent(PAGE);
    await page.waitForTimeout(200);
    await listen(page, "#fr");
    await page.evaluate(() => {
      const fr = document.getElementById("fr") as HTMLIFrameElement;
      const w = window as unknown as { held: [number, Element][] };
      w.held = [];
      fr.contentWindow!.addEventListener("pointerdown", (e) => w.held.push([e.pointerId, e.target as Element]), true);
    });
    const h = await hand(page);
    await h.put("touchStart", { 0: [100, 100] });
    expect(await heard(page, "inner")).toEqual(["pointerdown touch", "touchstart"]);
    await page.evaluate((how) => {
      const fr = document.getElementById("fr")!;
      const w = window as unknown as { held: [number, Element][] };
      if (how.startsWith("hidden")) fr.style.display = "none";
      if (how.endsWith("released")) for (const [id, el] of w.held) el.releasePointerCapture(id);
      if (how !== "hidden") fr.remove();
    }, how);
    await h.lift();
    await page.waitForTimeout(100);
    const lift = { frame: await heard(page, "inner"), page: await heard(page) };
    await h.put("touchStart", { 0: [100, 100] });
    await h.lift();
    await page.waitForTimeout(100);
    return { lift, again: await heard(page) };
  }
  const WHOLE = ["pointerdown touch", "touchstart", "pointerup touch", "touchend"];

  test("a frame hidden under a resting finger hears the lift, and the next touch is whole", async ({ page }) => {
    const got = await run(page, "hidden");
    expect(got.lift.frame).toEqual(["pointerup touch", "touchend"]);
    expect(got.again).toEqual(WHOLE);
  });

  for (const how of ["released", "hidden, released"] as const) {
    test(`a frame taken out once its finger's pointer is let go (${how}): the page hears the lift, and the next touch is whole`, async ({ page }) => {
      const got = await run(page, how);
      expect(got.lift.page).toEqual(["pointerup touch"]);
      expect(got.again).toEqual(WHOLE);
    });
  }

  // The fault itself, which is not ours to assert: it says here whether
  // the browser still has it.
  test("a frame taken out under a resting finger: the next touch has its touch events", async ({ page }) => {
    const got = await run(page, "removed");
    test.info().annotations.push({ type: "the browser's fault", description: got.again.includes("pointerdown touch") ? "gone: the next touch is whole" : "there: the next touch makes no pointer event" });
    expect(got.again.filter((e) => e.startsWith("touch"))).toEqual(["touchstart", "touchend"]);
  });
});

const FIELD = `<style>body{margin:0}#f{position:absolute;inset:0;touch-action:none}</style><div id=f data-on="gesture"></div>`;
const values = (v: unknown) => (v as Float[]).map((f) => Math.round(f.value * 100) / 100);
/** The events the program heard since the last look, in short. */
const events = async (page: Page) =>
  (await take(page)).msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer").map((m) => {
    const body = m.body as { camera?: unknown; phase?: string } | undefined;
    return [m.get("e"), m.get("s") ?? "", m.get("t") ?? "", body?.phase ?? "", body?.camera ? values(body.camera).join() : ""].join(" ").replace(/ +/g, " ").trim();
  });

/** A stage and a plan with a camera, in one write. */
const stage = (rev: number) =>
  cmd({ a: "doc", s: "scene" }, "<p id=own>the stage's own</p>") +
  cmd({ a: "doc", s: "one", source: "scene", c: "20", r: "10" }, `<body style="margin:0"><p id=p>one</p>`) +
  "\x1b[H" +
  cmd({ a: "place", s: "scene", c: "60", r: "20", C: "1", motion: "1" }, new Writer().body({ rev, camera: [0, 0, float(0.5)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true }] } as Body));
const field = () => cmd({ a: "doc", s: "x", q: "2" }, FIELD) + "\x1b[H" + cmd({ a: "place", s: "x", c: "40", r: "18", q: "2" });

/** The surface `x` of 40 by 18 cells at the screen's top left, on the
 * alternate screen: where a point of the screen is on the page. */
async function begin(page: Page) {
  await open(page);
  await write(page, "\x1b[?1049h\x1b[H");
  await send(page, { a: "q", n: "0", v: "0.11,0.12,0.13" });
  await write(page, field());
  await take(page);
  const o = (await page.locator(".xterm-screen").boundingBox())!;
  return (x: number, y: number): P => [o.x + x, o.y + y];
}
type At = Awaited<ReturnType<typeof begin>>;

/** Two fingers that part, or one that rests. */
const touch = async (h: Hand, at: At, fingers: 1 | 2) => {
  await h.put("touchStart", { 0: at(100, 100) });
  if (fingers === 1) return;
  await h.put("touchStart", { 1: at(200, 100) });
  for (let i = 1; i <= 6; i++) await h.put("touchMove", { 0: at(100 - 6 * i, 100), 1: at(200 + 6 * i, 100) });
};
/** A pinch on the stage and its lift: what the program hears of the camera. */
const pinched = async (page: Page, h: Hand, at: At) => {
  await touch(h, at, 2);
  await page.waitForTimeout(100);
  await h.lift();
  await page.waitForTimeout(100);
  return (await events(page)).filter((e) => e.startsWith("camera"));
};
const PINCHED = ["camera scene held 0,0,0.5", "camera scene rest -108,-72,0.86"];
/** How a pinch's reports begin and end. Those between say where the held
 * camera was as each of the stage's intervals ended: which of the pinch's
 * moves that was is the runner's time, and the lift tells the rest in place
 * of a report that waits. With one between that is not of the held camera,
 * all of them. */
const ends = (all: string[]) => (all.slice(1, -1).every((e) => e.startsWith("camera scene held ")) ? [all[0], all.at(-1)] : all);
/** The frames that wait, hidden, for their fingers. */
const left = (page: Page) => page.locator(".hotty-left");

test.describe("a surface that goes under a finger", () => {
  for (const fingers of [1, 2] as const) {
    test(`deleted under ${fingers === 1 ? "one finger that rests" : "two that pinch"}, and a stage in its place: the stage's pinch is heard`, async ({ page }) => {
      const at = await begin(page);
      const h = await hand(page);
      await touch(h, at, fingers);
      await page.waitForTimeout(100);
      await events(page);
      await write(page, cmd({ a: "del", s: "x" }) + stage(1));
      // The stage shows under the fingers that never pressed it.
      await expect(surface(page, "one").locator("#p")).toBeVisible();
      await h.lift();
      await page.waitForTimeout(100);
      expect(await events(page)).toEqual([]);
      expect(ends(await pinched(page, h, at))).toEqual(PINCHED);
    });
  }

  test("it is gone at once: not seen, not heard, its name free; its frame leaves with the finger", async ({ page }) => {
    const at = await begin(page);
    const h = await hand(page);
    await touch(h, at, 2);
    await page.waitForTimeout(100);
    expect((await events(page)).map((e) => e.split(" ")[0])).toContain("gesturestart");
    const frames = () => page.locator(".xterm iframe").evaluateAll((all: HTMLElement[]) => all.filter((f) => f.getBoundingClientRect().width > 0).length);
    expect(await frames()).toBe(1);
    await send(page, { a: "del", s: "x" });
    expect(await page.locator(`.hotty-surface[data-surface="x"]`).count()).toBe(0);
    expect(await frames()).toBe(0);
    expect(await left(page).count()).toBe(1);
    // The fingers move on: nothing of it reaches the program.
    await events(page);
    for (let i = 7; i <= 12; i++) await h.put("touchMove", { 0: at(100 - 6 * i, 100), 1: at(200 + 6 * i, 100) });
    await page.waitForTimeout(100);
    expect(await events(page)).toEqual([]);
    // A surface of its name, under the same fingers.
    await write(page, cmd({ a: "doc", s: "x", n: "1" }, `<p id=new>new</p>`) + "\x1b[H" + cmd({ a: "place", s: "x", c: "40", r: "18", n: "2" }));
    expect((await take(page)).msgs.map((m) => m.get("a"))).toEqual(["ok", "ok"]);
    await expect(surface(page, "x").locator("#new")).toHaveText("new");
    expect(await frames()).toBe(1);
    await h.lift();
    await expect(left(page)).toHaveCount(0);
    expect(await events(page)).toEqual([]);
    await expect(surface(page, "x").locator("#new")).toHaveText("new");
  });

  test("the window's blur under the finger lets no frame go: it leaves at the lift, and the next pinch is whole", async ({ page }) => {
    const at = await begin(page);
    const h = await hand(page);
    await touch(h, at, 1);
    // The focus goes into another surface's frame, which is a blur of the
    // window; the finger rests.
    await write(page, cmd({ a: "del", s: "x" }) + cmd({ a: "doc", s: "y", q: "2" }, `<input id=i>`) + "\x1b[20;1H" + cmd({ a: "place", s: "y", c: "20", r: "2", q: "2" }) + cmd({ a: "focus", s: "y", t: "i", q: "2" }));
    await page.evaluate(() => void window.dispatchEvent(new Event("blur")));
    await page.waitForTimeout(100);
    expect(await left(page).count()).toBe(1);
    await write(page, cmd({ a: "del", s: "y" }) + stage(1));
    await h.lift();
    await expect(left(page)).toHaveCount(0);
    await take(page);
    expect(ends(await pinched(page, h, at))).toEqual(PINCHED);
  });

  test("a lift that is never heard: the frame goes with the next finger that is the first one down", async ({ page }) => {
    const at = await begin(page);
    const h = await hand(page);
    await touch(h, at, 1);
    // What the finger pressed leaves its document, and then the surface
    // goes: nobody hears this finger lift.
    await write(page, cmd({ a: "doc", s: "x", q: "2" }, `<p>another</p>`) + cmd({ a: "del", s: "x" }) + stage(1));
    await h.lift();
    await page.waitForTimeout(100);
    expect(await left(page).count()).toBe(1);
    await take(page);
    expect(ends(await pinched(page, h, at))).toEqual(PINCHED);
    expect(await left(page).count()).toBe(0);
  });

  test("a frame that goes for a first finger lets its pointers go, were its own finger down after all", async ({ page }) => {
    const at = await begin(page);
    const h = await hand(page);
    await touch(h, at, 1);
    await send(page, { a: "del", s: "x" });
    expect(await left(page).count()).toBe(1);
    await page.evaluate(() => void window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", isPrimary: true, pointerId: 99 })));
    expect(await left(page).count()).toBe(0);
    await h.lift();
    await write(page, stage(1));
    await take(page);
    expect(ends(await pinched(page, h, at))).toEqual(PINCHED);
  });

  // A program that starts over deletes every surface and makes each anew,
  // in one write: the ordinary case, with a finger resting on one of them.
  test("every surface deleted and made anew under a resting finger: the old frame waits beside the new one of its name", async ({ page }) => {
    const at = await begin(page);
    const other = (n: string) => cmd({ a: "doc", s: "y", q: "2" }, `<p id=y>${n}</p>`) + "\x1b[20;1H" + cmd({ a: "place", s: "y", c: "20", r: "2", q: "2" });
    await write(page, other("y"));
    const h = await hand(page);
    await touch(h, at, 1);
    await page.waitForTimeout(100);
    await write(page, cmd({ a: "del", s: "x" }) + cmd({ a: "del", s: "y" }) + field() + other("y anew"));
    expect(await left(page).count()).toBe(1);
    expect(await page.locator(`.hotty-surface[data-surface="x"]`).count()).toBe(1);
    await expect(surface(page, "y").locator("#y")).toHaveText("y anew");
    await h.lift();
    await expect(left(page)).toHaveCount(0);
    await page.waitForTimeout(100);
    await events(page);
    // The new surface of the name hears its own pinch, and the page its pointers.
    await listen(page);
    await touch(h, at, 2);
    await page.waitForTimeout(100);
    await h.lift();
    expect((await events(page)).map((e) => e.split(" ").slice(0, 2).join(" "))).toContain("gesturestart x");
    await write(page, cmd({ a: "del", s: "x" }) + cmd({ a: "del", s: "y" }) + stage(1));
    await take(page);
    expect(ends(await pinched(page, h, at))).toEqual(PINCHED);
  });

  for (const [what, how] of [
    ["the alternate screen that ends", "\x1b[?1049l"],
    ["a reset of the terminal", "\x1bc"],
    ["a deletion of everything", cmd({ a: "del" })],
  ] as const) {
    test(`${what} under a finger takes its surface the same way`, async ({ page }) => {
      const at = await begin(page);
      const h = await hand(page);
      await touch(h, at, 1);
      await write(page, how);
      expect(await page.locator(`.hotty-surface[data-surface="x"]`).count()).toBe(0);
      expect(await left(page).count()).toBe(1);
      await write(page, "\x1b[?1049h\x1b[H" + cmd({ a: "q", n: "0", v: "0.11,0.12,0.13" }) + stage(1));
      await h.lift();
      await expect(left(page)).toHaveCount(0);
      await take(page);
      expect(ends(await pinched(page, h, at))).toEqual(PINCHED);
    });
  }

  // What a program does whose connection is lost and comes back: its
  // surface goes, and a moment later it is there anew, the finger resting
  // on it all the while.
  const BUTTON = `<style>body{margin:0}#b{position:absolute;inset:0;touch-action:none}</style><button id=b data-on="click">b</button>`;
  const button = () => cmd({ a: "doc", s: "x", q: "2" }, BUTTON) + "\x1b[H" + cmd({ a: "place", s: "x", c: "40", r: "18", q: "2" });
  for (const [gone, end] of [
    [cmd({ a: "del", s: "x" }), "touchEnd"],
    ["\x1bc", "touchEnd"],
    [cmd({ a: "del", s: "x" }), "touchCancel"],
  ] as const) {
    test(`a surface that goes and comes back anew under a resting finger (${gone.length < 4 ? "a reset" : "a=del"}, then ${end}): the next tap is a whole one, and its click is reported`, async ({ page }) => {
      const at = await begin(page);
      await write(page, button());
      const h = await hand(page);
      await touch(h, at, 1);
      await page.waitForTimeout(100);
      await write(page, gone);
      await page.waitForTimeout(150);
      expect(await left(page).count()).toBe(1);
      await write(page, button());
      await expect(surface(page, "x").locator("#b")).toBeVisible();
      // Longer than any clock would wait.
      await page.waitForTimeout(1500);
      expect(await left(page).count()).toBe(1);
      await h.lift(undefined, end);
      await expect(left(page)).toHaveCount(0);
      await page.waitForTimeout(100);
      await events(page);
      await listen(page, `.hotty-surface[data-surface="x"] iframe`);
      await page.touchscreen.tap(...at(100, 100));
      await expect.poll(async () => (await events(page)).filter((e) => e.startsWith("click"))).toEqual(["click x b"]);
      expect((await heard(page, "inner")).filter((e) => e.startsWith("pointer"))).toEqual(["pointerdown touch", "pointerup touch"]);
    });
  }

  test("a finger that rests for long on a surface that went, and nothing comes in its place: the frame waits for the lift", async ({ page }) => {
    const at = await begin(page);
    await write(page, button());
    const h = await hand(page);
    await touch(h, at, 1);
    await page.waitForTimeout(300);
    await send(page, { a: "del", s: "x" });
    for (let i = 0; i < 5; i++) {
      await page.waitForTimeout(1000);
      expect(await left(page).count()).toBe(1);
    }
    await h.lift();
    await expect(left(page)).toHaveCount(0);
    // The page's touches are whole: a surface made now hears its tap.
    await write(page, button());
    await page.waitForTimeout(100);
    await events(page);
    await listen(page, `.hotty-surface[data-surface="x"] iframe`);
    await page.touchscreen.tap(...at(100, 100));
    await expect.poll(async () => (await events(page)).filter((e) => e.startsWith("click"))).toEqual(["click x b"]);
    expect((await heard(page, "inner")).filter((e) => e.startsWith("pointer"))).toEqual(["pointerdown touch", "pointerup touch"]);
  });

  test("two fingers on two surfaces that both go: no frame leaves while a finger that began in it is down, each leaves with its own", async ({ page }) => {
    const at = await begin(page);
    await write(page, cmd({ a: "doc", s: "y", q: "2" }, FIELD) + "\x1b[20;1H" + cmd({ a: "place", s: "y", c: "40", r: "4", q: "2" }));
    const y = (await page.locator(`.hotty-surface[data-surface="y"]`).boundingBox())!;
    const o = at(0, 0);
    const h = await hand(page);
    await h.put("touchStart", { 0: at(100, 100) });
    await h.put("touchStart", { 1: at(y.x - o[0] + 100, y.y - o[1] + y.height / 2) });
    await page.waitForTimeout(100);
    await write(page, cmd({ a: "del", s: "x" }) + cmd({ a: "del", s: "y" }));
    expect(await left(page).count()).toBe(2);
    await h.lift(0);
    await expect(left(page)).toHaveCount(1);
    await h.lift(1);
    await expect(left(page)).toHaveCount(0);
    await write(page, stage(1));
    await take(page);
    expect(ends(await pinched(page, h, at))).toEqual(PINCHED);
  });

  test("a stage that goes under its pinch: the next stage's pinch is heard", async ({ page }) => {
    const at = await begin(page);
    await write(page, cmd({ a: "del", s: "x" }) + stage(1));
    await take(page);
    const h = await hand(page);
    await touch(h, at, 2);
    await page.waitForTimeout(100);
    await write(page, cmd({ a: "del", s: "scene" }) + cmd({ a: "del", s: "one" }) + stage(1));
    await h.lift();
    await page.waitForTimeout(100);
    await take(page);
    expect(ends(await pinched(page, h, at))).toEqual(PINCHED);
  });

  test("a new document under a resting finger is written into the frame that stands: the next tap is the new document's", async ({ page }) => {
    const at = await begin(page);
    const h = await hand(page);
    await touch(h, at, 1);
    const frame = await page.locator(`.hotty-surface[data-surface="x"] iframe`).elementHandle();
    await send(page, { a: "doc", s: "x", q: "2" }, `<style>body{margin:0}#b{position:absolute;inset:0}</style><button id=b data-on="click">b</button>`);
    expect(await page.locator(`.hotty-surface[data-surface="x"] iframe`).evaluate((el, was) => el === was, frame)).toBe(true);
    expect(await left(page).count()).toBe(0);
    await h.lift();
    await page.waitForTimeout(100);
    await events(page);
    await page.touchscreen.tap(...at(100, 100));
    await expect.poll(async () => (await events(page)).filter((e) => e.startsWith("click"))).toEqual(["click x b"]);
  });

  for (const waits of [false, true]) {
   test(`the add-on disposed under a finger${waits ? " whose surface was deleted" : ""}: its frames go at once, and the page's touches are whole`, async ({ page }) => {
    const at = await begin(page);
    const h = await hand(page);
    await touch(h, at, 1);
    if (waits) await send(page, { a: "del", s: "x" });
    await listen(page);
    await page.evaluate(() => (window.hotty as unknown as { addon: { dispose(): void } }).addon.dispose());
    expect(await page.locator(".xterm iframe").count()).toBe(0);
    await h.lift();
    await page.waitForTimeout(100);
    await heard(page);
    await h.put("touchStart", { 0: at(100, 100) });
    await h.lift();
    await page.waitForTimeout(100);
    expect((await heard(page)).filter((e) => e.startsWith("pointer"))).toEqual(["pointerdown touch", "pointerup touch"]);
   });
  }
});
