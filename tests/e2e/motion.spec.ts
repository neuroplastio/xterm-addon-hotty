// The motion stage and the cells surfaces (SPEC §5.6, §9.12): what moves,
// who hears, what stays live, and what ends it. The shared vectors check
// what a plan is refused for (conformance.spec.ts).

import { expect, test, type Page } from "@playwright/test";
import { float, Writer, type Body } from "../../src/msgpack.ts";
import type { Float } from "../../src/msgpack.ts";
import { cell, delta, mouseReports, open, send, surface, take, write } from "./helpers.ts";

const stage = (page: Page) => page.locator(".hotty-motion");
const copies = (page: Page, s: string) => page.locator(`.hotty-motion > .hotty-surface[data-surface="${s}"]`);

type View = Record<string, unknown>;
interface Plan extends Record<string, unknown> {
  views: View[];
}

/** Places the stage with a plan, and gives what it was answered. */
async function plan(page: Page, rev: number, body: Plan, more: Record<string, string> = {}): Promise<string> {
  await write(page, "\x1b[H");
  await send(page, { a: "place", s: "scene", c: "60", r: "20", C: "1", motion: "1", n: "1", ...more }, new Writer().body({ rev, ...body } as Body));
  return (await answers(page)).at(-1)!;
}

async function answers(page: Page): Promise<string[]> {
  return (await take(page)).msgs.filter((m) => m.get("a") !== "ev").map((m) => (m.get("a") === "ok" ? "ok" : (m.body as { code: string }).code));
}

const moves = async (page: Page, kind = "motion") =>
  (await take(page)).msgs.filter((m) => m.get("e") === kind).map((m) => ({ t: m.get("t"), s: m.get("s"), ...(m.body as object) }) as Record<string, unknown>);

const values = (v: unknown) => (v as Float[]).map((f) => Math.round(f.value * 100) / 100);

/** The program on the alternate screen, with a document for the stage and
 * two sources of 20 by 10 cells. */
async function start(page: Page, v = "0.11,0.12,0.13") {
  await open(page);
  await write(page, "\x1b[?1049h\x1b[H");
  await send(page, { a: "q", v });
  await send(page, { a: "doc", s: "scene" }, "<p id=own>the stage's own</p>");
  for (const s of ["one", "two"]) await send(page, { a: "doc", s, source: "scene", c: "20", r: "10" }, `<body style="margin:0"><p id=p>${s}</p>`);
  await take(page);
  const { w, h } = await cell(page);
  return { w, h, r: [0, 0, 20 * w, 10 * h].map(float) };
}

/** Where a thing of the page is from the stage's top left, rounded. */
const at = async (page: Page, sel: string) => {
  const o = (await stage(page).boundingBox())!;
  const b = (await page.locator(sel).first().boundingBox())!;
  return [b.x - o.x, b.y - o.y, b.width, b.height].map(Math.round);
};
const box = (s: string) => `.hotty-motion > .hotty-surface[data-surface="${s}"]`;

/** What the pointer is over at a point of the stage. */
async function over(page: Page, x: number, y: number): Promise<string> {
  const o = (await stage(page).boundingBox())!;
  return page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x!, y!)!;
    return el.closest(".hotty-motion, .hotty-motion-shield") ? "stage" : el.closest(".xterm-screen") ? "cells" : el.className;
  }, [o.x + x, o.y + y]);
}

async function grab(page: Page, x: number, y: number, dx: number, dy: number) {
  const o = (await stage(page).boundingBox())!;
  await page.mouse.move(o.x + x, o.y + y);
  await page.mouse.down();
  await page.mouse.move(o.x + x + dx, o.y + y + dy, { steps: 5 });
}

const still = (page: Page) =>
  page.waitForFunction(() => {
    const w = window as unknown as { was?: string; same?: number };
    const now = [...document.querySelectorAll<HTMLElement>(".hotty-motion > *")].map((e) => e.style.cssText).join();
    w.same = now === w.was ? (w.same ?? 0) + 1 : 0;
    w.was = now;
    return w.same > 4;
  });

test("a tap goes its route at once and is told once; its answer, named by ack, replays nothing", async ({ page }) => {
  const { r } = await start(page);
  const pose = { views: [{ id: "a", src: "one", r, hit: { tap: "go" } }], routes: { go: { views: [{ id: "a", src: "one", r: [100, 50, 90, 80] }] } } };
  expect(await plan(page, 1, pose)).toBe("ok");
  await expect(page.locator('.hotty-surface[data-surface="scene"]')).not.toBeInViewport();
  const o = (await stage(page).boundingBox())!;
  await page.mouse.click(o.x + 30, o.y + 30);
  await still(page);
  expect(await at(page, box("one"))).toEqual([100, 50, 90, 80]);
  const [told, ...rest] = await moves(page);
  expect(rest).toEqual([]);
  expect(told).toMatchObject({ s: "scene", t: "go", rev: 1, drop: "" });
  expect([values(told!.travel), values(told!.camera)]).toEqual([[0, 0], [0, 0, 1]]);
  // The stage waits for the program: another tap is nothing.
  await page.mouse.click(o.x + 130, o.y + 80);
  expect(await moves(page)).toEqual([]);
  expect(await plan(page, 2, { ack: "go", views: [{ id: "a", src: "one", r: [100, 50, 90, 80] }] })).toBe("ok");
  expect(await at(page, box("one"))).toEqual([100, 50, 90, 80]);
  await expect(stage(page)).toHaveAttribute("data-rev", "2");
});

test("a drag scrubs its route and comes back with the pointer; it is told past the threshold only", async ({ page }) => {
  const { r } = await start(page);
  await plan(page, 1, {
    views: [{ id: "a", src: "one", r, hit: { left: "go" } }],
    routes: { go: { distance: 100, threshold: 40, views: [{ id: "a", src: "two", r: [-100, 0, 100, 100] }] } },
  });
  const [x0, , w0] = await at(page, box("one"));
  await grab(page, 120, 60, -50, 4);
  const half = await at(page, box("one"));
  expect(half[0]).toBeLessThan(x0! - 40);
  expect(half[2]).toBeLessThan(w0!);
  // Past 65% it is the source it goes to.
  const o = (await stage(page).boundingBox())!;
  await page.mouse.move(o.x + 50, o.y + 64);
  await expect(page.locator(box("two"))).toBeVisible();
  await expect(page.locator(box("one"))).toBeHidden();
  await page.mouse.move(o.x + 100, o.y + 62, { steps: 4 });
  await page.mouse.up();
  await still(page);
  expect(await at(page, box("one"))).toEqual([x0, 0, w0, Math.round((r[3] as Float).value)]);
  expect(await moves(page)).toEqual([]);

  await grab(page, 120, 60, -45, 0);
  await page.mouse.up();
  const [told] = await moves(page);
  expect([told!.t, values(told!.travel)]).toEqual(["go", [-45, 0]]);
});

test("views of one source are the same document, its deltas and its resources in each", async ({ page }) => {
  const { r } = await start(page);
  await delta(page, { s: "one" }, { op: "text", t: "p", v: "before" }, { op: "attr", t: "p", k: "class", v: "x" });
  await plan(page, 1, { views: [{ id: "a", src: "one", r }, { id: "b", src: "one", r: [200, 100, 50, 50] }] });
  await expect(copies(page, "one")).toHaveCount(2);
  const texts = () => Promise.all([0, 1].map((i) => copies(page, "one").nth(i).frameLocator("iframe").locator("#p").textContent()));
  expect(await texts()).toEqual(["before", "before"]);
  await delta(page, { s: "one" }, { op: "text", t: "p", v: "after" });
  expect(await texts()).toEqual(["after", "after"]);
  await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10" }, "<p id=p>again</p>");
  expect(await texts()).toEqual(["again", "again"]);
  await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10" }, "<link rel=stylesheet href=cid:look><p id=p>styled</p>");
  for (const color of ["rgb(1, 2, 3)", "rgb(4, 5, 6)"]) {
    await send(page, { a: "res", id: "look", type: "text/css" }, `p { color: ${color} }`);
    for (const i of [0, 1]) await expect(copies(page, "one").nth(i).frameLocator("iframe").locator("#p")).toHaveCSS("color", color);
  }
  await send(page, { a: "del", s: "one" });
  await expect(copies(page, "one")).toHaveCount(0);
});

test("a source, and every copy of it, is sandboxed and cleaned as a surface is, and takes no input", async ({ page }) => {
  const { r } = await start(page);
  const html = `<meta name=hotty-network content="img-src https://evil.test"><script>top.pwned=1</script>
    <img src="x" onerror="top.pwned=1"><a id=a href="javascript:top.pwned=1">a</a><input id=i autofocus>`;
  await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10" }, html);
  await delta(page, { s: "one" }, { op: "append", t: "a", v: "<img src=y onload='top.pwned=1'>" });
  await plan(page, 1, { views: [{ id: "a", src: "one", r }, { id: "b", src: "one", r: [200, 100, 50, 50] }, { id: "c", src: "one", r: [300, 100, 50, 50] }] });
  const seen = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.hotty-motion > .hotty-surface[data-surface="one"]')].map((b) => {
      const f = b.querySelector("iframe")!;
      const d = f.contentDocument!;
      return {
        sandbox: f.getAttribute("sandbox"), inert: b.inert, events: b.style.pointerEvents, scripts: d.querySelectorAll("script").length,
        handlers: [...d.querySelectorAll("*")].flatMap((e) => e.getAttributeNames()).filter((n) => n.startsWith("on")),
        href: d.getElementById("a")!.getAttribute("href"), csp: d.querySelectorAll("meta[http-equiv]").length,
      };
    }),
  );
  const plain = await page.evaluate(() => document.querySelector('.hotty-surface[data-surface="scene"] iframe')!.getAttribute("sandbox"));
  expect(seen).toHaveLength(3);
  for (const s of seen) expect(s).toEqual({ sandbox: plain, inert: true, events: "none", scripts: 0, handlers: [], href: "about:invalid", csp: seen[0]!.csp });
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("IFRAME");
});

test("a source costs no document until it is drawn, or changed", async ({ page }) => {
  const { r } = await start(page);
  for (let i = 0; i < 40; i++) await send(page, { a: "doc", s: `s${i}`, source: "scene", c: "20", r: "10" }, `<p id=p>${i}</p>`);
  const made = page.locator(".hotty-motion > .hotty-surface > iframe");
  await expect(made).toHaveCount(0);
  await plan(page, 1, { views: [{ id: "a", src: "s3", r }, { id: "far", src: "s4", r: [5000, 0, 10, 10] }], routes: { go: { views: [{ id: "a", src: "s5", r }] } } });
  await expect(made).toHaveCount(1);
  await send(page, { a: "delta", s: "s7", n: "1" }, new Writer().body({ ops: [{ op: "text", t: "none", v: "x" }] }));
  expect(await answers(page)).toEqual(["ENOTARGET"]);
  await delta(page, { s: "s7" }, { op: "text", t: "p", v: "changed" });
  await plan(page, 2, { ms: 0, views: [{ id: "a", src: "s7", r }] });
  await expect(copies(page, "s7").frameLocator("iframe").locator("#p")).toHaveText("changed");
  // Each counts as a surface all the same.
  for (let i = 40; i < 61; i++) await send(page, { a: "doc", s: `s${i}`, source: "scene", c: "20", r: "10" }, "<p>x</p>");
  await take(page);
  await send(page, { a: "doc", s: "more", source: "scene", c: "20", r: "10", n: "1" }, "<p>x</p>");
  expect(await answers(page)).toEqual(["EQUOTA"]);
  await send(page, { a: "del", s: "s60", n: "1" });
  await send(page, { a: "doc", s: "more", source: "scene", c: "20", r: "10", n: "1" }, "<p>x</p>");
  expect(await answers(page)).toEqual(["ok", "ok"]);
});

test("the program hears nothing of a source, whatever its document asks for", async ({ page }) => {
  const { r } = await start(page);
  await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10", scroll: "1" },
    `<div id=all data-on="view click press hover move wheel drag focus" style="height:900px"><input id=i data-on="input focus caret" autofocus></div>`);
  await plan(page, 1, { views: [{ id: "a", src: "one", r }, { id: "b", src: "one", r: [200, 100, 50, 50] }] });
  await grab(page, 40, 40, 30, 30);
  await page.mouse.up();
  await page.mouse.wheel(0, 40);
  await page.keyboard.press("x");
  const { msgs, raw } = await take(page);
  expect(raw).toBe("x");
  expect(msgs.map((m) => m.get("e")).filter((e) => e !== "pointer")).toEqual([]);
});

test("a plan of many views holds no more copies than surfaces", async ({ page }) => {
  await start(page);
  const views = Array.from({ length: 200 }, (_, i) => ({ id: `v${i}`, src: "one", r: [(i % 20) * 10, Math.floor(i / 20) * 10, 9, 9] }));
  expect(await plan(page, 1, { views })).toBe("ok");
  expect(await copies(page, "one").count()).toBeLessThanOrEqual(65);
});

/** The stage with the cells live in a region of 20 by 5 at (2, 1). */
async function live(page: Page, more: View[] = [], view: View = {}) {
  const s = await start(page);
  await send(page, { a: "cells", s: "grid" });
  await write(page, "\x1b[2;3H");
  await send(page, { a: "place", s: "grid", c: "20", r: "5", C: "1" });
  await write(page, "\x1b[2;3Hlive cells");
  const pose = {
    views: [{ id: "a", cells: "grid", ...view }, ...more, { id: "bar", r: [0, 200, 300, 60], src: "two", hit: { left: "go" } }],
    routes: { go: { distance: 100, views: [{ id: "a", src: "two", r: [0, 0, 400, 300] }] } },
  };
  expect(await plan(page, 1, pose)).toBe("ok");
  return { ...s, pose };
}

test("cells stay the terminal's at rest, and move as they were painted while the terminal goes on", async ({ page }) => {
  const { w, h } = await live(page, [{ id: "top", src: "one", r: [60, 30, 40, 20], hit: { tap: "go" } }]);
  expect(await over(page, 3 * w, 1.5 * h)).toBe("cells");
  expect(await over(page, 80, 40)).toBe("stage");
  expect(await over(page, w, h / 2)).toBe("stage");
  await write(page, "\x1b[?1000h\x1b[?1006h");
  const o = (await stage(page).boundingBox())!;
  await page.mouse.click(o.x + 4.5 * w, o.y + 1.5 * h);
  expect((await take(page)).raw).toContain("\x1b[<0;5;2M");
  // A press on the stage is the stage's alone.
  await page.mouse.click(o.x + w / 2, o.y + h / 2);
  expect((await take(page)).raw).toBe("");

  await grab(page, 250, 230, -50, 0);
  const frozen = page.locator(".hotty-frozen");
  await expect(frozen).toBeVisible();
  expect(await over(page, 3 * w, 1.5 * h)).toBe("stage");
  await write(page, "\x1b[2;3Hnew  cells");
  await expect(frozen).toContainText("live cells");
  await expect(page.locator(".xterm-screen > .xterm-rows")).toContainText("new  cells");
  await page.mouse.move(o.x + 250, o.y + 230, { steps: 4 });
  await page.mouse.up();
  await expect(frozen).toHaveCount(0);
  expect(await over(page, 3 * w, 1.5 * h)).toBe("cells");
  expect(await moves(page)).toEqual([]);
});

test("a drag that begins on the cells ends there wherever it is let go, over the stage too", async ({ page }) => {
  const { w, h } = await live(page);
  await write(page, "\x1b[?1002h\x1b[?1006h");
  const o = (await stage(page).boundingBox())!;
  await page.mouse.move(o.x + 4.5 * w, o.y + 1.5 * h);
  await page.mouse.down();
  await page.mouse.move(o.x + 5 * w, o.y + 12.5 * h, { steps: 3 });
  await page.mouse.up();
  const { raw, msgs } = await take(page);
  expect(raw).toMatch(/\x1b\[<0;\d+;13m$/);
  expect(msgs.filter((m) => m.get("e") === "motion")).toEqual([]);
});

test("hidden cells leave the view its source, and the plan needs them placed again", async ({ page }) => {
  const { w, h, pose } = await live(page, [], { src: "one" });
  await expect(page.locator(box("one"))).toBeHidden();
  await send(page, { a: "hide", s: "grid" });
  await expect(page.locator(box("one"))).toBeVisible();
  expect(await over(page, 3 * w, 1.5 * h)).toBe("stage");
  expect(await plan(page, 2, pose)).toBe("EINVAL");
  await expect(stage(page)).toHaveAttribute("data-rev", "1");
});

test("a camera pans and zooms by hand, and is told a few times, not a frame each", async ({ page }) => {
  await start(page);
  await plan(page, 4, { camera: [0, 0, float(0.5)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }] });
  expect(await at(page, box("one"))).toEqual([50, 50, 50, 50]);
  await grab(page, 300, 200, 40, 20);
  await page.waitForTimeout(200);
  await page.mouse.up();
  await page.waitForTimeout(200);
  const told = await moves(page, "camera");
  expect(told.length).toBeGreaterThan(0);
  expect(told.length).toBeLessThan(5);
  expect(told.at(-1)).toMatchObject({ s: "scene", t: undefined, rev: 4 });
  expect(values(told.at(-1)!.camera)).toEqual([40, 20, 0.5]);
  expect((await page.evaluate(() => window.hotty.addon.motionCamera))!.map((n) => Math.round(n * 100) / 100)).toEqual([40, 20, 0.5]);
  // Ctrl and the wheel zoom about the pointer, and not the page.
  const o = (await stage(page).boundingBox())!;
  await page.mouse.move(o.x + 90, o.y + 70);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -20);
  await page.keyboard.up("Control");
  // The camera moved with the wheel; its views are written in that frame.
  await frames(page);
  const [x, y, size] = await at(page, box("one"));
  expect([x, y]).toEqual([90, 70]);
  expect(size).toBeGreaterThan(50);
});

/** Starts counting the transforms written to a source's box and the frames
 * the page gets; `window.counted()` gives both and stops. */
const count = (page: Page, source: string) =>
  page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel)!;
    const written = new Set<string>();
    let frames = 0;
    let on = true;
    const was = el.style.transform;
    const watch = new MutationObserver(() => written.add(el.style.transform));
    watch.observe(el, { attributes: true, attributeFilter: ["style"] });
    const tick = () => {
      frames++;
      if (on) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    (window as unknown as { counted: () => { writes: number; frames: number } }).counted = () => {
      on = false;
      written.add(el.style.transform);
      watch.disconnect();
      written.delete(was);
      return { writes: written.size, frames };
    };
  }, box(source));
const counted = (page: Page) => page.evaluate(() => (window as unknown as { counted: () => { writes: number; frames: number } }).counted());
const frames = (page: Page, n = 2) =>
  page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
  }, n);

const world = { camera: [0, 0, float(0.5)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true }] };

/** Wheels over the stage, all in one task or a frame each; the transform of
 * the source's box after each and at the end. */
const wheels = (page: Page, apart: boolean) =>
  page.evaluate(async (apart) => {
    const root = document.querySelector<HTMLElement>(".hotty-motion")!;
    const el = root.querySelector<HTMLElement>('.hotty-surface[data-surface="one"]')!;
    const o = root.getBoundingClientRect();
    const frame = () => new Promise(requestAnimationFrame);
    const during: string[] = [];
    for (const [deltaX, deltaY, ctrlKey] of [[0, -10, true], [6, 4, false], [0, -10, true], [-3, 9, false]] as const) {
      root.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaY, ctrlKey, clientX: o.left + 90, clientY: o.top + 70, bubbles: true, cancelable: true }));
      during.push(el.style.transform);
      if (apart) await frame();
    }
    await frame();
    await frame();
    return { during, end: el.style.transform };
  }, apart);

test("a camera moved several times in one frame is written once, where it ends", async ({ page }) => {
  await start(page);
  await plan(page, 4, world);
  const rest = await page.locator(box("one")).evaluate((el: HTMLElement) => el.style.transform);
  // Two fingers bring two pointer events a frame; four wheels in one task stand for them.
  await count(page, "one");
  const together = await wheels(page, false);
  expect(together.during).toEqual([rest, rest, rest, rest]);
  expect((await counted(page)).writes).toBe(1);
  // The camera itself moved with every event: that is what the program is told.
  const told = await page.evaluate(() => window.hotty.addon.motionCamera);
  // The same wheels a frame each end in the same place.
  await plan(page, 5, { ...world, ms: 0 });
  expect(await page.locator(box("one")).evaluate((el: HTMLElement) => el.style.transform)).toBe(rest);
  const apart = await wheels(page, true);
  expect(apart.end).toBe(together.end);
  expect(apart.end).not.toBe(rest);
  expect(await page.evaluate(() => window.hotty.addon.motionCamera)).toEqual(told);
});

test("what a camera move has yet to write is written at once when the page is hidden, and never to a stage that is gone", async ({ page }) => {
  await start(page);
  await plan(page, 4, world);
  // A hidden page gets no frames, so nothing waits for one.
  const [before, hidden] = await page.evaluate(() => {
    const root = document.querySelector<HTMLElement>(".hotty-motion")!;
    const el = root.querySelector<HTMLElement>('.hotty-surface[data-surface="one"]')!;
    const o = root.getBoundingClientRect();
    root.dispatchEvent(new WheelEvent("wheel", { deltaX: 12, deltaY: 8, clientX: o.left + 90, clientY: o.top + 70, bubbles: true, cancelable: true }));
    const before = el.style.transform;
    document.dispatchEvent(new Event("visibilitychange"));
    return [before, el.style.transform];
  });
  expect(hidden).not.toBe(before);
  // The stage goes with a write still owed: its source is not shown again.
  await page.evaluate(() => {
    const root = document.querySelector<HTMLElement>(".hotty-motion")!;
    const o = root.getBoundingClientRect();
    root.dispatchEvent(new WheelEvent("wheel", { deltaX: 12, deltaY: 8, clientX: o.left + 90, clientY: o.top + 70, bubbles: true, cancelable: true }));
    window.hotty.write("\x1b[?1049l");
  });
  await frames(page, 3);
  await expect(stage(page)).toBeHidden();
  expect(await page.locator(box("one")).evaluateAll((els: HTMLElement[]) => els.every((el) => el.style.display === "none"))).toBe(true);
});

test("a coast writes the stage once a frame", async ({ page }) => {
  await start(page);
  await plan(page, 4, world);
  const o = (await stage(page).boundingBox())!;
  await page.mouse.move(o.x + 300, o.y + 200);
  await page.mouse.down();
  await page.mouse.move(o.x + 340, o.y + 220, { steps: 4 });
  await count(page, "one");
  await page.mouse.up();
  await page.waitForTimeout(250);
  const { writes, frames: n } = await counted(page);
  expect(writes).toBeGreaterThan(3);
  expect(writes).toBeLessThanOrEqual(n);
});

test("with reduced motion a tap is where it goes at once", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { r } = await start(page);
  await plan(page, 1, { views: [{ id: "a", src: "one", r, hit: { tap: "go" } }], routes: { go: { views: [{ id: "a", src: "one", r: [100, 50, 90, 80] }] } } });
  const o = (await stage(page).boundingBox())!;
  await page.mouse.click(o.x + 30, o.y + 30);
  expect(await at(page, box("one"))).toEqual([100, 50, 90, 80]);
  expect(await moves(page)).toHaveLength(1);
});

test("a press on the stage gives the terminal the keyboard", async ({ page }) => {
  const { r } = await start(page);
  await plan(page, 1, { views: [{ id: "a", src: "one", r }] });
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  const o = (await stage(page).boundingBox())!;
  await page.mouse.click(o.x + 30, o.y + 30);
  await page.keyboard.press("x");
  expect((await take(page)).raw).toBe("x");
});

test("the sources and the stage follow the cell's size and the theme", async ({ page }) => {
  await live(page, [{ id: "top", src: "one", r: [60, 30, 40, 20] }]);
  await page.evaluate(() => {
    const t = (window.hotty as unknown as { term: { options: { fontSize: number; theme: object } } }).term;
    t.options.fontSize += 4;
    t.options.theme = { background: "#102030" };
  });
  const { w, h } = await cell(page);
  await expect.poll(async () => {
    const b = (await stage(page).boundingBox())!;
    return [Math.round(b.width), Math.round(b.height)];
  }).toEqual([Math.round(60 * w), Math.round(20 * h)]);
  await expect(stage(page)).toHaveCSS("background-color", "rgb(16, 32, 48)");
  expect(await at(page, box("one"))).toEqual([60, 30, 40, 20]);
  expect(await over(page, 21.5 * w, 5.5 * h)).toBe("cells");
  expect(await over(page, 22.5 * w, 5.5 * h)).toBe("stage");
});

test("with the WebGL renderer, or none whose rows can be copied, there are no cells surfaces", async ({ page }) => {
  await start(page);
  await page.evaluate(() => document.querySelector(".xterm-screen > .xterm-rows")!.remove());
  await send(page, { a: "q", v: "0.13", n: "1" });
  const caps = (await take(page)).msgs[0]!.body as { features: string[] };
  expect(caps.features).toContain("motion");
  expect(caps.features).not.toContain("cells");
  await send(page, { a: "cells", s: "grid", n: "1" });
  expect(await answers(page)).toEqual(["EINVAL"]);
});

test.describe("touch", () => {
  test.use({ hasTouch: true });
  test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "Playwright gives Firefox no touch moves"));

  const fingers = async (page: Page) => {
    const cdp = await page.context().newCDPSession(page);
    const o = (await stage(page).boundingBox())!;
    return (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", ...points: [number, number][]) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x: o.x + x, y: o.y + y, id })) });
  };

  test("a finger scrubs, holds and carries, and two pinch; none of it reaches the terminal", async ({ page }) => {
    const { r } = await start(page);
    await write(page, "\x1b[?1002h\x1b[?1006h");
    const pose = {
      reveal: "out",
      views: [{ id: "a", src: "one", r, hit: { left: "go", reorder: "a" } }, { id: "b", src: "two", r: [250, 0, 80, 80], hit: { reorder: "b" } }],
      routes: { go: { views: [] }, out: { views: [] } },
    };
    await plan(page, 1, pose);
    const touch = await fingers(page);
    const told = async () => {
      const { msgs, raw } = await take(page);
      expect(raw).toBe("");
      return msgs.filter((m) => m.get("e") === "motion").map((m) => [m.get("t"), (m.body as { drop: string }).drop]);
    };
    await touch("touchStart", [150, 50]);
    await touch("touchMove", [120, 50]);
    await touch("touchMove", [70, 50]);
    await touch("touchEnd");
    expect(await told()).toEqual([["go", ""]]);
    await plan(page, 2, { ...pose, ack: "go", ms: 0 });
    // A cancelled touch is no action.
    await touch("touchStart", [150, 50]);
    await touch("touchMove", [60, 50]);
    await touch("touchCancel");
    await still(page);
    expect(await told()).toEqual([]);
    await touch("touchStart", [150, 50]);
    await page.waitForTimeout(450);
    await touch("touchMove", [280, 40]);
    await touch("touchEnd");
    expect(await told()).toEqual([["a", "b"]]);
    await plan(page, 3, { ...pose, ack: "a", ms: 0 });
    await touch("touchStart", [40, 50], [160, 50]);
    await touch("touchMove", [70, 50], [130, 50]);
    await touch("touchMove", [90, 50], [110, 50]);
    await touch("touchEnd");
    expect(await told()).toEqual([["out", ""]]);
  });
  test("two fingers on a camera write the stage once for both, and it ends where they left it", async ({ page }) => {
    await start(page);
    await plan(page, 4, world);
    const touch = await fingers(page);
    await count(page, "one");
    await touch("touchStart", [100, 100], [200, 100]);
    const moves = 12;
    for (let i = 1; i <= moves; i++) await touch("touchMove", [100 - 3 * i, 100], [200 + 3 * i, 100]);
    await touch("touchEnd");
    // Each move is two pointer events, one a finger.
    const { writes } = await counted(page);
    expect(writes).toBeGreaterThan(2);
    expect(writes).toBeLessThanOrEqual(moves);
    // 100 px apart to 172 about (150, 100): the scale is 0.5 times 1.72, and the view is 86 px at (-22, 14).
    const [, , k] = (await page.evaluate(() => window.hotty.addon.motionCamera))!;
    expect(Math.round(k! * 1000) / 1000).toBe(0.86);
    const [x, y, w] = await at(page, box("one"));
    expect([x, y, w]).toEqual([-22, 14, 86]);
  });
});

const ends: [string, (page: Page) => Promise<unknown>, "shown" | "gone" | "hidden"][] = [
  ["a plain placement", (page) => send(page, { a: "place", s: "scene", c: "30", r: "5" }), "shown"],
  ["a new document", (page) => send(page, { a: "doc", s: "scene" }, "<p id=own>new</p>"), "shown"],
  ["a=detach", (page) => send(page, { a: "detach", s: "scene" }), "shown"],
  ["a=hide", (page) => send(page, { a: "hide", s: "scene" }), "hidden"],
  ["a=del", (page) => send(page, { a: "del", s: "scene" }), "gone"],
  ["a=del of everything", (page) => send(page, { a: "del" }), "gone"],
  ["leaving the alternate screen", (page) => write(page, "\x1b[?1049l"), "gone"],
  ["a reset", (page) => write(page, "\x1bc"), "gone"],
  ["a session in 0.12", (page) => send(page, { a: "q", v: "0.12" }), "shown"],
];
for (const [how, end, own] of ends) {
  test(`${how} ends the motion, under way or not`, async ({ page }) => {
    await live(page);
    await grab(page, 250, 230, -50, 0);
    await expect(page.locator(".hotty-frozen")).toBeVisible();
    await end(page);
    await expect(page.locator(".hotty-frozen")).toHaveCount(0);
    expect(await page.locator(".hotty-motion:visible").count()).toBe(0);
    const doc = page.locator('.hotty-surface[data-surface="scene"]');
    if (own === "gone") await expect(doc).toHaveCount(0);
    else if (own === "hidden") await expect(doc).toBeHidden();
    else await expect(doc).toBeVisible();
    await take(page);
    await page.mouse.up();
    expect(await moves(page)).toEqual([]);
  });
}

test("a new document of the stage's needs its sources again, and its plans start over", async ({ page }) => {
  const { r } = await start(page);
  const views = [{ id: "a", src: "one", r }];
  expect(await plan(page, 5, { views })).toBe("ok");
  await send(page, { a: "doc", s: "scene" }, "<p>new</p>");
  expect(await plan(page, 6, { views })).toBe("EINVAL");
  await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10" }, "<p>one</p>");
  expect(await plan(page, 1, { views })).toBe("ok");
});

test("a stage is at the top left of the alternate screen, whole, and the only one", async ({ page }) => {
  const { r } = await start(page);
  const views = [{ id: "a", src: "one", r }];
  for (const more of [{ C: "0" }, { r: "auto" }, { b: "1" }, { x: "0", y: "0", w: "5", h: "5" }, { c: "1001" }, { c: "1000", r: "1000" }] as Record<string, string>[]) {
    expect(await plan(page, 1, { views }, more), JSON.stringify(more)).toBe("EINVAL");
  }
  await write(page, "\x1b[2;2H");
  await send(page, { a: "place", s: "scene", c: "60", r: "20", C: "1", motion: "1", n: "1" }, new Writer().body({ rev: 1, views } as unknown as Body));
  expect(await answers(page)).toEqual(["EINVAL"]);
  expect(await plan(page, 1, { views })).toBe("ok");
  await send(page, { a: "doc", s: "late" }, "<p>late</p>");
  expect(await plan(page, 1, { views: [] }, { s: "late" })).toBe("EINVAL");
  await send(page, { a: "place", s: "one", c: "5", r: "5", n: "1" });
  await send(page, { a: "focus", s: "one", n: "1" });
  expect(await answers(page)).toEqual(["EINVAL", "EINVAL"]);
  await write(page, "\x1b[?1049l\x1b[H");
  await send(page, { a: "doc", s: "scene" }, "<p>main</p>");
  expect(await plan(page, 1, { views: [] })).toBe("EINVAL");
});

test("an earlier session, or one that has not asked, has no motion and no cells", async ({ page }) => {
  await open(page);
  for (const v of ["", "0.12"]) {
    if (v) {
      await send(page, { a: "q", v, n: "1" });
      const caps = (await take(page)).msgs[0]!.body as { features: string[] };
      expect(caps.features).not.toContain("motion");
      expect(caps.features).not.toContain("cells");
    }
    await write(page, "\x1b[?1049h\x1b[H");
    await send(page, { a: "cells", s: "grid", n: "1" });
    expect(await answers(page)).toEqual(["EINVAL"]);
    // The keys are none it knows: a document, and a placement of it.
    await send(page, { a: "doc", s: "plain", source: "scene", c: "20", r: "10" }, "<p id=p>plain</p>");
    await send(page, { a: "place", s: "plain", c: "20", r: "2", motion: "1", C: "1", n: "1" });
    expect(await answers(page)).toEqual(["ok"]);
    await expect(surface(page, "plain").locator("#p")).toBeVisible();
    await expect(stage(page)).toHaveCount(0);
    await write(page, "\x1b[?1049l");
  }
});

test("a frame in synchronized output is the cells, their placement and the plan at once", async ({ page }) => {
  const { w, h } = await start(page);
  await write(page, "\x1b[?2026h");
  await send(page, { a: "cells", s: "grid" });
  await write(page, "\x1b[3;4H");
  await send(page, { a: "place", s: "grid", c: "10", r: "2", C: "1" });
  await write(page, "synced\x1b[H");
  await send(page, { a: "place", s: "scene", c: "60", r: "20", C: "1", motion: "1", n: "1" }, new Writer().body({ rev: 1, views: [{ id: "a", cells: "grid" }] } as unknown as Body));
  await write(page, "\x1b[?2026l");
  await expect.poll(() => answers(page)).toEqual(["ok"]);
  expect(await over(page, 5 * w, 2.5 * h)).toBe("cells");
  expect(await over(page, 2 * w, 2.5 * h)).toBe("stage");
});

// SPEC §9.2: a press with Alt held is the program's, never a surface's,
// wherever it lands; a stage is a surface. Mouse and pen only.
test.describe("a press with Alt held on a stage", () => {
  const VIEWS = [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }];

  /** A camera over one view that takes a tap, with mouse reporting on. */
  async function scene(page: Page) {
    const { w, h } = await start(page);
    await write(page, "\x1b[?1002h\x1b[?1006h");
    await plan(page, 4, { camera: [0, 0, float(1)], views: VIEWS });
    const o = (await stage(page).boundingBox())!;
    const at = (x: number, y: number) => `${Math.floor(x / w) + 1};${Math.floor(y / h) + 1}`;
    return { o, at };
  }
  const camera = (page: Page) => page.evaluate(() => window.hotty.addon.motionCamera);
  const stageEvents = async (page: Page) => {
    const got = await take(page);
    return { raw: got.raw, events: got.msgs.filter((m) => m.get("e") === "motion" || m.get("e") === "camera").map((m) => m.get("e")) };
  };

  test("a mouse's is a press on the cells beneath, to its release: no pan, no tap, and the keyboard stays the terminal's", async ({ page }) => {
    const { o, at } = await scene(page);
    await page.keyboard.down("Alt");
    await page.mouse.move(o.x + 300, o.y + 200);
    await page.mouse.down();
    await page.mouse.move(o.x + 340, o.y + 220, { steps: 4 });
    // The press decides: Alt let go, the gesture is still the program's.
    await page.keyboard.up("Alt");
    await page.mouse.move(o.x + 360, o.y + 240, { steps: 2 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    let got = await stageEvents(page);
    expect(got.events).toEqual([]);
    expect(await camera(page)).toEqual([0, 0, 1]);
    // Button 0 with Alt (8); motion adds 32. A release ends in `m`.
    expect(got.raw).toContain(`\x1b[<8;${at(300, 200)}M`);
    expect(got.raw).toContain(`\x1b[<40;${at(340, 220)}M`);
    expect(got.raw).toContain(`\x1b[<32;${at(360, 240)}M`);
    expect(got.raw).toMatch(new RegExp(`\\x1b\\[<0;${at(360, 240)}m$`));
    await expect.poll(() => page.evaluate(() => document.activeElement?.className ?? "")).toContain("xterm-helper-textarea");
    // On the view that takes a tap: no action, and the report.
    await page.keyboard.down("Alt");
    await page.mouse.click(o.x + 150, o.y + 150);
    // Another button: the middle one, which without Alt pans.
    await page.mouse.move(o.x + 300, o.y + 200);
    await page.mouse.down({ button: "middle" });
    await page.mouse.move(o.x + 340, o.y + 220, { steps: 4 });
    await page.mouse.up({ button: "middle" });
    await page.keyboard.up("Alt");
    await page.waitForTimeout(250);
    got = await stageEvents(page);
    expect(got.events).toEqual([]);
    expect(await camera(page)).toEqual([0, 0, 1]);
    expect(got.raw).toContain(`\x1b[<8;${at(150, 150)}M\x1b[<8;${at(150, 150)}m`);
    expect(got.raw).toContain(`\x1b[<9;${at(300, 200)}M`);
    expect(got.raw).toContain(`\x1b[<9;${at(340, 220)}m`);
    // Without Alt the stage has its press again.
    await grab(page, 300, 200, 40, 20);
    await page.mouse.up();
    await page.waitForTimeout(250);
    got = await stageEvents(page);
    expect(got.events).toContain("camera");
    expect(mouseReports(got.raw)).toEqual([]);
    expect((await camera(page))!.slice(0, 2)).not.toEqual([0, 0]);
  });

  /** Alt and a drag from (300, 200) to (340, 220), the button still held. */
  async function held(page: Page, o: { x: number; y: number }) {
    await page.keyboard.down("Alt");
    await page.mouse.move(o.x + 300, o.y + 200);
    await page.mouse.down();
    await page.mouse.move(o.x + 340, o.y + 220, { steps: 4 });
    await take(page);
  }

  /** The button let go where there is no stage any more, then a stage
   * anew, in the same page: whether a press without Alt is its own. */
  async function next(page: Page) {
    await page.mouse.up();
    await page.keyboard.up("Alt");
    await page.waitForTimeout(100);
    const late = (await take(page)).raw;
    await write(page, "\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[H");
    await send(page, { a: "q", v: "0.11,0.12,0.13" });
    await send(page, { a: "doc", s: "scene" }, "<p id=own>the stage's own</p>");
    await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10" }, `<body style="margin:0"><p id=p>one</p>`);
    await take(page);
    expect(await plan(page, 4, { camera: [0, 0, float(1)], views: VIEWS })).toBe("ok");
    await grab(page, 300, 200, 40, 20);
    await page.mouse.up();
    await page.waitForTimeout(250);
    const got = await stageEvents(page);
    expect(got.events).toContain("camera");
    expect(mouseReports(got.raw)).toEqual([]);
    return late;
  }
  const releases = (raw: string) => [...raw.matchAll(/\x1b\[<\d+;(\d+;\d+)m/g)].map((m) => m[1]);

  for (const [way, go] of [
    ["a=del", (page) => send(page, { a: "del", s: "scene" })],
    ["a=del of everything", (page) => send(page, { a: "del" })],
    ["a=hide", (page) => send(page, { a: "hide", s: "scene" })],
    ["a plain placement", (page) => send(page, { a: "place", s: "scene", c: "30", r: "5" })],
    ["leaving the alternate screen", (page) => write(page, "\x1b[?1049l")],
    ["a session in 0.12", (page) => send(page, { a: "q", v: "0.12" })],
  ] as [string, (page: Page) => Promise<void>][]) {
    test(`the stage ends under it by ${way}: the program hears one release, there, and the next stage has its presses`, async ({ page }) => {
      const { o, at } = await scene(page);
      await held(page, o);
      await go(page);
      await page.waitForTimeout(100);
      expect(releases((await take(page)).raw)).toEqual([at(340, 220)]);
      // The release the browser brings later ends nothing twice.
      expect(releases(await next(page))).toEqual([]);
    });
  }

  test("a terminal reset under it: the program hears no release, as from a surface, and the next stage has its presses", async ({ page }) => {
    const { o } = await scene(page);
    await held(page, o);
    await write(page, "\x1bc");
    await page.waitForTimeout(100);
    expect(releases((await take(page)).raw)).toEqual([]);
    expect(releases(await next(page))).toEqual([]);
  });

  test("a pen's is the program's too, and a finger's is the stage's whatever the keys", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "CDP pen and touch screen");
    const { o, at } = await scene(page);
    const cdp = await page.context().newCDPSession(page);
    const ALT = 1;
    const pen = (type: string, x: number, y: number, held: boolean) =>
      cdp.send("Input.dispatchMouseEvent", { type: type as "mousePressed", x: o.x + x, y: o.y + y, button: "left", buttons: held ? 1 : 0, clickCount: 1, modifiers: ALT, pointerType: "pen" });
    await pen("mouseMoved", 300, 200, false);
    await pen("mousePressed", 300, 200, true);
    for (const k of [1, 2, 3, 4]) await pen("mouseMoved", 300 + k * 10, 200 + k * 5, true);
    await pen("mouseReleased", 340, 220, false);
    await page.waitForTimeout(250);
    let got = await stageEvents(page);
    expect(got.events).toEqual([]);
    expect(await camera(page)).toEqual([0, 0, 1]);
    expect(got.raw).toContain(`\x1b[<8;${at(300, 200)}M`);
    expect(got.raw).toMatch(new RegExp(`\\x1b\\[<8;${at(340, 220)}m$`));
    // A finger, with Alt held: the stage pans.
    const touch = (type: string, x?: number, y?: number) =>
      cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", modifiers: ALT, touchPoints: x === undefined ? [] : [{ id: 1, x: o.x + x, y: o.y + y! }] });
    await touch("touchStart", 300, 200);
    for (const k of [1, 2, 3, 4]) await touch("touchMove", 300 + k * 10, 200 + k * 5);
    await touch("touchEnd");
    await page.waitForTimeout(400);
    got = await stageEvents(page);
    expect(got.events).toContain("camera");
    expect(mouseReports(got.raw)).toEqual([]);
    expect((await camera(page))!.slice(0, 2)).not.toEqual([0, 0]);
  });
});
