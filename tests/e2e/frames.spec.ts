// The frames made ahead (src/frames.ts): a program and a user can't tell a
// surface in one from a surface in a new one.

import { expect, test, type Page } from "@playwright/test";
import { cmd, open, send, surface, write } from "./helpers.ts";

/** The empty frames in the page: beside the cells, and in the stage. */
const spares = (page: Page) =>
  page.evaluate(() => {
    const of = (sel: string) => [...document.querySelectorAll(`${sel} > div:not([class])`)].filter((b) => b.querySelector(":scope > iframe"));
    const all = [...of(".hotty-layer"), ...of(".hotty-motion")];
    return { cells: of(".hotty-layer").length, stage: of(".hotty-motion").length, shown: all.filter((b) => (b as HTMLElement).checkVisibility()).length };
  });
const ready = (page: Page, cells: number, stage: number) => expect.poll(() => spares(page), { timeout: 10_000 }).toEqual({ cells, stage, shown: 0 });
/** Long enough for spares, if any were wanted. */
const rest = (page: Page) => page.waitForTimeout(1200);

/** `n` surfaces at one go. */
const many = (names: string[]) =>
  names.map((s) => cmd({ a: "doc", s }, `<p>${s}</p>`) + cmd({ a: "place", s, c: "10", r: "3", C: "1" })).join("");
const sources = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => cmd({ a: "doc", s: `src${from + i}`, source: "scene", c: "20", r: "10" }, "<p>x</p>")).join("");

async function start(page: Page, query = "?pty=0", v = "0.11,0.12,0.13") {
  await open(page, query);
  await write(page, "\x1b[?1049h\x1b[H");
  await send(page, { a: "q", v });
}

test("a page has no frames ahead before its program shows several surfaces at one go, nor for one at a time", async ({ page }) => {
  await start(page);
  await rest(page);
  await ready(page, 0, 0);
  await write(page, many(["a"]));
  await page.waitForTimeout(600);
  await write(page, many(["b"]));
  await rest(page);
  await ready(page, 0, 0);
});

test("beside the cells there are as many as came at one go, and never more than 4", async ({ page }) => {
  await start(page);
  await write(page, many(["a", "b"]));
  await ready(page, 2, 0);
  await write(page, many(["c", "d", "e", "f", "g", "h"]));
  await ready(page, 4, 0);
});

test("in the stage there are as many as sources wait to be shown, and never more than 16; ending the session's motion lets them go", async ({ page }) => {
  await start(page);
  await send(page, { a: "doc", s: "scene" }, "<p></p>");
  await write(page, sources(0, 3));
  await ready(page, 0, 3);
  await write(page, sources(3, 20));
  await ready(page, 0, 16);
  await send(page, { a: "q", v: "0.12" });
  await rest(page);
  await ready(page, 0, 0);
});

test("spares=0 makes none ahead, and an 0.12 session gets none", async ({ page }) => {
  await start(page, "?pty=0&spares=0");
  await write(page, many(["a", "b", "c"]));
  await rest(page);
  await ready(page, 0, 0);
  await start(page, "?pty=0", "0.12");
  await write(page, many(["a", "b", "c"]));
  await rest(page);
  await ready(page, 0, 0);
});

test("a program that never stops sending has them too, idle periods or none", async ({ page }) => {
  await page.addInitScript(() => delete (window as { requestIdleCallback?: unknown }).requestIdleCallback);
  await start(page);
  await write(page, many(["a", "b", "c"]));
  await page.evaluate((d) => void setInterval(() => window.hotty.write(d), 100), cmd({ a: "doc", s: "a" }, "<p>again</p>"));
  await ready(page, 3, 0);
});

test("a page that is not seen lets them go, and has them again once it is", async ({ page }) => {
  await start(page);
  await write(page, many(["a", "b", "c"]));
  await ready(page, 3, 0);
  const see = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await see(true);
  await ready(page, 0, 0);
  await see(false);
  await ready(page, 3, 0);
});

test("one taken from as many as wanted is made again, though nothing else comes", async ({ page }) => {
  await start(page);
  await write(page, many(["a", "b", "c"]));
  await ready(page, 3, 0);
  await page.waitForTimeout(600);
  await write(page, many(["d"]));
  await expect(surface(page, "d").locator("p")).toHaveText("d");
  await rest(page);
  await ready(page, 3, 0);
});

test("surfaces at one z stack in the order they were made, past the spares and after new ones", async ({ page }) => {
  await start(page);
  const names = Array.from({ length: 7 }, (_, i) => `s${i}`);
  const first = ["w", "x", "y", "z"];
  await write(page, many(first) + first.map((s) => cmd({ a: "del", s })).join(""));
  await ready(page, 4, 0);
  for (const [i, s] of names.entries()) {
    if (i === 5) await ready(page, 4, 0);
    await send(page, { a: "doc", s }, `<p>${s}</p>`);
    await send(page, { a: "place", s, c: "10", r: "3", C: "1" });
  }
  const order = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".hotty-layer > .hotty-surface")].map((b) => b.dataset.surface));
  expect(order).toEqual(names);
  await expect(surface(page, "s6").locator("p")).toHaveText("s6");
});

test("a surface in a frame made before the theme changed has the new theme and the frame's policy", async ({ page }) => {
  await start(page);
  await write(page, many(["a", "b"]));
  await ready(page, 2, 0);
  // The engine's own: WebKit's has allow-scripts (its bug 218086).
  const sandbox = await page.evaluate(() => document.querySelector('[data-surface="a"] > iframe')!.getAttribute("sandbox"));
  await page.evaluate(() => {
    const t = (window.hotty as unknown as { term: { options: { theme: object } } }).term;
    t.options.theme = { background: "#fafafa", foreground: "#102030" };
  });
  await page.waitForTimeout(200);
  await send(page, { a: "doc", s: "late" }, "<p id=p>late</p><img src='/leak/spare'>");
  await send(page, { a: "place", s: "late", c: "10", r: "3", C: "1" });
  await expect(surface(page, "late").locator("#p")).toHaveCSS("color", "rgb(16, 32, 48)");
  const made = await page.evaluate(() => {
    const f = document.querySelector<HTMLIFrameElement>('[data-surface="late"] > iframe')!;
    return { scheme: f.style.colorScheme, csp: f.contentDocument!.querySelector("meta[http-equiv]")!.getAttribute("content"), sandbox: f.getAttribute("sandbox"), title: f.title };
  });
  expect(made.scheme).toBe("light");
  expect(made.csp).toContain("script-src 'none'");
  expect(made.sandbox).toBe(sandbox);
  expect(made.title).toBe("hotty surface late");
});
