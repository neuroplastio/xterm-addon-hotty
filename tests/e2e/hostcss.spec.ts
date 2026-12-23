// The host stylesheet (SPEC §8) dresses controls, focus, links and selected
// text in the terminal's palette, in the host's layer, so a document that
// styles its own wins. Checked as computed styles, dark and light.
import { expect, test, type Page } from "@playwright/test";
import { open, send, surface } from "./helpers.ts";

const CONTROLS =
  `<input id=t placeholder=p><textarea id=ta></textarea><select id=s><option>a</option></select>` +
  `<button id=b>b</button><button id=bd disabled>d</button><input type=submit id=sub>` +
  `<input type=checkbox id=c><a id=l href=next>link</a><p id=p>text</p>` +
  `<input id=td disabled value=v><textarea id=tad disabled>v</textarea><select id=sd disabled><option>a</option></select>`;

/** `#rrggbb` as getComputedStyle has it. */
function rgb(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

/** Computed properties of an element of surface `x`, or of its pseudo-element. */
async function style(page: Page, id: string, props: string[], pseudo?: string): Promise<Record<string, string>> {
  return surface(page, "x")
    .locator(`#${id}`)
    .evaluate(
      (el, [props, pseudo]) => {
        const s = el.ownerDocument.defaultView!.getComputedStyle(el, pseudo ?? null);
        return Object.fromEntries((props as string[]).map((p) => [p, s.getPropertyValue(p).trim()]));
      },
      [props, pseudo] as const,
    );
}

/** What the palette gives every control, for the theme's colours. */
async function dressed(page: Page, c: { fg: string; bg: string; dim: string; accent: string; scheme: string }) {
  const root = await surface(page, "x")
    .locator("html")
    .evaluate((el) => {
      const s = getComputedStyle(el);
      return { scheme: s.colorScheme, accent: s.getPropertyValue("--hotty-accent").trim(), accentColor: s.accentColor };
    });
  expect(root.scheme).toBe(c.scheme);
  expect(rgbOf(root.accent)).toBe(rgb(c.accent));
  expect(root.accentColor).toBe(rgb(c.accent));
  // Fields: the foreground on the background, a dim border.
  for (const id of ["t", "ta", "s"]) {
    expect(await style(page, id, ["color", "background-color", "border-top-color", "border-top-width", "border-top-style"]), id).toEqual({
      color: rgb(c.fg),
      "background-color": rgb(c.bg),
      "border-top-color": rgb(c.dim),
      "border-top-width": "1px",
      "border-top-style": "solid",
    });
  }
  // Buttons: the foreground on the dim grey; disabled, dim on the background.
  for (const id of ["b", "sub"]) expect(await style(page, id, ["color", "background-color"]), id).toEqual({ color: rgb(c.fg), "background-color": rgb(c.dim) });
  expect(await style(page, "bd", ["color", "background-color"])).toEqual({ color: rgb(c.dim), "background-color": rgb(c.bg) });
  // Disabled fields: dim text on the background, a text input's too.
  for (const id of ["td", "tad", "sd"]) expect(await style(page, id, ["color", "background-color"]), id).toEqual({ color: rgb(c.dim), "background-color": rgb(c.bg) });
  // A checkbox keeps its own look, in the accent.
  expect(await style(page, "c", ["accent-color", "border-top-width"])).toEqual({ "accent-color": rgb(c.accent), "border-top-width": "0px" });
  expect((await style(page, "t", ["color"], "::placeholder")).color).toBe(rgb(c.dim));
  expect((await style(page, "l", ["color"])).color).toBe(rgb(c.accent));
  expect(await style(page, "p", ["color", "background-color"], "::selection")).toEqual({ color: rgb(c.bg), "background-color": rgb(c.accent) });
  // Focus: a ring in the accent.
  await send(page, { a: "focus", s: "x", t: "t", q: "2" });
  await expect.poll(async () => (await style(page, "t", ["outline-color", "outline-width", "outline-style"]))).toEqual({
    "outline-color": rgb(c.accent),
    "outline-width": "1px",
    "outline-style": "solid",
  });
  await send(page, { a: "blur", s: "x", q: "2" });
}

/** A colour a custom property holds, as getComputedStyle gives colours. */
function rgbOf(hex: string): string {
  return /^#[0-9a-f]{6}$/i.test(hex) ? rgb(hex) : hex;
}

async function setup(page: Page, html = CONTROLS, shown = "#t") {
  await open(page);
  await send(page, { a: "doc", s: "x", q: "2" }, html);
  await send(page, { a: "place", s: "x", c: "60", r: "4", q: "2" });
  await expect(surface(page, "x").locator(shown)).toBeVisible();
  // WebKit gives a select's style wrong until it has first painted.
  await page.screenshot();
}

test("controls, focus, links and selected text take the terminal's palette: dark", async ({ page }) => {
  await setup(page);
  // The demo's theme (demo/main.ts): ansi-8 #666666, ansi-12 #7aa6da.
  await dressed(page, { fg: "#c5c8c6", bg: "#1d1f21", dim: "#666666", accent: "#7aa6da", scheme: "dark" });
});

test("controls, focus, links and selected text take the terminal's palette: light, with the accent ansi-4", async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const t = window.hotty.term as unknown as { options: { theme: object } };
    t.options.theme = {
      background: "#fdf6e3",
      foreground: "#073642",
      black: "#073642",
      blue: "#268bd2",
      brightBlack: "#93a1a1",
      brightBlue: "#839496",
    };
  });
  await expect(surface(page, "x").locator("html")).toHaveCSS("color-scheme", "light");
  await dressed(page, { fg: "#073642", bg: "#fdf6e3", dim: "#93a1a1", accent: "#268bd2", scheme: "light" });
});

test("a document that styles its own controls wins over the host's palette", async ({ page }) => {
  await setup(page, `<style>button{background:rgb(1,2,3);border:2px dashed rgb(4,5,6)}a{color:rgb(7,8,9)}:root{accent-color:rgb(10,11,12)}</style>${CONTROLS}`);
  expect(await style(page, "b", ["background-color", "border-top-width", "border-top-style", "border-top-color"])).toEqual({
    "background-color": "rgb(1, 2, 3)",
    "border-top-width": "2px",
    "border-top-style": "dashed",
    "border-top-color": "rgb(4, 5, 6)",
  });
  expect((await style(page, "l", ["color"])).color).toBe("rgb(7, 8, 9)");
  expect((await style(page, "c", ["accent-color"]))["accent-color"]).toBe("rgb(10, 11, 12)");
});

test("the ring is the controls': a focused container has none, not even the browser's own", async ({ page }) => {
  await setup(
    page,
    `<button id=b>b</button><a id=l href=next>link</a><details><summary id=su>s</summary>x</details>` +
      `<div id=ce contenteditable>edit</div><div id=box tabindex=0>box</div><ul id=list tabindex=0><li>a</li></ul>` +
      `<div id=sc tabindex=-1 style="overflow: auto; height: 2em"><div style="height: 10em">tall</div></div>`,
    "#b",
  );
  /** The element's ring once the program focuses it, and whether it is
   * :focus-visible, so that one with none is one the browser would ring. */
  const ring = async (id: string) => {
    await send(page, { a: "focus", s: "x", t: id, q: "2" });
    return surface(page, "x")
      .locator(`#${id}`)
      .evaluate((el) => {
        const s = el.ownerDocument.defaultView!.getComputedStyle(el);
        return { focused: el.ownerDocument.activeElement === el && el.matches(":focus-visible"), style: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor };
      });
  };
  // The demo's theme: ansi-12 #7aa6da.
  for (const id of ["b", "l", "su", "ce"]) {
    await expect.poll(() => ring(id), id).toEqual({ focused: true, style: "solid", width: "1px", color: rgb("#7aa6da") });
  }
  for (const id of ["box", "list", "sc"]) {
    await expect.poll(async () => (({ focused, style }) => ({ focused, style }))(await ring(id)), id).toEqual({ focused: true, style: "none" });
  }
  // A document that wants a ring on a container gives it one.
  await send(page, { a: "doc", s: "x", q: "2" }, `<style>#box:focus-visible { outline: 2px dashed rgb(1, 2, 3) }</style><div id=box tabindex=0>box</div>`);
  await expect.poll(() => ring("box")).toEqual({ focused: true, style: "dashed", width: "2px", color: "rgb(1, 2, 3)" });
});

test("a surface's monospace takes the font hosts ship, from the `fonts` directory, under its CSP", async ({ page }) => {
  await setup(page, `<p id=p>&#xf0633; a</p>`, "#p");
  const got = await surface(page, "x")
    .locator("html")
    .evaluate(async (el) => {
      const d = el.ownerDocument;
      const csp = d.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')!.content;
      const stack = getComputedStyle(el).getPropertyValue("--hotty-font").trim();
      // md-apple_keyboard_command, a Nerd Font icon.
      const faces = await d.fonts.load('16px "AdwaitaMono Nerd Font Propo"', "\u{F0633}");
      // Italic is a face of its own, not Regular slanted.
      const italic = await d.fonts.load('italic 700 16px "AdwaitaMono Nerd Font Propo"', "a");
      return {
        csp,
        stack,
        loaded: faces.map((f) => f.status),
        check: d.fonts.check('16px "AdwaitaMono Nerd Font Propo"', "\u{F0633}"),
        italic: italic.map((f) => [f.style, f.weight, f.status]),
      };
    });
  // The demo passes `fonts: "fonts/"`, against the page.
  const dir = new URL("fonts/", page.url()).href;
  expect(got.csp).toContain(`font-src data: blob: ${dir}`);
  expect(got.stack).toMatch(/"AdwaitaMono Nerd Font Propo", monospace$/);
  expect(got.loaded).toEqual(["loaded"]);
  expect(got.check).toBe(true);
  expect(got.italic).toEqual([["italic", "700", "loaded"]]);
});

test("a document's IBM Plex Sans at 400, 500 and 600 is drawn in the web font the host ships, not an installed one", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CSS.getPlatformFontsForNode is the DevTools Protocol's");
  await setup(
    page,
    `<style>p { font: 16px "IBM Plex Sans", sans-serif }</style>` +
      `<p id=w4 style="font-weight:400">Regular text</p><p id=w5 style="font-weight:500">Medium text</p><p id=w6 style="font-weight:600">Semibold text</p>`,
    "#w4",
  );
  await surface(page, "x").locator("html").evaluate((el) => Promise.all(
    [400, 500, 600].map((w) => el.ownerDocument.fonts.load(`${w} 16px "IBM Plex Sans"`, "a")),
  ));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
  const found: Record<string, unknown> = {};
  for (const id of ["w4", "w5", "w6"]) {
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: `#${id}` }).then(async (r) => {
      if (r.nodeId) return r;
      // The surface's document is a child frame: find it through the tree.
      const find = (n: any): number | undefined => {
        if (n.attributes && n.attributes.includes("id") && n.attributes[n.attributes.indexOf("id") + 1] === id) return n.nodeId;
        for (const c of [...(n.children ?? []), ...(n.contentDocument ? [n.contentDocument] : [])]) {
          const f = find(c);
          if (f) return f;
        }
      };
      return { nodeId: find(root)! };
    });
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    found[id] = fonts.map((f) => [f.familyName, f.isCustomFont]);
  }
  // familyName is the font file's own name: "IBM Plex Sans" for Regular, and
  // IBM's "Medm" and "SmBld" for the other two. isCustomFont is what says it
  // came from an @font-face rather than the system.
  expect(found).toEqual({
    w4: [["IBM Plex Sans", true]],
    w5: [["IBM Plex Sans Medm", true]],
    w6: [["IBM Plex Sans SmBld", true]],
  });
});

test("the browser's reduced-motion preference reaches every surface iframe and changes live", async ({ page }) => {
  await open(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const doc = `<style>#motion{width:10px}@media(prefers-reduced-motion:reduce){#motion{width:20px}}</style><div id=motion>motion</div>`;
  for (const s of ["a", "b"]) {
    await send(page, { a: "doc", s, q: "2" }, doc);
    await send(page, { a: "place", s, c: "20", r: "2", q: "2" });
    await expect(surface(page, s).locator("#motion")).toHaveCSS("width", "10px");
  }
  await send(page, { a: "hide", s: "b", q: "2" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion:reduce)").matches)).toBe(true);
  await expect(surface(page, "a").locator("#motion")).toHaveCSS("width", "20px");
  await send(page, { a: "place", s: "b", c: "20", r: "2", q: "2" });
  await expect(surface(page, "b").locator("#motion")).toHaveCSS("width", "20px");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  for (const s of ["a", "b"]) await expect(surface(page, s).locator("#motion")).toHaveCSS("width", "10px");
});
