// What a surface still holds of the documents it has replaced.

import { expect, test } from "@playwright/test";
import { delta, open, send, surface } from "./helpers.ts";

test.beforeEach(async ({ page }) => open(page));

test("a document that was replaced is let go, with every element that named a resource", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "a collection can be forced in Chromium only");
  const cdp = await page.context().newCDPSession(page);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
  // The resources come once, before the documents, as a program sends its theme.
  await send(page, { a: "res", id: "theme", type: "text/css", q: "2" }, "#p { color: rgb(0, 128, 0) }");
  await send(page, { a: "res", id: "dot", type: "image/png", q: "2" }, new Uint8Array(png));
  const doc = (i: number) =>
    `<link rel=stylesheet href=cid:theme><link rel=stylesheet href=cid:later-${i % 2}><style>#p { background: url(cid:dot) }</style>` +
    `<p id=p style="border-image: url(cid:dot)">${i} text</p><img id=i src=cid:dot><div id=d><img src=cid:dot></div><template><img src=cid:dot></template>`;
  await send(page, { a: "doc", s: "x", q: "2" }, doc(0));
  await send(page, { a: "place", s: "x", c: "30", r: "4", q: "2" });
  const p = surface(page, "x").locator("#p");
  // Every element of the document in sight is remembered weakly by the test; the count is of those still alive.
  const mark = () =>
    p.evaluate((el) => {
      const w = window.top as unknown as { seen?: WeakRef<Element>[] };
      w.seen ??= [];
      for (const e of el.ownerDocument.querySelectorAll("head > link, head > style, body *")) if (!w.seen.some((r) => r.deref() === e)) w.seen.push(new WeakRef(e));
    });
  const alive = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    await cdp.send("HeapProfiler.collectGarbage");
    return page.evaluate(() => (window as unknown as { seen: WeakRef<Element>[] }).seen.filter((r) => r.deref()?.isConnected === false).length);
  };
  await mark();
  const N = 60;
  for (let i = 1; i <= N; i++) {
    await send(page, { a: "doc", s: "x", q: "2" }, doc(i));
    await expect(p).toContainText(`${i} `);
    await mark();
    // A part of the document replaced by a delta leaves it the same way.
    if (i % 3 === 0) {
      await delta(page, { s: "x", q: "2" }, { op: "morph", t: "d", v: `<div id=d><img src=cid:dot><img src=cid:dot></div>` });
      await mark();
    }
  }
  expect(await alive()).toBe(0);
  // What stayed still hears of its resources: a kept link, a new one, and the style of an element.
  await send(page, { a: "res", id: "theme", type: "text/css", q: "2" }, "#p { color: rgb(0, 0, 255) }");
  await expect(p).toHaveCSS("color", "rgb(0, 0, 255)");
  await send(page, { a: "res", id: `later-${N % 2}`, type: "text/css", q: "2" }, "#p { text-indent: 7px }");
  await expect(p).toHaveCSS("text-indent", "7px");
});
