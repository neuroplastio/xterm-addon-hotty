// Who has the keyboard (SPEC §10.1), and detached surfaces (§5.5): a click
// takes the keyboard only by focusing an element that takes focus, and a
// surface the program is done with reports nothing, never has the keyboard,
// and keeps only what is local. Events arrive on whatever reads the
// terminal's input: after the program exits, a shell would read them as
// typed text.

import { expect, test, type Page } from "@playwright/test";
import { delta, open, sansArea, send, surface, take } from "./helpers.ts";

const evs = (msgs: Awaited<ReturnType<typeof take>>["msgs"]) =>
  msgs.filter((m) => m.get("a") === "ev").map((m) => [m.get("e"), m.get("t") ?? "", sansArea(m.body)]);

/** The terminal has the browser's focus (the surface gave it back). */
async function terminalHasKeyboard(page: Page) {
  await expect.poll(() => page.evaluate(() => document.activeElement?.className ?? "")).toContain("xterm-helper-textarea");
}

/** A press, a move and a release, from one point in the page to another.
 * In Chromium through CDP: Playwright's own drag handling there stalls on a
 * press that moves inside a frame without scripts. */
async function drag(page: Page, browser: string, x0: number, x1: number, y: number) {
  if (browser !== "chromium") {
    await page.mouse.move(x0, y);
    await page.mouse.down();
    await page.mouse.move(x1, y, { steps: 10 });
    await page.mouse.up();
    return;
  }
  const cdp = await page.context().newCDPSession(page);
  const at = (type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, buttons: number) =>
    cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 });
  await at("mouseMoved", x0, 0);
  await at("mousePressed", x0, 1);
  await page.waitForTimeout(30); // the press has settled: the terminal has the keyboard back
  for (let i = 1; i <= 10; i++) await at("mouseMoved", x0 + ((x1 - x0) * i) / 10, 1);
  await at("mouseReleased", x1, 0);
  await cdp.detach();
}

async function place(page: Page, s: string, html: string, extra: Record<string, string> = {}) {
  await send(page, { a: "doc", s, q: "2", ...extra }, html);
  await send(page, { a: "place", s, c: "60", r: "8", q: "2" });
  await take(page);
}

const opened = (page: Page) => page.evaluate(() => [...(window.hotty as unknown as { opened: string[] }).opened]);

test.describe("§10.1: a click takes the keyboard only through an element that takes focus", () => {
  test.beforeEach(async ({ page }) => open(page, "?pty=0&record-links"));

  test("a click on text takes nothing: no focus, and the terminal keeps the keyboard", async ({ page }) => {
    await place(page, "p", `<p id=p>printed text</p><div id=neg tabindex=-1>tabindex -1</div><span id=s data-on=click>s</span><button id=b>b</button>`);
    await page.evaluate(() => window.hotty.term.focus());
    const d = surface(page, "p");
    await d.locator("#p").click();
    await d.locator("#neg").click();
    // An element that asks for clicks reports them, and still takes no focus.
    await d.locator("#s").click();
    await terminalHasKeyboard(page);
    await page.keyboard.press("x");
    const { msgs, raw } = await take(page);
    expect(evs(msgs)).toEqual([["click", "s", { pointer: "mouse" }]]);
    expect(raw).toBe("x");
    // A button takes focus, and the keyboard with it.
    await d.locator("#b").click();
    expect(evs((await take(page)).msgs)).toEqual([["focus", "b", null], ["click", "b", { pointer: "mouse" }]]);
  });

  test("a click on what takes no focus gives the keyboard back: the control commits, then blur", async ({ page }) => {
    await place(page, "f", `<p id=p>label text</p><input id=i>`);
    const d = surface(page, "f");
    await d.locator("#i").click();
    await page.keyboard.type("Ada");
    expect(evs((await take(page)).msgs)).toEqual([["focus", "i", null]]);
    await d.locator("#p").click();
    await terminalHasKeyboard(page);
    await page.keyboard.press("y");
    const { msgs, raw } = await take(page);
    expect(evs(msgs)).toEqual([["change", "i", { value: "Ada", rev: 3 }], ["blur", "", null]]);
    expect(raw).toBe("y");
  });

  test("a hyperlink takes nothing: it opens, and the program hears no focus; another link takes the keyboard", async ({ page }) => {
    await place(page, "h", `<input id=i><a id=hyper target=_blank href="https://example.com/x">hyper</a> <a id=own href="/own">own</a>`);
    await page.evaluate(() => window.hotty.term.focus());
    const d = surface(page, "h");
    await d.locator("#hyper").click();
    await terminalHasKeyboard(page);
    expect(evs((await take(page)).msgs)).toEqual([]);
    expect(await opened(page)).toEqual(["https://example.com/x"]);
    await d.locator("#own").click();
    expect(evs((await take(page)).msgs)).toEqual([["focus", "own", null], ["click", "own", { href: "/own", pointer: "mouse" }]]);
    // Holding the keyboard, a click on a hyperlink gives it back.
    await d.locator("#i").click();
    await page.keyboard.type("x");
    await d.locator("#hyper").click();
    await terminalHasKeyboard(page);
    expect(evs((await take(page)).msgs)).toEqual([["focus", "i", null], ["change", "i", { value: "x", rev: 1 }], ["blur", "", null]]);
    expect(await opened(page)).toEqual(["https://example.com/x", "https://example.com/x"]);
  });

  test("a target=_blank link without a url is no hyperlink: it takes focus, and its click is the program's", async ({ page }) => {
    // No <base>: a relative href has no url (§9).
    await place(page, "r", `<a id=rel target=_blank href="docs/intro">rel</a>`);
    await page.evaluate(() => window.hotty.term.focus());
    await surface(page, "r").locator("#rel").click();
    expect(evs((await take(page)).msgs)).toEqual([["focus", "rel", null], ["click", "rel", { href: "docs/intro", pointer: "mouse" }]]);
    expect(await opened(page)).toEqual([]);
  });

  test("a click on another surface is elsewhere: the keyboard goes back, and that surface takes nothing", async ({ page }) => {
    await place(page, "a", `<input id=i>`);
    await send(page, { a: "doc", s: "b", q: "2" }, `<p id=p>other text</p>`);
    await send(page, { a: "place", s: "b", c: "60", r: "4", q: "2" });
    await surface(page, "a").locator("#i").click();
    await take(page);
    await surface(page, "b").locator("#p").click();
    await terminalHasKeyboard(page);
    const got = (await take(page)).msgs.filter((m) => m.get("a") === "ev").map((m) => [m.get("s"), m.get("e")]);
    expect(got).toEqual([["a", "blur"]]);
  });
});

// A finger's tap makes its press only when it lifts, and the browser's
// default for that press moves the focus into the frame. On what takes no
// focus the surface gave it back a moment later: long enough for a phone's
// on-screen keyboard to go. So the terminal's textarea is watched for its
// own blur, not looked at afterwards.
// Playwright's WebKit makes a press of a tap only on a link or a control,
// so what takes no focus is a hyperlink where every browser runs, and text
// and an element that reports its click where the others do.
test.describe("§10.1 by touch: a tap on what takes no focus never takes the focus from the terminal", () => {
  test.use({ hasTouch: true });
  test.beforeEach(async ({ page }) => open(page, "?pty=0&record-links"));

  // Each a row of its own with a gap under it, so that a finger's tap is
  // on the one it is meant for.
  const BLOCKS = "<style>body{margin:0}p,span,a,label,input,button{display:block;box-sizing:border-box;height:24px;width:12em;margin:0 0 24px}</style>";
  const HYPER = `<a id=hyper target=_blank href="https://example.com/x">hyper</a>`;
  /** A surface of 14 rows, for the rows of `BLOCKS`, that reports presses. */
  const put = async (page: Page, s: string, html: string) => {
    await send(page, { a: "doc", s, q: "2" }, BLOCKS + html);
    await send(page, { a: "place", s, c: "60", r: "14", p: "1", q: "2" });
    await take(page);
  };
  /** Counts the blurs of the terminal's textarea from now on, with the
   * terminal focused first. */
  const watch = (page: Page) =>
    page.evaluate(() => {
      window.hotty.term.focus();
      const w = window as unknown as { blurs: number };
      w.blurs = 0;
      document.querySelector(".xterm-helper-textarea")!.addEventListener("blur", () => w.blurs++);
    });
  const blurs = (page: Page) => page.evaluate(() => (window as unknown as { blurs: number }).blurs);
  /** A finger's tap on an element of a surface. */
  const tap = async (page: Page, s: string, sel: string) => {
    const b = (await surface(page, s).locator(sel).boundingBox())!;
    await page.touchscreen.tap(b.x + 12, b.y + b.height / 2);
  };
  /** The browser and the surface are done with the last tap. */
  const settled = (page: Page) => page.waitForTimeout(150);
  const heard = async (page: Page) => evs((await take(page)).msgs).filter(([e]) => e !== "pointer").map(([e, t]) => [e, t]);

  test("on a hyperlink: no blur, and the link opens", async ({ page }) => {
    await put(page, "p", `${HYPER}<button id=b>b</button>`);
    await watch(page);
    await tap(page, "p", "#hyper");
    await settled(page);
    expect(await blurs(page)).toBe(0);
    expect(await heard(page)).toEqual([]);
    expect(await opened(page)).toEqual(["https://example.com/x"]);
    // The keys are the terminal's throughout.
    await terminalHasKeyboard(page);
    await page.keyboard.press("x");
    expect((await take(page)).raw).toBe("x");
    // A button takes focus, as from a mouse: the textarea gives it up.
    await tap(page, "p", "#b");
    await settled(page);
    expect((await heard(page)).sort()).toEqual([["click", "b"], ["focus", "b"], ["press", "b"]]);
    expect(await blurs(page)).toBe(1);
  });

  test("on text and on an element that reports its click: no blur, and the press and the click arrive", async ({ page, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit makes no press of a tap on these");
    await put(page, "p", `<p id=p>printed text</p><span id=s data-on=click>s</span>`);
    await watch(page);
    await tap(page, "p", "#s");
    await settled(page);
    expect(await blurs(page)).toBe(0);
    expect(await heard(page)).toEqual([["press", "s"], ["click", "s"]]);
    await tap(page, "p", "#p");
    await settled(page);
    expect(await blurs(page)).toBe(0);
    expect(await heard(page)).toEqual([["press", "p"]]);
    await terminalHasKeyboard(page);
    await page.keyboard.press("x");
    expect((await take(page)).raw).toBe("x");
  });

  test("on a field, on a label and on a button it focuses as before", async ({ page }) => {
    await put(page, "f", `${HYPER}<label id=l for=i>name</label><input id=i><button id=b data-on=click>b</button>`);
    await watch(page);
    await tap(page, "f", "#i");
    await settled(page);
    expect(await heard(page)).toEqual([["press", "i"], ["focus", "i"]]);
    expect(await blurs(page)).toBe(1);
    await page.keyboard.type("ab");
    await expect(surface(page, "f").locator("#i")).toHaveValue("ab");
    await tap(page, "f", "#b");
    await settled(page);
    expect((await heard(page)).sort()).toEqual([["change", "i"], ["click", "b"], ["focus", "b"], ["press", "b"]]);
    await tap(page, "f", "#hyper");
    await terminalHasKeyboard(page);
    expect(await heard(page)).toEqual([["blur", ""]]);
    // A label's control. Where the caret is then is the browser's.
    await tap(page, "f", "#l");
    await settled(page);
    expect(await heard(page)).toEqual([["press", "l"], ["focus", "i"]]);
    await page.keyboard.type("c");
    await expect(surface(page, "f").locator("#i")).toHaveValue(/c/);
  });

  test("beside a focused field of the same surface: the field commits, then blur, and the terminal has the keyboard", async ({ page }) => {
    await put(page, "f", `${HYPER}<input id=i>`);
    await tap(page, "f", "#i");
    await page.keyboard.type("Ada");
    expect(await heard(page)).toEqual([["press", "i"], ["focus", "i"]]);
    await tap(page, "f", "#hyper");
    await terminalHasKeyboard(page);
    await page.keyboard.press("y");
    const { msgs, raw } = await take(page);
    expect(evs(msgs)).toEqual([["change", "i", { value: "Ada", rev: 3 }], ["blur", "", null]]);
    expect(raw).toBe("y");
    // And from there on a tap beside it takes nothing again.
    await watch(page);
    await tap(page, "f", "#hyper");
    await settled(page);
    expect(await blurs(page)).toBe(0);
  });

  test("on another surface than the one whose field has the keyboard: that field commits, its surface says blur, and the terminal has the keyboard", async ({ page }) => {
    await put(page, "a", `<input id=i>`);
    await send(page, { a: "doc", s: "b", q: "2" }, BLOCKS + HYPER);
    await send(page, { a: "place", s: "b", c: "60", r: "4", q: "2" });
    await tap(page, "a", "#i");
    await page.keyboard.type("Ada");
    await take(page);
    await tap(page, "b", "#hyper");
    await terminalHasKeyboard(page);
    await page.keyboard.press("y");
    const { msgs, raw } = await take(page);
    expect(msgs.filter((m) => m.get("a") === "ev" && m.get("e") !== "pointer").map((m) => [m.get("s"), m.get("e")])).toEqual([["a", "change"], ["a", "blur"]]);
    expect(raw).toBe("y");
  });

  test("it drops the surface's selection, as the press it prevents would have", async ({ page }) => {
    await put(page, "p", `${HYPER}<p id=p>printed text</p>`);
    await watch(page);
    const selected = () => surface(page, "p").locator("body").evaluate(() => getSelection()!.toString());
    await surface(page, "p").locator("#p").evaluate((el) => getSelection()!.selectAllChildren(el));
    expect(await selected()).toBe("printed text");
    await tap(page, "p", "#hyper");
    await settled(page);
    expect(await selected()).toBe("");
    expect(await blurs(page)).toBe(0);
  });

  // The browser makes no press of a tap on a disabled control, and moves the
  // focus all the same: the tap itself is prevented there.
  const NO_TOUCH = "Firefox, as Playwright drives it, sends no touch event for a tap on a disabled control, and focuses the frame: there is nothing to prevent";
  test("on a disabled control: no blur, and nothing is heard", async ({ page, browserName }) => {
    test.skip(browserName === "firefox", NO_TOUCH);
    await put(page, "x", `<button id=b disabled>b</button><input id=i disabled value=v><button id=ok data-on=click>ok</button>`);
    await watch(page);
    for (const sel of ["#b", "#i"]) {
      await tap(page, "x", sel);
      await settled(page);
    }
    expect(await blurs(page)).toBe(0);
    await terminalHasKeyboard(page);
    expect(await heard(page)).toEqual([]);
    // A control that is not disabled is tapped as before.
    await tap(page, "x", "#ok");
    await settled(page);
    expect((await heard(page)).sort()).toEqual([["click", "ok"], ["focus", "ok"], ["press", "ok"]]);
  });

  test("in a detached surface nothing takes the focus, a field and a button neither: no blur", async ({ page, browserName }) => {
    await put(page, "x", `<p id=p>text</p>${HYPER}<input id=i><button id=b>b</button>`);
    await send(page, { a: "detach", s: "x", q: "2" });
    await take(page);
    await watch(page);
    // Its controls act disabled (NO_TOUCH).
    for (const sel of ["#p", "#hyper", ...(browserName === "firefox" ? [] : ["#i", "#b"])]) {
      await tap(page, "x", sel);
      await settled(page);
    }
    expect(await blurs(page)).toBe(0);
    await terminalHasKeyboard(page);
    expect(evs((await take(page)).msgs)).toEqual([]);
    await page.keyboard.press("x");
    expect((await take(page)).raw).toBe("x");
  });

  /** Notes each mousedown the surface's document gets from now on: its
   * button, and whether its default was prevented by the time it passed. */
  const presses = (page: Page, s: string) =>
    page.locator(`.hotty-surface[data-surface="${s}"] iframe`).evaluate((f: HTMLIFrameElement) => {
      const all: string[] = ((window as unknown as { presses: string[] }).presses = []);
      f.contentWindow!.addEventListener("mousedown", (e) => all.push(e.button + (e.defaultPrevented ? " prevented" : "")));
    });
  const pressed = (page: Page) => page.evaluate(() => (window as unknown as { presses: string[] }).presses.splice(0));

  test("a mouse's press on what takes no focus is left to the browser, which starts a selection with it; a finger's is not", async ({ page }) => {
    await put(page, "p", `${HYPER}<p id=p>printed text</p>`);
    await presses(page, "p");
    const link = surface(page, "p").locator("#hyper");
    await link.click();
    expect(await pressed(page)).toEqual(["0"]);
    await tap(page, "p", "#hyper");
    await settled(page);
    expect(await pressed(page)).toEqual(["0 prevented"]);
    // A mouse again, after the finger: its own.
    await link.click();
    expect(await pressed(page)).toEqual(["0"]);
    // And a mouse's double click selects the word.
    await surface(page, "p").locator("#p").dblclick({ position: { x: 12, y: 8 } });
    expect(await surface(page, "p").locator("body").evaluate(() => getSelection()!.toString())).toBe("printed");
  });

  test("a pen's press on text is left to the browser as a mouse's is", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "a pen with the browser's own mouse events comes from CDP");
    await put(page, "p", `<p id=p>printed text</p>`);
    await presses(page, "p");
    // A finger first, so that the pen's press is not taken for one.
    await tap(page, "p", "#p");
    await settled(page);
    expect(await pressed(page)).toEqual(["0 prevented"]);
    const b = (await surface(page, "p").locator("#p").boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    for (const [type, buttons] of [["mousePressed", 1], ["mouseReleased", 0]] as const) {
      await cdp.send("Input.dispatchMouseEvent", { type, x: b.x + 12, y: b.y + 8, button: "left", buttons, clickCount: 1, pointerType: "pen" });
    }
    await cdp.detach();
    expect(await pressed(page)).toEqual(["0"]);
  });

  // A long press's selection is the browser's, and so is the press it may
  // make for it while the finger is down. Neither can be made here: a
  // finger held still by CDP is a slow tap to a headless browser. So this
  // checks what keeps the surface off it: a press that comes before the
  // finger has lifted is left alone, and the tap's own, after, is not.
  test("a press that comes while the finger is still down, as a long press's does, is left to the browser", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "a finger held still comes from CDP");
    await put(page, "p", `<p id=p>printed text</p>`);
    await watch(page);
    await presses(page, "p");
    const b = (await surface(page, "p").locator("#p").boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const touchPoints = [{ x: b.x + 20, y: b.y + 10, id: 0 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
    await page.waitForTimeout(700);
    await surface(page, "p").locator("#p").evaluate((el) => {
      el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1, detail: 1, clientX: 20, clientY: 10 }));
    });
    expect(await pressed(page)).toEqual(["0"]);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    await settled(page);
    // The made-up press took the lift's place: the next tap is a tap again.
    await pressed(page);
    await tap(page, "p", "#p");
    await settled(page);
    expect(await pressed(page)).toEqual(["0 prevented"]);
  });
});

test.describe("§5.5: a detached surface", () => {
  test.beforeEach(async ({ page }) => open(page, "?pty=0&record-links"));

  const UI = `<p id=p>Some printed output, to select.</p>
    <button id=b value=v>b</button><a id=l href="/docs">own link</a><span id=s data-on=click>s</span>
    <details id=det><summary id=sum>more</summary>inside</details>
    <form id=f><input id=t name=t data-on=input value=old><input id=c type=checkbox value=yes><button id=go>go</button></form>`;

  test("sends no events of any kind, and its controls do nothing", async ({ page }) => {
    await place(page, "x", UI);
    await place(page, "att", `<div style="height: 120px">attached</div>`);
    // Both hear the rows their documents need (SPEC §5.2).
    await send(page, { a: "place", s: "x", c: "60", r: "8", f: "1", q: "2" });
    await send(page, { a: "place", s: "att", c: "60", r: "8", f: "1", q: "2" });
    await send(page, { a: "detach", s: "x", q: "2" });
    // What the placements said before it detached is not what is checked.
    await send(page, { a: "q", v: "0.3" });
    await take(page);
    await page.evaluate(() => window.hotty.term.focus());
    const d = surface(page, "x");
    for (const id of ["p", "b", "l", "s", "sum", "c", "go"]) await d.locator(`#${id}`).click({ force: true });
    // Typing in its text field: the field is disabled, and the keys are the terminal's.
    const t = (await d.locator("#t").boundingBox())!;
    await page.mouse.click(t.x + t.width / 2, t.y + t.height / 2);
    await page.keyboard.type("new");
    await terminalHasKeyboard(page);
    // A font change changes the rows both documents need; only the attached
    // one reports it.
    await page.evaluate(() => ((window.hotty.term as unknown as { options: { fontSize: number } }).options.fontSize = 20));
    const got: [string | undefined, string | undefined][] = [];
    let raw = "";
    await expect
      .poll(async () => {
        const r = await take(page);
        raw += r.raw;
        for (const m of r.msgs) if (m.get("a") === "ev" && m.get("e") !== "caps") got.push([m.get("s"), m.get("e")]);
        return got.some(([s, e]) => s === "att" && e === "fit");
      })
      .toBe(true);
    expect(got).toEqual([["att", "fit"]]);
    expect(raw).toBe("new");
    await expect(d.locator("#t")).toHaveValue("old");
    await expect(d.locator("#c")).not.toBeChecked();
    // What is local stays: <details> toggles.
    await expect(d.locator("#det")).toHaveAttribute("open", "");
  });

  test("gives the keyboard back silently: no change, no blur", async ({ page }) => {
    await place(page, "x", UI);
    await send(page, { a: "focus", s: "x", t: "t", q: "2" });
    await page.keyboard.type("!");
    await take(page);
    await send(page, { a: "detach", s: "x", n: "1" });
    await terminalHasKeyboard(page);
    await page.keyboard.press("z");
    const { msgs, raw } = await take(page);
    expect(msgs.map((m) => [m.get("a"), m.get("re") ?? m.get("e")])).toEqual([["ok", "detach"]]);
    expect(raw).toBe("z");
    // What the user typed stays in the document, after the value, where the
    // caret starts (SPEC §10.2).
    await expect(surface(page, "x").locator("#t")).toHaveValue("old!");
  });

  test("its controls are disabled, those deltas add too, and the document reports the program's attributes", async ({ page }) => {
    await place(page, "x", UI + `<button id=off disabled>off</button><select id=sel><option>o</option></select><textarea id=ta></textarea><fieldset id=fs></fieldset>`);
    await send(page, { a: "detach", s: "x", q: "2" });
    const d = surface(page, "x");
    for (const id of ["b", "t", "c", "go", "sel", "ta"]) await expect(d.locator(`#${id}`)).toBeDisabled();
    expect(await d.locator("#go").evaluate((el) => el.matches(":disabled"))).toBe(true);
    // Only input, select, textarea and button.
    expect(await d.locator("#fs").evaluate((el) => el.matches(":disabled"))).toBe(false);
    const inspect = (id: string) => page.evaluate((id) => (window.hotty as unknown as { addon: { inspect(s: string, id: string): { attrs: Record<string, string> } } }).addon.inspect("x", id).attrs, id);
    expect(await inspect("b")).toEqual({ id: "b", value: "v" });
    expect(await inspect("off")).toEqual({ id: "off", disabled: "" });
    // A control a delta adds is disabled too; the program's unattr does not enable one.
    await delta(page, { s: "x", q: "2" }, { op: "append", t: "f", v: "<input id=late>" });
    await delta(page, { s: "x", q: "2" }, { op: "unattr", t: "b", k: "disabled" });
    await expect(d.locator("#late")).toBeDisabled();
    await expect(d.locator("#b")).toBeDisabled();
    expect(await inspect("late")).toEqual({ id: "late" });
    // A disabled the program writes is its own, and reported.
    await delta(page, { s: "x", q: "2" }, { op: "attr", t: "c", k: "disabled", v: "" });
    expect(await inspect("c")).toEqual({ id: "c", type: "checkbox", value: "yes", disabled: "" });
    expect(evs((await take(page)).msgs)).toEqual([]);
  });

  test("keeps hyperlinks, hover and selection; only a hyperlink shows the hand", async ({ page, context, browserName }) => {
    await place(
      page,
      "x",
      `<base href="https://example.com/"><style>a { display: block; height: 30px } a, span, .hand { cursor: pointer !important }</style>` +
        `<p id=p>Some printed output, to select.</p><a id=hyper target=_blank href="spec">spec</a><a id=own href="own"><span id=inner>own</span></a>` +
        `<a id=nourl target=_blank href="http://[x">no url</a>` +
        `<button id=btn>b</button><span id=on data-on=click>on</span><p id=hand class=hand>hand</p>`,
      { d: "1" },
    );
    const d = surface(page, "x");
    const rec = () => page.evaluate(() => {
      const h = window.hotty as unknown as { opened: string[]; hovered: string[] };
      return { opened: [...h.opened], hovered: [...h.hovered] };
    });
    await d.locator("#hyper").hover();
    await expect.poll(async () => (await rec()).hovered).toEqual(["https://example.com/spec"]);
    await d.locator("#hyper").click();
    await d.locator("#own").click();
    expect((await rec()).opened).toEqual(["https://example.com/spec"]);
    expect(context.pages()).toHaveLength(1);
    // The hand over the hyperlink only, whatever the document's cursor asks for.
    const cursor = (id: string) => d.locator(`#${id}`).evaluate((el) => getComputedStyle(el).cursor);
    expect(await cursor("hyper")).toBe("pointer");
    expect(await cursor("own")).toBe("text");
    expect(await cursor("inner")).toBe("text");
    // A target=_blank link without a url is no hyperlink (§9): the text pointer.
    expect(await cursor("nourl")).toBe("text");
    // The host's mark on a hyperlink is not the program's.
    const attrs = await page.evaluate(() => (window.hotty as unknown as { addon: { inspect(s: string, id: string): { attrs: object } } }).addon.inspect("x", "hyper").attrs);
    expect(attrs).toEqual({ id: "hyper", target: "_blank", href: "spec" });
    // It carries the addon's vendor prefix: data-hotty-* is the spec's (§15).
    const live = await d.locator("#hyper").evaluate((el) => Array.from(el.attributes, (a) => a.name).filter((n) => n.startsWith("data-")));
    expect(live).toEqual(["data-xterm-hotty-hyperlink"]);
    for (const id of ["btn", "on", "hand"]) expect(await cursor(id), id).toBe("auto");
    // Selecting text: a drag across the paragraph, while the terminal takes
    // the keyboard back.
    const p = (await d.locator("#p").boundingBox())!;
    await drag(page, browserName, p.x + 1, p.x + p.width - 1, p.y + p.height / 2);
    expect(await d.locator("#p").evaluate((el) => el.ownerDocument.getSelection()!.toString())).toBe("Some printed output, to select.");
    await terminalHasKeyboard(page);
    expect(evs((await take(page)).msgs)).toEqual([]);
  });

  test("an a=doc without d=1 gives it back to the program; until then a=focus is EDETACHED", async ({ page }) => {
    const html = `<button id=b>b</button>`;
    await place(page, "x", html, { d: "1" });
    const d = surface(page, "x");
    // EDETACHED whatever t names, and a=blur does nothing.
    await send(page, { a: "focus", s: "x", t: "b" });
    await send(page, { a: "focus", s: "x", t: "nope" });
    await send(page, { a: "focus", s: "x" });
    expect((await take(page)).msgs.map((m) => (m.body as { code?: string } | null)?.code)).toEqual(["EDETACHED", "EDETACHED", "EDETACHED"]);
    await send(page, { a: "blur", s: "x", n: "1" });
    expect((await take(page)).msgs.map((m) => [m.get("a"), m.get("re") ?? m.get("e")])).toEqual([["ok", "blur"]]);
    await d.locator("#b").click({ force: true });
    expect(evs((await take(page)).msgs)).toEqual([]);
    await send(page, { a: "doc", s: "x", q: "2" }, html);
    await expect(d.locator("#b")).toBeEnabled();
    await d.locator("#b").click();
    expect(evs((await take(page)).msgs)).toEqual([["focus", "b", null], ["click", "b", { pointer: "mouse" }]]);
    // Detached again: the keyboard goes back silently.
    await send(page, { a: "doc", s: "x", d: "1", q: "2" }, html);
    await terminalHasKeyboard(page);
    expect(evs((await take(page)).msgs)).toEqual([]);
    await expect(d.locator("#b")).toBeDisabled();
  });
});
