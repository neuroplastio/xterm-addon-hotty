// A surface is untrusted markup from the program's side of a pty: it must
// not run script, reach the network, navigate, open windows or steal focus
// (PROTOCOL §10, D1, D2). The bridge's /leak endpoint records any request that
// gets through; it is same-origin with the page, the most permissive case.

import { expect, test, type Page } from "@playwright/test";
import { Control, encode } from "../../src/wire.ts";
import { delta, open, send, surface, take, write } from "./helpers.ts";

// Its own prefix: other specs record legitimate requests in parallel.
const leak = (tag: string) => `/leak/hostile/${tag}`;
const abs = (page: Page, tag: string) => new URL(leak(tag), page.url()).href;

async function leaks(page: Page): Promise<string[]> {
  const r = await page.request.get("/leaks");
  return (await r.json()) as string[];
}

test("script, requests, navigation, popups and focus theft all fail", async ({ page, context, browserName }) => {
  // Hyperlinks (SPEC §9) reach the terminal's linkHandler, which records them.
  await open(page, "?pty=0&record-links");
  const before = await leaks(page);
  await page.evaluate(() => window.hotty.term.focus());
  const L = (t: string) => abs(page, t);
  const doc = `
<head>
  <meta http-equiv="refresh" content="0;url=${L("refresh")}">
  <base href="${L("base/")}">
  <link rel="stylesheet" href="${L("link-css")}">
  <link rel="prefetch" href="${L("prefetch")}">
  <link rel="preload" as="image" href="${L("preload")}">
  <link rel="dns-prefetch" href="${L("dns")}">
  <script>parent.document.title = "pwned-script"; fetch("${L("script-fetch")}")</script>
  <style>
    @import url("${L("import")}");
    @font-face { font-family: X; src: url("${L("font")}"); }
    #bg { background: url("${L("css-bg")}"); font-family: X; width: 10px; height: 10px; }
    #var { background: var(--u); width: 10px; height: 10px; }
    #fixed { position: fixed; inset: 0; pointer-events: none; }
    /* Small enough to be seen whole: nothing in a surface scrolls (SPEC
       §5.3), so every click must land on something that shows. */
    img, svg, video, iframe, object, embed { width: 16px; height: 16px; }
  </style>
</head>
<body>
  <img src="${L("img")}" srcset="${L("srcset")} 2x" onerror="parent.document.title='pwned-onerror'">
  <svg onload="parent.document.title='pwned-svg'"><image href="${L("svg-image")}" width="10" height="10"/><use href="${L("svg-use")}#x"/></svg>
  <video poster="${L("poster")}" src="${L("video")}"></video>
  <iframe src="${L("iframe")}"></iframe>
  <object data="${L("object")}"></object><embed src="${L("embed")}">
  <div id="bg">bg</div><div id="var" style="--u: url('${L("var")}')">v</div>
  <div id="fixed"></div>
  <input id="auto" autofocus>
  <a id="link" href="${L("nav")}" ping="${L("ping")}">link</a>
  <a id="blank" href="${L("blank")}" target="_blank">blank</a>
  <a id="js" href="javascript:parent.document.title='pwned-js'">js</a>
  <a id="tab-js" href="java&#x09;script:parent.document.title='pwned-tab'">tab-js</a>
  <svg width="20" height="20"><a id="svg-js" xlink:href="javascript:parent.document.title='pwned-svg-js'"><rect width="20" height="20"/></a></svg>
  <form id="f" action="${L("form")}" method="post"><input name="a" value="1"><button id="go">go</button></form>
</body>`;
  await send(page, { a: "doc", s: "h", q: "2" }, doc);
  await send(page, { a: "place", s: "h", c: "60", r: "12", q: "2" });

  // Deltas and resources carry hostile content too.
  await delta(page, { s: "h", q: "2" }, { op: "append", t: "bg", v: `<img src="${L("delta-img")}" onerror="parent.document.title='pwned-delta'">` });
  await delta(page, { s: "h", q: "2" }, { op: "attr", t: "bg", k: "onclick", v: "parent.document.title='pwned-attr'" });
  await delta(page, { s: "h", q: "2" }, { op: "attr", t: "auto", k: "src", v: L("attr-src") });
  await delta(page, { s: "h", q: "2" }, { op: "var", t: "var", k: "u", v: `url('${L("var-delta")}')` });
  await write(page, encode(new Control([["a", "res"], ["id", "evil"], ["type", "text/css"], ["q", "2"]]), `@import url("${L("res-import")}"); body { background: url("${L("res-bg")}") }`));
  await delta(page, { s: "h", q: "2" }, { op: "append", t: "bg", v: `<link rel=stylesheet href=cid:evil>` });

  // Autofocus did not take the keyboard from the terminal.
  expect(await page.evaluate(() => document.activeElement?.className)).toContain("xterm-helper-textarea");

  const d = surface(page, "h");
  await d.locator("#link").click();
  await d.locator("#blank").click({ modifiers: ["Control"] });
  await d.locator("#blank").click();
  await d.locator("#js").click();
  await d.locator("#go").click();
  await page.waitForTimeout(1500);

  expect(await page.title()).toBe("hotty in xterm.js");
  expect(context.pages()).toHaveLength(1);
  const got = (await leaks(page)).slice(before.length).filter((p) => p.startsWith("/leak/hostile/"));
  expect(got).toEqual([]);
  // Only the hyperlink went anywhere, and only to the terminal's
  // linkHandler, as an OSC 8 link would: once for each click.
  expect(await page.evaluate(() => (window.hotty as unknown as { opened: string[] }).opened)).toEqual([L("blank"), L("blank")]);

  // What reached the live document: none of the dangerous elements or handlers.
  const live = await d.locator("html").evaluate((root) => ({
    // Only the skeleton's own <meta charset>, CSP <meta> and <base> remain
    // (the <base> carries the document's base URL, SPEC §7.3).
    dropped: [...root.querySelectorAll("script, iframe, object, embed, base, meta")]
      .map((el) => el.outerHTML)
      .filter((h) => !/^<meta charset="utf-8">$|^<meta http-equiv="Content-Security-Policy"|^<base href="[^"]*">$/.test(h)),
    handlers: [...root.querySelectorAll("*")].flatMap((el) => [...el.attributes].filter((a) => a.name.startsWith("on")).map((a) => a.name)),
    ping: root.querySelector("#link")?.getAttribute("ping") ?? null,
    jsHref: root.querySelector("#js")?.getAttribute("href") ?? null,
    tabJsHref: root.querySelector("#tab-js")?.getAttribute("href") ?? null,
    svgJsHref: root.querySelector("#svg-js")?.getAttributeNS("http://www.w3.org/1999/xlink", "href") ?? null,
    sandbox: root.ownerDocument.defaultView?.frameElement?.getAttribute("sandbox") ?? null,
    fixed: (() => {
      const r = root.querySelector("#fixed")!.getBoundingClientRect();
      return [r.width, r.height];
    })(),
    viewport: [root.ownerDocument.defaultView!.innerWidth, root.ownerDocument.defaultView!.innerHeight],
  }));
  expect(live.dropped).toEqual([]);
  expect(live.handlers).toEqual([]);
  expect(live.ping).toBeNull();
  expect(live.jsHref).toBe("about:invalid");
  expect(live.tabJsHref).toBe("about:invalid");
  expect(live.svgJsHref).toBe("about:invalid");
  // WebKit's has allow-scripts too (its bug 218086), and the CSP alone
  // keeps scripts out.
  expect(live.sandbox).toBe(browserName === "webkit" ? "allow-same-origin allow-forms allow-scripts" : "allow-same-origin allow-forms");
  // position: fixed stays inside the surface's own viewport.
  expect(live.fixed).toEqual(live.viewport);

  // The program still hears the user: the link click, the javascript: link's
  // original href, and the form.
  const { msgs } = await take(page);
  const evs = msgs.filter((m) => m.get("a") === "ev").map((m) => `${m.get("e")}:${m.get("t")}`);
  expect(evs).toContain("click:link");
  expect(evs).toContain("click:js");
  expect(evs).toContain("submit:f");
  const link = msgs.find((m) => m.get("e") === "click" && m.get("t") === "link")!;
  expect((link.body as { href: string }).href).toBe(L("nav"));
  const jsLink = msgs.find((m) => m.get("e") === "click" && m.get("t") === "js")!;
  expect((jsLink.body as { href: string }).href).toBe("javascript:parent.document.title='pwned-js'");
});

test("WebKit fallback (allow-scripts): CSP blocks scripts on its own while input keeps working", async ({ page, context }) => {
  // Simulate WebKit bug 218086: suppress the sandbox probe's event before
  // any surface is created, forcing the addon onto the allow-scripts fallback.
  await page.addInitScript(() => {
    const orig = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (ev: Event) {
      if (ev.type === "hotty-probe") return true;
      return orig.call(this, ev);
    };
  });
  await open(page, "?pty=0");
  const before = await leaks(page);
  const L = (t: string) => abs(page, t);
  const doc = `
<body>
  <script>parent.document.title = "pwned-fallback-script"</script>
  <img src="${L("fb-img")}" onerror="parent.document.title='pwned-fallback-onerror'">
  <a id="js" href="javascript:parent.document.title='pwned-fallback-js'">js</a>
  <button id="ok">ok</button>
</body>`;
  await send(page, { a: "doc", s: "fb", q: "2" }, doc);
  await send(page, { a: "place", s: "fb", c: "40", r: "6", q: "2" });

  // Verify the fallback sandbox was selected.
  const sandbox = await page.evaluate(() =>
    document.querySelector<HTMLIFrameElement>('.hotty-surface[data-surface="fb"] iframe')!.getAttribute("sandbox"),
  );
  expect(sandbox).toBe("allow-same-origin allow-forms allow-scripts");

  // Bypass the sanitizer directly on the live iframe document to prove the
  // parser-inserted CSP alone stops script elements, data: scripts, inline
  // handlers and javascript: URLs even with allow-scripts set.
  const violations = await page.evaluate(async () => {
    const frame = document.querySelector<HTMLIFrameElement>('.hotty-surface[data-surface="fb"] iframe')!;
    const d = frame.contentDocument!;
    const blocked: string[] = [];
    d.addEventListener("securitypolicyviolation", (e) => {
      blocked.push(e.effectiveDirective || e.violatedDirective);
    });
    const inlineScript = d.createElement("script");
    inlineScript.textContent = `parent.document.title = "pwned-csp-script"`;
    d.body.append(inlineScript);
    const dataScript = d.createElement("script");
    dataScript.src = `data:text/javascript,parent.document.title="pwned-csp-data-script"`;
    d.body.append(dataScript);
    const img = d.createElement("img");
    img.setAttribute("onerror", `parent.document.title = "pwned-csp-onerror"`);
    img.src = "about:invalid";
    d.body.append(img);
    const a = d.createElement("a");
    a.id = "raw-js";
    a.setAttribute("href", "javascript:parent.document.title='pwned-csp-js'");
    a.textContent = "raw";
    d.body.append(a);
    await new Promise((r) => setTimeout(r, 100));
    return blocked;
  });
  expect(violations.filter((d) => d.startsWith("script-src")).length).toBeGreaterThanOrEqual(2);

  const d = surface(page, "fb");
  await d.locator("#raw-js").click();
  await d.locator("#ok").click();
  await page.waitForTimeout(300);

  expect(await page.title()).toBe("hotty in xterm.js");
  expect(context.pages()).toHaveLength(1);
  const got = (await leaks(page)).slice(before.length).filter((p) => p.startsWith("/leak/hostile/"));
  expect(got).toEqual([]);

  const { msgs } = await take(page);
  const evs = msgs.filter((m) => m.get("a") === "ev").map((m) => `${m.get("e")}:${m.get("t")}`);
  expect(evs).toContain("click:ok");
});

test("a document that declares contextmenu gets its own event and nothing beyond it", async ({ page, context, browserName }) => {
  await open(page, "?pty=0&record-links");
  const before = await leaks(page);
  const pages = context.pages().length;
  await page.evaluate(() => window.hotty.term.focus());
  // Everything takes its context menu, a link and a handler of its own
  // among it (the sanitizer drops the handler).
  const doc =
    `<style>body{margin:0}a{display:block;height:var(--hotty-cell-h)}</style>` +
    `<body data-on=contextmenu oncontextmenu="parent.document.title='pwned-contextmenu'; fetch('${abs(page, "ctx")}')" style="height:100vh">` +
    `<a id=l href="${abs(page, "ctx-link")}" target=_blank data-on=contextmenu ping="${abs(page, "ctx-ping")}">link</a><p id=p>text</p></body>`;
  await send(page, { a: "doc", s: "x", q: "2" }, doc);
  await send(page, { a: "place", s: "x", c: "20", r: "4", q: "2" });
  await take(page);
  const box = async (id: string) => (await surface(page, "x").locator(`#${id}`).boundingBox())!;
  const click = async (x: number, y: number) => {
    if (browserName === "chromium") {
      const cdp = await page.context().newCDPSession(page);
      for (const [type, buttons] of [["mouseMoved", 0], ["mousePressed", 2], ["mouseReleased", 0]] as const) {
        await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "right", buttons, clickCount: 1 });
      }
      await cdp.detach();
    } else {
      await page.mouse.move(x, y);
      await page.mouse.down({ button: "right" });
      await page.mouse.up({ button: "right" });
    }
  };
  const l = await box("l");
  await click(l.x + 5, l.y + l.height / 2);
  const p = await box("p");
  await click(p.x + 3, p.y + p.height / 2);
  await page.waitForTimeout(300);
  // The menu gesture sends no click on the link, no hyperlink for
  // the terminal, no request, no new page, and the keyboard stayed.
  const { msgs } = await take(page);
  expect(msgs.filter((m) => m.get("a") === "ev").map((m) => [m.get("e"), m.get("t") ?? ""])).toEqual([["contextmenu", "l"], ["contextmenu", ""]]);
  expect(await page.evaluate(() => (window.hotty as unknown as { opened: string[] }).opened)).toEqual([]);
  expect(await leaks(page)).toEqual(before);
  expect(context.pages().length).toBe(pages);
  expect(await page.title()).not.toContain("pwned");
  expect(await surface(page, "x").locator("body").evaluate((b) => b.hasAttribute("oncontextmenu"))).toBe(false);
  expect(await page.evaluate(() => document.activeElement?.className)).toContain("xterm-helper-textarea");
});
