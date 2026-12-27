// Touch in the cells (SPEC §9.6): where the program names an area, a
// finger's drag the way it drags is the mouse's primary button, which
// xterm.js reports as a mouse's, in the program's own mode and encoding.
// The shared vectors check which touches drag and what they report in SGR
// (conformance.spec.ts); these check what they cannot: other modes and
// encodings, the keys held, the selection, a surface the finger crosses,
// the scrollback, a second finger, a lost touch and a long press. In
// Chromium the finger is the browser's own, from CDP; in Firefox, which
// Playwright gives no touch moves, it is touch events made in the page,
// which the addon takes as it takes the browser's.
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { Writer } from "../../src/msgpack.ts";
import { collapseMoves, mouseReports, open, screenPoint, send, take, write, type Report } from "./helpers.ts";

test.use({ hasTouch: true });

type Keys = { alt?: boolean; ctrl?: boolean; shift?: boolean };
type Point = { x: number; y: number };

/** One finger on the screen's cells, and perhaps a second. */
class Finger {
  private cdp: CDPSession | null = null;
  private at: Point = { x: 0, y: 0 };
  constructor(
    private readonly page: Page,
    private readonly browser: string,
  ) {}

  /** Touches the centre of the screen's cell [c, r]. */
  async down(c: number, r: number, keys: Keys = {}) {
    this.at = await this.cell(c, r);
    await this.fire("touchstart", [this.at], [this.at], keys);
  }

  /** Moves to the centre of [c, r], along a straight line, in `n` moves. */
  async move(c: number, r: number, keys: Keys = {}, n = 4) {
    const from = this.at;
    const to = await this.cell(c, r);
    for (let i = 1; i <= n; i++) {
      this.at = { x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n };
      await this.fire("touchmove", [this.at], [this.at], keys);
    }
  }

  async up(keys: Keys = {}) {
    await this.fire("touchend", [], [this.at], keys);
  }

  /** The browser loses the touch. */
  async cancel() {
    await this.fire("touchcancel", [], [this.at], {});
  }

  /** A second finger lands at [c, r], the first still down. */
  async second(c: number, r: number) {
    const p = await this.cell(c, r);
    await this.fire("touchstart", [this.at, p], [p], {});
  }

  private async cell(c: number, r: number): Promise<Point> {
    const [x, y] = await screenPoint(this.page, [c, r]);
    return { x, y };
  }

  /** `points` are the fingers down after the event, `changed` those it is
   * about (the first finger is 1, the second 2). */
  private async fire(type: "touchstart" | "touchmove" | "touchend" | "touchcancel", points: Point[], changed: Point[], keys: Keys) {
    if (this.browser === "chromium") {
      this.cdp ??= await this.page.context().newCDPSession(this.page);
      const cdpType = ({ touchstart: "touchStart", touchmove: "touchMove", touchend: "touchEnd", touchcancel: "touchCancel" } as const)[type];
      const modifiers = (keys.alt ? 1 : 0) | (keys.ctrl ? 2 : 0) | (keys.shift ? 8 : 0);
      await this.cdp.send("Input.dispatchTouchEvent", { type: cdpType, touchPoints: points, modifiers });
      return;
    }
    const ids = changed.map((p) => points.indexOf(p) + 1 || 1);
    await this.page.evaluate(
      ({ type, points, changed, ids, keys }) => {
        // Each event of a touch goes to the element it began on, as a
        // browser's do.
        const w = window as unknown as { fingerOn?: Element };
        if (type === "touchstart" && points.length === 1) w.fingerOn = document.elementFromPoint(points[0]!.x, points[0]!.y)!;
        const target = w.fingerOn!;
        // WebKit on Linux constructs neither a Touch nor a TouchEvent: a
        // plain event with their properties does there.
        const init1 = (p: { x: number; y: number }, id: number) => ({ identifier: id, target, clientX: p.x, clientY: p.y });
        let own = true;
        try {
          new Touch(init1({ x: 0, y: 0 }, 0));
        } catch {
          own = false;
        }
        const touch = (p: { x: number; y: number }, id: number) => (own ? new Touch(init1(p, id)) : (init1(p, id) as unknown as Touch));
        const touches = points.map((p, i) => touch(p, i + 1));
        const init = { touches, targetTouches: touches, changedTouches: changed.map((p, i) => touch(p, ids[i]!)), bubbles: true, cancelable: true, composed: true };
        const all = { ...init, altKey: !!keys.alt, ctrlKey: !!keys.ctrl, shiftKey: !!keys.shift };
        if (own) return void target.dispatchEvent(new TouchEvent(type, all));
        const { bubbles, cancelable, composed, ...rest } = { ...all, metaKey: false };
        const e = new Event(type, { bubbles, cancelable, composed });
        for (const [k, value] of Object.entries(rest)) Object.defineProperty(e, k, { value });
        target.dispatchEvent(e);
      },
      { type, points, changed, ids, keys },
    );
  }
}

/** What the program read since the last call, two frames on. */
async function read(page: Page): Promise<string> {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return (await take(page)).raw;
}

/** The mouse's primary button in what the program read (SGR), as the
 * vectors compare it: of each run of moves, the last. */
async function reports(page: Page): Promise<Report[]> {
  return collapseMoves(mouseReports(await read(page)));
}

async function areas(page: Page, ...list: { c: number; r: number; w: number; h: number; drag: string }[]) {
  await send(page, { a: "touch", q: "2" }, new Writer().body({ areas: list }));
}

test("in the program's mode: with presses and releases only (1000), a drag is a press where it began and a release where it lifts, and a tap one of each", async ({ page, browserName }) => {
  await open(page);
  await write(page, "\x1b[?1000h\x1b[?1006h");
  await areas(page, { c: 2, r: 3, w: 10, h: 1, drag: "x" });
  await take(page);
  const f = new Finger(page, browserName);
  await f.down(3, 3);
  await f.move(8, 3);
  expect(await reports(page)).toEqual([["down", 3, 3]]);
  await f.up();
  expect(await reports(page)).toEqual([["up", 8, 3]]);
  await f.down(5, 3);
  await f.up();
  expect(await reports(page)).toEqual([
    ["down", 5, 3],
    ["up", 5, 3],
  ]);
});

test("in the program's encoding: with none asked for, the drag is the mouse's own bytes", async ({ page, browserName }) => {
  await open(page);
  // The default encoding is bytes, not text: xterm.js sends it as binary.
  await page.evaluate(() => {
    const w = window as unknown as { binary: string[]; hotty: { term: { onBinary(f: (d: string) => void): void } } };
    w.binary = [];
    w.hotty.term.onBinary((d) => w.binary.push(d));
  });
  await write(page, "\x1b[?1002h");
  await areas(page, { c: 2, r: 3, w: 10, h: 1, drag: "x" });
  const f = new Finger(page, browserName);
  await f.down(3, 3);
  await f.move(5, 3);
  await f.up();
  await read(page);
  const bytes = await page.evaluate(() => (window as unknown as { binary: string[] }).binary.join(""));
  const got: Report[] = [];
  for (const [, b, x, y] of bytes.matchAll(/\x1b\[M([\s\S])([\s\S])([\s\S])/g)) {
    const button = b!.charCodeAt(0) - 32;
    got.push([(button & 3) === 3 ? "up" : button & 32 ? "move" : "down", x!.charCodeAt(0) - 33, y!.charCodeAt(0) - 33]);
  }
  expect(collapseMoves(got)).toEqual([
    ["down", 3, 3],
    ["move", 5, 3],
    ["up", 5, 3],
  ]);
});

test("the keys held go with the reports, but Shift, and nothing is selected", async ({ page, browserName }) => {
  await open(page);
  await write(page, "line one, to select\r\n\x1b[?1002h\x1b[?1006h");
  await areas(page, { c: 0, r: 0, w: 20, h: 2, drag: "x" });
  await take(page);
  const f = new Finger(page, browserName);
  const keys = { ctrl: true, shift: true };
  await f.down(2, 0, keys);
  await f.move(9, 0, keys, 1);
  await f.up(keys);
  // Ctrl is 16 in a report, Shift 4, a held button's motion 32.
  expect(await read(page)).toBe("\x1b[<16;3;1M\x1b[<48;10;1M\x1b[<16;10;1m");
  expect(await page.evaluate(() => (window.hotty.term as unknown as { hasSelection(): boolean }).hasSelection())).toBe(false);
});

test("the finger is the program's until it lifts, over a surface too, which hears none of it", async ({ page, browserName }) => {
  await open(page);
  await write(page, "\x1b[?1002h\x1b[?1006h\r\n\r\n");
  await send(page, { a: "doc", s: "s", q: "2" }, "<style>body{margin:0}</style><p id=p>a surface</p>");
  await send(page, { a: "place", s: "s", c: "20", r: "3", p: "1", q: "2" });
  // A row apart: Chromium gives a touch that lands within about 10 px of
  // an element that responds to it (the surface) to that element.
  await areas(page, { c: 0, r: 0, w: 40, h: 1, drag: "y" });
  await take(page);
  const f = new Finger(page, browserName);
  await f.down(5, 0);
  await f.move(5, 3);
  await f.move(12, 3);
  await f.up();
  const { msgs, raw } = await take(page);
  expect(collapseMoves(mouseReports(raw))).toEqual([
    ["down", 5, 0],
    ["move", 12, 3],
    ["up", 12, 3],
  ]);
  // Every move, the one onto the surface's cells included.
  expect(mouseReports(raw)).toContainEqual(["move", 5, 3]);
  expect(msgs.filter((m) => m.get("a") === "ev").map((m) => m.get("e"))).toEqual([]);
});

test("while the terminal shows its scrollback, an area does nothing: the drag goes on as a scroll", async ({ page, browserName }) => {
  await open(page);
  await write(page, Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\r\n") + "\r\n\x1b[?1002h\x1b[?1006h");
  await areas(page, { c: 0, r: 0, w: 80, h: 30, drag: "xy" });
  type Scrolls = { scrollToLine(n: number): void; scrollToBottom(): void };
  await page.evaluate(() => (window.hotty.term as unknown as Scrolls).scrollToLine(0));
  await take(page);
  const f = new Finger(page, browserName);
  await f.down(3, 3);
  await f.move(3, 8);
  await f.up();
  const raw = await read(page);
  expect(mouseReports(raw)).toEqual([]);
  // The program reads the mouse, and so the wheel too.
  expect(raw).toMatch(/\x1b\[<6[45];4;\d+M/);
  await page.evaluate(() => (window.hotty.term as unknown as Scrolls).scrollToBottom());
  await f.down(3, 3);
  await f.move(3, 8);
  await f.up();
  expect(await reports(page)).toEqual([
    ["down", 3, 3],
    ["move", 3, 8],
    ["up", 3, 8],
  ]);
});

test("a second finger releases the button on the cell the finger was last on, and so does a touch the browser loses", async ({ page, browserName }) => {
  await open(page);
  await write(page, "\x1b[?1002h\x1b[?1006h");
  await areas(page, { c: 2, r: 3, w: 10, h: 1, drag: "x" });
  await take(page);
  const f = new Finger(page, browserName);
  await f.down(3, 3);
  await f.move(8, 3);
  await f.second(20, 10);
  expect(await reports(page)).toEqual([
    ["down", 3, 3],
    ["move", 8, 3],
    ["up", 8, 3],
  ]);
  // The rest of the gesture is the host's: none of it reaches the program.
  await f.up();
  expect(await reports(page)).toEqual([]);

  await f.down(3, 3);
  await f.move(6, 3);
  await f.cancel();
  expect(await reports(page)).toEqual([
    ["down", 3, 3],
    ["move", 6, 3],
    ["up", 6, 3],
  ]);
});

test("a long press in an area never drags, and is no tap", async ({ page, browserName }) => {
  await open(page);
  await write(page, "\x1b[?1002h\x1b[?1006h");
  await areas(page, { c: 2, r: 3, w: 10, h: 1, drag: "x" });
  await take(page);
  const f = new Finger(page, browserName);
  await f.down(3, 3);
  await page.waitForTimeout(700);
  await f.move(8, 3);
  await f.up();
  expect(await reports(page)).toEqual([]);
});

test("a tap where a surface takes no pointer is the cells', and the surface hears nothing of it (SPEC §9.3)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "a touch inside a surface's frame needs the browser's own finger, from CDP");
  await open(page);
  await write(page, "\x1b[?1000h\x1b[?1006h\x1b[H");
  await send(page, { a: "doc", s: "x", q: "2" },
    "<style>html{pointer-events:none}body{margin:0}#b{pointer-events:auto;width:calc(4*var(--hotty-cell-w));height:var(--hotty-cell-h)}</style><div id=b data-on=click>b</div>");
  await send(page, { a: "place", s: "x", c: "20", r: "4", q: "2" });
  await take(page);
  const events = async () => (await take(page)).msgs.map((m) => m.get("e")).filter(Boolean);
  const f = new Finger(page, browserName);
  await f.down(10, 2);
  await f.up();
  expect(await reports(page)).toEqual([["down", 10, 2], ["up", 10, 2]]);
  await page.waitForTimeout(300);
  expect(await events()).toEqual([]);
  // Where the surface takes the pointer, the tap is its own.
  await f.down(1, 0);
  await f.up();
  let heard: (string | undefined)[] = [];
  await expect.poll(async () => (heard = [...heard, ...await events()])).toContain("click");
  expect(await reports(page)).toEqual([]);
});

test.describe("page swipes in the cells", () => {
  test.beforeEach(async ({ page }) => {
    await open(page, "?pty=0&swipe-row=3");
    await write(page, "\x1b[?1002h\x1b[?1006h\x1b[H");
    await take(page);
  });

  const swipes = (page: Page) => page.evaluate(() => window.hotty.swipes.splice(0));

  test("one origin through a reversal, including travel inside the slop and a final move on lift", async ({ page }) => {
    const prevented = await page.evaluate(([x, y]) => {
      const el = document.querySelector(".xterm-screen")!;
      const fire = (type: string, dx: number, dy: number) => {
        const t = { identifier: 3, clientX: x + dx, clientY: y + dy, target: el };
        return !el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
          touches: type === "touchend" ? [] : [t], changedTouches: [t],
        }));
      };
      return [fire("touchstart", 0, 0), fire("touchmove", 7, 0), fire("touchmove", 8, 0),
        fire("touchmove", 128.5, 5), fire("touchmove", -1, 0), fire("touchend", 0, 0)];
    }, await screenPoint(page, [5, 3]));
    expect(prevented).toEqual([false, false, true, true, true, true]);
    expect(await swipes(page)).toEqual([
      { col: 5, row: 3, phase: "start", dx: 0, dy: 0 },
      { col: 5, row: 3, phase: "update", dx: 8, dy: 0 },
      { col: 5, row: 3, phase: "update", dx: 128.5, dy: 5 },
      { col: 5, row: 3, phase: "update", dx: -1, dy: 0 },
      { col: 5, row: 3, phase: "end", dx: 0, dy: 0 },
    ]);
    expect(await read(page)).toBe("");
  });

  test("cancellation, a second finger and focus loss cannot commit on a late lift", async ({ page }) => {
    const got = await page.evaluate(([x, y]) => {
      const el = document.querySelector(".xterm-screen")!;
      const t = { identifier: 1, clientX: x, clientY: y, target: el };
      const moved = { ...t, clientY: y + 100 };
      const other = { ...t, identifier: 2 };
      const fire = (type: string, touches: typeof t[], changedTouches = touches) =>
        el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches, changedTouches }));
      const results = [];
      for (const reason of ["cancel", "second", "blur"]) {
        fire("touchstart", [t]);
        fire("touchmove", [moved]);
        if (reason === "cancel") fire("touchcancel", [], [moved]);
        if (reason === "second") fire("touchstart", [moved, other], [other]);
        if (reason === "blur") window.dispatchEvent(new Event("blur"));
        fire("touchend", [], [moved]);
        results.push(window.hotty.swipes.splice(0));
      }
      return results;
    }, await screenPoint(page, [5, 3]));
    for (const events of got) {
      expect(events.map((e) => e.phase)).toEqual(["start", "update", "cancel"]);
      expect(events[2]).toEqual({ col: 5, row: 3, phase: "cancel", dx: 0, dy: 100 });
    }
    expect(await read(page)).toBe("");
  });

  test("a slow start still swipes, while the Pencil stays on the pen path", async ({ page }) => {
    await page.evaluate(([x, y]) => {
      const el = document.querySelector(".xterm-screen")!;
      for (const touchType of ["stylus", "direct"]) {
        for (const [type, dy, timeStamp] of [["touchstart", 0, 0], ["touchmove", 90, 800], ["touchend", 95, 900]] as const) {
          const t = { identifier: 1, touchType, clientX: x, clientY: y + dy, target: el };
          const e = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
            touches: type === "touchend" ? [] : [t], changedTouches: [t],
          });
          Object.defineProperty(e, "timeStamp", { value: timeStamp });
          el.dispatchEvent(e);
        }
      }
    }, await screenPoint(page, [5, 3]));
    expect(await swipes(page)).toEqual([
      { col: 5, row: 3, phase: "start", dx: 0, dy: 0 },
      { col: 5, row: 3, phase: "update", dx: 0, dy: 90 },
      { col: 5, row: 3, phase: "end", dx: 0, dy: 95 },
    ]);
    expect(await read(page)).toBe("");
  });

  test("a native finger through inert chrome reverses without mouse, wheel or fling", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "CDP touchscreen");
    await send(page, { a: "doc", s: "head", q: "2" }, "<style>html,body{pointer-events:none}</style>header");
    await send(page, { a: "place", s: "head", c: "35", r: "5", q: "2" });
    await take(page);
    const f = new Finger(page, browserName);
    await f.down(20, 3);
    await f.move(5, 3);
    await f.move(20, 3);
    await f.up();
    const events = await swipes(page);
    expect(events[0]).toEqual({ col: 20, row: 3, phase: "start", dx: 0, dy: 0 });
    expect(events.some((e) => e.phase === "update" && e.dx < -80)).toBe(true);
    expect(events.at(-1)).toEqual({ col: 20, row: 3, phase: "end", dx: 0, dy: 0 });
    expect(await read(page)).toBe("");

    // Removing the frame cuts a second swipe even without touchcancel.
    await f.down(20, 3);
    await f.move(5, 3);
    await send(page, { a: "del", s: "head" });
    await f.up();
    const cut = await swipes(page);
    expect(cut.at(-1)?.phase).toBe("cancel");
    expect(cut.filter((e) => e.phase === "end")).toEqual([]);
    expect(await read(page)).toBe("");
  });

  test("taps, divider drags and unclaimed scrolls keep their existing inputs", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "CDP touchscreen");
    const f = new Finger(page, browserName);
    await f.down(5, 3);
    await f.up();
    expect(await reports(page)).toEqual([["down", 5, 3], ["up", 5, 3]]);
    await areas(page, { c: 4, r: 3, w: 4, h: 1, drag: "x" });
    await f.down(5, 3);
    await f.move(10, 3);
    await f.up();
    expect(await reports(page)).toEqual([["down", 5, 3], ["move", 10, 3], ["up", 10, 3]]);
    expect(await swipes(page)).toEqual([]);
    await f.down(5, 8);
    await f.move(5, 2);
    await f.up();
    expect(await swipes(page)).toEqual([{ col: 5, row: 8, phase: "start", dx: 0, dy: 0 }]);
    expect(await read(page)).toMatch(/\x1b\[<6[45];/);
  });
});

// A link in the cells is an OSC 8 hyperlink. xterm.js opens one for a mouse
// that hovers it and clicks; a finger never hovers, so its tap was a click
// for the program and no more. A tap on one opens it now, and the program
// hears nothing of that tap.
test.describe("a tap on a link in the cells", () => {
  type Term = import("@xterm/xterm").Terminal;
  const URI = "https://example.com/a?b=1";
  const link = (uri: string, text: string) => `\x1b]8;;${uri}\x1b\\${text}\x1b]8;;\x1b\\`;
  type Asked = [what: string, uri: string, ...rest: unknown[]];
  /** A handler that notes what it is asked, and whether within a lift. */
  const handler = (page: Page, allowNonHttpProtocols = false) =>
    page.evaluate((allowNonHttpProtocols) => {
      const w = window as unknown as { asked: unknown[][]; lifting: boolean };
      w.asked = [];
      w.lifting = false;
      window.addEventListener("touchend", () => {
        w.lifting = true;
        setTimeout(() => (w.lifting = false));
      }, true);
      (window.hotty.term as unknown as Term).options.linkHandler = {
        allowNonHttpProtocols,
        activate: (e, uri, range) => w.asked.push(["activate", uri, e.type, e.button, range.start.x, range.start.y, w.lifting]),
        hover: (_e, uri) => w.asked.push(["hover", uri]),
        leave: (_e, uri) => w.asked.push(["leave", uri]),
      };
    }, allowNonHttpProtocols);
  const asked = (page: Page) => page.evaluate(() => (window as unknown as { asked: Asked[] }).asked.splice(0));
  /** What a mouse's hover came to. xterm.js leaves a link and hovers it
   * again whenever its rows are drawn anew, which is a matter of timing:
   * such a pair is left out. */
  const steady = (list: Asked[]) => {
    const pair = (a?: Asked, b?: Asked) => a?.[0] === "leave" && b?.[0] === "hover" && a[1] === b[1];
    return list.filter((a, i) => !pair(a, list[i + 1]) && !pair(list[i - 1], a));
  };
  /** The terminal with the link `uri` on the cells [3..11, 4], the program
   * reading the mouse as `modes` say. */
  async function linked(page: Page, modes: string, uri = URI) {
    await open(page);
    await write(page, `${modes}\x1b[5;4H${link(uri, "link-text")}`);
    await take(page);
  }
  const tap = async (f: Finger, c: number, r: number, keys: Keys = {}) => {
    await f.down(c, r, keys);
    await f.up(keys);
  };
  /** What the program heard: the bytes, and the events but the one that
   * says what kind of pointer it is. */
  const heard = async (page: Page) => {
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const { raw, msgs } = await take(page);
    return { raw, events: msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer").map((m) => m.get("e")) };
  };
  const CLICK = (c: number, r: number): Report[] => [["down", c, r], ["up", c, r]];

  for (const [name, modes] of [["presses and drags (1002)", "\x1b[?1002h\x1b[?1006h"], ["every motion (1003)", "\x1b[?1003h\x1b[?1006h"], ["no mouse", ""]] as const) {
    test(`opens it through the terminal's linkHandler, within the lift, and the program hears nothing: it reads ${name}`, async ({ page, browserName }) => {
      await linked(page, modes);
      await handler(page);
      const f = new Finger(page, browserName);
      await tap(f, 6, 4);
      expect(await asked(page)).toEqual([["activate", URI, "mouseup", 0, 4, 5, true]]);
      expect(await heard(page)).toEqual({ raw: "", events: [] });
    });
  }

  test("beside the link a tap is the click it was", async ({ page, browserName }) => {
    await linked(page, "\x1b[?1002h\x1b[?1006h");
    await handler(page);
    const f = new Finger(page, browserName);
    await tap(f, 14, 4);
    await tap(f, 6, 5);
    expect(await reports(page)).toEqual([...CLICK(14, 4), ...CLICK(6, 5)]);
    expect(await asked(page)).toEqual([]);
  });

  test("a link in pieces, one run a row with the same address and no id, opens from each", async ({ page, browserName }) => {
    await linked(page, "\x1b[?1002h\x1b[?1006h");
    await write(page, `\x1b[6;1H${link(URI, "its second row")}\x1b[7;1H\x1b[31m${link(URI, "red")}\x1b[32m${link(URI, "green")}\x1b[m`);
    await handler(page);
    const f = new Finger(page, browserName);
    await tap(f, 2, 5);
    await tap(f, 1, 6);
    await tap(f, 5, 6);
    expect((await asked(page)).map(([what, uri]) => [what, uri])).toEqual([["activate", URI], ["activate", URI], ["activate", URI]]);
    expect(await heard(page)).toEqual({ raw: "", events: [] });
  });

  test("a mouse that hovers a link while a finger taps elsewhere is told the leave of its hover, and nothing of the look", async ({ page, browserName }) => {
    await linked(page, "");
    await write(page, `\x1b[4;1H${link("https://example.com/other", "the row above")}`);
    await handler(page);
    const f = new Finger(page, browserName);
    // The tap on [6, 4] ends its look on the row above, whose link a mouse
    // then hovers; the next tap looks from that row again.
    await tap(f, 6, 4);
    const [x, y] = await screenPoint(page, [2, 3]);
    await page.mouse.move(x, y);
    await page.mouse.move(x + 1, y);
    await tap(f, 7, 4);
    expect(steady(await asked(page)).map(([what, uri]) => [what, uri])).toEqual([
      ["activate", URI],
      ["hover", "https://example.com/other"],
      ["leave", "https://example.com/other"],
      ["activate", URI],
    ]);
  });

  test("with no linkHandler it is xterm.js's own way: it asks, then opens with no opener", async ({ page, browserName }) => {
    await linked(page, "\x1b[?1002h\x1b[?1006h");
    await page.evaluate(() => {
      const w = window as unknown as { said: string[]; yes: boolean; tab: { opener: unknown; location: { href: string } } | null };
      w.said = [];
      w.yes = false;
      w.tab = null;
      window.confirm = (text?: string) => (w.said.push(text ?? ""), w.yes);
      window.open = () => (w.tab = { opener: window, location: { href: "" } }) as unknown as Window;
    });
    const state = () => page.evaluate(() => {
      const w = window as unknown as { said: string[]; tab: { opener: unknown; location: { href: string } } | null };
      return { said: w.said.length, names: w.said.every((s) => s.includes("https://example.com/a?b=1")), tab: w.tab && [w.tab.opener, w.tab.location.href] };
    });
    const f = new Finger(page, browserName);
    await tap(f, 6, 4);
    expect(await state()).toEqual({ said: 1, names: true, tab: null });
    await page.evaluate(() => ((window as unknown as { yes: boolean }).yes = true));
    await tap(f, 6, 4);
    expect(await state()).toEqual({ said: 2, names: true, tab: [null, URI] });
    expect(await heard(page)).toEqual({ raw: "", events: [] });
  });

  test("a scheme xterm.js opens only where the handler allows it: without that the tap is a click, with it the link is the handler's", async ({ page, browserName }) => {
    await linked(page, "\x1b[?1002h\x1b[?1006h", "mailto:someone@example.com");
    await handler(page);
    const f = new Finger(page, browserName);
    await tap(f, 6, 4);
    expect(await asked(page)).toEqual([]);
    expect(await reports(page)).toEqual(CLICK(6, 4));
    await handler(page, true);
    await tap(f, 6, 4);
    expect((await asked(page)).map(([what, uri]) => [what, uri])).toEqual([["activate", "mailto:someone@example.com"]]);
    expect(await heard(page)).toEqual({ raw: "", events: [] });
  });

  test("a link another provider guessed from the text is none: the tap is the click it was", async ({ page, browserName }) => {
    await linked(page, "\x1b[?1002h\x1b[?1006h");
    await handler(page);
    await page.evaluate(() => {
      const w = window as unknown as { asked: unknown[][] };
      (window.hotty.term as unknown as Term).registerLinkProvider({
        provideLinks: (y, done) =>
          done(y === 8 ? [{ range: { start: { x: 2, y: 8 }, end: { x: 9, y: 8 } }, text: "guessed", activate: () => w.asked.push(["guessed", ""]) }] : undefined),
      });
    });
    const f = new Finger(page, browserName);
    await tap(f, 4, 7);
    expect(await asked(page)).toEqual([]);
    expect(await reports(page)).toEqual(CLICK(4, 7));
  });

  test("in an area the program named, while it reads the mouse, a tap on the link is the program's press", async ({ page, browserName }) => {
    await linked(page, "\x1b[?1002h\x1b[?1006h");
    await handler(page);
    await areas(page, { c: 2, r: 4, w: 12, h: 1, drag: "x" });
    await take(page);
    const f = new Finger(page, browserName);
    await tap(f, 6, 4);
    expect(await asked(page)).toEqual([]);
    expect(await reports(page)).toEqual(CLICK(6, 4));
  });

  test("in a swipe zone a tap on the link opens it, and a swipe from the link is still the zone's", async ({ page, browserName }) => {
    await linked(page, "\x1b[?1049h\x1b[?1002h\x1b[?1006h");
    await handler(page);
    await send(page, { a: "q", n: "1", v: "0.13" });
    await take(page);
    await send(page, { a: "zones", n: "9" }, new Writer().body({ areas: [{ id: "work", c: 0, r: 0, w: 30, h: 12, swipe: true }] }));
    expect((await take(page)).msgs.find((m) => m.get("re") === "zones")?.get("a")).toBe("ok");
    const f = new Finger(page, browserName);
    await tap(f, 6, 4);
    expect((await asked(page)).map(([what, uri]) => [what, uri])).toEqual([["activate", URI]]);
    expect(await heard(page)).toEqual({ raw: "", events: [] });
    await f.down(6, 4);
    await f.move(6, 9);
    await f.up();
    const got = await heard(page);
    expect(got.raw).toBe("");
    expect(got.events[0]).toBe("swipestart");
    expect(got.events.at(-1)).toBe("swipeend");
    expect(await asked(page)).toEqual([]);
  });

  test("with Alt held the tap is not the link's", async ({ page, browserName }) => {
    await linked(page, "");
    await handler(page);
    const f = new Finger(page, browserName);
    await tap(f, 6, 4, { alt: true });
    expect(await asked(page)).toEqual([]);
  });

  test("no hover is told or stays, and a mouse's click on that link afterwards still opens it through the handler", async ({ page, browserName }) => {
    await linked(page, "");
    await handler(page);
    const f = new Finger(page, browserName);
    await tap(f, 6, 4);
    expect((await asked(page)).map(([what]) => what)).toEqual(["activate"]);
    expect(await page.locator(".xterm").evaluate((el) => el.classList.contains("xterm-cursor-pointer"))).toBe(false);
    // The mouse comes to the very cell the finger tapped, and to its
    // neighbour in the row: the terminal's handler hears its hover and its
    // click, each as a mouse's.
    const [x, y] = await screenPoint(page, [6, 4]);
    await page.mouse.move(x, y);
    await page.mouse.move(x + 1, y);
    await page.mouse.down();
    await page.mouse.up();
    const got = steady(await asked(page));
    expect(got.map(([what]) => what)).toEqual(["hover", "activate"]);
    expect(got[1]!.slice(0, 4)).toEqual(["activate", URI, "mouseup", 0]);
  });

  test("a link in the scrollback opens where it is shown", async ({ page, browserName }) => {
    await open(page);
    await write(page, `${link(URI, "link-text")}\r\n${"line\r\n".repeat(80)}`);
    await handler(page);
    await page.evaluate(() => (window.hotty.term as unknown as Term).scrollToTop());
    await take(page);
    const f = new Finger(page, browserName);
    await tap(f, 3, 0);
    expect((await asked(page)).map(([what, uri]) => [what, uri])).toEqual([["activate", URI]]);
  });

  test("a tap that stops a fling does that and nothing else: no link, and no click", async ({ page, browserName }) => {
    await open(page);
    await write(page, Array.from({ length: 300 }, (_, i) => link(URI, `line ${i} of the text`)).join("\r\n"));
    await handler(page);
    await page.evaluate(() => {
      const w = window as unknown as { presses: number };
      w.presses = 0;
      document.querySelector(".xterm-screen")!.addEventListener("mousedown", () => w.presses++, true);
    });
    const top = () => page.evaluate(() => (window.hotty.term as unknown as Term).buffer.active.viewportY);
    const from = await top();
    const f = new Finger(page, browserName);
    // A quick drag down the screen, let go at speed: the scrollback flings.
    await f.down(3, 2);
    await f.move(3, 12, {}, 5);
    await f.up();
    await tap(f, 3, 6);
    const stopped = await top();
    expect(stopped).toBeLessThan(from);
    expect(await asked(page)).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { presses: number }).presses)).toBe(0);
    // It stopped: nothing scrolls on, and the next tap is a tap.
    await page.waitForTimeout(200);
    expect(await top()).toBe(stopped);
    await tap(f, 3, 6);
    expect((await asked(page)).map(([what, uri]) => [what, uri])).toEqual([["activate", URI]]);
  });

  // A finger that rests on a link, while the program reads the mouse, is
  // the mouse's secondary button on that cell: the program opens its menu
  // for the link. SPEC §9.6 leaves a long press on the cells to the host.
  // On every other cell a finger that rests is what it was.
  test.describe("and a long press on it", () => {
    const READS = "\x1b[?1002h\x1b[?1006h";
    /** Longer than a long press takes. */
    const rest = (page: Page) => page.waitForTimeout(650);
    /** The secondary button pressed and released on the cell [6, 4]. */
    const SECONDARY = "\x1b[<2;7;5M\x1b[<2;7;5m";

    for (const [name, modes] of [["presses and drags (1002)", READS], ["every motion (1003)", "\x1b[?1003h\x1b[?1006h"]] as const) {
      test(`is the secondary button, pressed and released on that cell; a move after it and the lift send nothing, and nothing is opened: it reads ${name}`, async ({ page, browserName }) => {
        await linked(page, modes);
        await handler(page);
        const f = new Finger(page, browserName);
        await f.down(6, 4);
        await rest(page);
        expect(await read(page)).toBe(SECONDARY);
        await f.move(9, 6);
        await f.up();
        expect(await heard(page)).toEqual({ raw: "", events: [] });
        expect(await asked(page)).toEqual([]);
      });
    }

    test("in an area the program named it is the secondary button too", async ({ page, browserName }) => {
      await linked(page, READS);
      await areas(page, { c: 2, r: 4, w: 12, h: 1, drag: "x" });
      await take(page);
      const f = new Finger(page, browserName);
      await f.down(6, 4);
      await rest(page);
      expect(await read(page)).toBe(SECONDARY);
      await f.up();
      expect(await read(page)).toBe("");
    });

    test("the program is told that the pointer is a finger before the press", async ({ page, browserName }) => {
      await linked(page, READS);
      await send(page, { a: "q", v: "0.11,0.12,0.13" });
      await take(page);
      const f = new Finger(page, browserName);
      await f.down(6, 4);
      await rest(page);
      await f.up();
      const sent = await page.evaluate(() => window.hotty.sent.slice());
      const [told, pressed] = [sent.findIndex((s) => s.includes("e=pointer")), sent.findIndex((s) => s.includes("\x1b[<2;7;5M"))];
      expect(told).toBeGreaterThanOrEqual(0);
      expect(pressed).toBeGreaterThan(told);
      const kinds = (await take(page)).msgs.filter((m) => m.get("e") === "pointer").map((m) => (m.body as { pointer: string }).pointer);
      expect(kinds).toEqual(["touch"]);
    });

    test("lifted before the time it is the tap that opens the link, and no button is pressed", async ({ page, browserName }) => {
      await linked(page, READS);
      await handler(page);
      const f = new Finger(page, browserName);
      await f.down(6, 4);
      await page.waitForTimeout(250);
      await f.up();
      await rest(page);
      expect((await asked(page)).map(([what]) => what)).toEqual(["activate"]);
      expect(await read(page)).toBe("");
    });

    const before: [string, (f: Finger, page: Page) => Promise<unknown>][] = [
      ["a move past the slop", (f) => f.move(10, 4)],
      ["a second finger", (f) => f.second(12, 8)],
      ["a touch the browser loses", (f) => f.cancel()],
    ];
    for (const [what, act] of before) {
      test(`${what} before the time ends it: no secondary button`, async ({ page, browserName }) => {
        await linked(page, READS);
        const f = new Finger(page, browserName);
        await f.down(6, 4);
        await page.waitForTimeout(150);
        await act(f, page);
        await rest(page);
        expect(await read(page)).not.toContain("\x1b[<2;");
      });
    }

    test("on a cell with no link a finger that rests is what it was", async ({ page, browserName }) => {
      await linked(page, READS);
      const f = new Finger(page, browserName);
      await f.down(14, 4);
      await rest(page);
      expect(await read(page)).toBe("");
      await f.up();
      expect(await read(page)).not.toContain("\x1b[<2;");
    });

    test("not while the program reads no mouse, not with Alt held, and not in the scrollback", async ({ page, browserName }) => {
      await linked(page, "");
      const f = new Finger(page, browserName);
      const held = async (keys: Keys = {}, c = 6, r = 4) => {
        await f.down(c, r, keys);
        await rest(page);
        const got = await read(page);
        await f.up(keys);
        await read(page);
        return got;
      };
      expect(await held()).toBe("");
      await write(page, READS);
      expect(await held({ alt: true })).not.toContain("\x1b[<2;");
      // Lines enough to scroll, each a link, and the top of them shown.
      await write(page, `\r\n${Array.from({ length: 80 }, (_, i) => link(URI, `line ${i} of the text`)).join("\r\n")}`);
      await page.evaluate(() => (window.hotty.term as unknown as Term).scrollToTop());
      await take(page);
      expect(await held({}, 3, 6)).not.toContain("\x1b[<2;");
      // Shown again, the same finger is the secondary button.
      await page.evaluate(() => (window.hotty.term as unknown as Term).scrollToBottom());
      expect(await held({}, 3, 6)).toMatch(/^\x1b\[<2;4;7M\x1b\[<2;4;7m$/);
    });

    /** The browser asks for its menu at a cell: whether it was stopped.
     * With no kind, it is a browser that does not say whose it is. */
    const menu = async (page: Page, c: number, r: number, pointerType = "touch") => {
      const [clientX, clientY] = await screenPoint(page, [c, r]);
      return page.evaluate(({ clientX, clientY, pointerType }) => {
        const init = { clientX, clientY, bubbles: true, cancelable: true };
        const e = pointerType ? new PointerEvent("contextmenu", { ...init, pointerType }) : new MouseEvent("contextmenu", init);
        document.elementFromPoint(clientX, clientY)!.dispatchEvent(e);
        return e.defaultPrevented;
      }, { clientX, clientY, pointerType });
    };

    test("the browser's own menu for that long press is not shown as well, and where the press is not ours it is left alone", async ({ page }) => {
      await linked(page, READS);
      expect(await menu(page, 6, 4)).toBe(true);
      expect(await menu(page, 14, 4)).toBe(false);
      expect(await menu(page, 6, 4, "mouse")).toBe(false);
      expect(await menu(page, 6, 4, "")).toBe(false);
      await write(page, "\x1b[?1002l");
      expect(await menu(page, 6, 4)).toBe(false);
      expect(await read(page)).toBe("");
    });

    test("a browser that asks for its menu before the time is stopped, and the press still comes, once", async ({ page, browserName }) => {
      await linked(page, READS);
      const f = new Finger(page, browserName);
      await f.down(6, 4);
      await page.waitForTimeout(150);
      expect(await menu(page, 6, 4)).toBe(true);
      expect(await menu(page, 6, 4, "")).toBe(true);
      expect(await read(page)).toBe("");
      await rest(page);
      expect(await read(page)).toBe(SECONDARY);
      await f.up();
      expect(await read(page)).toBe("");
    });

    test("a mouse that presses after the long press ends what it left: its menu, from a browser that names no kind, is left alone", async ({ page, browserName }) => {
      await linked(page, READS);
      const f = new Finger(page, browserName);
      await f.down(6, 4);
      await rest(page);
      await f.up();
      expect(await menu(page, 14, 8, "")).toBe(true);
      const [clientX, clientY] = await screenPoint(page, [14, 8]);
      await page.evaluate(({ clientX, clientY }) => {
        const init = { clientX, clientY, pointerType: "mouse", button: 2, buttons: 2, bubbles: true, cancelable: true };
        document.elementFromPoint(clientX, clientY)!.dispatchEvent(new PointerEvent("pointerdown", init));
      }, { clientX, clientY });
      expect(await menu(page, 14, 8, "")).toBe(false);
      expect(await menu(page, 6, 4, "")).toBe(false);
    });

    test("a browser that asks after the press is stopped though the program has drawn over the link by then, at the lift too, and no longer once another touch has begun", async ({ page, browserName }) => {
      await linked(page, READS);
      const f = new Finger(page, browserName);
      await f.down(6, 4);
      await rest(page);
      expect(await read(page)).toBe(SECONDARY);
      // The program opens its menu where the link was.
      await write(page, "\x1b[5;1H\x1b[2K a menu of its own");
      expect(await menu(page, 6, 4)).toBe(true);
      expect(await menu(page, 6, 4, "")).toBe(true);
      expect(await menu(page, 6, 4, "mouse")).toBe(false);
      await f.up();
      expect(await menu(page, 6, 4)).toBe(true);
      expect(await menu(page, 6, 4, "")).toBe(true);
      await tap(f, 14, 8);
      expect(await menu(page, 6, 4)).toBe(false);
      expect(await menu(page, 6, 4, "")).toBe(false);
    });
  });
});
