// The frames made ahead (src/frames.ts): a program and a user can't tell a
// surface in one from a surface in a new one.

import { expect, test, type Page } from "@playwright/test";
import { open, send, surface, write } from "./helpers.ts";

/** The empty frames in the page: beside the cells, and in the stage. */
const spares = (page: Page) =>
  page.evaluate(() => {
    const of = (sel: string) => [...document.querySelectorAll(`${sel} > div:not([class])`)].filter((b) => b.querySelector(":scope > iframe"));
    const all = [...of(".hotty-layer"), ...of(".hotty-motion")];
    return { cells: of(".hotty-layer").length, stage: of(".hotty-motion").length, shown: all.filter((b) => (b as HTMLElement).checkVisibility()).length };
  });
const ready = (page: Page) => expect.poll(() => spares(page), { timeout: 10_000 }).toEqual({ cells: 4, stage: 16, shown: 0 });

async function start(page: Page, query = "?pty=0", v = "0.11,0.12,0.13") {
  await open(page, query);
  await write(page, "\x1b[?1049h\x1b[H");
  await send(page, { a: "q", v });
}

test("a session with motion has unseen frames ready, one without has none, and ending it lets the stage's go", async ({ page }) => {
  await start(page, "?pty=0", "0.12");
  await page.waitForTimeout(400);
  expect(await spares(page)).toEqual({ cells: 0, stage: 0, shown: 0 });
  await send(page, { a: "q", v: "0.13" });
  await ready(page);
  await send(page, { a: "q", v: "0.12" });
  expect((await spares(page)).stage).toBe(0);
});

test("spares=0 makes none ahead", async ({ page }) => {
  await start(page, "?pty=0&spares=0");
  await page.waitForTimeout(400);
  expect(await spares(page)).toEqual({ cells: 0, stage: 0, shown: 0 });
});

test("surfaces at one z stack in the order they were made, past the spares and after new ones", async ({ page }) => {
  await start(page);
  await ready(page);
  const names = Array.from({ length: 7 }, (_, i) => `s${i}`);
  for (const [i, s] of names.entries()) {
    if (i === 6) await expect.poll(async () => (await spares(page)).cells).toBe(4);
    await send(page, { a: "doc", s }, `<p>${s}</p>`);
    await send(page, { a: "place", s, c: "10", r: "3", C: "1" });
  }
  const order = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".hotty-layer > .hotty-surface")].map((b) => b.dataset.surface));
  expect(order).toEqual(names);
  await expect(surface(page, "s6").locator("p")).toHaveText("s6");
});

test("a surface in a frame made before the theme changed has the new theme and the frame's policy", async ({ page }) => {
  await start(page);
  await ready(page);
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
  expect(made.sandbox).toBe("allow-same-origin allow-forms");
  expect(made.title).toBe("hotty surface late");
});
