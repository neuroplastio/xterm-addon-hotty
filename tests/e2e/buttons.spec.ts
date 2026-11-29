// Other buttons over a surface (SPEC §9, §9.2, HOST.md §3): what the
// shared vectors cannot see, the terminal's chords that cross into a
// surface and buttons the browser mislabels.
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { open, screenPoint, send, surface, take, write } from "./helpers.ts";

type Keys = { alt?: boolean; shift?: boolean };

/** A button, in the page's coordinates: through CDP in Chromium,
 * where Playwright's mouse stalls on a press that moves inside a frame
 * without scripts, and Playwright's own in Firefox, whose mouse events
 * carry the keyboard's modifiers. */
class Mouse {
  private cdp: CDPSession | null = null;
  private held = false;
  constructor(
    private readonly page: Page,
    private readonly browser: string,
    private readonly button: "left" | "middle" | "right" = "right",
  ) {}

  private async go(type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number, keys: Keys) {
    if (type === "mousePressed") this.held = true;
    if (type === "mouseReleased") this.held = false;
    if (this.browser === "chromium") {
      this.cdp ??= await this.page.context().newCDPSession(this.page);
      const modifiers = (keys.alt ? 1 : 0) | (keys.shift ? 8 : 0);
      await this.cdp.send("Input.dispatchMouseEvent", { type, x, y, button: this.button, buttons: this.held ? (this.button === "right" ? 2 : this.button === "middle" ? 4 : 1) : 0, clickCount: 1, modifiers });
      return;
    }
    if (keys.alt) await this.page.keyboard.down("Alt");
    if (keys.shift) await this.page.keyboard.down("Shift");
    if (type === "mouseMoved") await this.page.mouse.move(x, y);
    else if (type === "mousePressed") await this.page.mouse.down({ button: this.button });
    else await this.page.mouse.up({ button: this.button });
    if (keys.shift) await this.page.keyboard.up("Shift");
    if (keys.alt) await this.page.keyboard.up("Alt");
  }

  move = (x: number, y: number, keys: Keys = {}) => this.go("mouseMoved", x, y, keys);
  async down(x: number, y: number, keys: Keys = {}) {
    await this.go("mouseMoved", x, y, keys);
    await this.go("mousePressed", x, y, keys);
  }
  async up(x: number, y: number, keys: Keys = {}) {
    await this.go("mouseMoved", x, y, keys);
    await this.go("mouseReleased", x, y, keys);
  }
  /** Press and release. */
  async click(x: number, y: number, keys: Keys = {}) {
    await this.down(x, y, keys);
    await this.up(x, y, keys);
  }
}

/** #n, an element that takes no button, beside the cells. */
const DOC =
  `<style>body{margin:0}i{position:absolute;display:block;box-sizing:border-box;height:var(--hotty-cell-h);font-style:normal;margin:0;padding:0}` +
  `#n{left:calc(10*var(--hotty-cell-w));top:0;width:calc(3*var(--hotty-cell-w))}</style><i id=n>n</i>`;

async function place(page: Page, p: "0" | "1", doc = DOC) {
  await send(page, { a: "doc", s: "x", q: "2" }, doc);
  await send(page, { a: "place", s: "x", c: "20", r: "8", q: "2", p });
  await take(page);
}

/** The centre of an element of the surface, in the page. */
async function centre(page: Page, id: string): Promise<[number, number]> {
  const r = (await surface(page, "x").locator(`#${id}`).boundingBox())!;
  return [r.x + r.width / 2, r.y + r.height / 2];
}

const events = async (page: Page) =>
  (await take(page)).msgs
    .filter((m) => m.get("a") === "ev")
    .map((m) => [m.get("e"), m.get("t") ?? "", m.body as Record<string, unknown> | null] as const);

// No query: the program hears no `pointer` event (SPEC §9), so a press
// the surface reports nothing of sends nothing.
test.beforeEach(async ({ page }) => {
  await open(page, "?pty=0");
});

for (const capture of [true, false]) {
  test(`a terminal-owned chord crosses from cells into a surface through release (${capture ? "captured" : "relayed"})`, async ({ page, browserName }) => {
    await write(page, "\x1b[?1003h\x1b[?1006h");
    await place(page, "1", DOC.replace("id=n", 'id=n data-on="aux click drag"'));
    if (!capture) {
      await page.evaluate(() => {
        Element.prototype.setPointerCapture = () => { throw new DOMException("capture unavailable"); };
      });
    }
    const [x, y] = await centre(page, "n");
    const [cx, cy] = await screenPoint(page, [30, 0]);
    for (const first of ["left", "middle"] as const) {
      const last = first === "left" ? "middle" : "left";
      if (browserName === "chromium") {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", buttons: 1, x: cx, y: cy, clickCount: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", button: "left", buttons: 1, x, y });
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "middle", buttons: 5, x, y, clickCount: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: first, buttons: last === "middle" ? 4 : 1, x, y, clickCount: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: last, buttons: 0, x, y, clickCount: 1 });
        await cdp.detach();
      } else {
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(x, y);
        await page.mouse.down({ button: "middle" });
        await page.mouse.up({ button: first });
        await page.mouse.up({ button: last });
      }
      const { msgs, raw } = await take(page);
      expect(msgs).toEqual([]);
      expect(raw).toMatch(/\x1b\[<32;\d+;\d+M/);
      expect([...raw.matchAll(/\x1b\[<([01]);\d+;\d+([Mm])/g)].map(([, button, kind]) => [button, kind]))
        .toEqual([["0", "M"], ["1", "M"], [first === "left" ? "0" : "1", "m"], [last === "left" ? "0" : "1", "m"]]);
    }
  });
}

test("side-button bits cannot initiate a surface primary press", async ({ page }) => {
  await place(page, "1", '<button id=b data-on="drag click">button</button>');
  await surface(page, "x").locator("#b").evaluate((b) => {
    const win = b.ownerDocument.defaultView as Window & typeof globalThis;
    for (const buttons of [8, 16]) {
      const init = { bubbles: true, cancelable: true, button: 0, buttons, pointerType: "mouse", isPrimary: true, detail: 1 };
      b.dispatchEvent(new win.PointerEvent("pointerdown", init));
      b.dispatchEvent(new win.MouseEvent("mousedown", init));
      b.dispatchEvent(new win.MouseEvent("click", { ...init, buttons: 0 }));
    }
  });
  expect(await events(page)).toEqual([]);
  await expect(surface(page, "x").locator("#b")).not.toBeFocused();
});

test("a mislabeled side button leaves focus and typing in the original field", async ({ page, browserName }) => {
  await place(page, "1", '<style>body{margin:0}input{display:block;width:90px}</style>' +
    '<input id=a><input id=b data-on="drag click">');
  const a = surface(page, "x").locator("#a");
  const b = surface(page, "x").locator("#b");
  const mouse = new Mouse(page, browserName, "left");
  await mouse.click(...await centre(page, "a"));
  await expect(a).toBeFocused();
  await take(page);

  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('.hotty-surface[data-surface="x"] iframe')!;
    const win = frame.contentWindow!;
    const el = frame.contentDocument!.getElementById("b")!;
    // Give the addon the side-button bit while the browser still delivers
    // a trusted primary mousedown with its native focus default.
    win.addEventListener("pointerdown", (e) => {
      Object.defineProperty(e, "buttons", { value: 8 });
    }, { capture: true, once: true });
    win.addEventListener("mousedown", (e) => {
      el.setAttribute("data-trusted-press", String(e.isTrusted && e.button === 0 && e.target === el));
    }, { capture: true, once: true });
  });
  await mouse.click(...await centre(page, "b"));
  await expect(b).toHaveAttribute("data-trusted-press", "true");
  await expect(a).toBeFocused();
  expect(await events(page)).toEqual([]);
  await page.keyboard.press("k");
  await expect(a).toHaveValue("k");
  await expect(b).toHaveValue("");
});
