// The motion stage and the cells surfaces (SPEC §5.6, §9.12): what moves,
// who hears, what stays live, and what ends it. The shared vectors check
// what a plan is refused for (conformance.spec.ts).

import { expect, test, type Page } from "@playwright/test";
import { float, Writer, type Body } from "../../src/msgpack.ts";
import type { Float } from "../../src/msgpack.ts";
import { cell, cmd, delta, mouseReports, open, read, send, surface, take, write } from "./helpers.ts";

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

/** How long a stage lets pass between two reports of a camera that moves
 * (SPEC §9.12: about 120 ms). */
const CAMERA_MS = 120;

/** Starts noting when the terminal sends each thing, on the page's clock.
 * What it gives says when each event of a kind was sent since, in order. */
async function sendTimes(page: Page): Promise<(kind: string) => Promise<number[]>> {
  await page.evaluate(() => {
    const h = window.hotty as unknown as { sent: string[]; log: [number, string][] };
    const log: [number, string][] = (h.log = []);
    const push = h.sent.push;
    h.sent.push = function (this: string[], ...data: string[]) {
      for (const d of data) log.push([performance.now(), d]);
      return push.apply(this, data);
    };
  });
  return async (kind) => {
    const log = await page.evaluate(() => (window.hotty as unknown as { log: [number, string][] }).log.splice(0));
    const when: number[] = [];
    for (const [at, data] of log) for (const m of (await read(data)).msgs) if (m.get("e") === kind) when.push(at);
    return when;
  };
}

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
  const times = await sendTimes(page);
  await grab(page, 300, 200, 40, 20);
  await page.waitForTimeout(200);
  await page.mouse.up();
  await page.waitForTimeout(200);
  const when = await times("camera");
  const told = await moves(page, "camera");
  expect(told.length).toBeGreaterThan(0);
  expect(when.length).toBe(told.length);
  // A few times, not a frame each: a change of phase is told at once, and
  // a report that changes none comes the stage's interval after the one
  // before it, whatever the pan's five moves took on this machine (a
  // timer's millisecond aside). So the time the pan took bounds them.
  const gaps = told.map((m, i) => (i && m.phase === told[i - 1]!.phase ? Math.round(when[i]! - when[i - 1]!) : null));
  for (const gap of gaps) if (gap !== null) expect(gap, `the reports' intervals: ${gaps.join(" ")}`).toBeGreaterThanOrEqual(CAMERA_MS - 1);
  const changes = gaps.filter((gap) => gap === null).length;
  expect(told.length).toBeLessThanOrEqual(changes + Math.floor((when.at(-1)! - when[0]!) / (CAMERA_MS - 1)));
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

const fingers = async (page: Page) => {
  const cdp = await page.context().newCDPSession(page);
  const o = (await stage(page).boundingBox())!;
  return (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", ...points: [number, number][]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x: o.x + x, y: o.y + y, id })) });
};

test.describe("touch", () => {
  test.use({ hasTouch: true });
  test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "Playwright gives Firefox no touch moves"));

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

// A plan's own move, and a rollback, play on under a pointer that goes down
// meanwhile, and are over where they end once it has moved (SPEC §9.12 holds
// the stage only while an action waits for its answer).
test.describe("a gesture that begins while a move plays", () => {
  const rev = (page: Page) => stage(page).getAttribute("data-rev");
  const camera = (page: Page) => page.evaluate(() => window.hotty.addon.motionCamera!.map((n) => Math.round(n * 100) / 100));
  /** A view of the world with a tap, 50 px wide at (50, 50) under the first
   * camera and at (90, 70) under the second: (95, 85) is on it all the way. */
  const scene = ([x, y, k]: [number, number, number], more: Record<string, unknown> = {}) => ({
    camera: [x, y, float(k)],
    views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }],
    ...more,
  });
  /** The first plan at rest, and the second on its way for `ms`. */
  const moving = async (page: Page, ms: number, more: Record<string, unknown> = {}) => {
    await start(page);
    await plan(page, 1, scene([0, 0, 0.5]));
    expect(await plan(page, 2, scene([40, 20, 0.5], { ms, ...more }))).toBe("ok");
    return (await stage(page).boundingBox())!;
  };

  test("a press is taken and the move plays on; when the pointer has moved, the move is over where it ends and the pan goes on from there", async ({ page }) => {
    const o = await moving(page, 2000);
    await page.mouse.move(o.x + 300, o.y + 200);
    await page.mouse.down();
    await page.mouse.move(o.x + 305, o.y + 200);
    expect(await rev(page)).toBe("1");
    // Past the slop: the plan's own pose, and nothing of the way here added.
    await page.mouse.move(o.x + 320, o.y + 200);
    expect(await rev(page)).toBe("2");
    expect(await camera(page)).toEqual([40, 20, 0.5]);
    await frames(page);
    expect(await at(page, box("one"))).toEqual([90, 70, 50, 50]);
    await page.mouse.move(o.x + 350, o.y + 210);
    await frames(page);
    expect(await at(page, box("one"))).toEqual([120, 80, 50, 50]);
    await page.waitForTimeout(200);
    await page.mouse.up();
    await page.waitForTimeout(200);
    // One plan's camera is told: the one the move ended in.
    const told = await moves(page, "camera");
    expect(told.length).toBeGreaterThan(0);
    expect(told.map((t) => t.rev)).toEqual(told.map(() => 2));
    expect(values(told.at(-1)!.camera)).toEqual([70, 30, 0.5]);
  });

  test("a press that moves nowhere leaves the move whole; its tap acts when the move has landed, and two of them act once", async ({ page }) => {
    await start(page);
    await plan(page, 1, scene([0, 0, 0.5]));
    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>(".hotty-motion")!;
      const w = window as unknown as { sent: number; landed?: number };
      w.sent = performance.now();
      new MutationObserver(() => {
        if (el.dataset.rev === "2") w.landed ??= performance.now();
      }).observe(el, { attributes: true, attributeFilter: ["data-rev"] });
    });
    await plan(page, 2, scene([40, 20, 0.5], { ms: 1500 }));
    const o = (await stage(page).boundingBox())!;
    await page.mouse.click(o.x + 95, o.y + 85);
    await page.mouse.click(o.x + 95, o.y + 85);
    expect(await rev(page)).toBe("1");
    expect(await moves(page)).toEqual([]);
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    expect(await page.evaluate(() => (window as unknown as { sent: number; landed: number }).landed - (window as unknown as { sent: number }).sent)).toBeGreaterThan(1490);
    await page.waitForTimeout(100);
    const told = await moves(page);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ s: "scene", t: "in", rev: 2, drop: "" });
    expect([values(told[0]!.travel), values(told[0]!.camera)]).toEqual([[0, 0], [40, 20, 0.5]]);
    // It waits for its answer as any action does.
    await page.mouse.click(o.x + 95, o.y + 85);
    expect(await moves(page)).toEqual([]);
  });

  test("a tap that waits is dropped by a gesture that begins after it", async ({ page }) => {
    const o = await moving(page, 2000);
    await page.mouse.click(o.x + 95, o.y + 85);
    await grab(page, 300, 200, 40, 20);
    expect(await rev(page)).toBe("2");
    await page.waitForTimeout(200);
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(await moves(page)).toEqual([]);
  });

  test("a tap that waits is dropped by a plan that is not the one it was made under", async ({ page }) => {
    const o = await moving(page, 2000);
    await page.mouse.click(o.x + 95, o.y + 85);
    expect(await plan(page, 3, scene([40, 20, 0.5], { ms: 0 }))).toBe("ok");
    await expect(stage(page)).toHaveAttribute("data-rev", "3");
    await page.waitForTimeout(200);
    expect(await moves(page)).toEqual([]);
    // The stage is the new plan's: a tap now is an ordinary one.
    await page.mouse.click(o.x + 95, o.y + 85);
    expect((await moves(page)).map((m) => [m.t, m.rev])).toEqual([["in", 3]]);
  });

  test("a tap that waits is dropped when the motion ends", async ({ page }) => {
    const o = await moving(page, 400);
    await page.mouse.click(o.x + 95, o.y + 85);
    await send(page, { a: "place", s: "scene", c: "30", r: "5" });
    await page.waitForTimeout(600);
    expect(await moves(page)).toEqual([]);
  });

  test("a press let go after the move has landed is an ordinary tap", async ({ page }) => {
    const o = await moving(page, 400);
    await page.mouse.move(o.x + 95, o.y + 85);
    await page.mouse.down();
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    expect(await moves(page)).toEqual([]);
    await page.mouse.up();
    expect((await moves(page)).map((m) => [m.t, m.rev])).toEqual([["in", 2]]);
  });

  test("a view that is leaving is nothing to press: its tap is not told under the plan that does not have it", async ({ page }) => {
    await start(page);
    await plan(page, 1, { views: [{ id: "old", src: "one", r: [0, 0, 100, 100], hit: { tap: "gone" } }] });
    await plan(page, 2, { ms: 600, views: [{ id: "new", src: "two", r: [200, 0, 100, 100], hit: { tap: "here" } }] });
    const o = (await stage(page).boundingBox())!;
    await page.mouse.click(o.x + 50, o.y + 50);
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    await page.waitForTimeout(100);
    expect(await moves(page)).toEqual([]);
  });

  test("while an action waits for its answer, and while its plan waits for the action's move, a press is nothing", async ({ page }) => {
    await start(page);
    const to = { camera: [0, 0, float(1)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true }] };
    expect(await plan(page, 1, scene([0, 0, 0.5], { ms: 2000, routes: { in: to } }))).toBe("ok");
    const o = (await stage(page).boundingBox())!;
    await page.mouse.click(o.x + 60, o.y + 60);
    expect((await moves(page)).map((m) => m.t)).toEqual(["in"]);
    await grab(page, 300, 200, 40, 20);
    await page.mouse.up();
    expect(await camera(page)).toEqual([0, 0, 0.5]);
    // The answer comes while the action's move plays, and waits for it.
    expect(await plan(page, 2, scene([0, 0, 0.5], { ack: "in" }))).toBe("ok");
    expect(await rev(page)).toBe("1");
    await grab(page, 300, 200, 40, 20);
    await page.mouse.up();
    await page.mouse.click(o.x + 60, o.y + 60);
    expect(await rev(page)).toBe("1");
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    await page.waitForTimeout(200);
    expect(await camera(page)).toEqual([0, 0, 0.5]);
    const { msgs } = await take(page);
    expect(msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer")).toEqual([]);
  });

  test("a swipe that begins while a rollback plays counts from its press", async ({ page }) => {
    const { r } = await start(page);
    await plan(page, 1, {
      views: [{ id: "a", src: "one", r, hit: { left: "go" } }],
      routes: { go: { distance: 100, threshold: 80, views: [{ id: "a", src: "two", r: [-100, 0, r[2], r[3]] }] } },
    });
    // Let go short of the threshold, it goes back for a moment. The view is
    // drawn under the second press all the way back.
    await grab(page, 90, 60, -75, 0);
    await page.mouse.up();
    await grab(page, 90, 60, -85, 0);
    await page.mouse.up();
    const told = await moves(page);
    expect(told.map((m) => [m.t, values(m.travel)])).toEqual([["go", [-85, 0]]]);
  });

  test("a window that loses the focus under a press lets it go, and the move plays on with its cells as they were", async ({ page }) => {
    const { pose } = await live(page);
    expect(await plan(page, 2, { ...pose, ms: 2000 })).toBe("ok");
    const frozen = page.locator(".hotty-frozen");
    await expect(frozen).toHaveCount(1);
    const o = (await stage(page).boundingBox())!;
    await page.mouse.move(o.x + 250, o.y + 230);
    await page.mouse.down();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await frames(page);
    await expect(frozen).toHaveCount(1);
    expect(await rev(page)).toBe("1");
    await page.mouse.up();
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    await expect(frozen).toHaveCount(0);
    await page.waitForTimeout(100);
    expect(await moves(page)).toEqual([]);
  });

  // At rest the stage is open over the live cells, and a press there is the
  // terminal's. While a move plays they are a picture of themselves on the
  // stage, and a press on it is nobody's.
  test("a press on the live cells is nothing while a move plays, whatever their view's zone says; at rest it is the terminal's", async ({ page }) => {
    const { w, h, pose } = await live(page, [], { hit: { tap: "go", left: "go" } });
    await write(page, "\x1b[?1000h\x1b[?1006h");
    await take(page);
    expect(await plan(page, 2, { ...pose, ms: 2000 })).toBe("ok");
    const o = (await stage(page).boundingBox())!;
    await page.mouse.click(o.x + 4.5 * w, o.y + 1.5 * h);
    await grab(page, 10.5 * w, 1.5 * h, -60, 0);
    expect(await rev(page)).toBe("1");
    await page.mouse.up();
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    await page.waitForTimeout(100);
    const { raw, msgs } = await take(page);
    expect(raw).toBe("");
    expect(msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer")).toEqual([]);
    await page.mouse.click(o.x + 4.5 * w, o.y + 1.5 * h);
    const rest = await take(page);
    expect(rest.raw).toContain("\x1b[<0;5;2M");
    expect(rest.msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer")).toEqual([]);
  });

  /** Live cells with no zone beside a view of the world, under a camera. */
  const beside = async (page: Page) => {
    const s = await start(page);
    await send(page, { a: "cells", s: "grid" });
    await write(page, "\x1b[2;3H");
    await send(page, { a: "place", s: "grid", c: "20", r: "5", C: "1" });
    const pose = { camera: [0, 0, float(1)], views: [{ id: "a", cells: "grid" }, { id: "w", src: "one", r: [300, 150, 100, 100], world: true }] };
    expect(await plan(page, 1, pose)).toBe("ok");
    expect(await plan(page, 2, { ...pose, ms: 2000 })).toBe("ok");
    return { ...s, o: (await stage(page).boundingBox())! };
  };

  test("a drag on live cells with no zone pans no camera while a move plays", async ({ page }) => {
    const { w, h } = await beside(page);
    await grab(page, 10.5 * w, 1.5 * h, -60, 20);
    expect(await rev(page)).toBe("1");
    await page.mouse.up();
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    await page.waitForTimeout(200);
    expect(await camera(page)).toEqual([0, 0, 1]);
    expect((await take(page)).msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer")).toEqual([]);
  });

  test("a view with a zone over the live cells is pressed while a move plays as any view is", async ({ page }) => {
    const { pose } = await live(page, [{ id: "top", src: "one", r: [60, 30, 40, 20], hit: { tap: "go" } }]);
    expect(await plan(page, 2, { ...pose, ms: 1000 })).toBe("ok");
    const o = (await stage(page).boundingBox())!;
    await page.mouse.click(o.x + 80, o.y + 40);
    expect(await rev(page)).toBe("1");
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    await page.waitForTimeout(100);
    expect((await moves(page)).map((m) => [m.t, m.rev])).toEqual([["go", 2]]);
  });

  /** Two views that can be carried, and the same plan again on its way. */
  const carried = async (page: Page) => {
    const { r } = await start(page);
    const pose = { views: [{ id: "a", src: "one", r, hit: { reorder: "a" } }, { id: "b", src: "two", r: [250, 0, 80, 80], hit: { reorder: "b" } }] };
    await plan(page, 1, pose);
    expect(await plan(page, 2, { ...pose, ms: 2000 })).toBe("ok");
    const o = (await stage(page).boundingBox())!;
    await page.mouse.move(o.x + 50, o.y + 50);
    await page.mouse.down();
    // Longer than a view is held to be carried, and the move still plays.
    await page.waitForTimeout(600);
    expect(await rev(page)).toBe("1");
    await expect(copies(page, "one").filter({ visible: true })).toHaveCount(1);
    return o;
  };

  test("a view held long enough under a move is drawn as carried when the move is over, and its drop is told under the plan it ended in", async ({ page }) => {
    const o = await carried(page);
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    // The view where it is, and the one the pointer carries.
    await expect(copies(page, "one").filter({ visible: true })).toHaveCount(2);
    await page.mouse.move(o.x + 280, o.y + 40, { steps: 3 });
    await page.mouse.up();
    expect((await moves(page)).map((m) => [m.t, m.drop, m.rev])).toEqual([["a", "b", 2]]);
  });

  test("a view held long enough and let go before the move is over is not carried, and nothing is told", async ({ page }) => {
    await carried(page);
    await page.mouse.up();
    expect(await rev(page)).toBe("1");
    await expect(stage(page)).toHaveAttribute("data-rev", "2");
    await expect(copies(page, "one").filter({ visible: true })).toHaveCount(1);
    await page.waitForTimeout(100);
    expect(await moves(page)).toEqual([]);
  });

  test.describe("by touch", () => {
    test.use({ hasTouch: true });
    test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "Playwright gives Firefox no touch moves"));

    test("a second finger on the live cells is not taken: the move plays on, and the first pans alone", async ({ page }) => {
      const { w, h } = await beside(page);
      const touch = await fingers(page);
      await touch("touchStart", [350, 250]);
      await touch("touchStart", [350, 250], [10.5 * w, 1.5 * h]);
      // With two fingers down the browser brings a move with its next frame.
      await touch("touchMove", [350, 250], [10.5 * w + 30, 1.5 * h]);
      await frames(page);
      expect(await rev(page)).toBe("1");
      await touch("touchMove", [370, 250], [10.5 * w + 30, 1.5 * h]);
      await frames(page);
      expect(await rev(page)).toBe("2");
      await touch("touchMove", [400, 260], [10.5 * w + 30, 1.5 * h]);
      await page.waitForTimeout(200);
      await touch("touchEnd");
      expect(await camera(page)).toEqual([30, 10, 1]);
    });

    /** Two fingers 100 px apart about (150, 100), to 172 px. */
    const pinch = async (touch: Awaited<ReturnType<typeof fingers>>) => {
      await touch("touchStart", [100, 100], [200, 100]);
      for (let i = 1; i <= 6; i++) await touch("touchMove", [100 - 6 * i, 100], [200 + 6 * i, 100]);
      await touch("touchEnd");
    };

    test("one finger leaves the move playing; a second ends it at once, and the two pinch from the camera it ended at", async ({ page }) => {
      await start(page);
      await plan(page, 1, scene([0, 0, 0.5]));
      await plan(page, 2, scene([20, 10, 0.6], { ms: 2000 }));
      const touch = await fingers(page);
      await touch("touchStart", [100, 100]);
      expect(await rev(page)).toBe("1");
      await touch("touchStart", [100, 100], [200, 100]);
      expect(await rev(page)).toBe("2");
      for (let i = 1; i <= 6; i++) await touch("touchMove", [100 - 6 * i, 100], [200 + 6 * i, 100]);
      await touch("touchEnd");
      // 1.72 times about (150, 100), from [20, 10, 0.6].
      expect(await camera(page)).toEqual([-73.6, -54.8, 1.03]);
      await page.waitForTimeout(200);
      const told = await moves(page, "camera");
      expect(told.length).toBeGreaterThan(0);
      expect(told.map((t) => t.rev)).toEqual(told.map(() => 2));
    });

    test("a finger pans from where the move ends", async ({ page }) => {
      await moving(page, 2000);
      const touch = await fingers(page);
      await touch("touchStart", [300, 200]);
      await touch("touchMove", [305, 200]);
      expect(await rev(page)).toBe("1");
      await touch("touchMove", [320, 200]);
      expect(await rev(page)).toBe("2");
      await touch("touchMove", [350, 210]);
      await page.waitForTimeout(200);
      await touch("touchEnd");
      expect(await camera(page)).toEqual([70, 30, 0.5]);
    });

    test("a finger lifted without moving leaves the move playing, and one that is lost does too", async ({ page }) => {
      await moving(page, 2000);
      const touch = await fingers(page);
      await touch("touchStart", [300, 200]);
      await touch("touchCancel");
      await touch("touchStart", [300, 200]);
      await touch("touchEnd");
      expect(await rev(page)).toBe("1");
      expect(await at(page, box("one"))).not.toEqual([90, 70, 50, 50]);
    });

    for (const gap of [0, 60, 120, 170, 250, 400]) {
      test(`a pinch that begins ${gap} ms after a plan with a move of 180 ms counts whole`, async ({ page }) => {
        await start(page);
        await plan(page, 1, scene([0, 0, 0.5]));
        const touch = await fingers(page);
        await pinch(touch);
        expect(await camera(page)).toEqual([-108, -72, 0.86]);
        await page.waitForTimeout(200);
        await take(page);
        // The program's plan for where the camera is now, as it comes a
        // while after the camera was told.
        await plan(page, 2, scene([-108, -72, 0.86], { ms: 180 }));
        await page.waitForTimeout(gap);
        await touch("touchStart", [100, 100], [200, 100]);
        for (let i = 1; i <= 6; i++) await touch("touchMove", [100 + 3 * i, 100], [200 - 3 * i, 100]);
        await touch("touchEnd");
        // 0.64 times about (150, 100), from [-108, -72, 0.86].
        expect(await camera(page)).toEqual([-15.12, -10.08, 0.55]);
        await page.waitForTimeout(200);
        const told = await moves(page, "camera");
        expect(told.length).toBeGreaterThan(0);
        expect(told.map((t) => t.rev)).toEqual(told.map(() => 2));
      });
    }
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

// What has the camera (SPEC §9.12): `phase` in its report says whether an
// input holds it, it coasts or it rests, and each change is told at once. A
// program waits for "rest" before it sends a plan, so the word may not come
// early, and may never stay at "held".
test.describe("what has the camera", () => {
  /** A plan of one view of the world with nothing to tap, the camera at
   * [0, 0, 0.5]. */
  const bare = (page: Page, rev: number, more: Record<string, unknown> = {}) =>
    plan(page, rev, { camera: [0, 0, float(0.5)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true }], ...more });
  test.beforeEach(({ page }) => start(page).then(() => {}));
  /** A report, with its `cut` only where it has the field: so one that
   * should have none is unequal to one that has. */
  type Told = [phase: string | undefined, rev: number, camera: number[], cut?: unknown];
  const one = (m: Record<string, unknown>): Told => {
    const t: Told = [m.phase as string | undefined, m.rev as number, values(m.camera)];
    return "cut" in m ? [...t, m.cut] as unknown as Told : t;
  };
  /** The camera's reports since the last look. */
  const told = async (page: Page): Promise<Told[]> => (await moves(page, "camera")).map(one);
  /** Every event since the last look but the pointer's kind, the camera's
   * reports among them: what `told` would drop. */
  const heard = async (page: Page) => {
    const evs = (await take(page)).msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer");
    const body = (m: (typeof evs)[number]) => m.body as Record<string, unknown>;
    return { kinds: evs.map((m) => m.get("e")!), actions: evs.filter((m) => m.get("e") === "motion").map((m) => m.get("t")), camera: evs.filter((m) => m.get("e") === "camera").map((m) => one(body(m))) };
  };
  /** Their phases, each run of the same one once. */
  const runs = (t: Told[]) => t.map(([p]) => p).filter((p, i, all) => p !== all[i - 1]);
  /** The reports up to the first that says `phase`, which is the last. An
   * input's end that the browser does not wait for is read so: it answers
   * a cancelled touch before the page has had it, and a look at once may
   * come before the report. */
  const upTo = async (page: Page, phase: string) => {
    const all: Told[] = [];
    await expect.poll(async () => (all.push(...(await told(page))), all.some(([p]) => p === phase)), { timeout: 4000 }).toBe(true);
    expect(all.at(-1)![0]).toBe(phase);
    return all;
  };
  /** As `upTo`, with every event `heard` gives. */
  const heardUpTo = async (page: Page, phase: string) => {
    const all: Awaited<ReturnType<typeof heard>> = { kinds: [], actions: [], camera: [] };
    await expect
      .poll(async () => {
        const h = await heard(page);
        all.kinds.push(...h.kinds);
        all.actions.push(...h.actions);
        all.camera.push(...h.camera);
        return all.camera.some(([p]) => p === phase);
      }, { timeout: 4000 })
      .toBe(true);
    expect(all.camera.at(-1)![0]).toBe(phase);
    return all;
  };
  const camera = (page: Page) => page.evaluate(() => window.hotty.addon.motionCamera!.map((n) => Math.round(n * 100) / 100));
  /** Presses on the bare world at (300, 200). */
  const press = async (page: Page) => {
    const o = (await stage(page).boundingBox())!;
    await page.mouse.move(o.x + 300, o.y + 200);
    await page.mouse.down();
    return o;
  };
  /** A quick drag by (40, 20), which a lift at once lets coast. */
  const fling = async (page: Page) => {
    const o = await press(page);
    await page.mouse.move(o.x + 340, o.y + 220, { steps: 4 });
  };
  const wheel = (page: Page, deltaX = 12, deltaY = 8) =>
    stage(page).evaluate((root, [deltaX, deltaY]) => {
      const o = root.getBoundingClientRect();
      root.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaY, clientX: o.left + 90, clientY: o.top + 70, bubbles: true, cancelable: true }));
    }, [deltaX, deltaY]);
  /** Nothing more comes of what was done. */
  const quiet = async (page: Page) => {
    await page.waitForTimeout(250);
    expect(await told(page)).toEqual([]);
  };

  test("a press says held before anything moves, and a lift that went nowhere says rest: each at once, with the camera as it is", async ({ page }) => {
    await bare(page, 4);
    await press(page);
    expect(await told(page)).toEqual([["held", 4, [0, 0, 0.5]]]);
    await page.mouse.up();
    expect(await told(page)).toEqual([["rest", 4, [0, 0, 0.5]]]);
    await quiet(page);
  });

  test("a pause with the button down is no end: every report of a pan says held, and the lift's comes at once, in place of the report that waits", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await bare(page, 4);
    const o = await press(page);
    await page.mouse.move(o.x + 340, o.y + 220, { steps: 5 });
    await page.waitForTimeout(400);
    const pan = await told(page);
    expect(runs(pan)).toEqual(["held"]);
    expect(pan.at(-1)).toEqual(["held", 4, [40, 20, 0.5]]);
    // Moved again and let go before the report of it is due.
    await page.mouse.move(o.x + 350, o.y + 220);
    await page.mouse.up();
    const end = await told(page);
    expect(end.at(-1)).toEqual(["rest", 4, [50, 20, 0.5]]);
    expect(end.filter(([p]) => p === "rest").length).toBe(1);
    await quiet(page);
  });

  test("coast or not: a pan let go at speed says coast at once and in every report of it, then rest once, where it stopped", async ({ page }) => {
    await bare(page, 4);
    await fling(page);
    await page.mouse.up();
    const first = await told(page);
    expect(runs(first)).toEqual(["held", "coast"]);
    const all = [...first, ...(await upTo(page, "rest"))];
    expect(runs(all)).toEqual(["held", "coast", "rest"]);
    expect(all.filter(([p]) => p === "rest").length).toBe(1);
    expect(all.at(-1)).toEqual(["rest", 4, await camera(page)]);
    expect(all.at(-1)![2]).not.toEqual([40, 20, 0.5]);
    await quiet(page);
  });

  test("coast or not: where nothing coasts, as with reduced motion, the same lift says rest", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await bare(page, 4);
    await fling(page);
    await page.mouse.up();
    const all = await told(page);
    expect(runs(all)).toEqual(["held", "rest"]);
    expect(all.at(-1)).toEqual(["rest", 4, [40, 20, 0.5]]);
    await quiet(page);
  });

  test("a press that stops a coast goes straight to held, and its lift is the rest", async ({ page }) => {
    await bare(page, 4);
    await fling(page);
    await page.mouse.up();
    await page.mouse.down();
    const all = await told(page);
    expect(runs(all)).toEqual(["held", "coast", "held"]);
    const at = await camera(page);
    expect(all.at(-1)).toEqual(["held", 4, at]);
    await page.waitForTimeout(150);
    await page.mouse.up();
    expect(await told(page)).toEqual([["rest", 4, at]]);
    await quiet(page);
  });

  test("a wheel's reports carry no phase, and a wheel that stops a coast brings its rest first", async ({ page }) => {
    await bare(page, 4);
    await wheel(page);
    await page.waitForTimeout(250);
    const wheeled = await moves(page, "camera");
    expect(wheeled.length).toBeGreaterThan(0);
    for (const m of wheeled) expect("phase" in m).toBe(false);
    await fling(page);
    await page.mouse.up();
    await wheel(page);
    const at = await camera(page);
    await page.waitForTimeout(250);
    const all = await told(page);
    expect(runs(all)).toEqual(["held", "coast", "rest", undefined]);
    expect(all.filter(([p]) => p === "rest").length).toBe(1);
    expect(all.at(-1)).toEqual([undefined, 4, at]);
  });

  test("a wheel's zoom in to 1.5 activates the tap of the view under it, as it did: a wheel has no lift", async ({ page }) => {
    await bare(page, 4, { views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }] });
    const zoom = (deltaY: number) =>
      stage(page).evaluate((root, deltaY) => {
        const o = root.getBoundingClientRect();
        root.dispatchEvent(new WheelEvent("wheel", { deltaY, ctrlKey: true, clientX: o.left + 75, clientY: o.top + 75, bubbles: true, cancelable: true }));
      }, deltaY);
    // Not yet there: nothing.
    await zoom(-50);
    await page.waitForTimeout(250);
    expect((await heard(page)).actions).toEqual([]);
    await zoom(-150);
    const all = await heard(page);
    expect(all.actions).toEqual(["in"]);
  });

  test("none for a press that is the program's, one the stage does not take, or a plan with no camera", async ({ page }) => {
    await bare(page, 4);
    const o = (await stage(page).boundingBox())!;
    await page.mouse.move(o.x + 300, o.y + 200);
    // Alt: the program's (SPEC §9.2).
    await page.keyboard.down("Alt");
    await page.mouse.down();
    await page.mouse.move(o.x + 320, o.y + 210, { steps: 3 });
    await page.mouse.up();
    await page.keyboard.up("Alt");
    // The right button pans nothing.
    await page.mouse.down({ button: "right" });
    await page.mouse.move(o.x + 300, o.y + 200, { steps: 3 });
    await page.mouse.up({ button: "right" });
    await page.waitForTimeout(250);
    expect(await moves(page, "camera")).toEqual([]);
    // No camera, no phase.
    await plan(page, 5, { views: [{ id: "a", src: "one", r: [100, 100, 100, 100] }] });
    await press(page);
    await page.mouse.move(o.x + 340, o.y + 220, { steps: 3 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    expect(await moves(page, "camera")).toEqual([]);
  });

  test("a tap that commits ends the hold with no report, and the press after the answer says held again", async ({ page }) => {
    const tap = { views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }] };
    await bare(page, 4, tap);
    const o = (await stage(page).boundingBox())!;
    await page.mouse.move(o.x + 75, o.y + 75);
    await page.mouse.down();
    expect(await told(page)).toEqual([["held", 4, [0, 0, 0.5]]]);
    await page.mouse.up();
    const { msgs } = await take(page);
    expect(msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer").map((m) => m.get("e"))).toEqual(["motion"]);
    // While the action waits the stage takes no press, so none is told.
    await page.mouse.down();
    await page.mouse.up();
    await bare(page, 5, { ...tap, ack: "in", ms: 0 });
    await quiet(page);
    await page.mouse.down();
    expect(await told(page)).toEqual([["held", 5, [0, 0, 0.5]]]);
    await page.mouse.up();
  });

  test("a new plan under a held button brings no report of the end; the lift of that press brings none, and the next press says held", async ({ page }) => {
    await bare(page, 4);
    const o = await press(page);
    await page.mouse.move(o.x + 340, o.y + 220, { steps: 5 });
    await page.waitForTimeout(200);
    expect(runs(await told(page))).toEqual(["held"]);
    await bare(page, 5);
    await page.mouse.move(o.x + 350, o.y + 230);
    await page.mouse.up();
    await quiet(page);
    await page.mouse.down();
    expect(await told(page)).toEqual([["held", 5, [0, 0, 0.5]]]);
    await page.mouse.up();
    expect(await told(page)).toEqual([["rest", 5, [0, 0, 0.5]]]);
  });

  test("a press taken while a plan's move plays is told with that plan's revision and camera, and so is its lift", async ({ page }) => {
    await bare(page, 1);
    expect(await plan(page, 2, { camera: [40, 20, float(0.5)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true }], ms: 2000 })).toBe("ok");
    await press(page);
    expect(await told(page)).toEqual([["held", 2, [40, 20, 0.5]]]);
    await page.mouse.up();
    expect(await told(page)).toEqual([["rest", 2, [40, 20, 0.5]]]);
    // The move plays on.
    await expect(stage(page)).toHaveAttribute("data-rev", "1");
  });

  // It may never stay at "held": each of these ends the hold, and the finger
  // or button from before brings nothing more.
  test.describe("is not left held", () => {
    /** A held press, its report read, and the pointer's id. */
    const hold = async (page: Page, rev = 4) => {
      await stage(page).evaluate((root) => {
        root.addEventListener("pointerdown", (e) => ((window as unknown as { pid: number }).pid = (e as PointerEvent).pointerId), true);
      });
      const o = await press(page);
      expect(await told(page)).toEqual([["held", rev, [0, 0, 0.5]]]);
      return o;
    };
    /** The button from before is let go, and nothing is told of it. */
    const after = async (page: Page) => {
      await page.mouse.up();
      await quiet(page);
    };

    test("by a pointer the browser cancels: rest at once, and cut, since nobody let go", async ({ page }) => {
      await bare(page, 4);
      await hold(page);
      await stage(page).evaluate((root) => root.dispatchEvent(new PointerEvent("pointercancel", { pointerId: (window as unknown as { pid: number }).pid, bubbles: true })));
      expect(await upTo(page, "rest")).toEqual([["rest", 4, [0, 0, 0.5], true]]);
      await after(page);
    });

    test("a cancel and the capture lost after it are one end: one report, cut", async ({ page }) => {
      await bare(page, 4);
      const o = await hold(page);
      await page.mouse.move(o.x + 340, o.y + 220, { steps: 3 });
      await stage(page).evaluate((root) => {
        const pointerId = (window as unknown as { pid: number }).pid;
        for (const type of ["pointercancel", "lostpointercapture"]) root.dispatchEvent(new PointerEvent(type, { pointerId, bubbles: true }));
      });
      const all = await upTo(page, "rest");
      expect(all.filter(([p]) => p === "rest")).toEqual([["rest", 4, [40, 20, 0.5], true]]);
      await after(page);
    });

    test("a lift is no cut, though its capture is lost after it; nor is the press after a cut one's lift", async ({ page }) => {
      await bare(page, 4);
      // The browser's own order at a lift: pointerup, then lostpointercapture.
      await stage(page).evaluate((root) => {
        const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
        for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) root.addEventListener(type, () => seen.push(type), true);
      });
      const o = await hold(page);
      await page.mouse.move(o.x + 302, o.y + 200);
      await page.mouse.up();
      expect(await told(page)).toEqual([["rest", 4, [0, 0, 0.5]]]);
      await quiet(page);
      expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual(["pointerup", "lostpointercapture"]);
      // Cut once, then a press and a lift as any other.
      await press(page);
      await stage(page).evaluate((root) => root.dispatchEvent(new PointerEvent("pointercancel", { pointerId: (window as unknown as { pid: number }).pid, bubbles: true })));
      expect(await upTo(page, "rest")).toEqual([["held", 4, [0, 0, 0.5]], ["rest", 4, [0, 0, 0.5], true]]);
      await page.mouse.up();
      await press(page);
      await page.mouse.up();
      expect(await told(page)).toEqual([["held", 4, [0, 0, 0.5]], ["rest", 4, [0, 0, 0.5]]]);
      await quiet(page);
    });

    test("by a capture that is lost: rest when the browser says so, and cut", async ({ page }) => {
      await bare(page, 4);
      const o = await hold(page);
      // A capture is the root's from the pointer's next event on, and only
      // one that was got can be lost: a move within the slop first.
      await page.mouse.move(o.x + 302, o.y + 200);
      await stage(page).evaluate((root) => root.releasePointerCapture((window as unknown as { pid: number }).pid));
      await page.mouse.move(o.x + 304, o.y + 200);
      expect(await upTo(page, "rest")).toEqual([["rest", 4, [0, 0, 0.5], true]]);
      await page.mouse.move(o.x + 340, o.y + 220, { steps: 3 });
      expect(await camera(page)).toEqual([0, 0, 0.5]);
      await after(page);
    });

    test("by the page that cuts the motion short (cancelMotion): rest at once, and cut", async ({ page }) => {
      await bare(page, 4);
      const o = await hold(page);
      await page.mouse.move(o.x + 340, o.y + 220, { steps: 3 });
      await page.evaluate(() => window.hotty.addon.cancelMotion());
      const all = await told(page);
      expect(all.at(-1)).toEqual(["rest", 4, [40, 20, 0.5], true]);
      expect(all.filter(([p]) => p === "rest").length).toBe(1);
      await after(page);
    });

    test("by a window that loses the focus: rest at once, and cut", async ({ page }) => {
      await bare(page, 4);
      await hold(page);
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      expect(await told(page)).toEqual([["rest", 4, [0, 0, 0.5], true]]);
      await after(page);
    });

    for (const [how, end, again] of [
      ["hidden", (page: Page) => send(page, { a: "hide", s: "scene" }), async () => {}],
      ["deleted, its surface with it", (page: Page) => send(page, { a: "del", s: "scene" }), async (page: Page) => {
        await send(page, { a: "doc", s: "scene" }, "<p id=own>the stage's own</p>");
        await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10" }, "<p id=p>one</p>");
      }],
    ] as const) {
      test(`by a stage that is ${how}: no report, and the next stage's first press says held`, async ({ page }) => {
        await bare(page, 4);
        await hold(page);
        await end(page);
        await after(page);
        await again(page);
        expect(await bare(page, 5)).toBe("ok");
        await take(page);
        await press(page);
        expect(await told(page)).toEqual([["held", 5, [0, 0, 0.5]]]);
        await page.mouse.up();
        expect(await told(page)).toEqual([["rest", 5, [0, 0, 0.5]]]);
      });
    }
  });

  test.describe("by touch", () => {
    test.use({ hasTouch: true });
    test.beforeEach(({ browserName }) => test.skip(browserName !== "chromium", "several fingers come from CDP"));

    /** Fingers by id through one CDP session: `put` is every finger that is
     * down after it, and `lift` takes the named ones up. */
    const hand = async (page: Page) => {
      const cdp = await page.context().newCDPSession(page);
      const o = (await stage(page).boundingBox())!;
      const down = new Map<number, [number, number]>();
      const points = (ids: Iterable<number>) => [...ids].map((id) => ({ id, x: o.x + down.get(id)![0], y: o.y + down.get(id)![1] }));
      return {
        put: async (type: "touchStart" | "touchMove", fingers: Record<number, [number, number]>) => {
          for (const [id, p] of Object.entries(fingers)) down.set(Number(id), p);
          await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points(down.keys()) });
        },
        lift: async (...ids: number[]) => {
          const touchPoints = points(ids);
          for (const id of ids) down.delete(id);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints });
        },
        cancel: async () => {
          down.clear();
          await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
        },
      };
    };
    /** Two fingers 100 px apart about (150, 100), to 172 px: the camera ends
     * at [-108, -72, 0.86]. */
    const pinch = async (h: Awaited<ReturnType<typeof hand>>) => {
      await h.put("touchStart", { 0: [100, 100] });
      await h.put("touchStart", { 1: [200, 100] });
      for (let i = 1; i <= 6; i++) await h.put("touchMove", { 0: [100 - 6 * i, 100], 1: [200 + 6 * i, 100] });
    };
    const PINCHED = [-108, -72, 0.86];

    test("a still pinch, then the lift: held from the first finger, once for both; a pause says nothing new; rest at once when both are up", async ({ page }) => {
      await bare(page, 4);
      const h = await hand(page);
      await h.put("touchStart", { 0: [100, 100] });
      expect(await told(page)).toEqual([["held", 4, [0, 0, 0.5]]]);
      // The second touch, before it moves: nothing new, it is held already.
      await h.put("touchStart", { 1: [200, 100] });
      expect(await told(page)).toEqual([]);
      for (let i = 1; i <= 6; i++) await h.put("touchMove", { 0: [100 - 6 * i, 100], 1: [200 + 6 * i, 100] });
      await page.waitForTimeout(500);
      const still = await told(page);
      expect(runs(still)).toEqual(["held"]);
      expect(still.at(-1)).toEqual(["held", 4, PINCHED]);
      await h.lift(0, 1);
      expect(await told(page)).toEqual([["rest", 4, PINCHED]]);
      await quiet(page);
    });

    test("one of two lifts: still held, whatever the finger that stays does, until it is up too", async ({ page }) => {
      await bare(page, 4);
      const h = await hand(page);
      await pinch(h);
      await h.lift(0);
      await page.waitForTimeout(400);
      const one = await told(page);
      expect(runs(one)).toEqual(["held"]);
      // The finger that stays moves nothing, as before.
      for (let i = 1; i <= 5; i++) await h.put("touchMove", { 1: [236 + 8 * i, 100 + 4 * i] });
      await page.waitForTimeout(200);
      expect(await camera(page)).toEqual(PINCHED);
      expect(runs(await told(page)).filter((p) => p !== "held")).toEqual([]);
      await h.lift(1);
      expect(await told(page)).toEqual([["rest", 4, PINCHED]]);
      await quiet(page);
    });

    test("one of two lifts and comes down again: held throughout, and rest when the last is up", async ({ page }) => {
      await bare(page, 4);
      const h = await hand(page);
      await pinch(h);
      await h.lift(0);
      await h.put("touchStart", { 2: [64, 100] });
      await h.lift(1);
      await page.waitForTimeout(300);
      expect(runs(await told(page))).toEqual(["held"]);
      await h.lift(2);
      const end = await told(page);
      expect(end.map(([p]) => p)).toEqual(["rest"]);
      await quiet(page);
    });

    test("the second touch before it moves: a touch that begins when the first has ended says held at once, at rest and under the program's plan on its way", async ({ page }) => {
      await bare(page, 4);
      const h = await hand(page);
      await pinch(h);
      await h.lift(0, 1);
      expect((await told(page)).at(-1)).toEqual(["rest", 4, PINCHED]);
      // At rest.
      await h.put("touchStart", { 2: [100, 100] });
      expect(await told(page)).toEqual([["held", 4, PINCHED]]);
      await h.lift(2);
      expect(await told(page)).toEqual([["rest", 4, PINCHED]]);
      // The program's plan for the camera it was told, with a move: the
      // touch that begins under it is that plan's.
      expect(await plan(page, 5, { camera: [-108, -72, float(0.86)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true }], ms: 400 })).toBe("ok");
      await h.put("touchStart", { 3: [100, 100] });
      expect(await told(page)).toEqual([["held", 5, PINCHED]]);
      await h.put("touchStart", { 4: [200, 100] });
      expect(await told(page)).toEqual([]);
      await h.lift(3, 4);
      expect(await told(page)).toEqual([["rest", 5, PINCHED]]);
    });

    test("a finger's pan let go at speed coasts, and a finger that catches it holds", async ({ page }) => {
      await bare(page, 4);
      const h = await hand(page);
      await h.put("touchStart", { 0: [300, 200] });
      for (let i = 1; i <= 5; i++) await h.put("touchMove", { 0: [300 + 12 * i, 200 + 6 * i] });
      await h.lift(0);
      expect(runs(await told(page))).toEqual(["held", "coast"]);
      await h.put("touchStart", { 1: [300, 200] });
      const caught = await told(page);
      expect(runs(caught).at(-1)).toBe("held");
      expect(caught.some(([p]) => p === "rest")).toBe(false);
      await page.waitForTimeout(150);
      await h.lift(1);
      expect((await told(page)).map(([p]) => p)).toEqual(["rest"]);
    });

    test("a new plan under two fingers: no report of the end, and none when they lift", async ({ page }) => {
      await bare(page, 4);
      const h = await hand(page);
      await pinch(h);
      await page.waitForTimeout(200);
      expect(runs(await told(page))).toEqual(["held"]);
      await bare(page, 5);
      await h.put("touchMove", { 0: [60, 100], 1: [240, 100] });
      await h.lift(0);
      await h.lift(1);
      await quiet(page);
      await h.put("touchStart", { 2: [100, 100] });
      expect(await told(page)).toEqual([["held", 5, [0, 0, 0.5]]]);
      await h.lift(2);
      expect(await told(page)).toEqual([["rest", 5, [0, 0, 0.5]]]);
    });

    test("a touch the browser cancels is at rest at once, both fingers in one report", async ({ page }) => {
      await bare(page, 4);
      const h = await hand(page);
      await pinch(h);
      await page.waitForTimeout(200);
      await told(page);
      await h.cancel();
      expect(await upTo(page, "rest")).toEqual([["rest", 4, PINCHED, true]]);
      await quiet(page);
    });

    /** Notes each touch's pointer id as it comes down, for `cancelled`. */
    const ids = (page: Page) =>
      stage(page).evaluate((root) => {
        const all: number[] = ((window as unknown as { pids: number[] }).pids = []);
        root.addEventListener("pointerdown", (e) => all.push((e as PointerEvent).pointerId), true);
      });
    /** The browser cancels the `n`th touch that came down, and no other. */
    const cancelled = (page: Page, n: number) =>
      stage(page).evaluate((root, n) => {
        const pointerId = (window as unknown as { pids: number[] }).pids[n]!;
        for (const type of ["pointercancel", "lostpointercapture"]) root.dispatchEvent(new PointerEvent(type, { pointerId, pointerType: "touch", bubbles: true }));
      }, n);

    test("one of two is cancelled while the other is down: still held, and the later end decides: a lift is no cut", async ({ page }) => {
      await bare(page, 4);
      await ids(page);
      const h = await hand(page);
      await pinch(h);
      await page.waitForTimeout(200);
      await told(page);
      await cancelled(page, 0);
      await page.waitForTimeout(300);
      expect(runs(await told(page)).filter((p) => p !== "held")).toEqual([]);
      await h.lift(1);
      expect(await told(page)).toEqual([["rest", 4, PINCHED]]);
      await h.lift(0);
      await quiet(page);
    });

    test("one of two lifts and the other is cancelled: the later end decides, cut", async ({ page }) => {
      await bare(page, 4);
      const h = await hand(page);
      await pinch(h);
      await h.lift(0);
      await page.waitForTimeout(200);
      expect(runs(await told(page))).toEqual(["held"]);
      await h.cancel();
      expect(await upTo(page, "rest")).toEqual([["rest", 4, PINCHED, true]]);
      await quiet(page);
    });

    test("one of two is cancelled and then the other: one report, cut", async ({ page }) => {
      await bare(page, 4);
      await ids(page);
      const h = await hand(page);
      await pinch(h);
      await page.waitForTimeout(200);
      await told(page);
      await cancelled(page, 1);
      await cancelled(page, 0);
      expect(await upTo(page, "rest")).toEqual([["rest", 4, PINCHED, true]]);
      await quiet(page);
      await h.lift(0, 1);
      await quiet(page);
    });

    // A held zoom opens nothing by itself (SPEC §9.12): the program decides
    // at the lift, whose report has the scale.
    test.describe("a pinch all the way in", () => {
      /** The view at [50, 50, 50, 50] on the glass, with a tap. */
      const tap = { views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }] };
      /** Two fingers about (75, 75), on the view, `span` px apart. */
      const spread = (h: Awaited<ReturnType<typeof hand>>, type: "touchStart" | "touchMove", span: number) => h.put(type, { 0: [75 - span / 2, 75], 1: [75 + span / 2, 75] });
      /** From `from` px apart to `to`, in steps of at most 16. They begin 40
       * apart at 0.5: 120 is the scale 1.5. */
      const open = async (h: Awaited<ReturnType<typeof hand>>, from: number, to: number) => {
        for (let span = from; span !== to; ) await spread(h, "touchMove", (span += Math.sign(to - span) * Math.min(16, Math.abs(to - span))));
      };
      const IN = [-150, -150, 1.5];

      test("activates nothing, neither there nor at the lift: the scale stops at 1.5, and the lift is the rest with it", async ({ page }) => {
        await bare(page, 4, tap);
        const h = await hand(page);
        await h.put("touchStart", { 0: [55, 75] });
        await h.put("touchStart", { 1: [95, 75] });
        // To 1.5 and past it.
        await open(h, 40, 136);
        await page.waitForTimeout(300);
        const there = await heard(page);
        expect(there.kinds.filter((k) => k !== "camera")).toEqual([]);
        expect(runs(there.camera)).toEqual(["held"]);
        expect(there.camera.at(-1)).toEqual(["held", 4, IN]);
        expect(await camera(page)).toEqual(IN);
        await h.lift(0, 1);
        const lift = await heard(page);
        expect(lift.kinds).toEqual(["camera"]);
        expect(lift.camera).toEqual([["rest", 4, IN]]);
        await page.waitForTimeout(250);
        expect((await heard(page)).kinds).toEqual([]);
        // The stage is the user's still: a tap on the view is its tap.
        await h.put("touchStart", { 2: [75, 75] });
        await h.lift(2);
        expect((await heard(page)).actions).toEqual(["in"]);
      });

      test("on, out again and in again in the same pinch: the scale follows, and nothing is activated", async ({ page }) => {
        await bare(page, 4, tap);
        const h = await hand(page);
        await h.put("touchStart", { 0: [55, 75] });
        await h.put("touchStart", { 1: [95, 75] });
        // A move is two pointer events, and the camera follows each: it is
        // looked at until both have come.
        await open(h, 40, 120);
        await expect.poll(() => camera(page)).toEqual(IN);
        await open(h, 120, 168);
        await expect.poll(() => camera(page)).toEqual(IN);
        // 80 px apart is twice the start: the scale 1.
        await open(h, 168, 80);
        await expect.poll(() => camera(page)).toEqual([-75, -75, 1]);
        await open(h, 80, 136);
        await expect.poll(() => camera(page)).toEqual(IN);
        await page.waitForTimeout(300);
        const all = await heard(page);
        expect(all.kinds.filter((k) => k !== "camera")).toEqual([]);
        expect(runs(all.camera)).toEqual(["held"]);
        // One finger up, the other after it: still nothing but the rest.
        await h.lift(0);
        await h.lift(1);
        const lift = await heard(page);
        expect(lift.kinds.filter((k) => k !== "camera")).toEqual([]);
        expect(lift.camera.at(-1)).toEqual(["rest", 4, IN]);
        expect(lift.camera.filter(([p]) => p === "rest").length).toBe(1);
      });

      test("a wheel under a finger that still holds activates nothing either: the last finger's lift is the rest, with the scale", async ({ page }) => {
        await bare(page, 4, tap);
        const h = await hand(page);
        await h.put("touchStart", { 0: [55, 75] });
        await h.put("touchStart", { 1: [95, 75] });
        await open(h, 40, 56);
        await h.lift(0);
        await page.waitForTimeout(200);
        await heard(page);
        // Ctrl and the wheel, all the way in about (75, 75).
        await stage(page).evaluate((root) => {
          const o = root.getBoundingClientRect();
          root.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, ctrlKey: true, clientX: o.left + 75, clientY: o.top + 75, bubbles: true, cancelable: true }));
        });
        await page.waitForTimeout(250);
        const wheeled = await heard(page);
        expect(wheeled.kinds.filter((k) => k !== "camera")).toEqual([]);
        expect(runs(wheeled.camera)).toEqual(["held"]);
        expect((await camera(page))[2]).toBe(1.5);
        await h.lift(1);
        const lift = await heard(page);
        expect(lift.kinds).toEqual(["camera"]);
        expect(lift.camera).toEqual([["rest", 4, await camera(page)]]);
      });

      test("cancelled there: the rest is cut, and nothing is activated", async ({ page }) => {
        await bare(page, 4, tap);
        const h = await hand(page);
        await h.put("touchStart", { 0: [55, 75] });
        await h.put("touchStart", { 1: [95, 75] });
        await open(h, 40, 136);
        await page.waitForTimeout(300);
        await heard(page);
        await h.cancel();
        const end = await heardUpTo(page, "rest");
        expect(end.kinds).toEqual(["camera"]);
        expect(end.camera).toEqual([["rest", 4, IN, true]]);
        await page.waitForTimeout(250);
        expect((await heard(page)).kinds).toEqual([]);
      });
    });

    test("a lift that is never heard does not leave it held: the next touch, whose fingers are all new, holds it, and its lift is the rest", async ({ page }) => {
      await bare(page, 4);
      const h = await hand(page);
      await h.put("touchStart", { 0: [300, 200] });
      expect(await told(page)).toEqual([["held", 4, [0, 0, 0.5]]]);
      // The page hears nothing of this finger's end.
      await page.evaluate(() => {
        const stop = (e: Event) => e.stopImmediatePropagation();
        const kinds = ["pointerup", "pointercancel", "lostpointercapture"];
        for (const k of kinds) window.addEventListener(k, stop, true);
        (window as unknown as { hear: () => void }).hear = () => kinds.forEach((k) => window.removeEventListener(k, stop, true));
      });
      await h.lift(0);
      await page.evaluate(() => (window as unknown as { hear: () => void }).hear());
      await quiet(page);
      await h.put("touchStart", { 1: [300, 200] });
      expect(await told(page)).toEqual([]);
      await h.lift(1);
      expect((await told(page)).map(([p]) => p)).toEqual(["rest"]);
      await quiet(page);
      // And the press after that is a first one.
      await h.put("touchStart", { 2: [300, 200] });
      expect((await told(page)).map(([p]) => p)).toEqual(["held"]);
      await h.lift(2);
      expect((await told(page)).map(([p]) => p)).toEqual(["rest"]);
    });

    // A lift the page never hears leaves its pointer counted. A touch whose
    // finger is the first has no other finger down, so what is still counted
    // then is let go as a lost pointer's is, and that touch is a plain press.
    test.describe("the first touch after a lift that was never heard", () => {
      /** The page hears nothing of the lifts in `f`. */
      const unheard = async (page: Page, f: () => Promise<unknown>) => {
        await page.evaluate(() => {
          const stop = (e: Event) => e.stopImmediatePropagation();
          const kinds = ["pointerup", "pointercancel", "lostpointercapture"];
          for (const k of kinds) window.addEventListener(k, stop, true);
          (window as unknown as { hear: () => void }).hear = () => kinds.forEach((k) => window.removeEventListener(k, stop, true));
        });
        await f();
        await page.evaluate(() => (window as unknown as { hear: () => void }).hear());
      };
      const tap = { views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }] };

      test("a pan pans and the scale stays, and its lift is the rest", async ({ page }) => {
        await bare(page, 4);
        const h = await hand(page);
        await h.put("touchStart", { 0: [300, 200] });
        await unheard(page, () => h.lift(0));
        await h.put("touchStart", { 1: [200, 150] });
        for (let i = 1; i <= 5; i++) await h.put("touchMove", { 1: [200 + 6 * i, 150 + 2 * i] });
        await page.waitForTimeout(200);
        expect(await camera(page)).toEqual([30, 10, 0.5]);
        await h.lift(1);
        expect((await told(page)).at(-1)).toEqual(["rest", 4, [30, 10, 0.5]]);
        await quiet(page);
      });

      test("a tap taps", async ({ page }) => {
        await bare(page, 4, tap);
        const h = await hand(page);
        await h.put("touchStart", { 0: [300, 200] });
        await unheard(page, () => h.lift(0));
        await take(page);
        await h.put("touchStart", { 1: [75, 75] });
        await h.lift(1);
        expect((await moves(page)).map((m) => m.t)).toEqual(["in"]);
      });

      test("after a pinch neither of whose lifts was heard, a finger is taken again: it pans, and the scale stays", async ({ page }) => {
        await bare(page, 4);
        const h = await hand(page);
        await pinch(h);
        await unheard(page, () => h.lift(0, 1));
        await h.put("touchStart", { 2: [200, 150] });
        for (let i = 1; i <= 5; i++) await h.put("touchMove", { 2: [200 + 6 * i, 150 + 2 * i] });
        await page.waitForTimeout(200);
        expect(await camera(page)).toEqual([PINCHED[0]! + 30, PINCHED[1]! + 10, 0.86]);
        await h.lift(2);
        expect((await told(page)).at(-1)).toEqual(["rest", 4, [PINCHED[0]! + 30, PINCHED[1]! + 10, 0.86]]);
      });

      test("on a stage with no camera a swipe goes its route", async ({ page }) => {
        const { w, h: rows } = await cell(page);
        await plan(page, 4, { views: [{ id: "a", src: "one", r: [0, 0, 20 * w, 10 * rows].map(float), hit: { left: "go" } }], routes: { go: { views: [] } } });
        const h = await hand(page);
        await h.put("touchStart", { 0: [150, 50] });
        await unheard(page, () => h.lift(0));
        await take(page);
        await h.put("touchStart", { 1: [150, 50] });
        await h.put("touchMove", { 1: [120, 50] });
        await h.put("touchMove", { 1: [70, 50] });
        await h.lift(1);
        expect((await moves(page)).map((m) => m.t)).toEqual(["go"]);
      });
    });
  });
});

// A source's document, a new cell size and a cells surface that left each
// draw a stage at rest again. Many come in one write, a document for each
// card and then the plan: the stage draws once, when the write is through,
// and not at all where the plan's own draw comes first. What is painted
// is as it was.
test.describe("what changes under a stage at rest is drawn once, when the write is through", () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
  const doc = (s: string, text: string, c = 6, r = 3) => cmd({ a: "doc", s, source: "scene", c: String(c), r: String(r) }, `<body style="margin:0"><p id=p>${text}</p>`);
  /** The views of `n` sources, six in a row, each 40 by 30. */
  const grid = (n: number, dx = 0): View[] => names(n).map((s, i) => ({ id: s, src: s, r: [(i % 6) * 50 + dx, Math.floor(i / 6) * 40, 40, 30] }));
  const place = (rev: number, body: Plan) => "\x1b[H" + cmd({ a: "place", s: "scene", c: "60", r: "20", C: "1", motion: "1" }, new Writer().body({ rev, ...body } as Body));
  const text = (page: Page, s: string) => page.locator(box(s)).first().frameLocator("iframe").locator("#p");

  interface Held {
    draws: (s: string) => number;
    frame: () => number;
  }
  /**
   * From now on the draws are counted, and the page's frames come when the
   * test says (`frame`): what is drawn without one did not wait for it. A draw assigns each box it shows its styles at
   * once, the transform among them, the same values or others: no browser
   * tells of a style set to what it was, so the assignments are counted.
   */
  const hold = (page: Page) =>
    page.evaluate(() => {
      const w = window as unknown as Held;
      const sets = new Map<object, number>();
      const assign = Object.assign;
      Object.assign = function (this: unknown, target: object, ...from: object[]) {
        if (target instanceof CSSStyleDeclaration && from.some((f) => "transform" in f)) sets.set(target, (sets.get(target) ?? 0) + 1);
        return assign.call(this, target, ...from);
      } as typeof Object.assign;
      w.draws = (s) => {
        const el = document.querySelector<HTMLElement>(`.hotty-motion > .hotty-surface[data-surface="${s}"]`);
        return el ? (sets.get(el.style) ?? 0) : -1;
      };
      const held = new Map<number, FrameRequestCallback>();
      const cancel = window.cancelAnimationFrame.bind(window);
      let id = 1e9;
      window.requestAnimationFrame = (f) => {
        held.set(++id, f);
        return id;
      };
      window.cancelAnimationFrame = (h) => {
        if (!held.delete(h)) cancel(h);
      };
      w.frame = () => {
        const run = [...held.values()];
        held.clear();
        for (const f of run) f(performance.now());
        return run.length;
      };
    });
  /** A frame: what waited for it runs. */
  const frame = (page: Page) => page.evaluate(() => (window as unknown as Held).frame());
  const draws = (page: Page, ...of: string[]) => page.evaluate((of) => of.map((s) => (window as unknown as Held).draws(s)), of);
  /** How often every box of `n` was drawn, where they all agree. */
  const each = async (page: Page, n: number) => [...new Set(await draws(page, ...names(n)))];

  /** `n` sources in a plan that shows each, at rest. */
  async function rest(page: Page, n: number, more: Partial<Plan> = {}, extra: View[] = []) {
    await open(page);
    await write(page, "\x1b[?1049h\x1b[H");
    await send(page, { a: "q", v: "0.13" });
    await send(page, { a: "doc", s: "scene" }, "<p id=own>the stage's own</p>");
    await write(page, names(n).map((s) => doc(s, s)).join(""));
    expect(await plan(page, 1, { views: [...grid(n), ...extra], ...more })).toBe("ok");
    await frames(page);
    await take(page);
  }
  /** The same, with the frames held. */
  async function scene(page: Page, n: number, more: Partial<Plan> = {}, extra: View[] = []) {
    await rest(page, n, more, extra);
    await hold(page);
  }

  interface Shot {
    root: number[];
    open: boolean;
    clip: string;
    boxes: Record<string, number[] | null>;
  }
  interface Watched {
    shots: Shot[];
  }
  /**
   * From now on what is on the screen at each paint is kept: the stage's
   * size, whether it is open to the cells, and where the boxes
   * of `of` are, from the stage's top left. A paint comes after the
   * frame's callbacks and its layout, which is when a ResizeObserver
   * hears of a size that one of those callbacks changed; an observer made
   * later is heard later, so this one is made after the page's own.
   */
  const watch = (page: Page, of: string[]) =>
    page.evaluate((of) => {
      const w = window as unknown as Watched;
      w.shots = [];
      const root = document.querySelector<HTMLElement>(".hotty-motion")!;
      const shot = (): Shot => {
        const o = root.getBoundingClientRect();
        const boxes: Shot["boxes"] = {};
        for (const s of of) {
          const el = root.querySelector<HTMLElement>(`:scope > .hotty-surface[data-surface="${s}"]`);
          const b = el && el.style.display !== "none" ? el.getBoundingClientRect() : null;
          boxes[s] = b && [b.left - o.left, b.top - o.top, b.width, b.height].map(Math.round);
        }
        return { root: [o.width, o.height].map(Math.round), open: root.style.clipPath !== "", clip: root.style.clipPath, boxes };
      };
      const probe = document.createElement("div");
      Object.assign(probe.style, { position: "fixed", left: "0", top: "0", width: "1px", height: "1px", visibility: "hidden", pointerEvents: "none" });
      document.body.append(probe);
      new ResizeObserver(() => w.shots.push(shot())).observe(probe);
      let n = 0;
      const tick = () => {
        probe.style.width = `${1 + (++n % 2)}px`;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, of);
  /** The pictures that were painted, each once, in their order. */
  const painted = async (page: Page, of: (s: Shot) => unknown) => {
    const all = (await page.evaluate(() => (window as unknown as Watched).shots)).map((s) => JSON.stringify(of(s)));
    return all.filter((s, i) => s !== all[i - 1]);
  };
  /** Writes `data` inside a frame, after a key: xterm.js handles the first
   * write after the user's input at once. True if it did. */
  const writeInFrame = (page: Page, data: string) =>
    page.evaluate(
      (data) =>
        new Promise<boolean>((done) =>
          requestAnimationFrame(() => {
            const term = (window.hotty as unknown as { term: { input: (d: string, user: boolean) => void; write: (d: string, f: () => void) => void } }).term;
            let through = false;
            term.input("\x1b[I", true);
            term.write(data, () => (through = true));
            done(through);
          }),
        ),
      data,
    );

  for (const n of [6, 22]) {
    test(`${n} documents and then a plan, in one write: one draw, the plan's`, async ({ page }) => {
      await scene(page, n);
      await write(page, names(n).map((s) => doc(s, `${s} again`)).join("") + place(2, { ms: 0, views: grid(n, 10) }));
      expect(await each(page, n)).toEqual([1]);
      expect(await at(page, box("s0"))).toEqual([10, 0, 40, 30]);
      expect(await at(page, box(`s${n - 1}`))).toEqual([((n - 1) % 6) * 50 + 10, Math.floor((n - 1) / 6) * 40, 40, 30]);
      await expect(text(page, "s3")).toHaveText("s3 again");
      // Nothing of the stage's waits for the frame, and it draws nothing.
      await frame(page);
      await frame(page);
      expect(await each(page, n)).toEqual([1]);
    });

    test(`${n} documents and then a plan that flies, in one write: the flight's first frame is the one draw`, async ({ page }) => {
      await scene(page, n);
      await write(page, names(n).map((s) => doc(s, `${s} again`)).join("") + place(2, { ms: 2000, views: grid(n, 60) }));
      expect(await each(page, n)).toEqual([1]);
      // It starts where the views were.
      expect(await at(page, box("s0"))).toEqual([0, 0, 40, 30]);
      await page.waitForTimeout(100);
      await frame(page);
      expect(await each(page, n)).toEqual([2]);
      const [x] = await at(page, box("s0"));
      expect(x).toBeGreaterThan(0);
      expect(x).toBeLessThan(60);
      await page.waitForTimeout(2000);
      await frame(page);
      await frame(page);
      expect(await at(page, box("s0"))).toEqual([60, 0, 40, 30]);
      await expect(text(page, "s3")).toHaveText("s3 again");
    });

    test(`${n} documents with no plan after them: one draw, when the write is through`, async ({ page }) => {
      await scene(page, n);
      // One of them at twice the size: its box is scaled anew.
      await write(page, names(n).map((s, i) => doc(s, `${s} again`, i ? 6 : 12, i ? 3 : 6)).join(""));
      expect(await each(page, n)).toEqual([1]);
      expect(await at(page, box("s0"))).toEqual([0, 0, 40, 30]);
      expect(await at(page, box("s1"))).toEqual([50, 0, 40, 30]);
      await expect(text(page, "s0")).toHaveText("s0 again");
      await frame(page);
      expect(await each(page, n)).toEqual([1]);
    });
  }

  test("a plan and then its documents, in one write: the plan's draw, and one for the documents", async ({ page }) => {
    await scene(page, 6);
    await write(page, place(2, { ms: 0, views: grid(6, 10) }) + names(6).map((s) => doc(s, `${s} again`)).join(""));
    expect(await each(page, 6)).toEqual([2]);
    expect(await at(page, box("s5"))).toEqual([260, 0, 40, 30]);
    await frame(page);
    expect(await each(page, 6)).toEqual([2]);
  });

  test("a document in each of three writes: a draw for each write", async ({ page }) => {
    await scene(page, 6);
    for (const turn of ["again", "once more", "a third time"]) await write(page, doc("s1", `s1 ${turn}`) + doc("s2", `s2 ${turn}`));
    expect(await each(page, 6)).toEqual([3]);
    await expect(text(page, "s2")).toHaveText("s2 a third time");
  });

  test("a source that was deleted and comes again under the plan that shows it: its view is there when the write is through", async ({ page }) => {
    await scene(page, 3);
    await write(page, cmd({ a: "del", s: "s2" }));
    await expect(page.locator(box("s2"))).toHaveCount(0);
    await write(page, doc("s2", "anew"));
    expect(await at(page, box("s2"))).toEqual([100, 0, 40, 30]);
    await expect(text(page, "s2")).toHaveText("anew");
  });

  test("in a hidden page, which has no frames, it is drawn all the same", async ({ page }) => {
    await scene(page, 3);
    await write(page, cmd({ a: "del", s: "s2" }));
    await page.evaluate(() => Object.defineProperty(document, "visibilityState", { get: () => "hidden", configurable: true }));
    await write(page, doc("s2", "anew") + doc("s0", "s0 again", 12, 6));
    expect(await draws(page, "s0")).toEqual([1]);
    expect(await at(page, box("s2"))).toEqual([100, 0, 40, 30]);
    expect(await at(page, box("s0"))).toEqual([0, 0, 40, 30]);
  });

  test("a source that is gone, or has another document, by the end of the write: the draw is of what there is then", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await scene(page, 4);
    await write(page, doc("s1", "s1 again") + cmd({ a: "del", s: "s1" }) + doc("s2", "first", 12, 6) + doc("s2", "second", 6, 3) + cmd({ a: "del", s: "s3" }) + doc("s3", "s3 anew", 12, 6));
    await expect(page.locator(box("s1"))).toHaveCount(0);
    expect(await at(page, box("s0"))).toEqual([0, 0, 40, 30]);
    expect(await at(page, box("s2"))).toEqual([100, 0, 40, 30]);
    await expect(text(page, "s2")).toHaveText("second");
    expect(await at(page, box("s3"))).toEqual([150, 0, 40, 30]);
    await expect(text(page, "s3")).toHaveText("s3 anew");
    expect(await draws(page, "s0")).toEqual([1]);
    expect(errors).toEqual([]);
  });

  test("while a move plays a document draws nothing of its own, as before: the move's next frame shows it", async ({ page }) => {
    await scene(page, 6);
    await write(page, place(2, { ms: 400, views: grid(6, 60) }));
    expect(await each(page, 6)).toEqual([1]);
    await write(page, names(6).map((s, i) => doc(s, `${s} again`, i ? 6 : 12, i ? 3 : 6)).join(""));
    expect(await each(page, 6)).toEqual([1]);
    await page.waitForTimeout(450);
    await frame(page);
    await frame(page);
    expect(await at(page, box("s0"))).toEqual([60, 0, 40, 30]);
    await expect(text(page, "s0")).toHaveText("s0 again");
  });

  test("while a drag holds a view a document draws nothing of its own, as before: the drag's next move does", async ({ page }) => {
    await scene(page, 6, { routes: { go: { distance: 100, views: [{ id: "bar", src: "s0", r: [0, 0, 400, 300] }] } } }, [{ id: "bar", src: "s0", r: [0, 200, 300, 60], hit: { left: "go" } }]);
    await grab(page, 250, 230, -40, 0);
    const before = await draws(page, "s1");
    await write(page, names(6).map((s) => doc(s, `${s} again`)).join(""));
    await frame(page);
    expect(await draws(page, "s1")).toEqual(before);
    const o = (await stage(page).boundingBox())!;
    await page.mouse.move(o.x + 200, o.y + 230);
    expect(await draws(page, "s1")).toEqual([before[0]! + 1]);
    await page.mouse.up();
  });

  test("a route laid over the stage for the pointer goes with a document, as before; a pointer that moves lays it again", async ({ page }) => {
    const over: View = { id: "more", src: "s1", r: [200, 200, 40, 30] };
    await scene(page, 3, { routes: { peek: { views: [over] } } }, [{ id: "tip", src: "s0", r: [0, 200, 100, 40], hit: { tip: "peek" } }]);
    const o = (await stage(page).boundingBox())!;
    const laid = () => page.locator(box("s1")).evaluateAll((els: HTMLElement[]) => els.filter((el) => el.style.display !== "none").length);
    await page.mouse.move(o.x + 50, o.y + 220);
    expect(await laid()).toBe(2);
    await write(page, doc("s2", "s2 again"));
    expect(await laid()).toBe(1);
    await page.mouse.move(o.x + 52, o.y + 220);
    expect(await laid()).toBe(2);
  });

  test("a cells surface that leaves: one draw, and the stage is closed over its place", async ({ page }) => {
    await open(page);
    await write(page, "\x1b[?1049h\x1b[H");
    await send(page, { a: "q", v: "0.13" });
    await send(page, { a: "doc", s: "scene" }, "<p id=own>the stage's own</p>");
    await write(page, doc("s0", "s0") + doc("s1", "s1"));
    await send(page, { a: "cells", s: "grid" });
    await write(page, "\x1b[2;3H");
    await send(page, { a: "place", s: "grid", c: "20", r: "5", C: "1" });
    const views: View[] = [{ id: "a", cells: "grid", src: "s1" }, { id: "top", src: "s0", r: [60, 30, 40, 20], hit: { tap: "go" } }];
    expect(await plan(page, 1, { views, routes: { go: { views: [] } } })).toBe("ok");
    await frames(page);
    const { w, h } = await cell(page);
    expect(await over(page, 3 * w, 1.5 * h)).toBe("cells");
    expect(await over(page, 80, 40)).toBe("stage");
    await expect(page.locator(".hotty-motion-shield > *")).toHaveCount(1);
    await expect(stage(page)).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await hold(page);
    await write(page, cmd({ a: "del", s: "grid" }));
    expect(await draws(page, "s0")).toEqual([1]);
    expect(await over(page, 3 * w, 1.5 * h)).toBe("stage");
    await expect(page.locator(".hotty-motion-shield > *")).toHaveCount(0);
    await expect(stage(page)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    // Its view goes on with its source, where the cells were.
    expect(await at(page, box("s1"))).toEqual([2 * w, h, 20 * w, 5 * h].map(Math.round));
  });

  // The draw must not wait for a frame: one asked for inside a frame is
  // the next, and the paint between would show the change half made, a
  // source at its new size in a box scaled for the old. These look at
  // each paint.
  test("at each paint: a new cell size, which xterm.js tells of in a frame, leaves every view where the plan has it", async ({ page }) => {
    await live(page, [{ id: "top", src: "one", r: [60, 30, 40, 20] }]);
    await frames(page);
    await watch(page, ["one"]);
    await frames(page);
    await page.evaluate(() => ((window.hotty as unknown as { term: { options: { fontSize: number } } }).term.options.fontSize += 4));
    await frames(page, 6);
    // The stage's new size and its opening over the cells' new place come
    // in one paint.
    expect(await painted(page, (s) => s.root)).toHaveLength(2);
    expect(await painted(page, (s) => [s.root, s.clip])).toHaveLength(2);
    expect(await painted(page, (s) => s.boxes.one)).toEqual(["[60,30,40,20]"]);
  });

  test("at each paint: a new cell size from the page's own ResizeObserver, which fits the terminal there", async ({ page }) => {
    await live(page, [{ id: "top", src: "one", r: [60, 30, 40, 20] }]);
    await frames(page);
    // The page's observer, as a page has one to fit its terminal: heard for
    // the first time when it is made, and then when its element's size changes.
    await page.evaluate(() => {
      const term = (window.hotty as unknown as { term: { options: { fontSize: number }; cols: number; rows: number; resize: (c: number, r: number) => void } }).term;
      const el = document.createElement("div");
      Object.assign(el.style, { position: "fixed", left: "0", top: "0", width: "10px", height: "1px", visibility: "hidden", pointerEvents: "none" });
      el.id = "fits";
      document.body.append(el);
      let first = true;
      new ResizeObserver(() => {
        if (first) return void (first = false);
        term.options.fontSize += 4;
        term.resize(term.cols, term.rows - 1);
      }).observe(el);
    });
    await frames(page);
    await watch(page, ["one"]);
    await frames(page);
    await page.evaluate(() => (document.getElementById("fits")!.style.width = "20px"));
    await frames(page, 6);
    // The stage's new size and its opening over the cells' new place come
    // in one paint.
    expect(await painted(page, (s) => s.root)).toHaveLength(2);
    expect(await painted(page, (s) => [s.root, s.clip])).toHaveLength(2);
    expect(await painted(page, (s) => s.boxes.one)).toEqual(["[60,30,40,20]"]);
  });

  test("at each paint: a document that comes in a write handled inside a frame is in its view's box, at the box's size", async ({ page }) => {
    await rest(page, 3);
    await watch(page, names(3));
    await frames(page);
    // At twice the size: its box is scaled anew, or it shows twice as large.
    expect(await writeInFrame(page, doc("s0", "s0 again", 12, 6))).toBe(true);
    await frames(page, 4);
    await expect(text(page, "s0")).toHaveText("s0 again");
    expect(await painted(page, (s) => s.boxes)).toEqual([JSON.stringify({ s0: [0, 0, 40, 30], s1: [50, 0, 40, 30], s2: [100, 0, 40, 30] })]);
  });

  test("at each paint: a cells surface that leaves in a write handled inside a frame: its view shows its source where the stage was open", async ({ page }) => {
    await open(page);
    await write(page, "\x1b[?1049h\x1b[H");
    await send(page, { a: "q", v: "0.13" });
    await send(page, { a: "doc", s: "scene" }, "<p id=own>the stage's own</p>");
    await write(page, doc("s0", "s0") + doc("s1", "s1"));
    await send(page, { a: "cells", s: "grid" });
    await write(page, "\x1b[2;3H");
    await send(page, { a: "place", s: "grid", c: "20", r: "5", C: "1" });
    expect(await plan(page, 1, { views: [{ id: "a", cells: "grid", src: "s1" }, { id: "top", src: "s0", r: [60, 30, 40, 20] }] })).toBe("ok");
    await frames(page);
    const { w, h } = await cell(page);
    await watch(page, ["s0", "s1"]);
    await frames(page);
    expect(await writeInFrame(page, cmd({ a: "del", s: "grid" }))).toBe(true);
    await frames(page, 4);
    const top = [60, 30, 40, 20];
    expect(await painted(page, (s) => [s.open, s.boxes])).toEqual([
      JSON.stringify([true, { s0: top, s1: null }]),
      JSON.stringify([false, { s0: top, s1: [2 * w, h, 20 * w, 5 * h].map(Math.round) }]),
    ]);
  });
});
