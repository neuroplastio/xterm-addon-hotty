// The network policy and links (SPEC §7.2, §7.3, §9): a surface fetches from
// the network only what the host grants and the document asks for; links show
// and copy as themselves, every click is an event, and only a gesture opens
// one.
import { expect, test, type Page } from "@playwright/test";
import { cell, open, sansArea, send, surface, take } from "./helpers.ts";

// Only this spec's requests (/leak/net-…): others record theirs in parallel.
async function leaks(page: Page): Promise<string[]> {
  return ((await (await page.request.get("/leaks")).json()) as string[]).filter((p) => p.startsWith("/leak/net-"));
}

function origin(page: Page): string {
  return new URL(page.url()).origin;
}

async function place(page: Page, s: string, html: string) {
  await send(page, { a: "doc", s, q: "2" }, html);
  await send(page, { a: "place", s, c: "30", r: "4", q: "2" });
}

async function clicks(page: Page, n: number) {
  const got: { t: string; detail: Record<string, unknown> }[] = [];
  await expect
    .poll(async () => {
      for (const m of (await take(page)).msgs) {
        if (m.get("a") === "ev" && m.get("e") === "click") got.push({ t: m.get("t") ?? "", detail: sansArea(m.body) as Record<string, unknown> });
      }
      return got.length;
    })
    .toBe(n);
  return got;
}

test("images load when the host grants the origin and the document asks for it", async ({ page }) => {
  await open(page, "?pty=0&net=img-src%20self");
  const o = origin(page);
  const before = (await leaks(page)).length;
  const doc = (tag: string, ask: string) =>
    `<base href="${o}/leak/net-${tag}/">` + (ask ? `<meta name="hotty-network" content="${ask}">` : "") + `<img id=i src="pic.png"><p id=p style="background:url(bg.png)">x</p>`;
  await place(page, "asks", doc("asks", `img-src ${o}`));
  await place(page, "silent", doc("silent", "")); // did not ask
  await place(page, "other", doc("other", "img-src https://example.com")); // asked for what the host did not grant
  await expect.poll(async () => (await leaks(page)).slice(before).sort()).toEqual(["/leak/net-asks/bg.png", "/leak/net-asks/pic.png"]);
  await page.waitForTimeout(500);
  expect((await leaks(page)).slice(before).sort()).toEqual(["/leak/net-asks/bg.png", "/leak/net-asks/pic.png"]);

  // The program's values stand whatever loaded (SPEC §7.1).
  await send(page, { a: "q", n: "1", v: "0.11,0.12,0.13" });
  const caps = (await take(page)).msgs.find((m) => m.get("re") === "q")!.body as { net: object };
  expect(caps.net).toEqual({ "img-src": [o] });
});

test("a style sheet that a new document has too is not fetched again, and the document is never shown without it", async ({ page }) => {
  await open(page, "?pty=0&net=style-src%20self");
  const o = origin(page);
  let fetched = 0;
  // A slow one: what would be a moment without styles is 300 ms here.
  await page.route("**/net-kept/style.css", async (route) => {
    fetched++;
    await new Promise((done) => setTimeout(done, 300));
    await route.fulfill({ contentType: "text/css", headers: { "cache-control": "no-store" }, body: "#p { color: rgb(0, 128, 0) }" });
  });
  const doc = (text: string) => `<meta name="hotty-network" content="style-src ${o}"><link rel=stylesheet href="${o}/net-kept/style.css"><p id=p>${text}</p>`;
  await place(page, "x", doc("one"));
  const p = surface(page, "x").locator("#p");
  await expect(p).toHaveCSS("color", "rgb(0, 128, 0)");
  // From here on, every frame in which the paragraph is not styled counts.
  type Counting = Window & { bare: number; counting: boolean };
  await surface(page, "x").locator("body").evaluate((body) => {
    const w = body.ownerDocument.defaultView as unknown as Counting;
    w.bare = 0;
    w.counting = true;
    const tick = () => {
      const el = body.querySelector("#p");
      if (el && w.getComputedStyle(el).color !== "rgb(0, 128, 0)") w.bare++;
      if (w.counting) w.requestAnimationFrame(tick);
    };
    w.requestAnimationFrame(tick);
  });
  await send(page, { a: "doc", s: "x", q: "2" }, doc("two"));
  await expect(p).toHaveText("two");
  await page.waitForTimeout(500);
  const bare = await surface(page, "x").locator("body").evaluate((body) => {
    const w = body.ownerDocument.defaultView as unknown as Counting;
    w.counting = false;
    return w.bare;
  });
  expect([bare, fetched]).toEqual([0, 1]);
  await expect(p).toHaveCSS("color", "rgb(0, 128, 0)");
});

test("a style sheet that failed to load is asked for again by the same document sent again", async ({ page }) => {
  await open(page, "?pty=0&net=style-src%20self");
  const o = origin(page);
  let asked = 0;
  // The line is down the first time.
  await page.route("**/net-again/style.css", (route) =>
    ++asked === 1 ? route.abort("connectionfailed") : route.fulfill({ contentType: "text/css", headers: { "cache-control": "no-store" }, body: "#p { color: rgb(0, 128, 0) }" }));
  const doc = `<meta name="hotty-network" content="style-src ${o}"><link rel=stylesheet href="${o}/net-again/style.css"><p id=p>text</p>`;
  await place(page, "x", doc);
  const p = surface(page, "x").locator("#p");
  await expect.poll(() => asked).toBe(1);
  // Time for the link to hear of it.
  await page.waitForTimeout(300);
  await expect(p).not.toHaveCSS("color", "rgb(0, 128, 0)");
  await send(page, { a: "doc", s: "x", q: "2" }, doc);
  await expect(p).toHaveCSS("color", "rgb(0, 128, 0)");
  expect(asked).toBe(2);
});

test("a link to a resource that is not there fetches nothing from the document's base; a style sheet the policy refuses is still a refused load", async ({ page }) => {
  await open(page, "?pty=0&net=style-src%20self");
  const o = origin(page);
  const before = (await leaks(page)).length;
  const said: string[] = [];
  page.on("console", (m) => said.push(m.text()));
  // An empty href is no URL: not the base's either.
  await place(page, "x", `<base href="${o}/leak/net-absent/"><meta name="hotty-network" content="style-src ${o}"><link rel=stylesheet href=cid:absent><p id=p>x</p>`);
  await page.waitForTimeout(500);
  expect((await leaks(page)).slice(before)).toEqual([]);
  expect(said.filter((m) => /about:invalid/.test(m))).toEqual([]);
  // What the policy refuses is told in the console, as before: its author should hear of it.
  await place(page, "y", `<base href="${o}/leak/net-absent/"><link id=l rel=stylesheet href="https://example.com/refused.css"><p id=p>y</p>`);
  await expect.poll(() => surface(page, "y").locator("#l").getAttribute("href")).toBe("about:invalid");
  await page.waitForTimeout(300);
  expect((await leaks(page)).slice(before)).toEqual([]);
});

test("without the host's grant nothing is fetched, whatever the document asks", async ({ page }) => {
  await open(page);
  const o = origin(page);
  const before = (await leaks(page)).length;
  await place(page, "x", `<base href="${o}/leak/net-ungranted/"><meta name="hotty-network" content="img-src ${o} https:"><img src="pic.png"><img src="${o}/leak/net-ungranted/abs.png">`);
  await page.waitForTimeout(800);
  expect((await leaks(page)).slice(before)).toEqual([]);
  await send(page, { a: "q", n: "1", v: "0.11,0.12,0.13" });
  const caps = (await take(page)).msgs.find((m) => m.get("re") === "q")!.body as { net: object };
  expect(caps.net).toEqual({});
});

test("links: every click on a link is an event, and the host opens none", async ({ page, context }) => {
  await open(page, "?pty=0&record-links");
  await place(
    page,
    "l",
    `<base href="https://example.com/blog/"><p><a href="../about">About</a> <a id=ext href="https://other.org/x">Other</a> ` +
      `<a id=mail href="mailto:a@b.example">mail</a> <a id=js href="javascript:void 0">js</a></p>`,
  );
  await take(page);
  const d = surface(page, "l");
  // The link shows and copies as the link it is.
  expect(await d.locator("a").first().evaluate((a) => (a as HTMLAnchorElement).href)).toBe("https://example.com/about");

  await d.getByText("About").click();
  await d.locator("#ext").click({ modifiers: ["Control"] });
  await d.locator("#mail").click({ button: "middle" }); // nothing: not a click
  await d.locator("#js").click({ modifiers: ["Control"] });
  const got = await clicks(page, 3);
  expect(got).toEqual([
    { t: "", detail: { href: "../about", url: "https://example.com/about", pointer: "mouse" } },
    // The modifier keys held at the release (SPEC §9): Control is 4.
    { t: "ext", detail: { href: "https://other.org/x", url: "https://other.org/x", mods: 4, pointer: "mouse" } },
    { t: "js", detail: { href: "javascript:void 0", url: "javascript:void 0", mods: 4, pointer: "mouse" } },
  ]);
  expect(await page.evaluate(() => (window.hotty as unknown as { opened: string[] }).opened)).toEqual([]);
  expect(context.pages()).toHaveLength(1);
});

test("a target=_blank link is a hyperlink: xterm's linkHandler has it, as an OSC 8 one, and the program nothing", async ({ page, context }) => {
  await open(page, "?pty=0&record-links");
  await place(
    page,
    "h",
    `<base href="https://example.com/blog/"><style>a{display:block;height:30px}</style>` +
      `<a id=spec target=_blank href="../spec">spec</a><a id=mail target=_blank href="mailto:a@b.example">mail</a><a id=own href="../own">own</a>`,
  );
  await take(page);
  const d = surface(page, "h");
  const rec = () => page.evaluate(() => {
    const h = window.hotty as unknown as { opened: string[]; hovered: string[] };
    return { opened: [...h.opened], hovered: [...h.hovered] };
  });
  await d.locator("#spec").hover();
  await expect.poll(async () => (await rec()).hovered).toEqual(["https://example.com/spec"]);
  await d.locator("#spec").click();
  // Not http or https, and the handler does not allow other schemes: ignored, as xterm.js ignores it.
  await d.locator("#mail").click();
  await d.locator("#own").click();
  // Only the program's own link reached the program.
  expect(await clicks(page, 1)).toEqual([{ t: "own", detail: { href: "../own", url: "https://example.com/own", pointer: "mouse" } }]);
  expect((await rec()).opened).toEqual(["https://example.com/spec"]);
  expect(context.pages()).toHaveLength(1);
});

test("without a base, a relative link reports its href and no url", async ({ page }) => {
  await open(page, "?pty=0&record-links");
  await place(page, "r", `<a id=r href="docs/intro">docs</a>`);
  await take(page);
  await surface(page, "r").locator("#r").click({ modifiers: ["Control"] });
  expect(await clicks(page, 1)).toEqual([{ t: "r", detail: { href: "docs/intro", mods: 4, pointer: "mouse" } }]);
  expect(await page.evaluate(() => (window.hotty as unknown as { opened: string[] }).opened)).toEqual([]);
});

test("an image from the network that loads after the placement and changes the height is heard as `fit` (f=1)", async ({ page }) => {
  await open(page, "?pty=0&net=img-src%20self");
  const o = origin(page);
  const { h } = await cell(page);
  // The image answers once the placement has been answered.
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/fit-late/tall.svg", async (route) => {
    await answered;
    await route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="100"></svg>` });
  });
  await send(
    page,
    { a: "doc", s: "i", q: "2" },
    `<base href="${o}/fit-late/"><meta name="hotty-network" content="img-src ${o}"><style>body{margin:0} img{display:block}</style><img id=i src="tall.svg">`,
  );
  await send(page, { a: "place", s: "i", c: "20", r: "auto", f: "1", n: "1" });
  const placed = Number((await take(page)).msgs.find((m) => m.get("re") === "place")!.get("r"));
  const want = Math.ceil(100 / h);
  expect(placed).toBeLessThan(want);
  answer();
  const fits: unknown[] = [];
  await expect
    .poll(async () => {
      for (const m of (await take(page)).msgs) if (m.get("a") === "ev" && m.get("e") === "fit") fits.push(m.body);
      return fits.length;
    })
    .toBe(1);
  expect(fits).toEqual([{ r: want }]);
});
