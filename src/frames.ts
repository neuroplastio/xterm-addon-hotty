// The frames surfaces are made in: a sandboxed iframe with an empty document
// under the surface's CSP. Making one is most of what a small surface costs,
// so the addon makes a few ahead while the page is idle.
//
// A frame never moves in the DOM (that reloads it), so each layer has its
// own spares. They are used in their order in the layer and new ones go last,
// which keeps the boxes in the order the surfaces were created in.

import { Leaving } from "./leave.ts";
import { NO_BASE } from "./resources.ts";

export type Scheme = "light" | "dark";

/** What a frame is made with. */
export interface FrameSpec {
  layer: HTMLElement;
  /** Its CSP, for its whole life. */
  csp: string;
  scheme: Scheme;
  /** The host's stylesheet. */
  css: string;
}

export interface SurfaceFrame {
  box: HTMLDivElement;
  frame: HTMLIFrameElement;
  doc: Document;
  hostStyle: HTMLStyleElement;
}

interface Spare extends SurfaceFrame {
  csp: string;
}

const SANDBOX = "allow-same-origin allow-forms";
const SANDBOX_FALLBACK = "allow-same-origin allow-forms allow-scripts";

let cachedSandbox: string | null = null;

/** Tests whether a parent-attached listener runs on a sandboxed surface
 * document. Returns `SANDBOX` when it fires (Chromium, Firefox),
 * `SANDBOX_FALLBACK` when the engine suppresses it (WebKit bug 218086), or
 * `null` if probing throws (caller fails closed to `SANDBOX`). */
export function probeDocumentSandbox(doc: Document): string | null {
  let fired = false;
  const onProbe = () => {
    fired = true;
  };
  try {
    doc.addEventListener("hotty-probe", onProbe, { once: true });
    doc.dispatchEvent(new Event("hotty-probe"));
  } catch {
    return null;
  } finally {
    try {
      doc.removeEventListener("hotty-probe", onProbe);
    } catch {
      /* ignore */
    }
  }
  return fired ? SANDBOX : SANDBOX_FALLBACK;
}

function makeFrame(sandbox: string, scheme: Scheme): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", sandbox);
  // The document is the whole surface; the box shows its window (SPEC §5.2).
  // The frame's colour scheme is the document's (the host stylesheet's,
  // from the theme): were they to differ, the browser would paint the
  // frame an opaque canvas, and a document with a transparent background
  // could not show the cells beneath it.
  Object.assign(frame.style, {
    border: "0",
    position: "absolute",
    left: "0px",
    top: "0px",
    width: "100%",
    height: "100%",
    display: "block",
    colorScheme: scheme,
  });
  return frame;
}

function writeSkeleton(frame: HTMLIFrameElement, csp: string): Document {
  // The initial about:blank document exists as soon as the iframe is
  // connected; writing it through the parser makes the CSP <meta> a
  // parser-inserted policy, in force before any program markup arrives.
  const doc = frame.contentDocument;
  if (!doc) throw new Error("surface iframe has no document");
  doc.open();
  doc.write(
    `<!doctype html><html><head><meta charset="utf-8">` +
      `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
      `<base href="${NO_BASE}"><style id="hotty-host"></style></head><body></body></html>`,
  );
  doc.close();
  return doc;
}

function build({ layer, csp, scheme, css }: FrameSpec, spare: boolean): Spare {
  const box = document.createElement("div");
  Object.assign(box.style, { position: "absolute", left: "0px", top: "0px", overflow: "hidden", pointerEvents: "auto", visibility: "hidden" });
  if (spare) box.style.display = "none";
  let frame = makeFrame(cachedSandbox ?? SANDBOX, scheme);
  box.append(frame);
  layer.append(box);
  let doc = writeSkeleton(frame, csp);
  if (cachedSandbox === null) {
    const probed = probeDocumentSandbox(doc);
    if (probed !== null) cachedSandbox = probed;
    if (probed === SANDBOX_FALLBACK) {
      // WebKit bug 218086: replace the first frame with one created with
      // allow-scripts so parent-attached listeners run; CSP script-src 'none'
      // and the inert sanitizer remain in force.
      const next = makeFrame(SANDBOX_FALLBACK, scheme);
      frame.replaceWith(next);
      frame = next;
      doc = writeSkeleton(frame, csp);
    }
  }
  const hostStyle = doc.getElementById("hotty-host") as HTMLStyleElement;
  hostStyle.textContent = css;
  return { box, frame, doc, hostStyle, csp };
}

/** An idle period must have this long left for another spare. */
const ROOM_MS = 6;
/** A still page may be given no idle period at all (Chromium), or the
 * browser has none to give (WebKit): then a spare is made this long after
 * the last, */
const STEP_MS = 100;
/** and only this long after the program last sent anything, */
const QUIET_MS = 500;
/** or, with one that never stops, after the last spare. */
const BUSY_MS = 1000;
/** Surfaces made less far apart than this come at one go. */
const GO_MS = 500;

/** A layer's spares, and how many it should have: as many as a program made
 * surfaces at one go here, once that was more than one, or as it has sent
 * documents that are yet to be shown. */
interface Pool {
  most: number;
  spec: () => FrameSpec;
  spares: Spare[];
  /** The most surfaces made at one go, and those of the last go. */
  burst: number;
  run: number;
  last: number;
  expected: number;
}

const wanted = (p: Pool) => Math.min(p.most, Math.max(p.burst > 1 ? p.burst : 0, p.expected));

export class Frames {
  /** How a frame leaves the document (`leave.ts`). */
  readonly leaving = new Leaving();
  private readonly pools = new Map<HTMLElement, Pool>();
  private cancel: (() => void) | null = null;
  private used = 0;
  private made = 0;
  private readonly moving: () => boolean;

  /** `moving`: whether something on the screen moves, or is held. */
  constructor(moving: () => boolean) {
    this.moving = moving;
  }

  /** The program sent something. */
  busy() {
    this.used = performance.now();
  }

  /** Lets `layer` have spares, at most `most`. */
  allow(layer: HTMLElement, most: number, spec: () => FrameSpec) {
    if (most <= 0 || this.pools.has(layer)) return;
    this.pools.set(layer, { most, spec, spares: [], burst: 0, run: 0, last: -Infinity, expected: 0 });
  }

  /** `count` surfaces may come in `layer`. */
  expect(layer: HTMLElement, count: number) {
    const pool = this.pools.get(layer);
    if (!pool || pool.expected === count) return;
    pool.expected = count;
    this.later();
  }

  /** A frame for a surface: a spare where there is one. */
  take(spec: FrameSpec): SurfaceFrame {
    const pool = this.pools.get(spec.layer);
    if (!pool) return build(spec, false);
    const now = performance.now();
    pool.run = now - pool.last < GO_MS ? pool.run + 1 : 1;
    pool.last = now;
    pool.burst = Math.max(pool.burst, pool.run);
    let got: Spare | undefined;
    // The CSP was another when it was made: it can't change.
    while ((got = pool.spares.shift()) && (got.csp !== spec.csp || !got.box.isConnected)) got.box.remove();
    // Only now is the one just taken missing.
    this.later();
    if (!got) return build(spec, false);
    got.box.style.display = "";
    if (got.frame.style.colorScheme !== spec.scheme) got.frame.style.colorScheme = spec.scheme;
    return got;
  }

  /** Lets go of every spare, or of a layer's, for good. */
  drop(layer?: HTMLElement) {
    for (const l of layer ? [layer] : [...this.pools.keys()]) {
      this.empty(l);
      this.pools.delete(l);
    }
    this.later();
  }

  /** The page is not seen: the spares go until it is. */
  seen(visible: boolean) {
    if (visible) this.later();
    else for (const l of this.pools.keys()) this.empty(l);
  }

  private empty(layer: HTMLElement) {
    for (const s of this.pools.get(layer)?.spares.splice(0) ?? []) s.box.remove();
  }

  private later() {
    this.cancel?.();
    this.cancel = null;
    if (!this.missing()) return;
    const quiet = () => {
      const now = performance.now();
      return !this.moving() && (now - this.used >= QUIET_MS || now - this.made >= BUSY_MS);
    };
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback((d) => {
        if (d.didTimeout) {
          if (quiet()) this.one();
        } else {
          while (d.timeRemaining() > ROOM_MS && !this.moving() && this.one());
        }
        this.later();
      }, { timeout: STEP_MS });
      this.cancel = () => cancelIdleCallback(id);
    } else {
      const id = setTimeout(() => {
        if (quiet()) this.one();
        this.later();
      }, STEP_MS);
      this.cancel = () => clearTimeout(id);
    }
  }

  private missing(): Pool | undefined {
    if (document.hidden) return undefined;
    for (const [layer, p] of this.pools) if (layer.isConnected && p.spares.length < wanted(p)) return p;
    return undefined;
  }

  /** Makes a spare where one is missing; false where none is. */
  private one(): boolean {
    const pool = this.missing();
    if (!pool) return false;
    pool.spares.push(build(pool.spec(), true));
    this.made = performance.now();
    return true;
  }
}
