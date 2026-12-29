// A surface placed with `keep=1` keeps the keyboard through a finger's or
// a pen's press elsewhere, while a control in it that takes text has the
// focus (SPEC §5.2, §10.1, §11): on the cells, on another surface, on a
// stage, and in itself on what takes no focus. No focus moves, nothing
// commits, no `blur` is sent, and the field keeps its caret and what is
// selected in it. The press is otherwise what it is. Nothing calls
// `focus()` for such a press, so a keyboard the user has put away is not
// brought back. A mouse's press takes the keyboard as without `keep`.
//
// No browser here has an on-screen keyboard: that it stays up is shown on
// a phone. These tests show what it hangs on: the browser's focus stays in
// the field, and where the program gives the keyboard back (`a=blur`), it
// goes to the terminal's own field with no moment in between in which no
// field has it.
//
// Playwright gives Firefox no touch, and a pen only to Chromium, through
// its remote protocol: in Firefox a mouse's press and `a=blur` are tried.

import { expect, test, type Page } from "@playwright/test";
import { float, Writer, type Body } from "../../src/msgpack.ts";
import { cell, mouseReports, open, send, surface, take, write } from "./helpers.ts";

test.use({ hasTouch: true });

const DOC = `<style>body{margin:0}</style>`;
const K = `${DOC}<input id=i data-on="input change caret" value="field text"> <button id=b data-on=click>b</button> <b id=n>n</b>
<label id=l><input type=checkbox id=c data-on=change>label</label> <a id=a href="#x" data-on=click>a</a> <input id=j data-on=input>`;
const O = `${DOC}<button id=m data-on=click>m</button> <p id=t style="display:inline">text</p> <input id=u data-on=input>
<select id=sel data-on=change><option>1<option>2</select> <span id=tab tabindex=0 data-on=click>tab</span>`;

/** A camera over one view that takes a tap. */
const CAMERA = { rev: 1, camera: [0, 0, float(1)], views: [{ id: "a", src: "one", r: [100, 100, 100, 100], world: true, hit: { tap: "in" } }] };

/** The program on the alternate screen: a stage of 60 by 10 cells if asked
 * for, the surface `k` placed with `keep` as given, with a text field, and
 * another, `o`. The terminal reports the mouse. */
async function start(page: Page, opts: { keep?: string; stage?: boolean; o?: Record<string, string> } = {}) {
  await open(page);
  await write(page, "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[H");
  await send(page, { a: "q", v: "0.11,0.12,0.13" });
  if (opts.stage) {
    await send(page, { a: "doc", s: "scene" }, "<p id=own>the stage's own</p>");
    await send(page, { a: "doc", s: "one", source: "scene", c: "20", r: "10" }, `<body style="margin:0"><p id=p>one</p>`);
    await send(page, { a: "place", s: "scene", c: "60", r: "10", C: "1", motion: "1", q: "2" }, new Writer().body(CAMERA as unknown as Body));
  }
  await send(page, { a: "doc", s: "k", q: "2" }, K);
  await send(page, { a: "doc", s: "o", q: "2" }, O);
  await write(page, "\x1b[12;1H");
  await send(page, { a: "place", s: "k", c: "50", r: "2", n: "1", ...(opts.keep === "" ? {} : { keep: opts.keep ?? "1" }) });
  await write(page, "\x1b[16;1H");
  await send(page, { a: "place", s: "o", c: "50", r: "2", n: "2", ...opts.o });
  await write(page, "\x1b[20;1Hcells here");
  const got = await take(page);
  expect(got.msgs.filter((m) => m.get("n")).map((m) => `${m.get("n")} ${m.get("a")}`)).toEqual(["1 ok", "2 ok"]);
  await expect(surface(page, "k").locator("#i")).toBeVisible();
  // Every call of focus(), in the page and in the frames.
  await page.evaluate(() => {
    const w = window as unknown as { focused: string[] };
    w.focused = [];
    const spy = (win: Window | null, where: string) => {
      const P = (win as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement.prototype;
      const f = P.focus;
      P.focus = function (this: HTMLElement, ...a: []) {
        w.focused.push(`${where} ${this.localName}`);
        return f.apply(this, a);
      };
    };
    spy(window, "page");
    for (const fr of document.querySelectorAll("iframe")) spy(fr.contentWindow, "frame");
  });
  return { features: (got.msgs.find((m) => m.get("re") === "q")?.body as { features: string[] }).features };
}

/** `s`'s field `i` has the keyboard, with an edit that is not committed
 * and "ld " selected. */
async function inField(page: Page, s = "k") {
  await send(page, { a: "focus", s, t: "i", q: "2" });
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await page.keyboard.press("Home");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  // Its last report of the caret has come: a browser may tell it late.
  let sel: unknown;
  await expect
    .poll(async () => {
      for (const m of (await take(page)).msgs) if (m.get("e") === "caret") sel = (m.body as { sel: number[] }).sel;
      return sel;
    })
    .toEqual([3, 6]);
  await page.waitForTimeout(100);
  await take(page);
  await page.evaluate(() => (window as unknown as { focused: string[] }).focused.splice(0));
}

const field = (page: Page, s = "k", id = "i") =>
  surface(page, s).locator(`#${id}`).evaluate((el: HTMLInputElement) => ({
    value: el.value,
    sel: [el.selectionStart, el.selectionEnd],
    focused: el.ownerDocument.activeElement === el && el.ownerDocument.hasFocus(),
  }));
const HELD = { value: "field text!", sel: [3, 6], focused: true };

/** What was sent since the last call: the events as `e s#t`, and the
 * mouse's reports. */
async function sent(page: Page) {
  const got = await take(page);
  return {
    events: got.msgs.filter((m) => m.get("a") === "ev").map((m) => `${m.get("e")} ${m.get("s")}${m.get("t") ? `#${m.get("t")}` : ""}`),
    mouse: mouseReports(got.raw).map((r) => r[0]),
  };
}
/** Of the keyboard: a surface's `focus` and `blur`, and the text field's
 * `change` and `caret`. */
const ofKeyboard = (events: string[]) => events.filter((e) => /^(focus|blur|caret) |^change \w+#i$/.test(e));
const pageFocus = (page: Page) => page.evaluate(() => document.activeElement?.localName);
const focusCalls = (page: Page) => page.evaluate(() => (window as unknown as { focused: string[] }).focused.splice(0));

/** The press `press` makes was held off: the field is as it was, nothing
 * of the keyboard was sent, and nothing was focused. What else was sent. */
async function held(page: Page, press: () => Promise<unknown>) {
  await press();
  await page.waitForTimeout(150);
  const got = await sent(page);
  expect(ofKeyboard(got.events)).toEqual([]);
  expect(await field(page)).toEqual(HELD);
  expect(await pageFocus(page)).toBe("iframe");
  expect(await focusCalls(page)).toEqual([]);
  return got;
}

/** The next key is the field's, at its caret. */
async function types(page: Page, s = "k") {
  await page.keyboard.type("X");
  await expect.poll(async () => (await field(page, s)).value).toBe("fieXtext!");
}

const cells = async (page: Page): Promise<[number, number]> => {
  const { w, h } = await cell(page);
  const o = (await page.locator(".xterm-screen").boundingBox())!;
  return [o.x + 10.5 * w, o.y + 21.5 * h];
};
const stagePoint = async (page: Page, x: number, y: number): Promise<[number, number]> => {
  const o = (await page.locator(".hotty-motion").boundingBox())!;
  return [o.x + x, o.y + y];
};
const told = (page: Page) => page.evaluate(() => window.hotty.sent.join("").includes("e=motion"));

test("the host says it has the feature, from 0.13 on", async ({ page }) => {
  expect((await start(page)).features).toContain("keep");
  await send(page, { a: "q", v: "0.11,0.12" });
  expect(((await take(page)).msgs.find((m) => m.get("re") === "q")?.body as { features: string[] }).features).not.toContain("keep");
});

/** A finger's tap at a point of the page, or on an element of a surface. */
const tapAt = (page: Page, x: number, y: number) => page.touchscreen.tap(x, y);
const tapOn = (page: Page, s: string, id: string) => surface(page, s).locator(`#${id}`).tap();
/** A pen's press and lift at a point of the page (Chromium). */
const penAt = async (page: Page, x: number, y: number) => {
  const cdp = await page.context().newCDPSession(page);
  const at = { x, y, button: "left" as const, clickCount: 1, pointerType: "pen" as const };
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at, button: "none" });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at, buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at, buttons: 0 });
};
const middle = async (page: Page, s: string, id: string): Promise<[number, number]> => {
  const b = (await surface(page, s).locator(`#${id}`).boundingBox())!;
  return [b.x + b.width / 2, b.y + b.height / 2];
};

test.describe("a finger's tap", () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName === "firefox", "Playwright gives Firefox no touch");
  });

  test("on the cells is the terminal's, reported as ever, and the field keeps the keyboard", async ({ page }) => {
    await start(page);
    await inField(page);
    const got = await held(page, async () => tapAt(page, ...(await cells(page))));
    expect(got.mouse).toEqual(["down", "up"]);
    await types(page);
  });

  test("on another surface is heard there, and the field keeps the keyboard: on a button, on what takes no focus, on an element with a tabindex", async ({ page }) => {
    await start(page);
    await inField(page);
    expect((await held(page, () => tapOn(page, "o", "m"))).events).toContain("click o#m");
    await held(page, () => tapOn(page, "o", "t"));
    expect((await held(page, () => tapOn(page, "o", "tab"))).events).toContain("click o#tab");
    // Nothing in the other document took the focus either.
    expect(await surface(page, "o").locator("body").evaluate((b) => b.ownerDocument.activeElement === b)).toBe(true);
    await types(page);
  });

  test("in its own surface, on what takes no focus, on a button, a link and a checkbox, is heard and moves no focus", async ({ page }) => {
    await start(page);
    await inField(page);
    await held(page, () => tapOn(page, "k", "n"));
    expect((await held(page, () => tapOn(page, "k", "b"))).events).toContain("click k#b");
    expect((await held(page, () => tapOn(page, "k", "a"))).events).toContain("click k#a");
    expect((await held(page, () => tapOn(page, "k", "c"))).events).toContain("change k#c");
    expect(await surface(page, "k").locator("#c").evaluate((c: HTMLInputElement) => c.checked)).toBe(true);
    await types(page);
  });

  test("on a checkbox's label ticks it, and the focus stays in the field", async ({ page }) => {
    await start(page);
    await inField(page);
    const l = surface(page, "k").locator("#l");
    const b = (await l.boundingBox())!;
    const got = await held(page, () => l.tap({ position: { x: b.width - 8, y: b.height / 2 } }));
    expect(got.events).toContain("change k#c");
    expect(await surface(page, "k").locator("#c").evaluate((c: HTMLInputElement) => c.checked)).toBe(true);
  });

  test("on another text field takes the focus as without keep: the edit commits, and the keyboard goes there", async ({ page }) => {
    await start(page);
    await inField(page);
    await tapOn(page, "o", "u");
    await expect.poll(async () => ofKeyboard((await sent(page)).events)).toEqual(["change k#i", "blur k", "focus o#u"]);
    await page.keyboard.type("X");
    await expect.poll(() => surface(page, "o").locator("#u").inputValue()).toBe("X");
  });

  test("on a stage activates its view, and the field keeps the keyboard", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Playwright's WebKit gives a stage no pointer of a tap");
    await start(page, { stage: true });
    await inField(page);
    const got = await held(page, async () => {
      await tapAt(page, ...(await stagePoint(page, 150, 130)));
      await expect.poll(() => told(page)).toBe(true);
    });
    expect(got.events).toContain("motion scene#in");
    await types(page);
  });

  test("without keep takes the keyboard, as ever: on the cells, and on another surface", async ({ page }) => {
    await start(page, { keep: "" });
    await inField(page);
    await tapAt(page, ...(await cells(page)));
    await expect.poll(async () => ofKeyboard((await sent(page)).events)).toEqual(["change k#i", "blur k"]);
    expect(await pageFocus(page)).toBe("textarea");
    await inField(page);
    await tapOn(page, "o", "m");
    await expect.poll(async () => ofKeyboard((await sent(page)).events).slice(0, 2)).toEqual(["change k#i", "blur k"]);
  });

  test("a button with the focus holds nothing: a tap elsewhere takes the keyboard", async ({ page }) => {
    await start(page);
    await send(page, { a: "focus", s: "k", t: "b", q: "2" });
    await take(page);
    await tapAt(page, ...(await cells(page)));
    await expect.poll(async () => ofKeyboard((await sent(page)).events)).toEqual(["blur k"]);
    expect(await pageFocus(page)).toBe("textarea");
  });

  test("it ends with the placement: placed again without keep, and detached", async ({ page }) => {
    await start(page);
    await inField(page);
    await held(page, async () => tapAt(page, ...(await cells(page))));
    await write(page, "\x1b[12;1H");
    await send(page, { a: "place", s: "k", c: "50", r: "2", q: "2" });
    await tapAt(page, ...(await cells(page)));
    await expect.poll(async () => ofKeyboard((await sent(page)).events)).toEqual(["change k#i", "blur k"]);
    expect(await pageFocus(page)).toBe("textarea");
    // Placed with it again, and detached: nothing is held.
    await write(page, "\x1b[12;1H");
    await send(page, { a: "place", s: "k", c: "50", r: "2", keep: "1", q: "2" });
    await send(page, { a: "focus", s: "k", t: "i", q: "2" });
    await take(page);
    await tapAt(page, ...(await cells(page)));
    await page.waitForTimeout(150);
    expect(ofKeyboard((await sent(page)).events)).toEqual([]);
    expect((await field(page)).focused).toBe(true);
    await send(page, { a: "detach", s: "k", q: "2" });
    await tapAt(page, ...(await cells(page)));
    await expect.poll(() => pageFocus(page)).toBe("textarea");
  });

  test("a=focus from one keep surface to another and back: the keyboard never passes the terminal, and each holds in its turn", async ({ page }) => {
    await start(page, { o: { keep: "1" } });
    await send(page, { a: "doc", s: "o", q: "2" }, `${DOC}<input id=i data-on="input change caret" value="field text"> <button id=n data-on=click>n</button>`);
    await inField(page);
    await page.evaluate(() => {
      const w = window as unknown as { terminal: number };
      w.terminal = 0;
      document.addEventListener("focusin", (e) => { if ((e.target as Element).localName === "textarea") w.terminal++; }, true);
    });
    await send(page, { a: "focus", s: "o", t: "i", q: "2" });
    await expect.poll(async () => (await field(page, "o")).focused).toBe(true);
    expect(ofKeyboard((await sent(page)).events)).toEqual(["change k#i", "blur k"]);
    // The other holds now: a tap on the first one's button is held off.
    await tapOn(page, "k", "b");
    await page.waitForTimeout(150);
    const there = (await sent(page)).events;
    expect(there).toContain("click k#b");
    expect(ofKeyboard(there)).toEqual([]);
    expect((await field(page, "o")).focused).toBe(true);
    await page.keyboard.type("Y");
    await expect.poll(async () => (await field(page, "o")).value).toContain("Y");
    // And back.
    await send(page, { a: "focus", s: "k", t: "i", q: "2" });
    await expect.poll(async () => (await field(page)).focused).toBe(true);
    await take(page);
    await tapOn(page, "o", "n");
    await page.waitForTimeout(150);
    const back = (await sent(page)).events;
    expect(back).toContain("click o#n");
    expect(ofKeyboard(back)).toEqual([]);
    expect((await field(page)).focused).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { terminal: number }).terminal)).toBe(0);
  });
});

test.describe("a pen's press is held off as a finger's", () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== "chromium", "a pen comes through Chromium's remote protocol");
  });

  test("on the cells, and on another surface's button", async ({ page }) => {
    await start(page);
    await inField(page);
    expect((await held(page, async () => penAt(page, ...(await cells(page))))).mouse).toEqual(["down", "up"]);
    expect((await held(page, async () => penAt(page, ...(await middle(page, "o", "m"))))).events).toContain("click o#m");
    await types(page);
  });

  test("on a stage", async ({ page }) => {
    await start(page, { stage: true });
    await inField(page);
    const got = await held(page, async () => {
      await penAt(page, ...(await stagePoint(page, 150, 130)));
      await expect.poll(() => told(page)).toBe(true);
    });
    expect(got.events).toContain("motion scene#in");
    await types(page);
  });
});

test.describe("a mouse's press takes the keyboard as without keep", () => {
  test("on the cells: the edit commits, and the terminal has the focus", async ({ page }) => {
    await start(page);
    await inField(page);
    await page.mouse.click(...(await cells(page)));
    await expect.poll(async () => ofKeyboard((await sent(page)).events)).toEqual(["change k#i", "blur k"]);
    expect(await pageFocus(page)).toBe("textarea");
  });

  test("on another surface's button, and in its own surface on what takes no focus", async ({ page }) => {
    await start(page);
    await inField(page);
    await surface(page, "o").locator("#m").click();
    await expect.poll(async () => ofKeyboard((await sent(page)).events)).toEqual(["change k#i", "blur k", "focus o#m"]);
    await inField(page);
    await surface(page, "k").locator("#n").click();
    await expect.poll(async () => ofKeyboard((await sent(page)).events)).toEqual(["change k#i", "blur k"]);
  });

  test("on a stage: the blur is heard before the action", async ({ page }) => {
    await start(page, { stage: true });
    await inField(page);
    await page.mouse.click(...(await stagePoint(page, 150, 130)));
    await expect.poll(() => told(page)).toBe(true);
    const got = (await sent(page)).events.filter((e) => /^(change|blur|motion) /.test(e));
    expect(got).toEqual(["change k#i", "blur k", "motion scene#in"]);
  });

  test("it marks text in another surface, which a press held off could not", async ({ page, browserName }) => {
    await start(page);
    await inField(page);
    const t = (await surface(page, "o").locator("#t").boundingBox())!;
    const y = t.y + t.height / 2;
    // In Chromium through CDP: Playwright's own mouse stalls on a press
    // that moves inside a frame without scripts.
    const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
    const go = (type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, buttons: number) =>
      cdp!.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1 });
    const to = t.x + t.width - 1;
    if (cdp) {
      await go("mouseMoved", t.x + 1, 0);
      await go("mousePressed", t.x + 1, 1);
      for (let i = 1; i <= 4; i++) await go("mouseMoved", t.x + 1 + ((to - t.x - 1) * i) / 4, 1);
      await go("mouseReleased", to, 0);
    } else {
      await page.mouse.move(t.x + 1, y);
      await page.mouse.down();
      await page.mouse.move(to, y, { steps: 4 });
      await page.mouse.up();
    }
    await expect.poll(() => surface(page, "o").locator("body").evaluate((b) => b.ownerDocument.getSelection()!.toString())).toBe("text");
  });
});

test("tab and a=focus move the focus as ever", async ({ page }) => {
  await start(page);
  await inField(page);
  await send(page, { a: "focus", s: "o", t: "u", q: "2" });
  await expect.poll(async () => (await field(page, "o", "u")).focused).toBe(true);
  expect(ofKeyboard((await sent(page)).events)).toEqual(["change k#i", "blur k"]);
});

test("a=blur gives the keyboard to the terminal's own field directly: no moment in which no field has the focus", async ({ page, browserName }) => {
  await start(page);
  await inField(page);
  // What has the page's focus each time the focus leaves the field, its
  // document or its frame: the frame still, or the terminal's field
  // already, and never nothing (the body).
  await page.evaluate(() => {
    const w = window as unknown as { gaps: string[] };
    w.gaps = [];
    const note = () => w.gaps.push(document.activeElement?.localName ?? "none");
    for (const fr of document.querySelectorAll("iframe")) {
      fr.contentWindow!.addEventListener("blur", note, true);
      fr.contentDocument!.addEventListener("focusout", note, true);
    }
    document.addEventListener("focusin", note, true);
  });
  await send(page, { a: "blur", s: "k", q: "2" });
  await expect.poll(() => pageFocus(page)).toBe("textarea");
  expect(ofKeyboard((await sent(page)).events)).toEqual(["change k#i", "blur k"]);
  const gaps = await page.evaluate(() => (window as unknown as { gaps: string[] }).gaps);
  expect(gaps.length).toBeGreaterThan(0);
  // Firefox is known to keep a frame focused that is not asked to let go,
  // and has no phone keyboard to lose here.
  if (browserName !== "firefox") expect(gaps.filter((g) => g === "body" || g === "none")).toEqual([]);
  // The next key is the terminal's.
  await page.keyboard.type("x");
  await expect.poll(async () => (await page.evaluate(() => window.hotty.sent.join(""))).endsWith("x")).toBe(true);
});
