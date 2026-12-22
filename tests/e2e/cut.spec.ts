// Cutting, pasting and undo in a text field (SPEC §10.2, §11): a cut puts
// the selection on the clipboard and deletes it, a paste types the
// clipboard, each is an edit undo takes back, and with nothing to cut the
// key is the program's. The vectors check the history's runs.
import { expect, type Page, test } from "@playwright/test";
import { open, send, surface, take } from "./helpers.ts";

// super+v pastes too: a key the browser pastes nothing with, where `mod` is
// ctrl (SPEC §10.4).
const DOC = `<div data-keys-inner="super+v=paste"><input id=i data-on=input value="one two"><textarea id=a data-on=input></textarea><input id=pw type=password value=secret></div>`;

/** The page with a surface `k`, its field `i` focused, and the clipboard a
 * list the test reads and a text it gives. */
async function setup(page: Page) {
  await open(page, "?pty=0");
  await page.evaluate(() => {
    const w = window as unknown as { copied: string[]; clip: string };
    w.copied = [];
    w.clip = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (t: string) => void w.copied.push(t),
        readText: async () => w.clip,
      },
    });
  });
  await send(page, { a: "doc", s: "k", q: "2" }, DOC);
  await send(page, { a: "place", s: "k", c: "40", r: "8", q: "2" });
  await send(page, { a: "focus", s: "k", t: "i", q: "2" });
  await take(page);
}

const copied = (page: Page) => page.evaluate(() => (window as unknown as { copied: string[] }).copied.splice(0));
const clip = (page: Page, t: string) => page.evaluate((t) => void ((window as unknown as { clip: string }).clip = t), t);
const value = (page: Page, id: string) => surface(page, "k").locator(`#${id}`).inputValue();
const inputs = async (page: Page) =>
  (await take(page)).msgs.filter((m) => m.get("e") === "input").map((m) => (m.body as { value?: string } | null)?.value);

test("Control+x cuts the selection, and with nothing selected reaches the program", async ({ page }) => {
  await setup(page);
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+x");
  expect(await copied(page)).toEqual(["one two"]);
  expect(await value(page, "i")).toBe("");
  expect(await inputs(page)).toEqual([""]);

  await page.keyboard.press("Control+x");
  expect(await copied(page)).toEqual([]);
  expect((await take(page)).raw).toBe("\x18");

  // Undo puts it back.
  await page.keyboard.press("Control+z");
  expect(await value(page, "i")).toBe("one two");
  expect(await inputs(page)).toEqual(["one two"]);
});

test("a password field has no cut", async ({ page }) => {
  await setup(page);
  await send(page, { a: "focus", s: "k", t: "pw", q: "2" });
  await page.keyboard.press("Control+a");
  await take(page);
  await page.keyboard.press("Control+x");
  expect(await copied(page)).toEqual([]);
  expect((await take(page)).raw).toBe("\x18");
});

test("a key bound to paste that the browser does not paste with (Meta+v) types the clipboard, an input without its line breaks, and undo takes it back", async ({ page }) => {
  await setup(page);
  await page.keyboard.press("End");
  await clip(page, " three\nfour");
  await page.keyboard.press("Meta+v");
  await expect.poll(() => value(page, "i")).toBe("one two threefour");
  expect((await take(page)).raw).toBe("");

  await send(page, { a: "focus", s: "k", t: "a", q: "2" });
  await page.keyboard.press("Meta+v");
  await expect.poll(() => value(page, "a")).toBe(" three\nfour");

  await page.keyboard.press("Control+z");
  expect(await value(page, "a")).toBe("");
  await page.keyboard.press("Control+y");
  expect(await value(page, "a")).toBe(" three\nfour");
});

test("Control+v is left to the browser's own paste, and the program hears nothing", async ({ page }) => {
  await setup(page);
  // The browser's paste reads the system's clipboard, which navigator's stub
  // does not hold, so the element with the keyboard stops that paste. What
  // the addon leaves to the browser is the key: a keydown not prevented once
  // its handlers have run, in the surface's field, or where the browser
  // keeps the keyboard in the page, xterm.js's textarea (headless Chromium
  // delivers no keydown for the v there, and no paste). The stub, read only
  // by a paste of the addon's own, which this key makes none of, is never
  // read.
  await clip(page, "SENTINEL");
  await page.evaluate(() => {
    const w = window as unknown as { reads: number; clip: string };
    w.reads = 0;
    const read = navigator.clipboard.readText.bind(navigator.clipboard);
    Object.defineProperty(navigator.clipboard, "readText", { configurable: true, value: () => (w.reads++, read()) });
  });
  const watch = () => {
    const w = window as unknown as { seen: { key: string; prevented: boolean }[]; pastes: number };
    w.seen = [];
    w.pastes = 0;
    const el = document.activeElement;
    if (!el || el.localName === "iframe") return;
    el.addEventListener("keydown", (e) => w.seen.push({ key: (e as KeyboardEvent).key, prevented: e.defaultPrevented }));
    el.addEventListener("paste", (e) => {
      w.pastes++;
      e.preventDefault();
    });
  };
  await page.evaluate(watch);
  await surface(page, "k").locator("#i").evaluate(watch);
  await page.keyboard.press("Control+v");
  const read = () => {
    const w = window as unknown as { seen: { key: string; prevented: boolean }[]; pastes: number };
    return { v: w.seen.filter((k) => k.key === "v"), pastes: w.pastes };
  };
  const [top, inner] = [await page.evaluate(read), await surface(page, "k").locator("#i").evaluate(read)];
  const vs = [...top.v, ...inner.v];
  expect(vs.length).toBeLessThanOrEqual(1);
  expect(vs.filter((k) => k.prevented)).toEqual([]);
  expect(top.pastes + inner.pastes).toBeLessThanOrEqual(vs.length);
  expect(await page.evaluate(() => (window as unknown as { reads: number }).reads)).toBe(0);
  expect((await take(page)).raw).toBe("");
  expect(await value(page, "i")).toBe("one two");
});
