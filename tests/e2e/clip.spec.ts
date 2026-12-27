// In a document that scrolls along one axis, an element whose own
// `overflow` along the other is `auto` or `scroll` is clipped there as
// `overflow: hidden` clips it (SPEC §5.3). CSS cannot select by a computed
// value, so the addon marks those elements and looks again whenever the
// document or its style may have changed. These check the marks: which
// elements carry one after each kind of change, and what finding them costs.
import { expect, test, type Page } from "@playwright/test";
import { delta, open, send, surface } from "./helpers.ts";

const CLIP = "data-xterm-hotty-clip";

const SHEET =
  `body{margin:0} div{height:20px}` +
  `.auto{overflow:auto} .xscroll{overflow-x:scroll} .yauto{overflow-y:auto} .hidden{overflow:hidden} .yscroll{overflow-y:scroll;overflow-x:visible}` +
  `.wide .inner{overflow:auto} .on + .next{overflow:auto} .has:has(.flag){overflow:auto}`;
const BODY =
  `<div id=a class=auto>a</div><div id=b class=xscroll>b</div><div id=c class=yauto>c</div><div id=d class=hidden>d</div><div id=e>e</div>` +
  `<div id=anc><div id=inner class=inner>inner</div></div>` +
  `<div id=prev>prev</div><div id=next class=next>next</div>` +
  `<div id=has class=has><span id=child>child</span></div>` +
  `<div id=list></div>`;
const DOC = `<style>${SHEET}</style>${BODY}`;

async function shown(page: Page, scroll: string, pairs: Record<string, string> = {}) {
  await open(page, "?pty=0");
  await send(page, { a: "doc", s: "s", scroll, q: "2", ...pairs }, DOC);
  await send(page, { a: "place", s: "s", c: "30", r: "10", q: "2" });
  await expect(surface(page, "s").locator("#a")).toBeVisible();
}

/** The marked elements' ids, in document order. */
const marks = (page: Page) =>
  surface(page, "s")
    .locator("html")
    .evaluate((root, attr) => Array.from(root.querySelectorAll(`[${attr}]`), (el) => el.id || el.localName), CLIP);

/** What the marks have to be: the elements of the body whose own overflow
 * along `prop` is auto or scroll, read with every mark off. The marks are
 * put back as they were. */
const owed = (page: Page, prop: "overflowX" | "overflowY") =>
  surface(page, "s")
    .locator("html")
    .evaluate(
      (root, [attr, prop]) => {
        const marked = Array.from(root.querySelectorAll(`[${attr}]`));
        for (const el of marked) el.removeAttribute(attr!);
        const body = root.ownerDocument.body;
        const all = [body, ...Array.from(body.querySelectorAll("*"))];
        const out = all.filter((el) => /auto|scroll/.test(getComputedStyle(el)[prop as "overflowX"])).map((el) => el.id || el.localName);
        for (const el of marked) el.setAttribute(attr!, "");
        return out;
      },
      [CLIP, prop],
    );

/** The marks are the elements that owe one, and each is clipped. */
async function agree(page: Page, want: string[], prop: "overflowX" | "overflowY" = "overflowX") {
  expect(await marks(page)).toEqual(want);
  expect(await owed(page, prop)).toEqual(want);
  for (const id of want) {
    expect(await surface(page, "s").locator(`#${id}`).evaluate((el, prop) => getComputedStyle(el)[prop as "overflowX"], prop)).toBe("hidden");
  }
}

test("scroll=1 marks what scrolls across by its own style, whichever property says so; scroll=2 what scrolls down", async ({ page }) => {
  await shown(page, "1");
  await agree(page, ["a", "b", "c"]);
  // The document is as the program wrote it.
  const inspected = await page.evaluate(() => (window.hotty as unknown as { addon: { inspect(s: string, id: string): { attrs: object } } }).addon.inspect("s", "a"));
  expect(inspected.attrs).toEqual({ id: "a", class: "auto" });
  await send(page, { a: "doc", s: "s", scroll: "2", q: "2" }, DOC);
  await agree(page, ["a", "b", "c"], "overflowY");
});

test("scroll=3 and no scroll mark nothing, and a document that follows one with marks starts without them", async ({ page }) => {
  await shown(page, "1");
  await agree(page, ["a", "b", "c"]);
  await send(page, { a: "doc", s: "s", scroll: "3", q: "2" }, DOC);
  expect(await marks(page)).toEqual([]);
  expect(await surface(page, "s").locator("#a").evaluate((el) => getComputedStyle(el).overflowX)).toBe("auto");
  await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, DOC);
  await agree(page, ["a", "b", "c"]);
  await send(page, { a: "doc", s: "s", q: "2" }, DOC);
  expect(await marks(page)).toEqual([]);
});

test("a delta that changes a class on an ancestor, on a sibling, or what :has() sees marks and unmarks what the rule reaches", async ({ page }) => {
  await shown(page, "1");
  await delta(page, { s: "s" }, { op: "attr", t: "anc", k: "class", v: "wide" });
  await agree(page, ["a", "b", "c", "inner"]);
  await delta(page, { s: "s" }, { op: "unattr", t: "anc", k: "class" });
  await agree(page, ["a", "b", "c"]);
  await delta(page, { s: "s" }, { op: "attr", t: "prev", k: "class", v: "on" });
  await agree(page, ["a", "b", "c", "next"]);
  await delta(page, { s: "s" }, { op: "unattr", t: "prev", k: "class" });
  await agree(page, ["a", "b", "c"]);
  await delta(page, { s: "s" }, { op: "attr", t: "child", k: "class", v: "flag" });
  await agree(page, ["a", "b", "c", "has"]);
  await delta(page, { s: "s" }, { op: "remove", t: "child" });
  await agree(page, ["a", "b", "c"]);
});

test("a delta that adds a style sheet, or takes one away, marks and unmarks by it", async ({ page }) => {
  await shown(page, "1");
  await delta(page, { s: "s" }, { op: "append", t: "list", v: `<style id=st>#e{overflow:auto} #a{overflow:visible}</style>` });
  await agree(page, ["b", "c", "e"]);
  await delta(page, { s: "s" }, { op: "remove", t: "st" });
  await agree(page, ["a", "b", "c"]);
});

test("a delta that adds a scroller marks it, and one that removes the last leaves no mark", async ({ page }) => {
  await shown(page, "1");
  await delta(page, { s: "s" }, { op: "append", t: "list", v: `<div id=n style="overflow:auto"><p id=p style="overflow-x:scroll">p</p></div>` });
  await agree(page, ["a", "b", "c", "n", "p"]);
  await delta(page, { s: "s" }, { op: "remove", t: "n" });
  await agree(page, ["a", "b", "c"]);
  for (const t of ["a", "b", "c"]) await delta(page, { s: "s" }, { op: "remove", t });
  await agree(page, []);
  // And a scroller again, in a document that had none left.
  await delta(page, { s: "s" }, { op: "attr", t: "e", k: "style", v: "overflow:scroll" });
  await agree(page, ["e"]);
});

test("a delta that changes a marked element's own overflow unmarks it when it no longer scrolls across, and not before", async ({ page }) => {
  await shown(page, "1");
  await delta(page, { s: "s" }, { op: "attr", t: "a", k: "style", v: "overflow:visible" });
  await agree(page, ["b", "c"]);
  expect(await surface(page, "s").locator("#a").evaluate((el) => getComputedStyle(el).overflowX)).toBe("visible");
  // Down only: across it still computes to auto, so it stays marked.
  await delta(page, { s: "s" }, { op: "attr", t: "a", k: "style", v: "overflow-x:visible;overflow-y:auto" });
  await agree(page, ["a", "b", "c"]);
  await delta(page, { s: "s" }, { op: "attr", t: "a", k: "style", v: "overflow:hidden" });
  await agree(page, ["b", "c"]);
  await delta(page, { s: "s" }, { op: "unattr", t: "a", k: "style" });
  await agree(page, ["a", "b", "c"]);
  // By its class too.
  await delta(page, { s: "s" }, { op: "attr", t: "b", k: "class", v: "hidden" });
  await agree(page, ["a", "c"]);
});

test("a detached surface keeps its marks right through a delta, and through its detaching", async ({ page }) => {
  await shown(page, "1", { d: "1" });
  await agree(page, ["a", "b", "c"]);
  await delta(page, { s: "s" }, { op: "attr", t: "anc", k: "class", v: "wide" });
  await agree(page, ["a", "b", "c", "inner"]);
  await delta(page, { s: "s" }, { op: "attr", t: "a", k: "style", v: "overflow:visible" });
  await agree(page, ["b", "c", "inner"]);
  // One that is detached later.
  await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, DOC);
  await agree(page, ["a", "b", "c"]);
  await send(page, { a: "detach", s: "s", q: "2" });
  await agree(page, ["a", "b", "c"]);
  await delta(page, { s: "s" }, { op: "unattr", t: "c", k: "class" });
  await agree(page, ["a", "b"]);
});

test("a child that inherits its overflow from a marked parent is marked with it, and loses its mark when the parent's own overflow goes", async ({ page }) => {
  await shown(page, "1");
  await delta(page, { s: "s" }, { op: "append", t: "list", v: `<div id=par class=auto><div id=kid style="overflow-x:inherit">kid</div><div id=both style="overflow:inherit">both</div></div>` });
  await agree(page, ["a", "b", "c", "par", "kid", "both"]);
  // The parent stops scrolling across: so do the children, in the same delta.
  await delta(page, { s: "s" }, { op: "attr", t: "par", k: "class", v: "hidden" });
  await agree(page, ["a", "b", "c"]);
  await delta(page, { s: "s" }, { op: "attr", t: "par", k: "class", v: "auto" });
  await agree(page, ["a", "b", "c", "par", "kid", "both"]);
  // The parent's goes and a child gets its own, in one delta.
  await delta(page, { s: "s" }, { op: "unattr", t: "par", k: "class" }, { op: "attr", t: "kid", k: "style", v: "overflow-x:scroll" });
  await agree(page, ["a", "b", "c", "kid"]);
  // And back, both children inheriting again.
  await delta(page, { s: "s" }, { op: "attr", t: "par", k: "class", v: "xscroll" }, { op: "attr", t: "kid", k: "style", v: "overflow-x:inherit" });
  await agree(page, ["a", "b", "c", "par", "kid", "both"]);
});

test("a marked element's own touch-action stays the document's, and its marks are right whatever it is", async ({ page }) => {
  await shown(page, "1");
  for (const [value, id] of [["none", "a"], ["manipulation", "b"], ["pan-x", "c"]] as const) {
    await delta(page, { s: "s" }, { op: "attr", t: id, k: "style", v: `touch-action:${value}` });
    await agree(page, ["a", "b", "c"]);
    expect(await surface(page, "s").locator(`#${id}`).evaluate((el) => getComputedStyle(el).touchAction)).toBe(value);
  }
  // One without any keeps the default: the host's holds only while it reads.
  await delta(page, { s: "s" }, { op: "attr", t: "e", k: "class", v: "auto" });
  await agree(page, ["a", "b", "c", "e"]);
  expect(await surface(page, "s").locator("#e").evaluate((el) => getComputedStyle(el).touchAction)).toBe("auto");
  expect(await surface(page, "s").locator("html").evaluate((el) => el.hasAttribute("data-xterm-hotty-unclipped"))).toBe(false);
});

// --- What finding them costs ----------------------------------------------

/** A list of `rows` rows in a scroller that is marked, as a conversation
 * is, and a field beside it in the same document. */
const LIST = (rows: number, scroller = "") =>
  `<style>body{margin:0;height:100vh;display:flex;flex-direction:column} #box{flex:1;min-height:0;overflow-y:auto;${scroller}} .row{display:flex;gap:4px} .row b{flex:none} pre{margin:0;overflow-x:auto}</style>` +
  `<div id=box>${Array.from({ length: rows }, (_, i) => `<div class=row id=r${i}><b>${i}</b><span>row ${i}</span><i>x</i></div>`).join("")}<pre id=pre>code</pre></div>` +
  `<input id=field><p id=note>note</p>`;

async function listed(page: Page, rows: number, scroller = "") {
  await open(page, "?pty=0");
  await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, LIST(rows, scroller));
  await send(page, { a: "place", s: "s", c: "40", r: "12", q: "2" });
  await expect(surface(page, "s").locator("#note")).toBeVisible();
  expect(await marks(page)).toEqual(["box", "pre"]);
}

const settled = (page: Page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30))));

/** Counts the styles read in the document from now on: `elements`, the
 * body and what it holds, and `reads`, how many since it was last asked. */
async function counting(page: Page) {
  const frame = page.locator('.hotty-surface[data-surface="s"] iframe');
  const elements = await frame.evaluate((f: HTMLIFrameElement) => {
    const win = f.contentWindow as unknown as { getComputedStyle: typeof getComputedStyle; reads: number };
    const read = win.getComputedStyle.bind(win);
    win.reads = 0;
    win.getComputedStyle = ((el: Element, pseudo?: string | null) => (win.reads++, read(el, pseudo))) as typeof getComputedStyle;
    return f.contentDocument!.body.querySelectorAll("*").length + 1;
  });
  const reads = () => frame.evaluate((f: HTMLIFrameElement) => { const w = f.contentWindow as unknown as { reads: number }; const n = w.reads; w.reads = 0; return n; });
  await settled(page);
  await reads();
  return { elements, reads };
}

test("a delta reads each element's style once, however many are marked", async ({ page }) => {
  await listed(page, 200);
  const { elements, reads } = await counting(page);
  await delta(page, { s: "s" }, { op: "attr", t: "field", k: "value", v: "one key" });
  await settled(page);
  const one = await reads();
  expect(one).toBeGreaterThanOrEqual(elements);
  expect(one).toBeLessThan(elements + 20);
});

// `reveal` and `scroll` change no node, attribute or style (SPEC §6.1), and
// a list that follows its newest line sends one with every frame it draws.
test("a delta of reveal and scroll ops alone reads no styles for the marks; one that edits as well, or would have, reads them all", async ({ page }) => {
  await listed(page, 200);
  const { elements, reads } = await counting(page);
  await delta(page, { s: "s" }, { op: "reveal", t: "r150" });
  await delta(page, { s: "s" }, { op: "reveal", t: "r10", v: "start" }, { op: "scroll", t: "box", v: "scroll-end" });
  // One that fails, too: nothing was changed.
  await delta(page, { s: "s" }, { op: "reveal", t: "nowhere" });
  await settled(page);
  expect(await reads()).toBeLessThan(60);
  expect(await marks(page)).toEqual(["box", "pre"]);
  await delta(page, { s: "s" }, { op: "reveal", t: "r5" }, { op: "text", t: "note", v: "new" });
  await settled(page);
  expect(await reads()).toBeGreaterThanOrEqual(elements);
  // What the delta holds decides, not what became of it.
  await delta(page, { s: "s" }, { op: "attr", t: "nowhere", k: "class", v: "x" }, { op: "reveal", t: "r5" });
  await settled(page);
  expect(await reads()).toBeGreaterThanOrEqual(elements);
});

test("the marks stay as they are through a delta that only reveals or scrolls, and follow the edit before it and the one after", async ({ page }) => {
  await shown(page, "1");
  await delta(page, { s: "s" }, { op: "attr", t: "anc", k: "class", v: "wide" });
  await delta(page, { s: "s" }, { op: "reveal", t: "inner" });
  await agree(page, ["a", "b", "c", "inner"]);
  await delta(page, { s: "s" }, { op: "scroll", v: "scroll-end" }, { op: "reveal", t: "a", v: "start" });
  await agree(page, ["a", "b", "c", "inner"]);
  await delta(page, { s: "s" }, { op: "reveal", t: "a" }, { op: "unattr", t: "anc", k: "class" });
  await agree(page, ["a", "b", "c"]);
  await delta(page, { s: "s" }, { op: "attr", t: "a", k: "style", v: "overflow:visible" });
  await delta(page, { s: "s" }, { op: "reveal", t: "e" });
  await agree(page, ["b", "c"]);
});

// A detached surface is looked over after each delta for what the delta may
// have added: a control, which is disabled, and a hyperlink, which is
// marked as the terminal's. Both depend on the document's nodes and
// attributes alone.
test("a detached surface's marks, controls and hyperlinks stay as they are through a delta that only reveals", async ({ page }) => {
  await shown(page, "1", { d: "1" });
  await delta(
    page,
    { s: "s" },
    { op: "append", t: "list", v: `<button id=go>go</button><a id=out target=_blank href="https://example.com/">out</a>` },
    { op: "attr", t: "anc", k: "class", v: "wide" },
  );
  const kept = async () => {
    await agree(page, ["a", "b", "c", "inner"]);
    expect(await surface(page, "s").locator("#go").evaluate((el) => el.matches(":disabled"))).toBe(true);
    expect(await surface(page, "s").locator("#out").evaluate((el) => el.hasAttribute("data-xterm-hotty-hyperlink"))).toBe(true);
  };
  await kept();
  await delta(page, { s: "s" }, { op: "reveal", t: "go" });
  await delta(page, { s: "s" }, { op: "scroll", v: "scroll-start" });
  await kept();
});

test.describe("what a small delta restyles", () => {
  /** Elements restyled while `f` runs and the frame after it is drawn, from
   * the browser's own trace. */
  async function restyled(page: Page, f: () => Promise<void>): Promise<number> {
    const browser = page.context().browser()!;
    await browser.startTracing(page, { categories: ["devtools.timeline"] });
    await f();
    await settled(page);
    const trace = JSON.parse((await browser.stopTracing()).toString()) as { traceEvents: { name: string; args?: { elementCount?: number } }[] };
    return trace.traceEvents.reduce((n, e) => n + (e.name === "UpdateLayoutTree" ? e.args?.elementCount ?? 0 : 0), 0);
  }
  const keys = async (page: Page) => {
    for (let i = 0; i < 5; i++) await delta(page, { s: "s" }, { op: "attr", t: "field", k: "value", v: `key ${i}` }, { op: "text", t: "note", v: `note ${i}` });
  };

  for (const [name, scroller] of [
    ["a list in a marked scroller", ""],
    ["one whose scroller has a touch-action of its own", "touch-action:none"],
  ] as const) {
    test(`${name}: no more elements for a long list than for a short one`, async ({ page, browserName }) => {
      test.skip(browserName !== "chromium", "the trace is Chromium's");
      const counts: number[] = [];
      for (const rows of [60, 600]) {
        await listed(page, rows, scroller);
        await settled(page);
        counts.push(await restyled(page, () => keys(page)));
        expect(await marks(page)).toEqual(["box", "pre"]);
      }
      // Five deltas of two ops: the elements they touch and the marked ones,
      // not the list. As it was, each delta restyled the whole list twice.
      expect(counts[0]).toBeLessThan(120);
      expect(counts[1]! - counts[0]!).toBeLessThan(20);
    });
  }
});

test.describe("a touch scroll under way", () => {
  test.use({ hasTouch: true });

  test("goes on while deltas come: the marked box follows the finger, and never moves across", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "touch input comes from CDP");
    await listed(page, 200);
    const box = surface(page, "s").locator("#box");
    // Something to scroll across too, were the clip to slip.
    await delta(page, { s: "s" }, { op: "attr", t: "r0", k: "style", v: "width:3000px" });
    const r = (await page.locator('.hotty-surface[data-surface="s"] iframe').boundingBox())!;
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", points: { x: number; y: number }[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
    const offsets: number[][] = [];
    await touch("touchStart", [{ x, y }]);
    for (let i = 1; i <= 12; i++) {
      await touch("touchMove", [{ x: x - i * 3, y: y - i * 6 }]);
      await delta(page, { s: "s" }, { op: "attr", t: "field", k: "value", v: `key ${i}` }, { op: "text", t: "note", v: `note ${i}` });
      await settled(page);
      offsets.push(await box.evaluate((el) => [el.scrollLeft, el.scrollTop]));
    }
    await touch("touchEnd", []);
    await cdp.detach();
    const tops = offsets.map((o) => o[1]!);
    expect(offsets.map((o) => o[0])).toEqual(offsets.map(() => 0));
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    // The finger went up 72 pixels, less the slop a pan starts after.
    expect(tops.at(-1)).toBeGreaterThan(40);
    expect(tops.at(-1)).toBeLessThanOrEqual(72);
    await expect(surface(page, "s").locator("#note")).toHaveText("note 12");
    expect(await marks(page)).toEqual(["box", "pre"]);
  });
});

// --- A style sheet that arrives after the document ------------------------

test.describe("a style sheet that loads after its document", () => {
  const BOXES = `<style>body{margin:0} div{height:20px}</style><div id=x>x</div><div id=y>y</div><div id=z>z</div>`;

  /** The marks once they are `want`, and that they are what is owed. */
  async function come(page: Page, want: string[]) {
    await expect.poll(() => marks(page)).toEqual(want);
    await agree(page, want);
  }

  test("marks what it makes scroll with no delta after it: a resource that was there, one sent later, one replaced, one deleted", async ({ page }) => {
    await open(page, "?pty=0");
    await send(page, { a: "res", id: "there", type: "text/css", q: "2" }, "#x { overflow: auto }");
    await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, `<link rel=stylesheet href=cid:there><link rel=stylesheet href=cid:late>${BOXES}`);
    await send(page, { a: "place", s: "s", c: "30", r: "6", q: "2" });
    // The sheet is the document's only a moment after the document is.
    await come(page, ["x"]);
    await send(page, { a: "res", id: "late", type: "text/css", q: "2" }, "#y { overflow-x: scroll }");
    await come(page, ["x", "y"]);
    // Replaced: what the old one marked goes, what the new one makes scroll comes.
    await send(page, { a: "res", id: "there", type: "text/css", q: "2" }, "#x { overflow: hidden } #z { overflow-y: auto }");
    await come(page, ["y", "z"]);
    // Deleted: its link waits again, and nothing loads or fails to say so.
    await send(page, { a: "del", id: "late", q: "2" });
    await come(page, ["z"]);
    await send(page, { a: "res", id: "late", type: "text/css", q: "2" }, "#y { overflow-x: scroll }");
    await come(page, ["y", "z"]);
  });

  test("a delta that only reveals, sent while a sheet loads, takes nothing from it: the marks come with the sheet", async ({ page }) => {
    await open(page, "?pty=0");
    await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, `<link rel=stylesheet href=cid:late>${BOXES}`);
    await send(page, { a: "place", s: "s", c: "30", r: "6", q: "2" });
    await delta(page, { s: "s" }, { op: "reveal", t: "y" });
    await come(page, []);
    await send(page, { a: "res", id: "late", type: "text/css", q: "2" }, "#y { overflow-x: scroll }");
    await delta(page, { s: "s" }, { op: "reveal", t: "z" });
    await come(page, ["y"]);
  });

  test("so does a sheet a style element imports, and one a delta's link brings", async ({ page }) => {
    await open(page, "?pty=0");
    await send(page, { a: "res", id: "inner", type: "text/css", q: "2" }, "#x { overflow: auto }");
    await send(page, { a: "res", id: "outer", type: "text/css", q: "2" }, `@import "cid:inner"; #y { overflow: scroll }`);
    await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, `<style>@import "cid:inner";</style>${BOXES}`);
    await send(page, { a: "place", s: "s", c: "30", r: "6", q: "2" });
    await come(page, ["x"]);
    await send(page, { a: "res", id: "inner", type: "text/css", q: "2" }, "#z { overflow: auto }");
    await come(page, ["z"]);
    // A link added by a delta loads after the delta's own look at the marks.
    await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, `${BOXES}<p id=p></p>`);
    await come(page, []);
    await delta(page, { s: "s" }, { op: "inner", t: "p", v: `<link rel=stylesheet href=cid:outer>` });
    await come(page, ["y", "z"]);
  });

  test("one from the network marks when it has loaded, and what it marked goes when the sheet that replaces it fails", async ({ page }) => {
    await open(page, "?pty=0&net=style-src%20self");
    const o = new URL(page.url()).origin;
    await page.route("**/clip-net/good.css", (route) => route.fulfill({ contentType: "text/css", headers: { "cache-control": "no-store" }, body: "#x { overflow: auto }" }));
    await page.route("**/clip-net/bad.css", (route) => route.abort("connectionfailed"));
    await send(page, { a: "doc", s: "s", scroll: "1", q: "2" }, `<meta name="hotty-network" content="style-src ${o}"><link id=l rel=stylesheet href="${o}/clip-net/good.css">${BOXES}`);
    await send(page, { a: "place", s: "s", c: "30", r: "6", q: "2" });
    await come(page, ["x"]);
    await delta(page, { s: "s" }, { op: "attr", t: "l", k: "href", v: `${o}/clip-net/bad.css` });
    await come(page, []);
    await expect(surface(page, "s").locator("#x")).toHaveCSS("overflow-x", "visible");
  });
});
