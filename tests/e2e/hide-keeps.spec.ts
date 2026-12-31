// A hidden surface's document stays as it is, with what the user did in it
// (SPEC §5.4): where its scrollers stand, an open <details>, a half-typed
// field, a selection. Placed again it shows that in its first frame, and
// says `view` only where what is in view differs from what the program
// last heard (§9.5). The add-on parks a hidden surface's box with
// `display: none`, as it does one whose line left the screen, and an
// engine may drop a frame's layout with it, so each engine answers for
// itself. Chromium drops the root's offsets once the document has grown
// in that state.
import { expect, test, type Page } from "@playwright/test";
import { cmd, delta, open, send, surface, take, write } from "./helpers.ts";

const BOX = '.hotty-surface[data-surface="s"]';
const row = (p: string, i: number) =>
  `<div id=${p}${i} data-on=view style="height:20px;background:rgb(${p === "b" ? `${10 + 4 * i},60,200` : `200,${10 + 4 * i},60`})"></div>`;
const rows = (p: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => row(p, from + i)).join("");
const STYLE = `<style>body{margin:0}</style>`;
const INNER = `<div id=box style="height:120px;overflow-y:auto">${rows("b", 60)}</div>`;
const DOCS = {
  root: `${STYLE}<div id=list>${rows("b", 60)}</div>`,
  box: `${STYLE}${INNER}`,
  both: `${STYLE}${INNER}<div id=list>${rows("g", 40)}</div>`,
} as const;
type Kind = keyof typeof DOCS;
type At = { root: number; box: number };

/** Where the scrollers stand, read in the surface's own frame. */
const at = (page: Page): Promise<At> =>
  surface(page, "s")
    .locator("html")
    .evaluate(() => ({ root: document.scrollingElement!.scrollTop, box: document.getElementById("box")?.scrollTop ?? -1 }));

type Drawn = { shown: boolean; root: number; box: number; open: boolean | null; value: string | null; sel: [number, number] | null };

/** Writes `data` to the terminal, or scrolls it to a line of its buffer,
 * and notes, at each of the next frames the page draws, whether the
 * surface's box is shown and how its document stands: read before the frame
 * is painted, so the first one in which the box is shown is the first frame
 * the user sees of it. */
const sample = (page: Page, data: string | number, frames = 16): Promise<Drawn[]> =>
  page.evaluate(
    ([d, sel, n]) =>
      new Promise<Drawn[]>((resolve) => {
        const box = document.querySelector(sel as string) as HTMLElement;
        const out: Drawn[] = [];
        const read = () => {
          const doc = box.querySelector("iframe")!.contentDocument!;
          const f = doc.getElementById("f") as HTMLInputElement | null;
          const t = doc.getElementById("t") as HTMLTextAreaElement | null;
          const style = getComputedStyle(box);
          out.push({
            shown: style.display !== "none" && style.visibility !== "hidden",
            root: doc.scrollingElement!.scrollTop,
            box: doc.getElementById("box")?.scrollTop ?? -1,
            open: (doc.getElementById("d") as HTMLDetailsElement | null)?.open ?? null,
            value: f?.value ?? null,
            sel: t ? [t.selectionStart, t.selectionEnd] : null,
          });
          if (out.length < (n as number)) requestAnimationFrame(read);
          else resolve(out);
        };
        if (typeof d === "string") window.hotty.write(d);
        else (window.hotty.term as unknown as { scrollToLine(line: number): void }).scrollToLine(d);
        requestAnimationFrame(read);
      }),
    [data, BOX, frames] as const,
  );

const views = async (page: Page) =>
  (await take(page)).msgs
    .filter((m) => m.get("a") === "ev" && m.get("e") === "view")
    .map((m) => {
      const b = m.body as { in: Record<string, unknown>; end: boolean };
      const ids = Object.keys(b.in);
      return `${ids[0] ?? "-"}..${ids.at(-1) ?? "-"} (${ids.length}) end ${b.end}`;
    });

/** The user's wheel over a point of the surface, until what it scrolls
 * rests. An engine may keep a wheel to the scroller that the one before it
 * moved, for a moment after: a wheel that moved nothing is turned again. */
async function wheel(page: Page, y: number, dy: number, read: () => Promise<number>) {
  const r = (await page.locator(BOX).boundingBox())!;
  const turn = async () => {
    await page.mouse.move(r.x + 60, r.y + y);
    for (let left = dy; left > 0; left -= 400) await page.mouse.wheel(0, Math.min(left, 400));
  };
  await turn();
  let last = -1;
  await expect
    .poll(async () => {
      const now = await read();
      if (now === 0 && last === 0) await turn();
      const rests = now === last && now > 0;
      last = now;
      return rests;
    }, { timeout: 20_000 })
    .toBe(true);
}

for (const kind of ["root", "box", "both"] as Kind[]) {
  for (const pos of ["middle", "end"] as const) {
    for (const after of ["the same size", "another size", "rows added while hidden"] as const) {
      test(`${kind} scrolled to the ${pos}, hidden, placed at ${after}: the scrollers stand where they stood`, async ({ page, browserName }) => {
        await open(page, "?pty=0");
        await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, DOCS[kind]);
        await send(page, { a: "place", s: "s", c: "40", r: "12", q: "2" });
        await expect(surface(page, "s").locator("#b0")).toBeVisible();
        const far = pos === "middle" ? 300 : 4000;
        if (kind !== "root") await wheel(page, 40, far, async () => (await at(page)).box);
        if (kind !== "box") {
          const h = (await page.locator(BOX).boundingBox())!.height;
          await wheel(page, h - 20, kind === "both" && pos === "middle" ? 60 : far, async () => (await at(page)).root);
        }
        await page.waitForTimeout(300);
        const before = await at(page);
        const told = await views(page);
        await send(page, { a: "hide", s: "s", q: "2" });
        await expect(page.locator(BOX)).toBeHidden();
        await page.waitForTimeout(100);
        if (after === "rows added while hidden") {
          const [t, p, from] = kind === "root" ? ["list", "b", 60] : kind === "box" ? ["box", "b", 60] : ["list", "g", 40];
          await delta(page, { s: "s" }, { op: "append", t: t as string, v: rows(p as string, 2, from as number) });
          await page.waitForTimeout(100);
        }
        const hidden = await at(page);
        await take(page);
        const all = await sample(page, cmd({ a: "place", s: "s", c: "40", r: after === "another size" ? "9" : "12", q: "2" }));
        await expect(page.locator(BOX)).toBeVisible();
        await page.waitForTimeout(400);
        const frames = all.filter((f) => f.shown);
        const first = frames[0] && { root: frames[0].root, box: frames[0].box };
        const moved = frames.filter((f) => f.root !== before.root || f.box !== before.box).length;
        const later = await at(page);
        const heard = await views(page);
        console.log(
          `HK ${browserName} | ${kind} ${pos} | ${after} | before ${JSON.stringify(before)} | hidden ${JSON.stringify(hidden)} | first frame ${JSON.stringify(first)} | ` +
            `frames ${frames.length} of ${all.length}, not as before ${moved} | later ${JSON.stringify(later)} | view before the hide: ${told.at(-1) ?? "none"} | view at the place: ${heard.join(" ; ") || "none"}`,
        );
        expect.soft(before.root + before.box, "the wheel scrolled").toBeGreaterThan(0);
        expect.soft(first, "the first frame drawn after the place").toEqual(before);
        expect.soft(moved, "frames after the place that stand elsewhere").toBe(0);
        expect.soft(later, "at rest after the place").toEqual(before);
        if (after === "the same size") expect.soft(heard, "nothing in view differs from what the program heard").toEqual([]);
        // Rows added below what is in view change it only where the end was in view.
        if (after === "rows added while hidden") {
          const top = (v?: string) => v?.split("..")[0];
          if (pos === "middle") expect.soft(heard, "the rows were added out of view").toEqual([]);
          for (const v of heard) expect.soft(top(v), "no view from elsewhere").toBe(top(told.at(-1)));
        }
      });
    }
  }
}

test("an open <details>, a half-typed field and a selection stay through a hide and a place", async ({ page, browserName }) => {
  await open(page, "?pty=0");
  const doc =
    `${STYLE}<details id=d><summary id=sum>more</summary><div id=in data-on=view style="height:40px">inside</div></details>` +
    `<input id=f data-on=input><br><textarea id=t data-on=input>Water bed 3 today</textarea>`;
  await send(page, { a: "doc", s: "s", q: "2" }, doc);
  await send(page, { a: "place", s: "s", c: "40", r: "12", q: "2" });
  const s = surface(page, "s");
  await s.locator("#sum").click();
  await expect.poll(() => s.locator("#d").evaluate((d) => (d as HTMLDetailsElement).open)).toBe(true);
  await s.locator("#f").click();
  await page.keyboard.type("abc");
  await expect.poll(() => s.locator("#f").evaluate((f) => (f as HTMLInputElement).value)).toBe("abc");
  await s.locator("#t").click();
  await page.keyboard.press("Control+Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
  const sel = () => s.locator("#t").evaluate((t) => [(t as HTMLTextAreaElement).selectionStart, (t as HTMLTextAreaElement).selectionEnd]);
  await expect.poll(sel).toEqual([0, 5]);
  await send(page, { a: "hide", s: "s", q: "2" });
  await expect(page.locator(BOX)).toBeHidden();
  await page.waitForTimeout(100);
  const frames = (await sample(page, cmd({ a: "place", s: "s", c: "40", r: "12", q: "2" }))).filter((f) => f.shown);
  await expect(page.locator(BOX)).toBeVisible();
  const want = { open: true, value: "abc", sel: [0, 5] };
  const got = frames.map((f) => ({ open: f.open, value: f.value, sel: f.sel }));
  console.log(`HK ${browserName} | state | first frame ${JSON.stringify(got[0])} | frames ${got.length}, not as before ${got.filter((g) => JSON.stringify(g) !== JSON.stringify(want)).length}`);
  expect.soft(got[0], "the first frame drawn after the place").toEqual(want);
  expect.soft(got.at(-1), "at rest after the place").toEqual(want);
  // And typing goes on where it stood: the field first, then over the selection.
  await send(page, { a: "focus", s: "s", t: "f", q: "2" });
  await page.keyboard.type("d");
  await expect.poll(() => s.locator("#f").evaluate((f) => (f as HTMLInputElement).value)).toBe("abcd");
  await send(page, { a: "focus", s: "s", t: "t", q: "2" });
  await page.keyboard.type("q");
  await expect.poll(() => s.locator("#t").evaluate((t) => (t as HTMLTextAreaElement).value)).toBe("q bed 3 today");
});

const PLACE = { a: "place", s: "s", c: "40", r: "12", q: "2" };

/** A document whose root scrolls, placed and wheeled down: where it stands. */
async function scrolledRoot(page: Page, lines = 0): Promise<number> {
  await open(page, "?pty=0");
  if (lines) await write(page, Array.from({ length: lines }, (_, i) => `line ${i}`).join("\r\n") + "\r\n");
  await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, DOCS.root);
  await send(page, PLACE);
  await expect(surface(page, "s").locator("#b0")).toBeVisible();
  await wheel(page, 100, 300, async () => (await at(page)).root);
  await page.waitForTimeout(300);
  await take(page);
  return (await at(page)).root;
}

const grow = async (page: Page, from: number) => {
  await delta(page, { s: "s" }, { op: "append", t: "list", v: rows("b", 2, from) });
  await page.waitForTimeout(100);
};

const hide = async (page: Page) => {
  await send(page, { a: "hide", s: "s", q: "2" });
  await expect(page.locator(BOX)).toBeHidden();
  await page.waitForTimeout(100);
};

/** Where the root stands in each frame drawn of the surface, from an act on. */
const roots = async (page: Page, act: string | number) => (await sample(page, act)).filter((f) => f.shown).map((f) => f.root);

test("hidden twice in a row, its document growing each time, a root stands where it stood", async ({ page }) => {
  const before = await scrolledRoot(page);
  for (const from of [60, 62]) {
    await hide(page);
    await grow(page, from);
    expect(new Set(await roots(page, cmd(PLACE))), `after ${from} rows`).toEqual(new Set([before]));
    await expect(page.locator(BOX)).toBeVisible();
    expect(await views(page)).toEqual([]);
  }
});

test("a reveal to a hidden surface scrolls nothing (SPEC §6.1), and its root stands where it stood", async ({ page }) => {
  const before = await scrolledRoot(page);
  await hide(page);
  await grow(page, 60);
  await delta(page, { s: "s" }, { op: "reveal", t: "b40", v: "start" });
  expect(new Set(await roots(page, cmd(PLACE)))).toEqual(new Set([before]));
});

test("a document sent anew to a hidden surface starts at its top", async ({ page }) => {
  await scrolledRoot(page);
  await hide(page);
  await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, `${STYLE}<div id=list>${rows("g", 60)}</div>`);
  expect(new Set(await roots(page, cmd(PLACE)))).toEqual(new Set([0]));
  await expect(surface(page, "s").locator("#g0")).toBeVisible();
  // From the first row on. How many are in view is the terminal's font's to say.
  const heard = await views(page);
  expect(heard).toHaveLength(1);
  expect(heard[0]).toMatch(/^g0\.\.g\d+ \(\d+\) end false$/);
});

type Buffer = { buffer: { active: { baseY: number } }; scrollToLine(line: number): void };
const outOfView = async (page: Page): Promise<number> => {
  const bottom = await page.evaluate(() => (window.hotty.term as unknown as Buffer).buffer.active.baseY);
  await page.evaluate(() => (window.hotty.term as unknown as Buffer).scrollToLine(0));
  await expect(page.locator(BOX)).toBeHidden();
  await page.waitForTimeout(100);
  return bottom;
};

test("a surface scrolled out of view, its document growing meanwhile, comes back with its root where it stood", async ({ page }) => {
  const before = await scrolledRoot(page, 100);
  const bottom = await outOfView(page);
  await grow(page, 60);
  expect(new Set(await roots(page, bottom))).toEqual(new Set([before]));
  await expect(page.locator(BOX)).toBeVisible();
  expect(await views(page)).toEqual([]);
});

test("a reveal to a surface scrolled out of view, its document growing meanwhile, is where it comes back", async ({ page }) => {
  const before = await scrolledRoot(page, 100);
  const bottom = await outOfView(page);
  await grow(page, 60);
  await delta(page, { s: "s" }, { op: "reveal", t: "b40", v: "start" });
  await page.waitForTimeout(100);
  const stood = new Set(await roots(page, bottom));
  expect(stood).toEqual(new Set([800]));
  expect(before).not.toBe(800);
});
