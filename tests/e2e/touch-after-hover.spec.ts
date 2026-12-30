// A finger after a mouse or a pen (SPEC §9.3). A window lets a mouse or a
// pen through where its surface takes no pointer, by a move with no button
// held, and stays so while that pointer rests. A finger has no move before
// its touch: where it goes is decided where it goes down, so one on the
// window's content is the content's, whatever a mouse or a pen did before.
import { expect, test, type Page } from "@playwright/test";
import { Writer, type Body } from "../../src/msgpack.ts";
import { mouseReports, open, screenPoint, send, surface, take, write, type Report } from "./helpers.ts";

test.use({ hasTouch: true });
test.skip(({ browserName }) => browserName === "firefox", "Playwright gives Firefox no touch");

/** Surface `s`, 30×12 cells at the screen's top left: it takes the pointer
 * on its content, twelve columns wide, and lets it through beside it. */
const S =
  "<style>html{pointer-events:none}body{margin:0}body>*{pointer-events:auto;display:block;box-sizing:border-box;" +
  "width:calc(12*var(--hotty-cell-w));height:var(--hotty-cell-h);border:0;padding:0}" +
  "#b{height:calc(2*var(--hotty-cell-h))}#box{height:calc(3*var(--hotty-cell-h));overflow:auto}#tall{height:calc(12*var(--hotty-cell-h))}" +
  "#g{height:calc(2*var(--hotty-cell-h));touch-action:none}</style>" +
  "<div id=b data-on=\"click contextmenu\">b</div>" + // rows 0–1
  "<input id=in data-on=change>" + // row 2
  "<input id=in2>" + // row 3
  "<div id=d data-on=\"drag drop click\" data-steps=12 style=\"touch-action:none\">d</div>" + // row 4
  "<div id=box><div id=tall>tall</div></div>" + // rows 5–7
  "<div id=g data-on=gesture>g</div>" + // rows 8–9
  // A button: WebKit, as Playwright drives it, makes a click of a tap only
  // on what it takes for clickable. It takes the focus as it is tapped.
  "<button id=k type=button data-on=click>k</button>"; // row 10

/** Where the window lets the pointer through: a cell beside the content. */
const BESIDE: [number, number] = [20, 4];

async function placed(page: Page, before = "\x1b[?1000h\x1b[?1006h\x1b[H") {
  await open(page);
  await write(page, before);
  await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, S);
  await send(page, { a: "place", s: "s", c: "30", r: "12", q: "2" });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await take(page);
}

type Who = "mouse" | "pen";
type What = "hovers" | "taps after a hover" | "taps with no move before";

/** A mouse or a pen at a cell of the screen. Chromium's come from CDP, which
 * has a pen and a press with no move before it; elsewhere it is
 * Playwright's mouse. */
async function pointer(page: Page, browserName: string, who: Who) {
  const point = (at: [number, number]) => screenPoint(page, at);
  if (browserName !== "chromium") {
    return {
      hover: async (at: [number, number]) => {
        const [x, y] = await point(at);
        await page.mouse.move(x - 12, y);
        await page.mouse.move(x, y, { steps: 4 });
      },
      press: async (_to?: [number, number]) => {
        await page.mouse.down();
        await page.mouse.up();
      },
    };
  }
  const cdp = await page.context().newCDPSession(page);
  const fire = (type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number, more: object = {}) =>
    cdp.send("Input.dispatchMouseEvent", { type, x, y, pointerType: who, ...more });
  let at = [0, 0];
  return {
    hover: async (to: [number, number]) => {
      at = await point(to);
      for (let i = 4; i >= 0; i--) await fire("mouseMoved", at[0]! - 3 * i, at[1]!);
    },
    /** Where it last hovered, or at `to` with no move before. */
    press: async (to?: [number, number]) => {
      if (to) at = await point(to);
      await fire("mousePressed", at[0]!, at[1]!, { button: "left", buttons: 1, clickCount: 1 });
      await fire("mouseReleased", at[0]!, at[1]!, { button: "left", clickCount: 1 });
    },
  };
}

async function act(page: Page, browserName: string, who: Who, what: What) {
  const p = await pointer(page, browserName, who);
  if (what !== "taps with no move before") await p.hover(BESIDE);
  if (what === "taps after a hover") await p.press();
  if (what === "taps with no move before") await p.press(BESIDE);
  // A release routes the pointer again a task later.
  await page.waitForTimeout(100);
}

/** A finger's tap on a cell of the screen. */
async function tap(page: Page, c: number, r: number) {
  const [x, y] = await screenPoint(page, [c, r]);
  await page.touchscreen.tap(x, y);
}

/** Fingers by CDP (Chromium), each at a cell of the screen. */
async function hand(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const down = new Map<number, { x: number; y: number }>();
  const fire = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel") =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchCancel" ? [] : [...down].map(([id, p]) => ({ id, ...p })) });
  const point = async (c: number, r: number) => {
    const [x, y] = await screenPoint(page, [c, r]);
    return { x, y };
  };
  return {
    down: async (id: number, c: number, r: number) => {
      down.set(id, await point(c, r));
      await fire("touchStart");
    },
    /** Each finger named to the centre of its cell, together, in steps of
     * 3 pixels at most. */
    move: async (to: Record<number, [number, number]>) => {
      const ends = new Map<number, { from: { x: number; y: number }; to: { x: number; y: number } }>();
      for (const [id, [c, r]] of Object.entries(to)) ends.set(Number(id), { from: down.get(Number(id))!, to: await point(c, r) });
      const n = Math.max(1, ...Array.from(ends.values(), (e) => Math.ceil(Math.hypot(e.to.x - e.from.x, e.to.y - e.from.y) / 3)));
      for (let i = 1; i <= n; i++) {
        for (const [id, e] of ends) down.set(id, { x: e.from.x + ((e.to.x - e.from.x) * i) / n, y: e.from.y + ((e.to.y - e.from.y) * i) / n });
        await fire("touchMove");
      }
    },
    up: async (id: number) => {
      down.delete(id);
      await fire("touchEnd");
    },
    cancel: async () => {
      down.clear();
      await fire("touchCancel");
    },
  };
}

/** What the program heard and read since the last look: each event as
 * "event surface target", but the terminal's `pointer`, and the mouse's
 * reports. */
async function look(page: Page): Promise<{ events: string[]; mouse: Report[] }> {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const { msgs, raw } = await take(page);
  const events = msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer").map((m) => `${m.get("e")} ${m.get("s") ?? ""} ${m.get("t") ?? ""}`.trim());
  return { events, mouse: mouseReports(raw) };
}

/** Everything heard until `want` is. */
async function until(page: Page, want: string): Promise<string[]> {
  let all: string[] = [];
  await expect.poll(async () => (all = [...all, ...(await look(page)).events])).toContain(want);
  return all;
}

const NOTHING = { events: [], mouse: [] };
/** The clicks among what was heard: a button tapped takes the focus too. */
const clicks = (events: string[]) => events.filter((e) => e.startsWith("click "));

for (const who of ["mouse", "pen"] as const) {
  for (const what of ["hovers", "taps after a hover", "taps with no move before"] as const) {
    test(`a ${who} ${what} where the window lets it through: a finger's first tap on the window's content is the content's, once`, async ({ page, browserName }) => {
      test.skip(browserName !== "chromium" && (who === "pen" || what === "taps with no move before"), "a pen, and a press with no move before it, come from CDP");
      await placed(page);
      await act(page, browserName, who, what);
      // What the mouse or the pen did went to the cells.
      expect(await look(page)).toEqual({ events: [], mouse: what === "hovers" ? [] : [["down", ...BESIDE], ["up", ...BESIDE]] });
      for (const n of [1, 2]) {
        await tap(page, 2, 10);
        expect(clicks(await until(page, "click s k")), `tap ${n}`).toEqual(["click s k"]);
        await page.waitForTimeout(300);
        const after = await look(page);
        expect({ clicks: clicks(after.events), mouse: after.mouse }, `after tap ${n}`).toEqual({ clicks: [], mouse: [] });
      }
    });
  }
}

test("after it, the mouse's next move is let through again where the window takes no pointer, and taken where it does", async ({ page, browserName }) => {
  await placed(page);
  const p = await pointer(page, browserName, "mouse");
  await p.hover(BESIDE);
  await tap(page, 2, 10);
  await until(page, "click s k");
  await page.waitForTimeout(300);
  await look(page);
  await p.hover([21, 5]);
  await p.press();
  await page.waitForTimeout(300);
  const beside = await look(page);
  expect({ clicks: clicks(beside.events), mouse: beside.mouse }).toEqual({ clicks: [], mouse: [["down", 21, 5], ["up", 21, 5]] });
  await p.hover([2, 1]);
  await p.press();
  expect(clicks(await until(page, "click s b"))).toEqual(["click s b"]);
  expect((await look(page)).mouse).toEqual([]);
});

test.describe("the finger's touch is the window's, whole", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "a finger that stays down comes from CDP");

  test("a tap on a field gives it the keyboard", async ({ page, browserName }) => {
    await placed(page);
    await act(page, browserName, "mouse", "hovers");
    await tap(page, 2, 2);
    expect(await until(page, "focus s in")).toEqual(["focus s in"]);
    await page.keyboard.type("ab");
    await expect(surface(page, "s").locator("#in")).toHaveValue("ab");
    expect((await look(page)).mouse).toEqual([]);
  });

  test("a tap on a field while another has the keyboard: the document's events and the program's come in a native tap's order", async ({ page, browserName }) => {
    await placed(page);
    // What the document hears of a press, in order: "type id".
    await page.evaluate(() => {
      const doc = (document.querySelector('.hotty-surface[data-surface="s"] iframe') as HTMLIFrameElement).contentDocument!;
      const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
      for (const type of ["input", "mousedown", "focusout", "change", "focusin", "mouseup", "click"]) {
        doc.addEventListener(type, (e) => seen.push(`${type} ${(e.target as Element).id ?? ""}`), true);
      }
    });
    const seen = () => page.evaluate(() => (window as unknown as { seen: string[] }).seen.splice(0));
    // Each round types another letter: the field's text is selected as it
    // is tapped again, and one typed over itself is no change.
    const round = async (letter: string, after: () => Promise<void>) => {
      await tap(page, 2, 2);
      await until(page, "focus s in");
      await page.waitForTimeout(100);
      await seen();
      await page.keyboard.type(letter);
      await expect.poll(() => page.evaluate(() => (window as unknown as { seen: string[] }).seen.slice())).toEqual(["input in"]);
      await look(page);
      await after();
      await tap(page, 2, 3);
      const events = await until(page, "focus s in2");
      await page.waitForTimeout(300);
      return { doc: await seen(), events: [...events, ...(await look(page)).events] };
    };
    const native = await round("x", async () => {});
    expect(native.doc).toEqual(["input in", "mousedown in2", "change in", "focusout in", "focusin in2", "mouseup in2", "click in2"]);
    const replayed = await round("y", () => act(page, browserName, "mouse", "hovers"));
    expect(replayed).toEqual(native);
  });

  test("a long press is the window's contextmenu, and its lift is no click", async ({ page, browserName }) => {
    await placed(page);
    await act(page, browserName, "pen", "hovers");
    const h = await hand(page);
    await h.down(0, 2, 1);
    await page.waitForTimeout(700);
    expect((await look(page)).events).toEqual(["contextmenu s b"]);
    await h.up(0);
    await page.waitForTimeout(300);
    expect(await look(page)).toEqual(NOTHING);
  });

  test("a pan scrolls the box under the finger", async ({ page, browserName }) => {
    await placed(page);
    await act(page, browserName, "mouse", "taps after a hover");
    await look(page);
    const h = await hand(page);
    const box = surface(page, "s").locator("#box");
    await h.down(0, 2, 7);
    await h.move({ 0: [2, 5] });
    await h.up(0);
    await expect.poll(() => box.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.waitForTimeout(300);
    expect(await look(page)).toEqual(NOTHING);
  });

  test("a touch drags an element", async ({ page, browserName }) => {
    await placed(page);
    await act(page, browserName, "mouse", "hovers");
    const h = await hand(page);
    await h.down(0, 2, 4);
    await h.move({ 0: [8, 4] });
    await h.up(0);
    // Lifted on the element it began on, the drag is a click too (§9.1).
    const all = await until(page, "click s d");
    expect(all[0]).toBe("dragstart s d");
    expect(all.filter((e) => !e.startsWith("drag "))).toEqual(["dragstart s d", "dragend s d", "click s d"]);
    await page.waitForTimeout(300);
    expect(await look(page)).toEqual(NOTHING);
  });

  test("two fingers that part on an element with gesture: the second is the window's too, and its gesture is heard", async ({ page, browserName }) => {
    await placed(page);
    await act(page, browserName, "mouse", "hovers");
    const h = await hand(page);
    await h.down(0, 4, 8);
    await h.down(1, 7, 8);
    await h.move({ 0: [1, 8], 1: [10, 8] });
    await page.waitForTimeout(50);
    const heard = (await look(page)).events;
    expect(heard[0]).toBe("gesturestart s g");
    expect(new Set(heard)).toEqual(new Set(["gesturestart s g", "gesture s g"]));
    await h.up(1);
    await h.up(0);
    await page.waitForTimeout(300);
    expect(await look(page)).toEqual({ events: ["gestureend s g"], mouse: [] });
  });

  test("the cells' zones under the window begin nothing of the finger's pan or its pinch", async ({ page, browserName }) => {
    await open(page);
    await send(page, { a: "q", n: "1", v: "0.13" });
    await write(page, "\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[H");
    await send(page, { a: "zones", n: "9" }, new Writer().body({ areas: [{ id: "z", c: 0, r: 0, w: 30, h: 12, gesture: true, swipe: true }] } as Body));
    await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, S);
    await send(page, { a: "place", s: "s", c: "30", r: "12", q: "2" });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect((await take(page)).msgs.find((m) => m.get("re") === "zones")?.get("a")).toBe("ok");
    await act(page, browserName, "mouse", "hovers");
    await look(page);
    const h = await hand(page);
    // The zone is live: a finger beside the content swipes it.
    await h.down(0, 20, 6);
    await h.move({ 0: [26, 6] });
    await h.up(0);
    expect((await until(page, "swipeend  z")).every((e) => e.endsWith("  z"))).toBe(true);
    await act(page, browserName, "mouse", "hovers");
    await look(page);
    await h.down(0, 2, 7);
    await h.move({ 0: [2, 5] });
    await h.up(0);
    await h.down(0, 4, 8);
    await h.down(1, 7, 8);
    await h.move({ 0: [1, 8], 1: [10, 8] });
    await h.up(1);
    await h.up(0);
    const heard = await until(page, "gestureend s g");
    await page.waitForTimeout(300);
    expect([...heard, ...(await look(page)).events].filter((e) => !e.includes(" s "))).toEqual([]);
  });

  test("a touch the browser cancels gives the window back: the next tap is the content's by itself", async ({ page, browserName }) => {
    await placed(page);
    await act(page, browserName, "mouse", "hovers");
    const h = await hand(page);
    await h.down(0, 2, 4);
    await h.move({ 0: [8, 4] });
    await h.cancel();
    // Cut: a drag's end with no target.
    const all = await until(page, "dragend s");
    expect(all[0]).toBe("dragstart s d");
    expect(all.filter((e) => !e.startsWith("drag "))).toEqual(["dragstart s d", "dragend s"]);
    expect(await page.locator('.hotty-surface[data-surface="s"]').evaluate((el) => (el as HTMLElement).style.pointerEvents)).not.toBe("none");
    await look(page);
    await tap(page, 2, 0);
    expect(await until(page, "click s b")).toEqual(["click s b"]);
    await page.waitForTimeout(300);
    expect(await look(page)).toEqual(NOTHING);
  });

  test("the window goes while the finger is down: the touch is over, the cells hear nothing of its lift, and the next touch is theirs", async ({ page, browserName }) => {
    await placed(page);
    await act(page, browserName, "mouse", "hovers");
    const h = await hand(page);
    await h.down(0, 2, 4);
    await h.move({ 0: [6, 4] });
    await until(page, "dragstart s d");
    await send(page, { a: "del", s: "s" });
    await look(page);
    await h.move({ 0: [8, 5] });
    await h.up(0);
    await page.waitForTimeout(300);
    expect(await look(page)).toEqual(NOTHING);
    await tap(page, 2, 0);
    await page.waitForTimeout(300);
    expect(await look(page)).toEqual({ events: [], mouse: [["down", 2, 0], ["up", 2, 0]] });
  });
});

test.describe("with another window under it", () => {
  /** Surface `lo`, 20×10 cells: it takes the pointer everywhere. */
  const LO = "<style>body{margin:0}#b{display:block;border:0;padding:0;width:calc(12*var(--hotty-cell-w));height:calc(4*var(--hotty-cell-h))}</style><button id=b type=button data-on=click>b</button>";
  /** Surface `hi`, over the same cells and ten columns more: it takes the
   * pointer on its #u alone, over `lo`'s #b. Buttons, which WebKit makes a
   * tap's click on. */
  const HI =
    "<style>html{pointer-events:none}body{margin:0}#u{pointer-events:auto;position:absolute;top:0;left:calc(4*var(--hotty-cell-w));" +
    "width:calc(4*var(--hotty-cell-w));height:calc(2*var(--hotty-cell-h));border:0;padding:0}</style><button id=u type=button data-on=click>u</button>";

  test("a finger's first tap on the upper window's content is its own, not the lower window's, and beside it the lower one's", async ({ page, browserName }) => {
    await open(page);
    await write(page, "\x1b[?1000h\x1b[?1006h\x1b[H");
    await send(page, { a: "doc", s: "lo", q: "2" }, LO);
    await send(page, { a: "place", s: "lo", c: "20", r: "10", q: "2" });
    await write(page, "\x1b[H");
    await send(page, { a: "doc", s: "hi", q: "2" }, HI);
    await send(page, { a: "place", s: "hi", c: "30", r: "10", q: "2" });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await take(page);
    // Right of `lo`, where `hi` lets the pointer through to the cells.
    const p = await pointer(page, browserName, "mouse");
    await p.hover([24, 4]);
    await page.waitForTimeout(100);
    const heard = async (want: string) => {
      const first = clicks(await until(page, want));
      await page.waitForTimeout(300);
      const after = await look(page);
      return { clicks: [...first, ...clicks(after.events)], mouse: after.mouse };
    };
    await tap(page, 5, 0);
    expect(await heard("click hi u")).toEqual({ clicks: ["click hi u"], mouse: [] });
    await p.hover([24, 4]);
    await page.waitForTimeout(100);
    await tap(page, 1, 3);
    expect(await heard("click lo b")).toEqual({ clicks: ["click lo b"], mouse: [] });
  });
});
