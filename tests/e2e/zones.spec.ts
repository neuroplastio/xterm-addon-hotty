// Input over cells (SPEC §9.13), past what the shared vectors cover: the
// negotiation and its upgrade, exact modifier masks, no second delivery,
// wheel bursts and their drain, cuts, gestures, surfaces and the stage, and
// the page's deprecated swipe as the fallback. Touches and wheels are
// dispatched in the page, so every browser runs these, WebKit included;
// one test drives Chromium's own touch screen through CDP.

import { expect, test, type Page } from "@playwright/test";
import { float, Float, Writer, type Body } from "../../src/msgpack.ts";
import { mouseReports, open, screenCell, screenPoint, send, take, write, type Msg } from "./helpers.ts";

test.use({ hasTouch: true });

const ZONES = [
  { id: "work", c: 2, r: 1, w: 20, h: 10, gesture: true, wheel: [8, 4] },
  { id: "head", c: 3, r: 2, w: 8, h: 1, swipe: true },
];

/** What a command's answer came with, kept for `heard`. */
let backlog: { msgs: Msg[]; raw: string } = { msgs: [], raw: "" };

/** `a=zones` with `n`, and its answer: "ok" or the error code. Events it
 * cut are kept for `heard`. */
async function zones(page: Page, list: unknown[] | null): Promise<string> {
  await send(page, { a: "zones", n: "9" }, list === null ? "" : new Writer().body({ areas: list } as Body));
  const got = await take(page);
  backlog = { msgs: [...backlog.msgs, ...got.msgs.filter((m) => m.get("a") === "ev")], raw: backlog.raw + got.raw };
  const reply = got.msgs.find((m) => m.get("re") === "zones");
  return reply?.get("a") === "ok" ? "ok" : (reply?.body as { code: string } | null)?.code ?? "none";
}

async function query(page: Page, v = "0.13"): Promise<string[]> {
  await send(page, { a: "q", n: "1", v });
  const caps = (await take(page)).msgs.find((m) => m.get("re") === "q")?.body as { features: string[] };
  return caps.features;
}

/** The program reads the mouse on the alternate screen and has the zones. */
async function start(page: Page, query$ = "?pty=0") {
  await open(page, query$);
  expect(await query(page)).toContain("zones");
  await write(page, "\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[H");
  expect(await zones(page, ZONES)).toBe("ok");
  // The addon binds the cells' input once the terminal has drawn.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await take(page);
  backlog = { msgs: [], raw: "" };
}

/** Two frames on: the events and the bytes the program read since the last
 * call, the zone events as `[e, t, detail]` with floats as numbers. */
async function heard(page: Page): Promise<{ events: [string, string | undefined, Record<string, unknown>][]; raw: string; msgs: Msg[] }> {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const now = await take(page);
  const msgs = [...backlog.msgs, ...now.msgs];
  const raw = backlog.raw + now.raw;
  backlog = { msgs: [], raw: "" };
  const plain = (v: unknown): unknown => v instanceof Float ? Math.round(v.value * 100) / 100 : Array.isArray(v) ? v.map(plain) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v;
  const events = msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer")
    .map((m) => [m.get("e")!, m.get("t"), { ...(m.get("s") === undefined ? {} : { s: m.get("s") }), ...(plain(m.body) as object) }] as [string, string | undefined, Record<string, unknown>]);
  return { events, raw, msgs };
}

type Mods = { shift?: boolean; alt?: boolean; ctrl?: boolean; meta?: boolean };

/** The page's clock held still, so that a burst's 150 ms is the test's:
 * `advance` moves it on. Frames still come. */
async function freeze(page: Page) {
  await page.evaluate(() => {
    const real = performance.now.bind(performance);
    let at = real();
    Object.defineProperty(performance, "now", { configurable: true, value: () => at });
    (window as unknown as { advance(ms: number): void }).advance = (ms) => {
      at += ms;
    };
  });
}

const advance = (page: Page, ms: number) => page.evaluate((ms) => (window as unknown as { advance(ms: number): void }).advance(ms), ms);

/** The kinds in order, a run of one kind as one: how many frames a run
 * spans is the browser's. */
const kinds = (events: [string, ...unknown[]][]) => events.map(([e]) => e).filter((e, i, a) => e !== a[i - 1]);

/**
 * Wheels at a cell of the screen, dispatched where the pointer is: the
 * cells, a surface's document or the stage. `lines`: a notched wheel's,
 * else a touchpad's pixels. Whether each was cancelled.
 */
async function wheel(page: Page, at: [number, number], dy: number[], mods: Mods = {}, opts: { lines?: boolean; dx?: number } = {}): Promise<boolean[]> {
  const [x, y] = await screenPoint(page, at);
  return page.evaluate(([x, y, dy, mods, lines, dx]) => dy.map((d) => {
    const hit = document.elementFromPoint(x, y)!;
    const frame = hit instanceof HTMLIFrameElement ? hit : null;
    const r = frame?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const doc = frame?.contentDocument ?? document;
    const win = (frame?.contentWindow ?? window) as Window & typeof globalThis;
    const target = frame ? doc.elementFromPoint(x - r.left, y - r.top) ?? doc.documentElement : hit;
    const e = new win.WheelEvent("wheel", {
      deltaX: dx, deltaY: d, deltaMode: lines ? 1 : 0, clientX: x - r.left, clientY: y - r.top, bubbles: true, cancelable: true, composed: true,
      shiftKey: !!mods.shift, altKey: !!mods.alt, ctrlKey: !!mods.ctrl, metaKey: !!mods.meta,
    });
    // A touchpad's legacy ticks are no notch's multiple of 120.
    if (!lines) Object.defineProperty(e, "wheelDeltaY", { value: 7 });
    return !target.dispatchEvent(e);
  }), [x, y, dy, mods, opts.lines ?? true, opts.dx ?? 0] as const);
}

/** SGR wheel reports in what the program read. */
const sgrWheels = (raw: string) => [...raw.matchAll(/\x1b\[<(6[4-7]|[0-9]+);\d+;\d+M/g)].filter(([, b]) => (Number(b) & 64) !== 0).length;

/**
 * Fingers on the cells, or on a surface's document, as plain events of the
 * shape the browsers' TouchEvents have: WebKit constructs none. Points are
 * cells of the screen; `id` names each finger.
 */
class Hand {
  private readonly down = new Map<number, { x: number; y: number }>();
  constructor(private readonly page: Page) {}

  async touch(id: number, at: [number, number], mods: Mods = {}) {
    this.down.set(id, await this.point(at));
    return this.fire("touchstart", [id], mods);
  }

  /** Moves finger `id` to the cell, in `n` moves. */
  async move(id: number, at: [number, number], n = 4, mods: Mods = {}) {
    const from = this.down.get(id)!;
    const to = await this.point(at);
    let prevented = false;
    for (let i = 1; i <= n; i++) {
      this.down.set(id, { x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n });
      prevented = (await this.fire("touchmove", [id], mods)) || prevented;
    }
    return prevented;
  }

  /** Moves finger `id` by `dx` pixels, in one move. */
  async nudge(id: number, dx: number) {
    const p = this.down.get(id)!;
    this.down.set(id, { x: p.x + dx, y: p.y });
    return this.fire("touchmove", [id], {});
  }

  async lift(id: number) {
    return this.fire("touchend", [id], {});
  }

  async cancel() {
    const ids = [...this.down.keys()];
    return this.fire("touchcancel", ids, {});
  }

  private async point(at: [number, number]) {
    const [x, y] = await screenPoint(this.page, at);
    return { x, y };
  }

  private async fire(type: string, changed: number[], mods: Mods): Promise<boolean> {
    const all = [...this.down].map(([id, p]) => ({ id, ...p }));
    const lifted = type === "touchend" || type === "touchcancel";
    const prevented = await this.page.evaluate(([type, all, changed, mods, lifted]) => {
      const w = window as unknown as { handOn?: EventTarget; handFrame?: HTMLIFrameElement | null };
      if (type === "touchstart" && all.length === changed.length) {
        const p = all[0]!;
        const hit = document.elementFromPoint(p.x, p.y)!;
        w.handFrame = hit instanceof HTMLIFrameElement ? hit : null;
        const r = w.handFrame?.getBoundingClientRect();
        w.handOn = w.handFrame ? w.handFrame.contentDocument!.elementFromPoint(p.x - r!.left, p.y - r!.top) ?? w.handFrame.contentDocument!.documentElement : hit;
      }
      const r = w.handFrame?.getBoundingClientRect() ?? { left: 0, top: 0 };
      const target = w.handOn!;
      const touch = (p: { id: number; x: number; y: number }) => ({ identifier: p.id, target, clientX: p.x - r.left, clientY: p.y - r.top });
      const touches = all.filter((p) => !lifted || !changed.includes(p.id)).map(touch);
      const win = (w.handFrame?.contentWindow ?? window) as Window & typeof globalThis;
      const e = Object.assign(new win.Event(type, { bubbles: true, cancelable: true, composed: true }), {
        touches, targetTouches: touches, changedTouches: all.filter((p) => changed.includes(p.id)).map(touch),
        shiftKey: !!mods.shift, altKey: !!mods.alt, ctrlKey: !!mods.ctrl, metaKey: !!mods.meta,
      });
      return !target.dispatchEvent(e);
    }, [type, all, changed, mods, lifted] as const);
    if (lifted) for (const id of changed) this.down.delete(id);
    return prevented;
  }
}

test.describe("negotiation and upgrade", () => {
  test("zones come only with a 0.13 answer that names them, and go with RIS or a lower answer", async ({ page }) => {
    await open(page);
    // Before any query, the session speaks 0.13 but negotiated nothing.
    expect(await zones(page, ZONES)).toBe("EINVAL");
    expect(await query(page, "0.11,0.12")).not.toContain("zones");
    expect(await zones(page, ZONES)).toBe("EINVAL");
    expect(await query(page, "0.11,0.12,0.13")).toContain("zones");
    expect(await zones(page, ZONES)).toBe("ok");
    await write(page, "\x1bc");
    expect(await zones(page, ZONES)).toBe("EINVAL");
    expect(await query(page)).toContain("zones");
    expect(await zones(page, ZONES)).toBe("ok");
    // A later query in 0.12 drops them: a Super wheel is the terminal's.
    await write(page, "\x1b[?1049h\x1b[?1002h\x1b[?1006h");
    await query(page, "0.12");
    await take(page);
    await wheel(page, [7, 4], [1], { meta: true });
    const { events, raw } = await heard(page);
    expect(events).toEqual([]);
    expect(sgrWheels(raw)).toBe(1);
  });

  test("a page that scrolls itself offers no zones", async ({ page }) => {
    await open(page, "?pty=0&scroll=page");
    expect(await query(page)).not.toContain("zones");
    expect(await zones(page, ZONES)).toBe("EINVAL");
  });

  test("a bad list changes nothing, and an empty one clears", async ({ page }) => {
    await start(page);
    expect(await zones(page, [{ id: "x", c: 0, r: 0, w: 1, h: 1 }])).toBe("EINVAL");
    expect(await zones(page, [{ id: "x", c: 0, r: 0, w: 1, h: 1, wheel: [float(8)] }])).toBe("EINVAL");
    expect(await zones(page, Array.from({ length: 257 }, (_, i) => ({ id: `z${i}`, c: 0, r: 0, w: 1, h: 1, swipe: true })))).toBe("EINVAL");
    // Origins and spans up to 2^53 − 1 are cells off the screen, clipped.
    expect(await zones(page, [...ZONES, { id: "far", c: 2 ** 53 - 1, r: 2 ** 53 - 1, w: 2 ** 53 - 1, h: 2 ** 53 - 1, wheel: [1] }])).toBe("ok");
    await wheel(page, [7, 4], [1], { meta: true });
    expect((await heard(page)).events.map((e) => e[1])).toEqual(["work"]);
    expect(await zones(page, [])).toBe("ok");
    await page.waitForTimeout(200);
    await wheel(page, [7, 4], [1], { meta: true });
    const { events, raw } = await heard(page);
    expect(events).toEqual([]);
    expect(sgrWheels(raw)).toBe(1);
  });
});

test.describe("wheel", () => {
  test.beforeEach(async ({ page }) => {
    await start(page);
    await freeze(page);
  });

  test("only the exact mask: Super, Ctrl, then Super with Shift and no modifier go on to the terminal", async ({ page }) => {
    const [w, h] = await screenCell(page);
    expect(await wheel(page, [7, 4], [1, 2], { meta: true })).toEqual([true, true]);
    let got = await heard(page);
    expect(got.events).toEqual([["wheel", "work", { c: 7, r: 4, pointer: "mouse", mods: 8, precise: false, dx: 0, dy: Math.round(3 * h * 100) / 100 }]]);
    expect(sgrWheels(got.raw)).toBe(0);
    expect(got.msgs.some((m) => m.get("e") === "pointer")).toBe(true);
    await advance(page, 200);
    expect(await wheel(page, [7, 4], [-1], { ctrl: true }, { lines: false, dx: 4 })).toEqual([true]);
    got = await heard(page);
    expect(got.events).toEqual([["wheel", "work", { c: 7, r: 4, pointer: "mouse", mods: 4, precise: true, dx: 4, dy: -1 }]]);
    // Super with Shift is another mask: no zone's, and xterm.js reports no
    // wheel with Shift, which it keeps for itself.
    await advance(page, 200);
    await wheel(page, [7, 4], [1], { meta: true, shift: true });
    expect((await heard(page)).events).toEqual([]);
    for (const mods of [{}, { alt: true }]) {
      await advance(page, 200);
      // xterm.js cancels a wheel it reports, so only the report tells.
      await wheel(page, [7, 4], [1], mods);
      got = await heard(page);
      expect(got.events).toEqual([]);
      expect(sgrWheels(got.raw)).toBe(1);
    }
    expect(w).toBeGreaterThan(0);
  });

  test("a burst keeps its owner outside the zone, never merges across modifiers, and a precision change starts anew", async ({ page }) => {
    await wheel(page, [7, 4], [1], { meta: true });
    await wheel(page, [40, 20], [1], { meta: true });
    let got = await heard(page);
    expect(kinds(got.events)).toEqual(["wheel"]);
    expect(got.events.map(([, t]) => t)).toContain("work");
    expect([got.events.at(-1)![2].c, got.events.at(-1)![2].r]).toEqual([40, 20]);
    expect(sgrWheels(got.raw)).toBe(0);
    // A modifier change: a new hit test, and what was summed goes first.
    await wheel(page, [7, 4], [1], { ctrl: true });
    got = await heard(page);
    expect(got.events.map(([e, , d]) => [e, d.mods])).toEqual([["wheel", 4]]);
    // A precision change outside the zone: a new hit test, the terminal's.
    await wheel(page, [40, 20], [60], { ctrl: true }, { lines: false, dx: 1 });
    got = await heard(page);
    expect(got.events).toEqual([]);
    expect(sgrWheels(got.raw)).toBe(1);
  });

  test("a zone that goes away drains the rest of its burst, which expires after 150 ms", async ({ page }) => {
    expect(await wheel(page, [7, 4], [1], { meta: true })).toEqual([true]);
    expect(await zones(page, [ZONES[1]])).toBe("ok");
    expect((await heard(page)).events.map((e) => e[0])).toEqual(["wheel"]);
    // Within the burst, 100 ms apart: drained, nowhere.
    for (let i = 0; i < 4; i++) {
      await advance(page, 100);
      expect(await wheel(page, [7, 4], [1], { meta: true })).toEqual([true]);
    }
    let got = await heard(page);
    expect(got.events).toEqual([]);
    expect(sgrWheels(got.raw)).toBe(0);
    // Quiet for longer than a burst: the wheel is the terminal's again.
    await advance(page, 151);
    await wheel(page, [7, 4], [1], { meta: true });
    got = await heard(page);
    expect(got.events).toEqual([]);
    expect(sgrWheels(got.raw)).toBe(1);
  });

  test("losing mouse reporting or the screen drains a burst too", async ({ page }) => {
    for (const cut of ["\x1b[?1002l", "\x1b[?1049l"]) {
      await start(page);
      await freeze(page);
      expect(await wheel(page, [7, 4], [1], { meta: true })).toEqual([true]);
      await write(page, cut);
      await advance(page, 100);
      expect(await wheel(page, [7, 4], [1], { meta: true })).toEqual([true]);
      const got = await heard(page);
      expect(got.events.map((e) => e[0])).toEqual(["wheel"]);
      expect(sgrWheels(got.raw)).toBe(0);
    }
  });

  test("over a surface: an element that asks keeps a new burst, a zone takes the rest and keeps its own burst over that element", async ({ page }) => {
    await send(page, { a: "doc", s: "pane" }, '<body style="margin:0"><div id=canvas data-on="wheel" style="height:2.5em">canvas</div><p id=plain>text</p>');
    await send(page, { a: "place", s: "pane", c: "20", r: "6" });
    await write(page, "\x1b[H");
    await take(page);
    // The pane is at [0, 0]: its canvas over row 0 and 1, text below.
    await wheel(page, [5, 1], [1], { meta: true });
    let got = await heard(page);
    expect(got.events.map(([e, t, d]) => [e, t, d.s])).toEqual([["wheel", "canvas", "pane"]]);
    await advance(page, 200);
    await wheel(page, [5, 4], [1], { meta: true });
    await advance(page, 50);
    await wheel(page, [5, 1], [1], { meta: true });
    got = await heard(page);
    expect([...new Set(got.events.map(([e, t, d]) => `${e} ${t} ${d.s ?? null}`))]).toEqual(["wheel work null"]);
    expect(sgrWheels(got.raw)).toBe(0);
  });

  test("a burst cannot leak onto a stage that opens under it; a new burst there is the stage's", async ({ page }) => {
    await send(page, { a: "doc", s: "scene" }, "<p>stage</p>");
    await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10" }, '<body style="margin:0"><p>one</p>');
    await take(page);
    const stagePlan = new Writer().body({ rev: 1, camera: [0, 0, float(1)], views: [{ id: "a", src: "one", r: [0, 0, 100, 100], world: true }] } as unknown as Body);
    const leaked = await page.evaluate(async ([plan]) => {
      const el = document.querySelector(".xterm-screen")!;
      const r = el.getBoundingClientRect();
      const at = { clientX: r.left + 70, clientY: r.top + 70 };
      const fire = (target: Element) => !target.dispatchEvent(new WheelEvent("wheel", { deltaY: 1, deltaMode: 1, metaKey: true, ...at, bubbles: true, cancelable: true }));
      const first = fire(el);
      await window.hotty.write(plan!);
      const stage = document.querySelector(".hotty-motion")!;
      const under = document.elementFromPoint(at.clientX, at.clientY)!;
      return [first, fire(under.closest(".hotty-motion") ? under : stage), !!stage];
    }, [`\x1b]7279;a=place:s=scene:c=60:r=20:C=1:motion=1;${Buffer.from(stagePlan).toString("base64")}\x1b\\`] as const);
    expect(leaked).toEqual([true, true, true]);
    let got = await heard(page);
    expect([...new Set(got.events.filter(([e]) => e === "wheel").map(([, t]) => t))]).toEqual(["work"]);
    expect(got.events.filter(([e]) => e === "camera")).toEqual([]);
    // A new burst over the stage is the stage's, not the zone's.
    await advance(page, 200);
    await page.evaluate(() => {
      const stage = document.querySelector(".hotty-motion")!;
      const r = stage.getBoundingClientRect();
      stage.dispatchEvent(new WheelEvent("wheel", { deltaY: 1, deltaMode: 1, metaKey: true, clientX: r.left + 40, clientY: r.top + 40, bubbles: true, cancelable: true }));
    });
    got = await heard(page);
    expect(got.events.filter(([e, t]) => e === "wheel" && t === "work")).toEqual([]);
    expect(sgrWheels(got.raw)).toBe(0);
  });
});

test.describe("swipe", () => {
  test.beforeEach(async ({ page }) => start(page, "?pty=0&swipe-row=6"));

  const swipes = (page: Page) => page.evaluate(() => window.hotty.swipes.splice(0));

  test("an unmodified finger in the zone: start at zero, signed updates, one end, no mouse, no scroll, no page swipe", async ({ page }) => {
    const [w] = await screenCell(page);
    const hand = new Hand(page);
    await hand.touch(1, [7, 2]);
    expect(await hand.move(1, [2, 2])).toBe(true);
    let got = await heard(page);
    expect(kinds(got.events)).toEqual(["swipestart", "swipe"]);
    for (const [, t, d] of got.events) expect([t, d.c, d.r, d.pointer]).toEqual(["head", 7, 2, "touch"]);
    expect(got.events[0]![2].translation).toEqual([0, 0]);
    expect(Math.abs((got.events.at(-1)![2].translation as number[])[0]! + 5 * w)).toBeLessThan(1);
    await hand.move(1, [9, 2]);
    await hand.lift(1);
    got = await heard(page);
    // The lift may come in the frame of the last move: the end has it.
    expect(kinds(got.events).filter((e) => e !== "swipe")).toEqual(["swipeend"]);
    const end = got.events.at(-1)![2];
    expect(Math.abs((end.translation as number[])[0]! - 2 * w)).toBeLessThan(1);
    expect(end.cut).toBeUndefined();
    expect(mouseReports(got.raw)).toEqual([]);
    expect(sgrWheels(got.raw)).toBe(0);
    expect(await swipes(page)).toEqual([]);
  });

  test("a modified finger, or one outside every zone, keeps the old paths: scroll, and the page's swipe as the fallback", async ({ page }) => {
    const hand = new Hand(page);
    await hand.touch(1, [7, 2], { ctrl: true });
    await hand.move(1, [7, 8], 4, { ctrl: true });
    await hand.lift(1);
    let got = await heard(page);
    expect(got.events).toEqual([]);
    expect(sgrWheels(got.raw)).toBeGreaterThan(0);
    // The page's row: offered, as before zones.
    await hand.touch(1, [7, 6]);
    await hand.move(1, [2, 6]);
    await hand.lift(1);
    got = await heard(page);
    expect(got.events).toEqual([]);
    expect((await swipes(page)).filter((s) => s.row === 6).map((s) => s.phase)).toEqual(["start", "update", "update", "update", "update", "end"]);
  });

  test("a tap stays a click, and a touch area's drag stays the mouse's", async ({ page }) => {
    const hand = new Hand(page);
    await hand.touch(1, [5, 2]);
    await hand.lift(1);
    let got = await heard(page);
    expect(got.events).toEqual([]);
    expect(mouseReports(got.raw)).toEqual([["down", 5, 2], ["up", 5, 2]]);
    await send(page, { a: "touch", q: "2" }, new Writer().body({ areas: [{ c: 3, r: 2, w: 8, h: 1, drag: "x" }] }));
    await hand.touch(1, [5, 2]);
    await hand.move(1, [9, 2]);
    await hand.lift(1);
    got = await heard(page);
    expect(got.events).toEqual([]);
    expect(mouseReports(got.raw).at(-1)).toEqual(["up", 9, 2]);
    // Its other way is the zone's.
    await hand.touch(1, [5, 2]);
    await hand.move(1, [5, 8]);
    await hand.lift(1);
    got = await heard(page);
    expect(kinds(got.events).filter((e) => e !== "swipe")).toEqual(["swipestart", "swipeend"]);
  });

  for (const [name, cut] of [
    ["the platform's cancel", (_: Page, hand: Hand) => hand.cancel()],
    ["focus loss", (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("blur")))],
    ["a screen change", (page: Page) => write(page, "\x1b[?1049l")],
    ["losing mouse reporting", (page: Page) => write(page, "\x1b[?1002l")],
    ["its zone no longer asking", (page: Page) => send(page, { a: "zones", q: "2" }, new Writer().body({ areas: [{ ...ZONES[1], swipe: undefined, wheel: [8] }] }))],
  ] as const) {
    test(`${name} cuts once and drains the finger`, async ({ page }) => {
      const hand = new Hand(page);
      await hand.touch(1, [7, 2]);
      await hand.move(1, [7, 6]);
      await heard(page);
      await cut(page, hand);
      let got = await heard(page);
      expect(got.events.map(([e, , d]) => [e, d.cut])).toEqual([["swipeend", true]]);
      await hand.move(1, [7, 9]).catch(() => {});
      await hand.lift(1).catch(() => {});
      got = await heard(page);
      expect(got.events).toEqual([]);
      expect(sgrWheels(got.raw)).toBe(0);
      expect(mouseReports(got.raw)).toEqual([]);
    });
  }

  test("moving the zone keeps the swipe; a reset discards it unsaid", async ({ page }) => {
    const hand = new Hand(page);
    await hand.touch(1, [7, 2]);
    await hand.move(1, [7, 6]);
    expect(await zones(page, [{ ...ZONES[1], r: 8 }])).toBe("ok");
    await hand.lift(1);
    let got = await heard(page);
    expect(got.events.filter(([, , d]) => d.cut)).toEqual([]);
    expect(got.events.at(-1)?.[0]).toBe("swipeend");
    await hand.touch(1, [7, 8]);
    await hand.move(1, [7, 3]);
    await heard(page);
    await write(page, "\x1bc");
    await hand.lift(1);
    got = await heard(page);
    expect(got.events).toEqual([]);
  });

  // Its touches' own times, which a slow page hands over late and all at once.
  const flick = (page: Page, from: [number, number], times: number[], step: number) => page.evaluate(([from, times, step]) => {
    const hit = document.elementFromPoint(from[0]!, from[1]!)!;
    const frame = hit instanceof HTMLIFrameElement ? hit : null;
    const r = frame?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const win = (frame?.contentWindow ?? window) as Window & typeof globalThis;
    const target = frame ? frame.contentDocument!.documentElement : hit;
    const start = win.performance.now() - 2000;
    let x = from[0]!;
    times.forEach((t, i) => {
      const last = i === times.length - 1;
      if (i && !last) x += step;
      const touch = { identifier: 1, target, clientX: x - r.left, clientY: from[1]! - r.top };
      const e = Object.assign(new win.Event(!i ? "touchstart" : last ? "touchend" : "touchmove", { bubbles: true, cancelable: true, composed: true }), {
        touches: last ? [] : [touch], targetTouches: last ? [] : [touch], changedTouches: [touch], shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
      });
      Object.defineProperty(e, "timeStamp", { value: start + t });
      target.dispatchEvent(e);
    });
    return !!frame;
  }, [from, times, step] as const);

  for (const over of ["the cells", "a surface"]) {
    test(`the end says how fast the finger moved, by its touches' times, over ${over}`, async ({ page }) => {
      if (over === "a surface") {
        await write(page, "\x1b[1;1H");
        await send(page, { a: "doc", s: "strip" }, "<style>html,body{pointer-events:none}</style>strip");
        await send(page, { a: "place", s: "strip", c: "30", r: "4" });
        await write(page, "\x1b[H");
        await take(page);
      }
      const at = await screenPoint(page, [9, 2]);
      const steady = Array.from({ length: 12 }, (_, i) => i * 16);
      expect(await flick(page, at, [...steady, 180], -8)).toBe(over === "a surface");
      let end = (await heard(page)).events.at(-1)!;
      expect(end[0]).toBe("swipeend");
      // From the last move 100 ms before the lift, at 80, to the one at 176.
      expect(end[2].velocity).toEqual([-0.48, 0]);
      // Held still for longer than that, it has no speed.
      await flick(page, at, [...steady, 300], -8);
      end = (await heard(page)).events.at(-1)!;
      expect([end[0], end[2].velocity]).toEqual(["swipeend", [0, 0]]);
    });
  }

  test("no swipe from a wheel: a touchpad gives the page no lift", async ({ page }) => {
    await wheel(page, [7, 2], [60, 60, 60], {}, { lines: false, dx: 9 });
    const got = await heard(page);
    expect(got.events).toEqual([]);
    expect(sgrWheels(got.raw)).toBeGreaterThan(0);
  });
});

test.describe("gesture", () => {
  test.beforeEach(async ({ page }) => start(page));

  test("two fingers in the zone: start at the centre where the second touched, current centre after, origin on the screen", async ({ page }) => {
    const [w, h] = await screenCell(page);
    const hand = new Hand(page);
    await hand.touch(1, [3, 7]);
    await hand.touch(2, [11, 7]);
    expect((await heard(page)).events).toEqual([]);
    await hand.move(2, [7, 7]);
    let got = await heard(page);
    expect(kinds(got.events)).toEqual(["gesturestart", "gesture"]);
    const [, t0, d0] = got.events[0]!;
    expect([t0, d0.c, d0.r, d0.fingers]).toEqual(["work", 7, 7, 2]);
    expect(got.events[0]![2].pointer).toBe("touch");
    const last = got.events.at(-1)![2];
    expect([last.c, last.r, last.fingers, last.scale]).toEqual([5, 7, 2, 0.5]);
    await hand.lift(2);
    got = await heard(page);
    const end = got.events.find(([e]) => e === "gestureend")!;
    expect(end[2].fingers).toBe(2);
    expect(end[2].cut).toBeUndefined();
    const [tx] = end[2].translation as number[];
    const [ox, oy] = end[2].origin as number[];
    expect(Math.abs(tx! + 2 * w)).toBeLessThan(1);
    expect(Math.abs(ox! - 7.5 * w)).toBeLessThan(1);
    expect(Math.abs(oy! - 7.5 * h)).toBeLessThan(1);
    await hand.lift(1);
    got = await heard(page);
    expect(got.events).toEqual([]);
    expect(mouseReports(got.raw)).toEqual([]);
    expect(sgrWheels(got.raw)).toBe(0);
  });

  test("a quick second finger is no gesture; a gesture cuts the swipe it grows from", async ({ page }) => {
    const hand = new Hand(page);
    await hand.touch(1, [7, 2]);
    await hand.move(1, [7, 5]);
    await hand.touch(2, [12, 5]);
    await hand.lift(2);
    await hand.move(1, [7, 6]);
    let got = await heard(page);
    expect(kinds(got.events)).toEqual(["swipestart", "swipe"]);
    await hand.touch(2, [12, 6]);
    await hand.move(2, [16, 6]);
    got = await heard(page);
    expect(kinds(got.events)).toEqual(["swipeend", "gesturestart", "gesture"]);
    expect(got.events[0]![2].cut).toBe(true);
    await hand.lift(2);
    await hand.lift(1);
    got = await heard(page);
    expect(got.events.map(([e]) => e)).toEqual(["gestureend"]);
  });

  test("fingers in two places make none; a zone that stops asking cuts the gesture and drains it", async ({ page }) => {
    const hand = new Hand(page);
    await hand.touch(1, [5, 5]);
    await hand.touch(2, [40, 15]);
    await hand.move(2, [36, 15]);
    await hand.lift(2);
    await hand.lift(1);
    let got = await heard(page);
    expect(got.events).toEqual([]);
    await hand.touch(1, [5, 5]);
    await hand.touch(2, [12, 5]);
    await hand.move(2, [16, 5]);
    expect(kinds((await heard(page)).events)).toEqual(["gesturestart", "gesture"]);
    expect(await zones(page, [{ ...ZONES[0], gesture: undefined }])).toBe("ok");
    await hand.move(2, [19, 5]);
    await hand.lift(2);
    await hand.lift(1);
    got = await heard(page);
    expect(got.events.map(([e, , d]) => [e, d.cut])).toEqual([["gestureend", true]]);
    expect(mouseReports(got.raw)).toEqual([]);
    expect(sgrWheels(got.raw)).toBe(0);
  });

  test("over a surface: an element with gesture keeps its own, elsewhere the zone beneath takes two fingers", async ({ page }) => {
    await send(page, { a: "doc", s: "pane" }, '<body style="margin:0"><div id=map data-on="gesture" style="height:4em">map</div><p id=plain style="height:6em">text</p>');
    await send(page, { a: "place", s: "pane", c: "20", r: "9" });
    await write(page, "\x1b[H");
    await take(page);
    const hand = new Hand(page);
    await hand.touch(1, [4, 1]);
    await hand.touch(2, [12, 1]);
    await hand.move(2, [16, 1]);
    await hand.lift(2);
    await hand.lift(1);
    // A run of moves within one frame of the lift has no `gesture`.
    const named = (events: [string, string | undefined, Record<string, unknown>][]) =>
      [...new Set(events.filter(([e]) => e.startsWith("gesture") && e !== "gesture").map(([e, t, d]) => `${e} ${t} ${d.s ?? null}`))];
    let got = await heard(page);
    expect(named(got.events)).toEqual(["gesturestart map pane", "gestureend map pane"]);
    await hand.touch(1, [4, 7]);
    await hand.touch(2, [12, 7]);
    await hand.move(2, [16, 7]);
    await hand.lift(2);
    await hand.lift(1);
    got = await heard(page);
    expect(named(got.events)).toEqual(["gesturestart work null", "gestureend work null"]);
  });

  test("a surface placed anew under a pinch: the zone measures the fingers on the screen", async ({ page }) => {
    const [w, h] = await screenCell(page);
    const hand = new Hand(page);
    await movingPane(page);
    await hand.touch(1, [3, 4]);
    await hand.touch(2, [19, 4]);
    await hand.move(2, [15, 4]);
    let got = await heard(page);
    expect(got.events.at(-1)!.slice(0, 2)).toEqual(["gesture", "work"]);
    expect(got.events.at(-1)![2].scale).toBe(0.75);
    await placeAgain(page, w);
    // The first finger never moved: it stays at column 3 of the screen.
    await hand.move(2, [11, 4]);
    await hand.lift(2);
    await hand.lift(1);
    got = await heard(page);
    expectHalf(got, w, h);
  });

  test("a surface placed anew under two fingers yet to pinch: a pixel on the screen is no pinch, and the pinch is measured from where they touched", async ({ page }) => {
    const [w, h] = await screenCell(page);
    const hand = new Hand(page);
    await movingPane(page);
    await hand.touch(1, [3, 4]);
    await hand.touch(2, [19, 4]);
    await placeAgain(page, w);
    // Two columns in the pane's document, one pixel on the screen.
    await hand.nudge(2, 1);
    expect((await heard(page)).events).toEqual([]);
    await hand.move(2, [11, 4]);
    await hand.lift(2);
    await hand.lift(1);
    const got = await heard(page);
    expect(got.events[0]!.slice(0, 2)).toEqual(["gesturestart", "work"]);
    expect([got.events[0]![2].c, got.events[0]![2].r]).toEqual([11, 4]);
    expectHalf(got, w, h);
  });
});

/** A passive pane at home, over the zone `work`. */
async function movingPane(page: Page) {
  await send(page, { a: "doc", s: "pane" }, '<style>body{margin:0}</style><div id=article data-on=click style="position:absolute;inset:0">article</div>');
  await send(page, { a: "place", s: "pane", c: "20", r: "9" });
  await take(page);
  await heard(page);
}

/** The pane, placed again two columns to the right. */
async function placeAgain(page: Page, w: number) {
  const left = () => page.evaluate(() => document.querySelector(".hotty-surface > iframe")!.getBoundingClientRect().left);
  const before = await left();
  await write(page, "\x1b[1;3H");
  await send(page, { a: "place", s: "pane", c: "20", r: "9" });
  await take(page);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(Math.abs((await left()) - before - 2 * w)).toBeLessThan(1);
}

/** The pinch from 16 columns to 8, its centre at column 7 and 4 columns
 * left of where it began, as the screen saw it. A `gesture` sent before the
 * last moves may not be the end's. */
function expectHalf(got: Awaited<ReturnType<typeof heard>>, w: number, h: number) {
  const end = got.events.find(([e]) => e === "gestureend")!;
  expect([end[1], end[2].c, end[2].r, end[2].scale, end[2].fingers, end[2].cut]).toEqual(["work", 7, 4, 0.5, 2, undefined]);
  const [tx, ty] = end[2].translation as number[];
  const [ox, oy] = end[2].origin as number[];
  expect(Math.abs(tx! + 4 * w)).toBeLessThan(1);
  expect(Math.abs(ty!)).toBeLessThan(1);
  expect(Math.abs(ox! - 11.5 * w)).toBeLessThan(1);
  expect(Math.abs(oy! - 4.5 * h)).toBeLessThan(1);
  expect(mouseReports(got.raw)).toEqual([]);
}

test("Chromium's own touch screen: a native swipe and pinch in the zones", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP touch screen");
  await start(page);
  const cdp = await page.context().newCDPSession(page);
  const pt = async (id: number, at: [number, number]) => {
    const [x, y] = await screenPoint(page, at);
    return { id, x, y };
  };
  const touch = (type: string, touchPoints: { id: number; x: number; y: number }[]) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints });
  await touch("touchStart", [await pt(1, [7, 2])]);
  for (const c of [6, 5, 3, 2]) await touch("touchMove", [await pt(1, [c, 2])]);
  await touch("touchEnd", []);
  let got = await heard(page);
  expect(got.events.map(([e]) => e).filter((e, i, a) => e !== "swipe" || a[i - 1] !== "swipe")).toEqual(["swipestart", "swipe", "swipeend"]);
  expect(mouseReports(got.raw)).toEqual([]);
  await touch("touchStart", [await pt(1, [3, 7])]);
  await touch("touchStart", [await pt(1, [3, 7]), await pt(2, [11, 7])]);
  for (const c of [10, 9, 8, 7]) await touch("touchMove", [await pt(1, [3, 7]), await pt(2, [c, 7])]);
  await touch("touchEnd", [await pt(1, [3, 7])]);
  await touch("touchEnd", []);
  got = await heard(page);
  expect(got.events.map(([e]) => e).filter((e) => e !== "gesture")).toEqual(["gesturestart", "gestureend"]);
  expect(got.events.find(([e]) => e === "gestureend")![2].scale).toBe(0.5);
  expect(sgrWheels(got.raw)).toBe(0);
});

test("Chromium's own touch screen: a pinch over a surface placed anew stays on the screen", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP touch screen");
  await start(page);
  const [w, h] = await screenCell(page);
  await movingPane(page);
  const cdp = await page.context().newCDPSession(page);
  const pt = async (id: number, at: [number, number]) => {
    const [x, y] = await screenPoint(page, at);
    return { id, x, y };
  };
  const touch = (type: string, touchPoints: { id: number; x: number; y: number }[]) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints });
  const first = await pt(1, [3, 4]);
  await touch("touchStart", [first]);
  await touch("touchStart", [first, await pt(2, [19, 4])]);
  for (const c of [18, 17, 16, 15]) await touch("touchMove", [first, await pt(2, [c, 4])]);
  let got = await heard(page);
  expect(got.events.at(-1)![2].scale).toBe(0.75);
  await placeAgain(page, w);
  for (const c of [14, 13, 12, 11]) await touch("touchMove", [first, await pt(2, [c, 4])]);
  await touch("touchEnd", [first]);
  await touch("touchEnd", []);
  got = await heard(page);
  expectHalf(got, w, h);
});
