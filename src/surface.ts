// A surface (PROTOCOL §4): one document in one sandboxed iframe.
//
// The iframe is same-origin without scripts (`sandbox="allow-same-origin
// allow-forms"`), so the addon can change its document directly and nothing
// inside it can run. WebKit drops parent-attached event listeners on a frame
// sandboxed without `allow-scripts` (WebKit bug 218086, affecting macOS Safari
// and all iOS/iPadOS browsers), so a one-time feature probe adds
// `allow-scripts` only on engines that exhibit that bug; the inert sanitizer
// (`Resolver`) and the parser-inserted `script-src 'none'` CSP remain as two
// independent script barriers. Its CSP allows `data:` and `blob:` resources,
// inline styles, and from the network only what the embedder granted (the
// host's half of the network policy, SPEC §7.2). `allow-forms` is there only
// so that `submit` fires (a sandbox without it cancels submission before the
// event); the submission itself is cancelled here and blocked by `form-action
// 'none'`.
//
// The iframe never moves in the DOM (moving an iframe reloads it): it sits
// in the addon's layer, and placement only changes the position of its box.

import { fingerContacts, Fingers, type Point, transform, turn } from "./fingers.ts";
import { type CellGesture, DRAG_SLOP, LONG_PRESS_MS, panBlocked, type TouchBegin, touchPans } from "./touch.ts";
import { parseSteps, stepAt } from "./steps.ts";
import { CLIP, MEASURE, rootTouchAction, scrollCss, UNCLIPPED } from "./hostcss.ts";
import { type DeltaError, Deltas, type Op, type Reveal } from "./delta.ts";
import { atEnd, rendered, reveal, shows, slack, parseMargin } from "./view.ts";
import { type Frames, type FrameSpec, type Scheme } from "./frames.ts";
import { Resolver } from "./resolver.ts";
import { coastFor } from "./coast.ts";
import { Hold, type Part } from "./hold.ts";
import { Ink } from "./ink.ts";
import { Live } from "./live.ts";
import { Motion } from "./motion.ts";
import { type Geometry, AIM, panGain, parseRelease, parseWheel, parseZoom, type Release, rootScale, settle, type Settled, settleZoom } from "./release.ts";
import { type Body, type Float, float, type Value } from "./msgpack.ts";
import { cspSources, intersect, parse, type Policy } from "./network.ts";
import { NO_BASE, type Store } from "./resources.ts";
import { edited, type FieldState, History, type Run, runOf, stateOf, step } from "./history.ts";
import { byteAt, clusterStart, type FieldChange, FieldError, readField, type Sel, unitAt, wireSel } from "./field.ts";
import { chars, INSERT, inputKeys, isBreak, isSpace, type InputKey, type Keymap, type KeyReader, keyText, MULTILINE_ACTIONS, NOT_KEYS, type Platform, plan, pressNames, resolve, ROW_ACTIONS, type Rows, type Text } from "./keys.ts";

/** How many documents the surfaces have had (`Surface.generation`). */
let generations = 0;

/** A surface's CSP: nothing from the network but what the host grants, and
 * the host's font (`fonts`, a directory, or ""). The `<base>` is the addon's
 * own (a document's is read, then dropped), so any http(s) base is allowed. */
export function csp(host: Policy, fonts = ""): string {
  const with_ = (fixed: string, d: keyof Policy) => [fixed, cspSources(host, d)].filter(Boolean).join(" ");
  return [
    "default-src 'none'",
    "script-src 'none'",
    "object-src 'none'",
    with_("img-src data: blob:", "img-src"),
    with_("media-src data: blob:", "media-src"),
    with_(["font-src data: blob:", cspPath(fonts)].filter(Boolean).join(" "), "font-src"),
    with_("style-src 'unsafe-inline' blob:", "style-src"),
    "form-action 'none'",
    "base-uri http: https:",
  ].join("; ");
}

/** A URL as a CSP source: what CSP takes as a delimiter is escaped (a
 * space, `;`, `,`), so it stays one source and can't add a directive. */
function cspPath(url: string): string {
  return url.replace(/[\s;,]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
}

/** A document's base URL (SPEC §7.3): its first <base href>, if absolute http(s). */
function baseOf(doc: Document): string {
  const href = doc.querySelector("base[href]")?.getAttribute("href") ?? "";
  try {
    const u = new URL(href);
    if (u.protocol === "http:" || u.protocol === "https:") return u.href;
  } catch {
    /* not absolute */
  }
  return NO_BASE;
}

/** The stylesheet of a surface that scrolls along `axes`. */
const hostSheet = (css: string, axes: number, pageScrolls: boolean, detached: boolean) =>
  [css, scrollCss(axes, pageScrolls, chromium), ...(detached ? [DETACHED_CSS] : [])].join("\n");

/** What a new surface's frame is made with. */
export function frameSpec(host: Pick<SurfaceHost, "layer" | "policy" | "fonts" | "pageScrolls">, css: string, scheme: Scheme): FrameSpec {
  return { layer: host.layer, csp: csp(host.policy, host.fonts), scheme, css: hostSheet(css, 0, host.pageScrolls, false) };
}

/** What a surface needs from the addon. */
/** A window of a surface, in cells from its top-left corner (SPEC §5.2). */
export interface Window {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SurfaceHost {
  layer: HTMLElement;
  /** Where a surface's frame comes from. */
  frames: Frames;
  /** Whether the session speaks 0.13, whose feedback has variable ink and a
   * pan's gain (SPEC §9.11). */
  speaks013(): boolean;
  /** Whether the session speaks 0.12 (HOST.md §5): an 0.11 one gets none
   * of what 0.12 added. */
  speaks012(): boolean;
  /** The user pressed, touched or scrolled with a kind of pointer: the
   *  terminal tells the program when it changes (SPEC §9). */
  pointerKind(kind: string): void;
  store: Store;
  /** Sends a hotty message (an event) to the program, with its detail
   *  (SPEC §9), if it has one. */
  event(surface: string, kind: string, target: string, detail?: Body, mark?: (count: number) => void, follows?: boolean): void;
  /** Whether the surface is paced (SPEC §9.10). */
  paced(surface: string): boolean;
  /** A key the surface does not use (a keydown or its keyup), for the
   *  terminal to send to the program as if typed there (SPEC §10.2). */
  key(e: KeyboardEvent): void;
  /** What the terminal would send the program for a key, sent nowhere
   *  (SPEC §10.4: a text field names the key from it); null when the
   *  terminal cannot tell. */
  encodeKey(e: KeyboardEvent): string | null;
  /** Sends the program what `encodeKey` gave, as typed. */
  sendKey(data: string): void;
  /** How keys are read (SPEC §10.4): the platform. */
  keys: KeySettings;
  /** A key that reaches the program while it takes the edit command the
   *  key is a shortcut of (SPEC §10.6): the host sent the command, and the
   *  key goes no further. */
  command(e: KeyboardEvent): boolean;
  /** A key typed in the surface (SPEC §10.7): the program's menu is hidden
   *  by Escape and by a key it does not list. */
  typed(e: KeyboardEvent): void;
  /** A key the browser keeps (the `browserKeys` option): the surface
   *  leaves it to the browser rather than hand it to the terminal. */
  browserKey(e: KeyboardEvent): boolean;
  /** A copy key while something is selected (SPEC §11): the host copied
   *  it, and the key goes no further. */
  copyKey(e: KeyboardEvent): boolean;
  /** Puts text on the clipboard: a text field's `cut` (SPEC §10.2). */
  writeClipboard(text: string): void;
  /** The clipboard's text, for a text field's `paste` where the browser
   *  does not paste with the key itself; null when it cannot be read. */
  readClipboard(): Promise<string | null>;
  /** A press of the primary button on surface `keep`, or with Alt (null,
   *  the cells'): there is one selection (SPEC §11), so every other one is
   *  dropped. */
  pressed(keep: string | null): void;
  /** Gives the keyboard back to the terminal. */
  focusTerminal(): void;
  /** A click (SPEC §10.1) in surface `name`: an `a=focus` that waits in
   *  another surface ends, and the keyboard goes back. `kept`: the click
   *  moves no focus in the browser (a tap's on what takes none), so a
   *  surface that has the keyboard hears of it here and gives it back. */
  clicked(name: string, kept?: boolean): void;
  /** Whether a surface keeps the keyboard through a press elsewhere now
   * (`Surface.holds`). */
  held(): boolean;
  /** The host's half of the network policy (SPEC §7.2). */
  policy: Policy;
  /** The directory of the host's font (the `fonts` option), or "". */
  fonts: string;
  /** The page scrolls, not the terminal (the `scroll` option): wheels and
   *  touch drags over the surface are left to the browser. */
  pageScrolls: boolean;
  /** The wheel gesture a wheel over a document that scrolls belongs to:
   *  where it began decides where the rest of it goes (`decide`, called for
   *  a gesture's first wheel), as a browser latches scrolling to what it
   *  began on. A gesture begun over the cells stays the terminal's. */
  wheelGesture(surface: string, axis: Axis, decide: () => Route): Route;
  /** Whether this wheel is an element's (SPEC §9.9): `decide`, for a
   *  gesture's first wheel, says whether one under the pointer takes it;
   *  the rest of the gesture keeps the answer, and one begun on another
   *  surface or the cells is no element's. */
  wheelTaken(surface: string, decide: () => boolean): boolean;
  stopEdgeScroll(): boolean;
  /** Scrolls the page by dx, dy pixels, where the page scrolls: for a
   *  gesture the browser would give an element of the document instead. */
  scrollPage(dx: number, dy: number): void;
  /** A hyperlink (SPEC §9: a link with target="_blank") was hovered, left
   *  or clicked: the terminal's, as an OSC 8 hyperlink is. `box` is the
   *  link's box in the page. */
  hyperlink(kind: "activate" | "hover" | "leave", e: MouseEvent, url: string, box: DOMRect): void;
  /** A click's place in its run of clicks (SPEC §9), from the platform's
   *  count, a MouseEvent's `detail` (0 from the keyboard): a run starts
   *  again on another element or another surface. */
  clickCount(surface: string, el: Element, detail: number): number;
  /** A wheel event over the surface, or a touch drag made one: the
   *  terminal's (SPEC §9), at a point in the page. */
  wheel(e: WheelEvent, pageX: number, pageY: number): void;
  /** A press with Alt held, a move of the gesture it began, or its release
   *  (SPEC §9.2): the program's, as on the cells beneath, at a point in the
   *  page. */
  cells(kind: "down" | "move" | "up", e: MouseEvent, pageX: number, pageY: number, button: number): void;
  tracksMouse(): boolean;
  cellPointer(e: PointerEvent, frame: HTMLIFrameElement): boolean;
  /** A mouse's or a pen's pointer moved with no button held, at a point in
   *  the page: which window takes it there is decided again (SPEC §9.3),
   *  and that window hears where it is (§9.4). */
  pointerMove(pageX: number, pageY: number, e: PointerEvent): void;
  /** A mouse's or a pen's press on the surface: no `hover` or `move` until
   *  its release (SPEC §9.4); one with Alt takes the pointer from the
   *  window. */
  pointerPress(s: Surface, alt: boolean): void;
  /** The release of every button held, at a point in the page, or a
   *  cancelled press (no point). */
  pointerRelease(pageX: number | null, pageY: number | null, e: PointerEvent): void;
  /** A key down or up, which may change the modifiers held (SPEC §9.4). */
  modsKey(e: KeyboardEvent): void;
  /** A touch on the surface where it takes no pointer (SPEC §9.3), each of
   *  its events: the cells', as if it had landed on them. Null when the
   *  frame loses the touch before its end. */
  touchCells(e: TouchEvent | null, frame: HTMLIFrameElement): void;
  /** The window a touch passes through to, from `above`, which takes no
   *  pointer at that point in the page (SPEC §9.3): the topmost below it
   *  that takes the pointer there, or null, the cells. */
  touchBelow(pageX: number, pageY: number, above: Surface): Surface | null;
  /** The window a touch that landed in `below` is for instead, at that
   *  point in the page: the topmost above it that takes the pointer there,
   *  and was only passed because a mouse or a pen had been let through it
   *  (`touchHanded`). Null where the touch is `below`'s to decide. */
  touchAbove(pageX: number, pageY: number, below: Surface): Surface | null;
  /** A touch handed to a window above is over: every window takes the
   *  pointer again. */
  touchHanded(): void;
  /** A wheel at a point of the page that no element here takes: whether a
   *  zone of the cells beneath takes it (SPEC §9.13). */
  zoneWheel(e: WheelEvent, pageX: number, pageY: number, surfaceTakes: () => boolean): boolean;
  /** Two fingers, touching at points of the page, on no element that asks
   *  for gestures: a zone's gesture beneath, if they are in one (§9.13). */
  cellGesture(a: [number, number], b: [number, number], keys: { altKey: boolean }): CellGesture | null;
  reportMouse(kind: "down" | "move" | "up", e: MouseEvent, pageX: number, pageY: number, button: number, giveKeyboard?: boolean): void;
}

export interface KeySettings {
  platform: Platform;
}

type Control = "none" | "text" | "textarea" | "date" | "select" | "activatable";

/** A drag under way (SPEC §9.1): the pointer it holds, the element that
 * started it, its steps if it has them, and the target, cell, modifiers, step and
 * step in the target the program heard of last. */
interface Drag {
  pointer: number;
  /** A touch drag's finger: the lowest number no finger down holds. */
  finger?: number;
  /** A long press began it (`data-drag="hold"`, SPEC §9.1): its lift is
   * no click. */
  held?: boolean;
  button?: number;
  start: string;
  steps: Steps | null;
  target: string;
  c: number;
  r: number;
  mods: number | undefined;
  step: Step;
  tstep: TargetStep;
  /** The press's place in its run of clicks, as the browser counts them
   * (its mousedown's `detail`): the click the drag reports where it began
   * carries it (SPEC §9). */
  clicks: number;
  /** A precise drag's (`path`, SPEC §9.1). */
  path?: DragPath;
  motion: Motion;
  /** What the host shows of it (SPEC §9.11), on a paced surface. */
  part: Part | null;
  /** Its element's `data-release`, on a paced surface, and where that
   * measures from. */
  release: Release | null;
  geometry: Geometry | null;
  /** The `to` last told, or the one it began with; null where nothing asks
   * where it is heading. */
  aim: string | null;
}

/** A touch that may be held as a long press (SPEC §9.1): where it began,
 * the element that takes it, and the keys held then. `drag`: the element
 * is dragged by it (`data-drag="hold"`), as touched at `touched`. */
interface LongPress {
  id: number;
  x: number;
  y: number;
  el: Element;
  mods: number | undefined;
  timer: ReturnType<typeof setTimeout> | null;
  done: boolean;
  drag?: boolean;
  touched?: Element;
}

/** One finger of a touch from a window above (`Surface.touchFrom`), as a
 * `Touch` has it, in this surface's document. */
interface RelayedTouch {
  identifier: number;
  target: Element;
  clientX: number;
  clientY: number;
  pageX: number;
  pageY: number;
  screenX: number;
  screenY: number;
  radiusX: number;
  radiusY: number;
  rotationAngle: number;
  force: number;
}

/** A touch from a window above, while any finger of it is down. */
interface Relayed {
  /** The element each finger touched, which its events go to. */
  targets: Map<number, Element>;
  /** The first finger, where it touched in the page, and when. */
  first: number;
  x: number;
  y: number;
  time: number;
  /** It went past the tap slop. */
  far: boolean;
  /** It had a second finger. */
  many: boolean;
  /** Its touchstart was cancelled, as the tap's mouse events are with it. */
  cancelled: boolean;
  /** The fingers down, as of its last event. */
  down: RelayedTouch[];
}

/** The pointer ids of such a touch's fingers start here, clear of the
 * browser's own. */
const RELAYED_POINTER = 0x40000000;
/** Two taps this close in time, and within twice the tap slop, are one run
 * of clicks. */
const TAP_RUN_MS = 500;

/** A touch's pointer, whose events have the moves the browser coalesced
 * out of its touch events: where it was last, and those not yet taken. */
interface Track {
  x: number;
  y: number;
  queue: { x: number; y: number; t: number }[];
}

/** A precise drag's points since the event before (SPEC §9.1): each `[x,
 * y, ms]`, its steps and the whole milliseconds since the press, all on the
 * platform's clock (event `timeStamp`s), and a pen's pressure at each; the
 * press's time; and the last point, which a release where it was adds
 * nothing to. */
interface DragPath {
  t0: number;
  pts: [number, number, number][];
  pressure: number[] | null;
  ms: number;
  last: [number, number] | null;
}

interface ButtonHold {
  down: PointerEvent;
  button: number;
  buttons: number;
  route: "primary" | "aux" | "menu" | "cells" | "browser";
  element?: Element;
  released?: boolean;
  menuSent?: boolean;
  chord?: boolean;
}

/** The steps of the element a drag started on (SPEC §9.1): the element, and
 * its counts when the drag started, 0 for none along that axis. */
interface Steps {
  el: Element;
  x: number;
  y: number;
}

/** Where in the dragged element the pointer is, in its steps: `x` and `y`,
 * each only along an axis it has steps on. */
type Step = { x?: number; y?: number };

/** Where in a drag's target the pointer is, in the target's steps: `tx` and
 * `ty`, each only along an axis it has steps on. */
type TargetStep = { tx?: number; ty?: number };

/** The theme's colour scheme, as the host stylesheet declares it. */
export type { Scheme } from "./frames.ts";

/** Where a gesture or a key that scrolls goes in a document that scrolls
 * (SPEC §5.3): the document (an element of it that can still move that
 * way), the terminal, or nowhere (`overscroll-behavior` stopped it). */
export type Route = "doc" | "terminal" | "stop";

/** An element's cells, as the user sees it (SPEC §9: `area`). */
export type Area = {
  c: number;
  r: number;
  w: number;
  h: number;
};

/** A scroll by a key (SPEC §5.3: the keys a browser scrolls with; §10.2:
 * the scroll actions), along `axis`, `sign` its way: by a line, a page,
 * half a page, or to the end. */
interface KeyScroll {
  axis: Axis;
  sign: 1 | -1;
  by: "line" | "page" | "half" | "end";
}

/** What each scroll action does (SPEC §10.2, *Scrolling keys*): as the
 * arrows, the page keys, and Home and End scroll, and half pages. */
const SCROLL_ACTIONS: Record<string, KeyScroll> = {
  "scroll-up": { axis: "y", sign: -1, by: "line" },
  "scroll-down": { axis: "y", sign: 1, by: "line" },
  "scroll-left": { axis: "x", sign: -1, by: "line" },
  "scroll-right": { axis: "x", sign: 1, by: "line" },
  "scroll-page-up": { axis: "y", sign: -1, by: "page" },
  "scroll-page-down": { axis: "y", sign: 1, by: "page" },
  "scroll-half-page-up": { axis: "y", sign: -1, by: "half" },
  "scroll-half-page-down": { axis: "y", sign: 1, by: "half" },
  "scroll-start": { axis: "y", sign: -1, by: "end" },
  "scroll-end": { axis: "y", sign: 1, by: "end" },
};

type Axis = "x" | "y";
type TouchRoute = Element | "terminal" | "stop" | "chain";

/** Whether the browser says when a scroll comes to rest (`scrollend`). */
const SCROLL_ENDS = typeof window !== "undefined" && "onscrollend" in window;
/** Where it does not, a scroll is at rest once nothing has scrolled for
 * this long (SPEC §9.5): a gesture's momentum scrolls every frame. */
const SCROLL_REST_MS = 150;
/** Where it does, this long without a scroll stands for a `scrollend` that
 * never came. */
const SCROLL_REST_LONG_MS = 600;

/** A line of a key's scroll, in CSS pixels, as Chromium has it. */
const LINE_PX = 40;
/** The part of the box a page of a key's scroll moves, as Chromium has it. */
const PAGE_FRACTION = 0.875;

/** The inputs that are text fields (SPEC §10.2). A type the browser does
 * not know is `text`. */
const FIELD_TYPES = new Set(["text", "email", "password", "search", "tel", "url", "number"]);

/** What a field is asked to do: an action, with Shift (`extend`) or
 * without, or typing. */
type Edit = { kind: "action"; action: string; extend?: boolean } | { kind: "type"; text: string };

/** Date and time inputs, which have keys of their own (§10.2). */
const DATE_TYPES = new Set(["date", "datetime-local", "month", "time", "week"]);

/** Text fields whose caret the browser keeps to itself (no selection API):
 * the live input is `text` while it is focused, so that the actions can
 * place the caret. The program still sees its own type. */
const NO_CARET = new Set(["email", "number"]);

/** The characters a number field types; others it takes and drops. */
const NUMBER_CHARS = /^[0-9.,+\-eE]$/;

const chromium = typeof navigator !== "undefined" && /\b(?:Chrome|HeadlessChrome|Chromium)\//.test(navigator.userAgent);
const linux = typeof navigator !== "undefined" && /Linux/.test(navigator.platform);
/** On a Mac, Command pastes; elsewhere, Control (SPEC §10.4's Meta). */
const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** The styles a textarea's rows depend on, copied to the copy that measures
 * them (`textareaRows`). */
const LAYOUT_STYLES = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant",
  "font-stretch",
  "font-feature-settings",
  "font-kerning",
  "letter-spacing",
  "word-spacing",
  "line-height",
  "text-transform",
  "text-indent",
  "tab-size",
  "white-space",
  "overflow-wrap",
  "word-break",
  "direction",
  "text-align",
  "padding-left",
  "padding-right",
  "padding-top",
  "padding-bottom",
];

/** The form controls a detached surface disables (SPEC §5.5). */
const CONTROLS = "input, select, textarea, button";

/** The host's own attribute on a detached surface's hyperlinks, for its
 * stylesheet: whether a link is one depends on its `url` (SPEC §9). Under
 * the addon's vendor prefix: `data-hotty-*` is the spec's (§15). */
const HYPERLINK = "data-xterm-hotty-hyperlink";

/**
 * A detached surface shows no pointer that promises a click (SPEC §5.5),
 * whatever the document's `cursor` asks for, except over a hyperlink, which
 * is the terminal's and still opens. Over another link the pointer is the
 * one over text: `auto` would be the hand there. Important in the host's
 * layer, the first, so that it wins over the program's own rules.
 */
const DETACHED_CSS = `@layer hotty-host {
* { cursor: auto !important; }
a[href], a[href] * { cursor: text !important; }
a[href][${HYPERLINK}], a[href][${HYPERLINK}] * { cursor: pointer !important; }
}`;

export class Surface {
  readonly name: string;
  readonly box: HTMLDivElement;
  readonly frame: HTMLIFrameElement;
  readonly doc: Document;
  readonly resolver: Resolver;
  readonly deltas: Deltas;
  cols = 80;
  rows = 24;
  /** The part of the surface on screen, in cells (SPEC §5.2). */
  win: Window = { x: 0, y: 0, w: 80, h: 24 };
  autoRows = false;
  private readonly host: SurfaceHost;
  private readonly hostStyle: HTMLStyleElement;
  /** Set while the program moves focus, so no `focus` event echoes back. */
  private programFocus = false;
  /** The document's base URL (SPEC §7.3). */
  private base = NO_BASE;
  /** The network the document asks for (SPEC §7.2). */
  private request: Policy = {};
  /** Which document it is, of every surface's: each `a=doc` is another. */
  generation = 0;
  private keyboard = false;
  /** `a=focus` came while the page's focus was outside the terminal: the
   * surface has the keyboard, and takes the browser's focus, at this
   * element id ("" for none), once the terminal has it. Null when nothing
   * waits. */
  private waiting: string | null = null;
  /** The element the program knows has focus: the last `focus` named it,
   * or the program's `a=focus` gave it (SPEC §10.1). */
  private told: Element | null = null;
  /** Chromium can fire change before a removed control is disconnected. */
  private documentCommits: Set<Element> | null = null;
  /** Detached (SPEC §5.5): nothing in the surface reaches the program. */
  private detachedState = false;
  /** A press is on something that takes no focus (SPEC §10.1): the focus
   * the browser gives the frame for it is not the surface's. */
  private pressNothing = false;
  /** The element a press focuses, until the browser is done with it. */
  private pressed: HTMLElement | null = null;
  /** A press of another button than the primary one, until the browser is
   * done with it: it neither takes nor gives back the keyboard. */
  private auxPress = false;
  private settling: ReturnType<typeof setTimeout> | null = null;
  /** A drag under way (SPEC §9.1). */
  private drag: Drag | null = null;
  /** A drag just ended at a release: it reported its own click, so the
   * browser's, which follows in the same task, is not reported. */
  private dragReleased = false;
  /** The program asked for presses (`p=1`, SPEC §5.2): the surface's, held
   * until it sends `p=0`. */
  presses = false;
  /** `v` (SPEC §5.2, §9.4): the program hears `hover`. */
  private hoverOn = false;
  /** The hover the program last heard: the element's id, "" for none with
   *  one, null for out. */
  private hoverHeard: string | null = null;
  /** The element with `move` the pointer is over, which heard it. */
  private moveIn: Element | null = null;
  /** Where the last `move` was, in the document, with its pointer's kind
   *  and the modifiers then: a change of the modifiers sends it again. */
  private lastMove: { x: number; y: number; pointer: string; mods: number } | null = null;
  /** And for `fit` (`f=1`), held in the same way. */
  fits = false;
  /** A mouse's or a pen's pointerdown came first: the mousedown that
   * follows is the same press, not a tap's. */
  private pointerPress = false;
  /** The pointer of a press with Alt held (SPEC §9.2), until its release:
   * the gesture is the program's. */
  private altPointer: number | null = null;
  /** Its button. */
  private altButton = 0;
  private finger: Fingers | null = null;
  /** Touch drags by finger: each finger drags on its own. */
  private readonly touchDrags = new Map<number, Drag>();
  /** A gesture under way: its element, its steps, and the
   * transform at its start and as last sent. */
  /** The press under way stopped a coast. */
  private caught = false;
  /** Drags a gesture took over: held until its end is answered. */
  private takenOver: Part[] = [];
  /** Two fingers here that a zone of the cells beneath takes as a gesture
   * (SPEC §9.13): Fingers holds them as a gesture on the root. */
  private cellGest: CellGesture | null = null;
  private gest: {
    el: Element; id: string; steps: Steps | null; mods: number | undefined;
    d0: number; a0: number; scale0: number; angle0: number; fingers: number; lastAngle: number;
    part: Part | null;
    /** The centre's travel when the finger count last changed, and where
     * the centre was then. */
    origin: [number, number]; travel0: [number, number]; centre0: [number, number]; travel: [number, number];
    now: Record<string, Value | undefined>; sent: string; raf: number;
  } | null = null;
  /** The kind of pointer of the input under way: `mouse`, `pen` or
   * `touch`; "" from the keyboard. */
  private via = "";
  /** Where the page scrolls: the touch under way is kept from the browser
   * only for the long press that would drag its element. */
  private engagedForHold = false;
  /** The wheel an element with `wheel` takes: its pixels summed
   * since the last `wheel` sent, and the frame that sends them. */
  /** The element the wheel gesture under way is for (`wheelFor`). */
  private wheelEl: Element | null = null;
  private wheelIn: { el: Element; id: string; dx: number; dy: number; mods: number | undefined; precise: boolean; x: number; y: number; raf: number;
    /** With `data-wheel="move"` or `"move hold"`: the element's layout box,
     * and what the host shows of this event's wheels. */
    box: DOMRect | null; part: Part | null; held: boolean;
    /** What `offset` leaves out: under `"move hold"`, the translation held
     * beneath a Ctrl wheel. */
    less: [number, number] } | null = null;
  /** Whether the wheel gesture under way is a touchpad's (or another
   * device's that scrolls by pixels), and when its last event came. */
  private wheelKind = { precise: false, ctrl: false, at: -Infinity };
  /** A touch that may become a long press on an element that takes it
   * (SPEC §9.1): where and when it began, and the timer that makes it one.
   * `done` once it has: the touch is the surface's to its lift. */
  private longPress: LongPress | null = null;
  /** The nodes such touches began on, listened to for once they are taken
   * out of the document (`longPressOn`). */
  private readonly longPressNodes = new WeakSet<EventTarget>();
  private buttonHold: ButtonHold | null = null;
  private suppressMouse = false;
  private mismatchedButton = false;
  private suppressPaste = false;
  private primaryClickEmitted = false;
  /** The last thing the user pressed, until a key: what a `contextmenu`
   * with no secondary pointerdown before it came from. The keyboard's (the
   * Menu key, Shift+F10) is a key for the program (§10.2), not a press. */
  private lastDown: { type: string } | null = null;
  /** Whether the finger that pressed last has lifted, null where no finger
   * pressed last: a tap's press comes once it has, a long press's while it
   * is still down. */
  private touchUp: boolean | null = null;
  /** The press being taken is a tap's (`touchUp`). */
  private tapPress = false;
  /** A finger went down here and has pressed nothing yet. A touch is no
   * press when it begins (SPEC §9.1): it presses when it lifts as a tap,
   * when it becomes a drag, a long press's included, and when the
   * browser's own long press selects text with it. A pan, a scroll, a
   * pinch and a long press that is a `contextmenu` press nothing. Its
   * press is what drops the selections elsewhere (§11), as a mouse's
   * does when its button goes down. */
  private touchOwes = false;
  /** Placed with `keep=1` (SPEC §5.2). */
  private keep = false;
  /** The control of the label a press that was held off went down on
   * (`heldOff`), until its click. */
  private labelled: HTMLElement | null = null;
  /** The kind of pointer whose press is being taken (`pointerType`), and
   * the last that went down, whose mousedown may follow. */
  private pressBy = "mouse";
  private downBy = "mouse";
  /** A finger that touched alone, from its start: what tells its lift a
   * tap (`tapOnDisabled`). */
  private lone: { id: number; x: number; y: number; time: number } | null = null;
  /** Such a gesture just ended at a release: the browser's click that
   * follows in the same task is not the surface's. */
  private altReleased = false;
  /** A touch that began where the surface takes no pointer (SPEC §9.3):
   *  the cells' until its last finger lifts. */
  private throughTouch = false;
  /** Where that touch goes: the window below that takes the pointer where
   * it began, or null, the cells (SPEC §9.3). */
  private throughTo: Surface | null = null;
  /** That touch is a window's above this one, which the finger went
   * through because a mouse or a pen was let through it (`touchAbove`). */
  private throughUp = false;
  /** A touch a window above passes through to this one (`touchFrom`),
   * from its first finger's touch to the last one's lift. */
  private relayed: Relayed | null = null;
  /** The last tap made of such a touch, for the next one's place in a run
   * of clicks. */
  private relayedTap: { x: number; y: number; time: number; count: number } | null = null;
  /** One cell, in CSS pixels: a drag's detail counts cells (SPEC §9.1). */
  cellW = 9;
  cellH = 17;
  private css = "";
  /** Keys whose keydown went to the program, so their keyup follows. */
  private forwarded = new Set<string>();
  /** A run of row moves in a field (SPEC §10.2): the caret it left, and the
   * place along the row it keeps. Anything else that moves the caret ends
   * it. */
  private goal: { el: Element; caret: number; x: number } | null = null;
  /** Each text field's history of edits (SPEC §10.2, undo). */
  private histories = new WeakMap<Element, History>();
  /** The edit under way, from its `beforeinput` or from `replace`, which
   *  its `input` puts in the field's history. */
  private pending: { el: Element; before: FieldState; run: Run } | null = null;
  /** `replace` is editing: the edit is pending already. */
  private editing = false;
  /** The field shown as `text` while focused (`NO_CARET`). */
  private masked: HTMLInputElement | null = null;
  /** Each control's `rev` (SPEC §6.4): the changes the user made to it
   * since it entered the document. A radio group's is its buttons'
   * highest (`revOf`). */
  private revs = new WeakMap<Element, number>();
  /** Text fields the user edited since they were focused or last sent
   * `change`: focus leaving commits only theirs (SPEC §6.4, no echo). */
  private dirty = new WeakSet<Element>();
  /** A text field's value when it last committed, or was focused: a
   * commit sends `change` only for a value changed since (SPEC §9). The
   * browser keeps its own, which the `submit` action cannot move. */
  private committed = new WeakMap<Element, string>();
  /** Controls whose `input` counted a pick or a value, which the `change`
   * after it carries without counting it again. */
  private picked = new WeakSet<Element>();
  /** A text field's selection while it is not focused (SPEC §10.2), which
   * `a=focus` gives back; none is the caret at the end of its value. */
  private kept = new WeakMap<Element, Sel>();
  /** The text field the browser's focus came into and has not been said to
   * have left. A browser takes the focus from a field before it says so:
   * the field's `change` comes before its `focusout`, and the field is
   * the active element in neither. */
  private entered: Element | null = null;
  /** What the program last heard of a field with `data-on~=caret`: its
   * selection, in bytes, and its `rev` (SPEC §9, `caret`). None is the
   * caret at the end and `rev` 0, as the field entered the document. */
  private heard = new WeakMap<Element, { sel: [number, number]; rev: number }>();
  /** The field whose selection the next frame checks (`caret`), and that
   * frame. */
  private caretField: Element | null = null;
  private caretFrame = 0;
  /** The field an input method composes text in: `a=field` is stale
   * meanwhile (SPEC §6.4). */
  private composing: Element | null = null;
  /** `a=field` is changing a control: the events that fire are not the
   * user's. */
  private applying = false;
  /** Tab is moving focus: the field it reaches selects its text. */
  private tabbing = false;
  /** A prefix is on (SPEC §10.5): every key reaches the program, whatever is
   * focused, until the program sends `a=focus` or `a=blur`, the surface
   * loses the keyboard, or the user focuses an element with a press. */
  private prefix = false;
  /** The rows the program heard last, while the placement asked for `fit`
   * (`f=1`, SPEC §5.2); null when it did not. */
  /** A changed linked resource may be unloaded for a frame before its
   * replacement applies. Fit and view check the replacement's layout. */
  private loadingStyles = new Map<HTMLLinkElement, string>();
  /** The links whose style sheet did not load, until one does. */
  private failedStyles = new WeakSet<Element>();
  private fitRows: number | null = null;
  /** The height may have changed since the last check. */
  private fitDirty = false;
  /** The frame a check waits for. */
  private fitFrame = 0;
  private fitObserver: ResizeObserver | null = null;
  private fontsAwaited = false;
  /** The axes the document asked to scroll along (`scroll`, SPEC §5.1): 1
   * vertically, 2 horizontally, 3 both; 0, nothing scrolls. */
  private axes = 0;
  /** Each axis of a claimed touch pan keeps the route of its first move. */
  private touchRoutes: Partial<Record<Axis, TouchRoute>> = {};
  /** Where the pan started, used to find scroll boxes on either axis. */
  private touchTarget: Element | null = null;
  /** The box the wheel gesture under way scrolls, if it went to the
   * document: the gesture moves no other (`scrollWheel`). */
  private wheelBoxes: Partial<Record<Axis, Element>> = {};
  /** Some element may carry `CLIP`. */
  private clipping = false;
  /** Placed (SPEC §5.2), from `a=place` until the placement goes: drawn or
   * not, as the terminal scrolls it in and out of view (§5.4). */
  private placed = false;
  private offscreenLayout = false;
  /** What the program heard last of which elements are in view (`view`,
   * SPEC §9.5), as `checkView` compares it, across placements; null when it
   * has heard nothing of this document. */
  private viewSent: string | null = null;
  /** The elements it named in view. */
  private viewIds: string | null = null;
  /** What is in view may have changed since the last check. */
  private viewDirty = false;
  /** The frame a check waits for. */
  private viewFrame = 0;
  /** What notices the elements that report whether they are in view
   * changing size, or coming into the window or leaving it, whatever moved
   * them, once one asks; and the elements they watch. */
  private viewObservers: { size: ResizeObserver; window: IntersectionObserver } | null = null;
  private viewWatched = new Set<Element>();
  /** The boxes that scroll now (the document, for its root), until each
   * comes to rest (`scrollend`), or, where the browser tells no rest, until
   * none has moved for a while (`restTimer`). */
  private moving = new Set<EventTarget>();
  /** A smooth key/op scroll starts its next step at this destination,
   * not at the position the browser is drawing (SPEC §6.1). */
  private scrollDestinations = new Map<Element, { left: number; top: number }>();
  private restTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly live: Live;
  private readonly hold: Hold;
  private readonly tracks = new Map<number, Track>();
  /** By the element's id. */
  private readonly wheelRests = new Map<string, WheelRest>();

  constructor(name: string, host: SurfaceHost, hostCss: string, scheme: Scheme) {
    this.name = name;
    this.host = host;
    const { box, frame, doc, hostStyle } = host.frames.take(frameSpec(host, hostCss, scheme));
    box.className = "hotty-surface";
    box.dataset.surface = name;
    frame.setAttribute("title", `hotty surface ${name}`);
    this.box = box;
    this.frame = frame;
    this.doc = doc;
    this.hostStyle = hostStyle;
    this.css = hostCss;
    host.frames.leaving.watch(frame);
    this.restyle();
    this.resolver = new Resolver(host.store);
    this.deltas = new Deltas(doc, this.resolver, (el, where) => this.reveal(el, where), (el) => this.valueSet(el), (el, action) => this.scrollAction(el, action));
    this.live = new Live(this.resolver);
    this.hold = new Hold(this.live, () => this.requestView(), {
      now: () => performanceNow(this.doc),
      frame: (f) => this.frame.ownerDocument.defaultView!.requestAnimationFrame(f),
    });
    this.listen();
  }

  setHostCss(css: string, scheme: Scheme) {
    this.css = css;
    this.restyle();
    if (this.frame.style.colorScheme !== scheme) this.frame.style.colorScheme = scheme;
    this.relayout(); // the cell size or the font
  }

  private restyle() {
    const css = hostSheet(this.css, this.axes, this.host.pageScrolls, this.detachedState);
    if (this.hostStyle.textContent !== css) this.hostStyle.textContent = css;
    this.clip();
  }

  /** Replaces the whole document (`a=doc`): its head's styles and its body.
   * `detached` (`d=1`) detaches the surface first; without it, the surface
   * is the program's again (SPEC §5.1, §5.5). `axes` (`scroll`) are the
   * axes it scrolls along, 0 for none (§5.3). */
  setDocument(html: string, detached = false, axes = 0) {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    // The document's base and its network request (SPEC §7.2, §7.3) are read
    // before the resolver drops its <base> and <meta> elements; deltas can
    // add neither, so both hold until the next a=doc.
    this.base = baseOf(parsed);
    this.request = parse(parsed.querySelector('meta[name="hotty-network" i]')?.getAttribute("content") ?? "");
    this.adopt(parsed, detached, axes);
  }

  /** Takes `from`'s document, as its program has it now. */
  copy(from: Surface) {
    this.base = from.base;
    this.request = from.request;
    const parsed = document.implementation.createHTMLDocument();
    from.asProgram(() => {
      const root = parsed.importNode(from.doc.documentElement, true);
      from.resolver.unresolve(from.doc.documentElement, root);
      parsed.documentElement.replaceWith(root);
    });
    parsed.getElementById("hotty-host")?.remove();
    this.adopt(parsed, from.detachedState, from.axes);
  }

  private adopt(parsed: Document, detached: boolean, axes: number) {
    this.generation = ++generations;
    this.scrollDestinations.clear();
    if (detached) this.detach();
    this.hold.clear();
    const scrolled = this.axes !== 0;
    this.axes = axes;
    this.resolver.ctx = { base: this.base, policy: intersect(this.host.policy, this.request) };
    const ours = this.doc.head.querySelector("base");
    if (ours && ours.getAttribute("href") !== this.base) ours.setAttribute("href", this.base);
    this.resolver.adopt(parsed.documentElement);
    this.adoptHead(Array.from(parsed.head.childNodes));
    this.copyAttributes(parsed.documentElement, this.doc.documentElement);
    this.copyAttributes(parsed.body, this.doc.body);
    this.editDocument(() => this.doc.body.replaceChildren(...Array.from(parsed.body.childNodes)));
    this.detachedState = detached;
    this.sync();
    // A new document starts at the top left (SPEC §5.3). The root and the
    // body stay from one document to the next, and so would their offsets;
    // the previous document's are zero unless it scrolled. A frame out
    // of layout scrolls nowhere, and comes back to where it stood: its
    // root is put at the top left when it is laid out (`layOut`).
    this.rootKept = this.box.style.display === "none" ? { left: 0, top: 0 } : null;
    if (scrolled) {
      this.doc.documentElement.scrollTo(0, 0);
      this.doc.body.scrollTo(0, 0);
    }
    // A new document sends a view once it is laid out (SPEC §9.5).
    this.viewSent = null;
    this.relayout();
  }

  /** The head becomes `next`, a new document's, cleaned already. What is
   * equal to what the last document had there stays the element it is: a
   * style sheet that stays is not loaded again, and its styles hold while
   * the body changes. One that stays never leaves the document, which would
   * load it again, so it stays only where the order allows; the rest is
   * taken away and the new put between, in the document's order. A link
   * whose sheet did not load does not stay: the new one tries again, as
   * every new document's did. */
  private adoptHead(next: Node[]) {
    const head = this.doc.head;
    const hosts = (n: Node) => {
      const el = n as Element;
      return el.nodeType === 1 && (el.id === "hotty-host" || el.localName === "meta" || el.localName === "base");
    };
    const all = Array.from(head.childNodes);
    // The program's own follow the host's: one before any of the host's goes.
    const tail = all.findLastIndex(hosts) + 1;
    const old = all.filter((n) => !hosts(n));
    const kept = new Set<Node>();
    let from = old.findIndex((n) => all.indexOf(n) >= tail);
    const order = next.map((n) => {
      for (let i = from; i >= 0 && i < old.length; i++) {
        if (this.failedStyles.has(old[i] as Element) || !this.same(old[i]!, n)) continue;
        from = i + 1;
        kept.add(old[i]!);
        return old[i]!;
      }
      return n;
    });
    for (const n of old) if (!kept.has(n)) n.remove();
    let before: Node | null = null;
    for (const n of order.reverse()) {
      if (!kept.has(n)) head.insertBefore(n, before);
      before = n;
    }
  }

  /** Whether two cleaned nodes are equal as they are live, and as the
   * program wrote them. */
  private same(a: Node, b: Node): boolean {
    if (!a.isEqualNode(b)) return false;
    const written = (n: Node) => {
      const copy = n.cloneNode(true);
      this.resolver.unresolve(n, copy);
      return copy;
    };
    return written(a).isEqualNode(written(b));
  }

  /** A delta (SPEC §6.1): its ops in order, as one unit, and the first that
   * failed, if any. On a detached surface, the controls it adds are
   * disabled too, and so is one whose `disabled` it removes.
   *
   * `reveal` and `scroll` change no node, attribute or style, so a delta
   * of those alone leaves the marks (`clip`) and the controls as they are,
   * unread: a list that follows its newest line asks with every frame it
   * draws, and each reading is the whole document's. What the delta holds
   * decides, not whether its ops succeeded. */
  delta(ops: Op[]): DeltaError | null {
    if (ops.some((o) => o.op !== "scroll")) this.scrollDestinations.clear();
    const edits = ops.some((o) => o.op !== "reveal" && o.op !== "scroll");
    try {
      const error = this.asProgram(() => this.editDocument(() => this.deltas.apply(ops)));
      this.hold.rebind(this.doc);
      return error;
    } finally {
      if (!edits) {
        /* nothing a mark or a control depends on has changed */
      } else if (this.detachedState) this.sync();
      else this.clip();
      this.relayout();
      this.hold.redraw();
    }
  }

  /** Runs `f` with the document as the program has it, without what the
   * host shows on it (SPEC §9.11). */
  asProgram<T>(f: () => T): T {
    return this.live.lifted(f);
  }

  /** The program answered this surface's events up to `ack`. */
  answered(ack: number) {
    this.hold.answered(ack);
  }

  /** The surface is paced no more, or the session speaks another version:
   * it shows nothing of its own. */
  dropFeedback() {
    this.dropWheelRests();
    this.hold.clear();
  }

  look(id: string, props: string[]): { props: Record<string, number | null>; attrs: Record<string, string | null>; active: boolean; ink: boolean } | null {
    const el = this.doc.getElementById(id);
    if (!el) return null;
    const names = ["--hotty-translate-x", "--hotty-translate-y", "--hotty-scale", "--hotty-rotate", "--hotty-origin-x", "--hotty-origin-y", ...props];
    return {
      props: Object.fromEntries(names.map((name) => {
        const v = this.live.prop(el, name);
        return [name, v === null ? null : Number(v)];
      })),
      attrs: Object.fromEntries(["aria-busy", "data-hotty-moving"].map((name) => [name, el.getAttribute(name)])),
      active: el.matches(":active"),
      ink: this.hold.inked(el),
    };
  }

  private editDocument<T>(edit: () => T): T {
    const commits = this.documentCommits = new Set<Element>();
    try {
      return edit();
    } finally {
      this.documentCommits = null;
      for (const el of commits) this.commitField(el);
    }
  }

  // --- Ownership (SPEC §5.5) -----------------------------------------------

  get detached(): boolean {
    return this.detachedState;
  }

  /** `a=detach`: nothing in the surface reaches the program any more. A
   * surface that has the keyboard gives it back silently, with no `change`
   * and no `blur`, and its form controls act disabled. */
  detach() {
    if (!this.detachedState) {
      this.detachedState = true; // from here on, emit() sends nothing
      this.buttonHold = null;
      this.dropDrag(); // it ends with nothing more reported (SPEC §9.1)
      this.dropWheelRests();
      this.hold.clear();
      const had = (this.keyboard && this.waiting === null) || this.frameFocused();
      this.prefix = false;
      this.keyboard = false;
      this.waiting = null;
      this.told = null;
      this.focusedControl()?.blur();
      if (had) this.giveBack();
    }
    this.sync();
  }

  /** Disables the form controls of a detached surface, as if each had the
   * `disabled` attribute, or enables those it disabled, and marks its
   * hyperlinks for the host's stylesheet. The attributes are the host's
   * own: the document reports the program's (SPEC §16). */
  private sync() {
    const detached = this.detachedState;
    for (const el of Array.from(this.doc.querySelectorAll(CONTROLS))) {
      if (!detached) this.resolver.removeOwn(el, "disabled");
      else if (!el.hasAttribute("disabled")) this.resolver.setOwn(el, "disabled", "");
    }
    for (const a of Array.from(this.doc.querySelectorAll("a"))) {
      if (detached && this.isHyperlink(a)) {
        if (!a.hasAttribute(HYPERLINK)) this.resolver.setOwn(a, HYPERLINK, "");
      } else this.resolver.removeOwn(a, HYPERLINK);
    }
    this.restyle();
  }

  private copyAttributes(from: Element, to: Element) {
    for (const [name] of this.resolver.attributes(to)) {
      if (!from.hasAttribute(name)) this.resolver.remove(to, name);
    }
    for (const [name, value] of this.resolver.attributes(from)) this.resolver.set(to, name, value);
  }

  /** Rows the content needs at `cols` columns (`r=auto`). */
  contentRows(cols: number, cellW: number, cellH: number): number {
    // Laid out, unseen, whatever the surface was showing.
    Object.assign(this.box.style, { display: "block", visibility: "hidden" });
    return this.neededRows(cols, cellW, cellH);
  }

  /**
   * Rows the document needs at `cols` columns: `r=auto`'s, and `fit`'s
   * (SPEC §5.2). The frame is laid out at the width a placement gives it
   * and a height of 1px, so the viewport adds nothing, then restored in the
   * same task: nothing is drawn in between.
   */
  private neededRows(cols: number, cellW: number, cellH: number): number {
    const f = this.frame.style;
    const [width, height] = [f.width, f.height];
    // A document that scrolls would show its root's scrollbar at 1px, and
    // lay its content out narrower: the root is measured clipped.
    const root = this.doc.documentElement;
    if (this.axes) this.resolver.setOwn(root, MEASURE, "");
    Object.assign(f, { width: `${Math.round(cols * cellW)}px`, height: "1px" });
    const h = root.scrollHeight;
    Object.assign(f, { width, height });
    if (this.axes) this.resolver.removeOwn(root, MEASURE);
    return Math.max(1, Math.min(1000, Math.ceil(h / cellH)));
  }

  /**
   * In a document that scrolls along one axis only, the elements whose
   * `overflow` along the other is `auto` or `scroll` are marked (`CLIP`), so
   * that the host stylesheet clips that axis as `overflow: hidden` does
   * (SPEC §5.3): no scrollbar, and nothing the user does scrolls it. CSS
   * cannot select by a computed value, so the addon reads it, with its own
   * rule off (`UNCLIPPED`), each time the document or its style may have
   * changed: a document, a delta that edits it (`delta`), the host
   * stylesheet, a style sheet that has loaded, failed or lost its resource. Style only, no layout, and
   * only for a document with `scroll` of 1 or 2.
   *
   * The rule goes off only where an element is marked: with none, every
   * element shows the document's own value as it is, and nothing is
   * restyled for the reading. With some, they alone are restyled, off and
   * on (`scrollCss`).
   */
  private clip() {
    const prop = this.axes === 1 ? "overflowX" : this.axes === 2 ? "overflowY" : null;
    if (!prop && !this.clipping) return;
    const marked = new Set(this.doc.querySelectorAll(`[${CLIP}]`));
    const want = new Set<Element>();
    if (prop) {
      const root = this.doc.documentElement;
      const win = this.frame.contentWindow!;
      const read = (el: Element) => {
        if (/auto|scroll/.test(win.getComputedStyle(el)[prop])) want.add(el);
      };
      if (marked.size) this.resolver.setOwn(root, UNCLIPPED, "");
      read(this.doc.body);
      for (const el of this.doc.body.querySelectorAll("*")) read(el);
      if (marked.size) this.resolver.removeOwn(root, UNCLIPPED);
    }
    for (const el of marked) if (!want.has(el)) this.resolver.removeOwn(el, CLIP);
    for (const el of want) if (!marked.has(el)) this.resolver.setOwn(el, CLIP, "");
    this.clipping = want.size > 0;
  }

  // --- Fit (SPEC §5.2: f=1 on a=place) --------------------------------------

  /**
   * `f=1` on the surface: from `rows`, the placement's own, the program
   * hears `fit` whenever the rows the document needs differ from those it
   * heard last. `null`: the surface did not ask, or has no placement.
   *
   * What can change the height asks for a check in the next frame drawn:
   * a document, a delta, a resource (`refresh`), the host stylesheet (cell
   * size, font), an image, stylesheet or font loading, and, for whatever
   * else does (the user opening a `<details>`, say), the root's and the
   * body's boxes changing size. One check per frame, so one `fit` at most.
   */
  setFit(rows: number | null) {
    this.fitRows = rows;
    if (rows === null) {
      this.fitObserver?.disconnect();
      this.fitObserver = null;
      if (this.fitFrame) this.frame.ownerDocument.defaultView?.cancelAnimationFrame(this.fitFrame);
      this.fitFrame = 0;
      this.fitDirty = false;
      return;
    }
    if (!this.fitObserver) {
      this.fitObserver = new ResizeObserver(() => this.refit());
      this.fitObserver.observe(this.doc.documentElement);
      this.fitObserver.observe(this.doc.body);
    }
    this.refit();
  }

  /** The document's height may have changed: a check in the next frame
   * drawn. A surface out of view draws none; it checks once shown. */
  private refit() {
    if (this.fitRows === null) return;
    this.fitDirty = true;
    if (this.fitFrame || !this.shown) return;
    this.fitFrame = this.frame.ownerDocument.defaultView!.requestAnimationFrame(() => {
      this.fitFrame = 0;
      this.checkFit();
    });
  }

  private checkFit() {
    if (this.fitRows === null || !this.fitDirty || !this.shown || this.stylesLoading()) return;
    this.fitDirty = false;
    if (this.detachedState) return; // it sends no events (§5.5)
    const rows = this.neededRows(this.cols, this.cellW, this.cellH);
    this.awaitFonts();
    if (rows === this.fitRows) return;
    this.fitRows = rows;
    this.emit("fit", "", { r: rows });
  }

  /** A resource changed (`a=res`, `a=del`): what names it resolves again.
   * Where that is a style sheet, the marks are read again now (`clip`): a
   * link whose resource is gone loads nothing, so nothing would say that
   * its rules are. One that loads is read once more when it has
   * (`listen`). An image or a font changes no element's overflow. */
  refresh(names: Set<string>) {
    let sheets = false;
    if (this.resolver.refresh(names, (el, href) => {
      sheets = true;
      if (href !== null && !el.hasAttribute("disabled")) this.loadingStyles.set(el as HTMLLinkElement, href);
    })) {
      if (sheets) this.clip();
      this.relayout();
    }
  }

  private stylesLoading(): boolean {
    for (const [link, href] of this.loadingStyles) {
      if (!link.isConnected || link.getAttribute("href") !== href || link.hasAttribute("disabled") || !link.rel.toLowerCase().split(/[ \t\n\f\r]+/).includes("stylesheet")) {
        this.loadingStyles.delete(link);
      }
    }
    return this.loadingStyles.size > 0;
  }

  /** The layout may have changed: `fit` and `view` check it in the next
   * frame drawn. */
  private relayout() {
    this.fixFocus();
    this.refit();
    this.requestView();
  }

  /** After a measure: a font that still loads may change it. WebKit sends
   * no `loadingdone`, and what moves need not change its size. */
  private awaitFonts() {
    const { fonts } = this.doc;
    if (this.fontsAwaited || fonts.status !== "loading") return;
    this.fontsAwaited = true;
    void fonts.ready.then(() => {
      this.fontsAwaited = false;
      this.relayout();
    });
  }

  // --- Reveal and view (SPEC §6.1, §9.5) -----------------------------------

  /**
   * A placement begins (`a=place`, SPEC §5.2). Its first `view` goes out
   * once the document is laid out in it and drawn, if what it carries
   * differs from what the program last heard (§9.5). Placing again, a new
   * window, is a new placement.
   */
  beginPlacement() {
    this.endPlacement();
    this.placed = true;
    this.requestView();
  }

  /** The placement goes (`a=hide`, `a=del`, its line gone): no `view` until
   * the next, which reports how what it carries differs from what the
   * program last heard (SPEC §9.5). */
  endPlacement() {
    this.scrollDestinations.clear();
    this.placed = false;
    this.keep = false;
    this.viewDirty = false;
    if (this.viewFrame) this.frame.ownerDocument.defaultView?.cancelAnimationFrame(this.viewFrame);
    this.viewFrame = 0;
    this.viewObservers?.size.disconnect();
    this.viewObservers?.window.disconnect();
    this.viewObservers = null;
    this.viewWatched.clear();
    this.moving.clear();
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
  }

  /**
   * `reveal` (SPEC §6.1): scrolls the boxes that hold `el`, along the axes
   * the document scrolls. A surface not placed has nothing in view to bring
   * it into, and scrolls nothing. One placed but out of view (§5.4) is laid
   * out unseen for the operation, as `r=auto` measures.
   */
  private reveal(el: Element, where: Reveal) {
    if (!this.placed || !this.axes) return;
    this.scrollDestinations.clear();
    this.layoutForScroll();
    reveal(el, where, this.axes, 0.5 / (this.frame.ownerDocument.defaultView?.devicePixelRatio || 1));
  }

  /** Keep an explicitly scrolled offscreen frame laid out, without drawing
   * it. Chromium can lose an offset set while a frame is briefly displayed
   * and then suspended again in the same task. */
  private layoutForScroll() {
    if (this.box.style.display !== "none") return;
    this.offscreenLayout = true;
    this.box.style.visibility = "hidden";
    this.layOut();
  }

  /** Where the root stood when its frame was last taken out of layout, if
   * it was scrolled. */
  private rootKept: { left: number; top: number } | null = null;

  /**
   * Takes the frame out of layout: the browser skips its style, layout and
   * paint. The document stays as it is (SPEC §5.4), and so must its
   * offsets. Chromium keeps a box's, but drops the root's once the
   * document has grown while its frame had no layout, so the root's are
   * noted here, where they can still be read, and put back by `layOut`.
   */
  private layOff() {
    // A note still held is of a frame laid out only to be measured
    // (`contentRows`), which may have lost them already.
    if (this.box.style.display !== "none" && !this.rootKept) {
      const root = this.doc.scrollingElement;
      this.rootKept = root && (root.scrollLeft || root.scrollTop) ? { left: root.scrollLeft, top: root.scrollTop } : null;
    }
    this.box.style.display = "none";
  }

  /** Lays the frame out again, its root where it stood, as far as the
   * document now reaches: before anything scrolls it, and before a frame
   * of it is drawn. */
  private layOut() {
    this.box.style.display = "block";
    const kept = this.rootKept;
    this.rootKept = null;
    const root = this.doc.scrollingElement;
    if (kept && root && (root.scrollLeft !== kept.left || root.scrollTop !== kept.top)) {
      root.scrollTo({ ...kept, behavior: "instant" });
    }
  }

  /**
   * What is in view may have changed (SPEC §9.5): a check in the next frame
   * drawn, once every scroll under way has come to rest. One check per
   * frame, so one `view` at most. A placement out of view draws no frame,
   * and checks once it is shown again.
   */
  private requestView() {
    if (!this.placed) return;
    this.viewDirty = true;
    if (this.viewFrame || (this.moving.size && !this.host.speaks012()) || !this.shown) return;
    this.viewFrame = this.frame.ownerDocument.defaultView!.requestAnimationFrame(() => {
      this.viewFrame = 0;
      this.checkView();
    });
  }

  /** A box scrolled (SPEC §9.5): what comes into view or leaves it is told
   * at once, the rest once it rests. */
  private viewScrolled(e: Event) {
    if (!this.placed || !e.target) return;
    this.moving.add(e.target);
    this.requestView();
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = setTimeout(() => {
      this.scrollDestinations.clear();
      this.rested();
    }, SCROLL_ENDS ? SCROLL_REST_LONG_MS : SCROLL_REST_MS);
  }

  /** A box came to rest (`scrollend`): once all have, what is in view is
   * checked. */
  private scrollEnded(e: Event) {
    const el = e.target === this.doc ? this.doc.scrollingElement : e.target;
    if (el && isElement(el)) {
      const dest = this.scrollDestinations.get(el);
      // A previous smooth step can end just as the next one is queued.
      // Keep the newer destination until reached, unless CSS snapped it.
      if (dest && (Math.abs(el.scrollTop - dest.top) > 1 || Math.abs(el.scrollLeft - dest.left) > 1) &&
          el.ownerDocument.defaultView!.getComputedStyle(el).scrollSnapType === "none") return;
      this.scrollDestinations.delete(el);
    }
    if (e.target && this.moving.delete(e.target) && !this.moving.size) this.rested();
  }

  private rested() {
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    this.moving.clear();
    this.requestView();
  }

  /**
   * `view` (SPEC §9.5), if what it would carry changed since the program
   * last heard it, and while something moves only if which elements are in
   * view did: every element with `view` in its `data-on` and an id
   * that is in view, with its area, and `end`. A document with none that
   * asks sends none. A detached surface sends none (§5.5).
   */
  private checkView() {
    if (!this.placed || !this.viewDirty || !this.shown || this.stylesLoading()) return;
    // An 0.11 session hears of a scroll once it rests.
    if (this.moving.size && !this.host.speaks012()) return;
    const moving = this.moving.size > 0 || this.hold.moving();
    // What moved is told again at the rest.
    this.viewDirty = moving;
    if (this.detachedState) return;
    const asks = Array.from(this.doc.querySelectorAll("[data-on~=view][id]")).filter((el) => el.id !== "");
    this.watchViews(asks);
    if (!asks.length) {
      this.viewSent = null;
      this.viewIds = null;
      return;
    }
    const inView: Record<string, Area> = Object.create(null);
    const shown = this.shownRect();
    const dpr = this.frame.ownerDocument.defaultView?.devicePixelRatio || 1;
    const tol = (edge: number, axis: Axis) => slack(edge, axis === "x" ? this.cellW : this.cellH, dpr);
    for (const el of asks) {
      // Two elements of one id are one handle: the first in view stands.
      if (el.id in inView || !el.id.isWellFormed() || !rendered(el) || !shows(el, shown, tol, this.host.speaks012() ? parseMargin(el.getAttribute("data-view-margin")) : null)) continue;
      inView[el.id] = this.areaOf(el);
    }
    const end = atEnd(this.doc, this.axes);
    this.awaitFonts();
    const key = JSON.stringify([end, Object.keys(inView).sort().map((id) => [id, inView[id]])]);
    const ids = JSON.stringify(Object.keys(inView).sort());
    if (key === this.viewSent || (moving && ids === this.viewIds)) return;
    this.viewSent = key;
    this.viewIds = ids;
    this.emit("view", "", { in: inView, end });
  }

  /** The placement's window (SPEC §5.2) within the viewport, without its
   * scrollbars, in the frame's pixels: what the user can see of the
   * document. */
  private shownRect() {
    const root = this.doc.documentElement;
    const left = Math.round(this.win.x * this.cellW);
    const top = this.win.y * this.cellH;
    return {
      left,
      top,
      right: Math.min(root.clientWidth, left + Math.round(this.win.w * this.cellW)),
      bottom: Math.min(root.clientHeight, top + this.win.h * this.cellH),
    };
  }

  /** The observers watch the elements that ask, as deltas add and remove
   * them, and the root and the body, from the first that asks in the
   * placement. */
  private watchViews(asks: Element[]) {
    if (!asks.length && !this.viewObservers) return;
    if (!this.viewObservers) {
      // Coming into the window or leaving it: the window, as margins inside
      // the surface's viewport (SPEC §5.2).
      const w = this.win;
      const [left, top] = [Math.round(w.x * this.cellW), w.y * this.cellH];
      const [right, bottom] = [Math.round(this.cols * this.cellW) - left - Math.round(w.w * this.cellW), (this.rows - w.y - w.h) * this.cellH];
      this.viewObservers = {
        size: new ResizeObserver(() => this.requestView()),
        window: new IntersectionObserver(() => this.requestView(), { root: this.doc, rootMargin: `${-top}px ${-right}px ${-bottom}px ${-left}px` }),
      };
      this.viewObservers.size.observe(this.doc.documentElement);
      this.viewObservers.size.observe(this.doc.body);
    }
    const o = this.viewObservers;
    const now = new Set(asks);
    for (const el of this.viewWatched) {
      if (now.has(el)) continue;
      o.size.unobserve(el);
      o.window.unobserve(el);
      this.viewWatched.delete(el);
    }
    for (const el of now) {
      if (this.viewWatched.has(el)) continue;
      o.size.observe(el);
      o.window.observe(el);
      this.viewWatched.add(el);
    }
  }

  /** The surface is `cols`×`rows` cells, and the box shows `win` of it:
   *  the document keeps the whole size, offset by the window's corner. */
  setSize(cols: number, rows: number, cellW: number, cellH: number, win: Window = { x: 0, y: 0, w: cols, h: rows }) {
    this.cols = cols;
    this.rows = rows;
    this.win = win;
    this.cellW = cellW;
    this.cellH = cellH;
    Object.assign(this.frame.style, {
      left: `${-Math.round(win.x * cellW)}px`,
      top: `${-win.y * cellH}px`,
      width: `${Math.round(cols * cellW)}px`,
      height: `${rows * cellH}px`,
    });
    this.box.style.width = `${Math.round(win.w * cellW)}px`;
    this.box.style.height = `${win.h * cellH}px`;
    this.fixFocus();
  }

  /** The placement's z (SPEC §5.2): CSS z-index on the box, so overlapping
   *  boxes stack by it, and by their order in the layer at the same z. */
  setZ(z: number) {
    this.box.style.zIndex = String(z);
  }

  /** `keep=1` on the placement that has begun (SPEC §5.2): it ends with
   * it (`endPlacement`). */
  setKeep(on: boolean) {
    this.keep = on;
  }

  /** Whether the surface keeps the keyboard through a press elsewhere
   * (SPEC §10.1): it is placed with `keep=1`, and a control of its own that
   * takes text has the focus, a text field or an editing host. A detached
   * surface holds nothing. */
  holds(): boolean {
    if (!this.keep || this.detachedState || !this.keyboard || this.waiting !== null) return false;
    const a = this.focusedControl();
    return a !== null && (this.isTextField(a) || a.isContentEditable);
  }

  /** Whether the press at `e` is held off (SPEC §10.1, `keep`): a surface
   * keeps the keyboard, the press is a finger's or a pen's, and it is on
   * what takes no focus, or on what a click works without it. A mouse's
   * press takes the keyboard as without `keep`: its default also starts a
   * text selection, which a mouse would lose in every other surface. */
  private heldOff(e: Event): boolean {
    if ((this.pressBy !== "touch" && this.pressBy !== "pen") || !this.host.held()) return false;
    const el = this.detachedState ? null : focusTargetAt(e, this.hyper);
    return !el || actsUnfocused(el);
  }

  private get shown(): boolean {
    return this.box.style.visibility === "visible";
  }

  /** Shows the surface with its top-left corner at (x, y) in the screen's pixels. */
  show(x: number, y: number) {
    this.offscreenLayout = false;
    this.box.style.left = `${x}px`;
    this.box.style.top = `${y}px`;
    this.box.style.visibility = "visible";
    this.layOut();
    if (this.fitDirty) this.refit(); // what changed while out of view
    if (this.viewDirty) this.requestView();
  }

  /** Out of view (its line left the screen): a drag under way ends
   * (SPEC §9.1). */
  hide() {
    this.cancelDrag();
    this.dropAlt();
    this.box.style.visibility = "hidden";
    if (!this.offscreenLayout) this.layOff();
  }

  /** No placement (hidden, or not placed yet): the document stays, and the
   *  browser skips its style, layout and paint until it is placed again. */
  park() {
    this.offscreenLayout = false;
    this.box.style.visibility = "hidden";
    this.layOff();
  }

  /** Destroyed: it says nothing more. */
  private gone = false;

  destroy() {
    this.endThrough();
    this.setFit(null);
    this.endPlacement();
    this.dropDrag();
    this.dropAlt();
    if (this.settling) clearTimeout(this.settling);
    if (this.caretFrame) this.frame.ownerDocument.defaultView?.cancelAnimationFrame(this.caretFrame);
    this.prefix = false;
    // A focus that waits leaves the page's focus where it is.
    if ((this.keyboard && this.waiting === null) || this.frameFocused()) this.host.focusTerminal();
    this.waiting = null;
    // Gone for the program and the user from here on, though its frame can
    // stay, hidden, until the fingers in it are up (`leave.ts`).
    this.gone = true;
    this.host.frames.leaving.out(this.box);
  }

  // --- Keyboard (PROTOCOL §8, Q-0005) -------------------------------------

  hasKeyboard(): boolean {
    return this.keyboard;
  }

  /** The text selected in the surface, for the host's copy keys (SPEC
   * §11): the focused text field's selection, never a password field's, or
   * else the document's. */
  selectedText(): string {
    const el = this.doc.activeElement as HTMLInputElement | null;
    if (el && (el.localName === "input" || el.localName === "textarea")) {
      const type = (this.resolver.get(el, "type") ?? el.type ?? "").toLowerCase();
      if (type === "password") return "";
      try {
        const [a, b] = [el.selectionStart, el.selectionEnd];
        return a === null || b === null ? "" : el.value.slice(a, b);
      } catch {
        return ""; // a type with no text selection
      }
    }
    return this.doc.getSelection()?.toString() ?? "";
  }

  /**
   * A key for the selection in the document outside a text field (SPEC
   * §11): null when there is none, or a focused text field holds the
   * selection; else its text when the document selection's keymap
   * binds the key to `copy`, and false
   * when it does not, the key going on as if nothing were selected.
   */
  selectionCopy(e: KeyboardEvent): string | false | null {
    const active = this.doc.activeElement;
    if (isValueField(active) || (active as HTMLElement | null)?.isContentEditable) return null;
    const sel = this.doc.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const text = sel.toString();
    if (text === "") return null;
    const keymap = this.keymapOf(null, "selection");
    const named = pressNames(e).find((n) => keymap.binds(n));
    return named !== undefined && keymap.lookup(named) === "copy" ? text : false;
  }

  /** The browser's own long press selected text here with a finger that
   * had pressed nothing yet: that is its press (SPEC §9.1), and there is
   * one selection (§11). The browser makes the selection itself, so it is
   * taken as it appears. A field's own is not the document's. */
  private touchSelected() {
    if (!this.touchOwes) return;
    const sel = this.doc.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    const active = this.doc.activeElement;
    if (active && (this.isTextField(active) || (active as HTMLElement).isContentEditable)) return;
    this.touchOwes = false;
    this.host.pressed(this.name);
  }

  /** Drops the document's selection: the user pressed elsewhere (SPEC §11).
   * Not where a text field or an editing host has the focus: what is
   * selected in it, or its caret alone, is the field's own (§10.2), and the
   * document's selection is how the browser holds it. Taking that out
   * drops nothing (the next key has it back), but the field reads as
   * [0, 0] meanwhile, which goes out as a `caret` the user never made, and
   * a phone may put its on-screen keyboard away. A press that moves the
   * keyboard blurs the field anyway; one that does not, a finger that
   * rests or pans elsewhere, leaves it as it is. */
  clearSelection() {
    const sel = this.doc.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const active = this.doc.activeElement;
    if (active && (this.isTextField(active) || (active as HTMLElement).isContentEditable)) return;
    sel.removeAllRanges();
  }

  /** `a=focus`: the surface takes the keyboard, at `target` if given. With
   * `now` false, the page's focus is outside the terminal, and stays there:
   * the surface has the keyboard, and takes the browser's focus when the
   * terminal does (`takeFocus`). */
  focus(target?: string, now = true) {
    const el = target ? this.doc.getElementById(target) : null;
    if (target && !el) throw new Error(target);
    // The program takes the keys back (SPEC §10.5), whether or not focus moves.
    this.prefix = false;
    this.waiting = null;
    if (!now) {
      this.keyboard = true;
      this.waiting = target ?? "";
      return;
    }
    this.programFocus = true;
    try {
      // Focusing the frame while focus is in it would blur its window:
      // a blur the surface never had.
      // Focus scrolls the element into view (SPEC §5.3) as reveal does, the
      // document only: the browser's own focus scroll would take the page
      // along.
      if (!this.frameFocused()) {
        this.frame.focus({ preventScroll: true });
        this.frame.contentWindow?.focus();
      }
      const had = this.focusedControl();
      const to = (el as HTMLElement | null) ?? (had ? null : this.tabbable()[0]);
      if (to) {
        to.focus({ preventScroll: true });
        this.reveal(to, "");
      }
      this.keyboard = true;
      // No echo (SPEC §10.1): the program knows where it put focus.
      this.told = this.focusedControl();
      // A text field it moves to has its selection back (§10.2).
      if (this.told && this.told !== had && this.isTextField(this.told)) this.restoreSelection(this.told);
    } finally {
      setTimeout(() => (this.programFocus = false), 0);
    }
  }

  /** `a=blur`, or the keyboard leaving: the edited control commits first. */
  blur() {
    // A press still settling must not focus its element again: the
    // keyboard left after it (Tab past the last element, or `a=blur`).
    this.pressed = null;
    this.prefix = false;
    // A focus that waits had no control focused, so none commits: the
    // keyboard leaves with `blur`, and the page's focus stays.
    if (this.dropWait(true)) return;
    // The browser's focus goes from the control straight to the terminal's
    // own field, with no moment in which no field has it: a phone's
    // on-screen keyboard closes in such a moment. The control commits as
    // the focus leaves its frame (the window's `blur`).
    if (this.keyboard && this.frameFocused()) this.host.focusTerminal();
    this.commit();
    if (this.keyboard || this.frameFocused()) this.giveBack();
  }

  /** The terminal has the page's focus, and not by a click: the focus that
   * waited moves now, as the program's (no echo). Its element may have gone
   * meanwhile; the surface takes the focus all the same. */
  takeFocus() {
    if (this.waiting === null) return;
    const target = this.waiting;
    this.waiting = null;
    const el = target ? this.doc.getElementById(target) : null;
    this.focus(el ? target : undefined);
  }

  /** A focus that waits ends without moving: a click elsewhere gives the
   * keyboard back (SPEC §10.1), and says so with `blur` when `say`;
   * another `a=focus` moves it, and the program knows. Whether one waited. */
  dropWait(say: boolean): boolean {
    if (this.waiting === null) return false;
    this.waiting = null;
    this.keyboard = false;
    this.told = null;
    if (say) this.emit("blur", "");
    return true;
  }

  /** The browser's focus goes from the frame to the terminal. The frame lets
   * go of it first: Firefox can leave the frame focused otherwise. */
  private giveBack() {
    this.frame.blur();
    this.host.focusTerminal();
  }

  private commit() {
    const active = this.focusedControl();
    if (active) active.blur(); // fires `change` if the value changed
  }

  /** Complete focus fixup before input where the browser defers it to rendering. */
  private fixFocus() {
    if (!this.keyboard || this.waiting !== null) return;
    const active = this.focusedControl();
    if (active && this.shown && !this.focusable(active)) active.blur();
    if (!this.focusedControl()) this.told = null;
  }

  private focusable(el: HTMLElement): boolean {
    if (this.isHyperlink(el) || el.matches(":disabled, input[type=hidden]") || el.closest("[inert]") ||
        (!takesFocus(el, this.hyper) && !/^[\t\n\f\r ]*[+-]?\d+/.test(el.getAttribute("tabindex") ?? ""))) return false;
    return this.frame.contentWindow!.getComputedStyle(el).visibility === "visible" &&
      el.checkVisibility();
  }

  private focusedControl(): HTMLElement | null {
    const a = this.doc.activeElement;
    return a && a !== this.doc.body && a !== this.doc.documentElement ? (a as HTMLElement) : null;
  }

  /** Whether the browser's focus is in this surface's frame. */
  private frameFocused(): boolean {
    return this.frame.ownerDocument.activeElement === this.frame;
  }

  /**
   * A press (SPEC §10.1). On an element that takes focus, the focus that
   * follows gives the surface the keyboard (`onFocusIn`). On anything else,
   * or anywhere in a detached surface, it takes nothing: a surface that had
   * the keyboard gives it back (its control commits, then `blur`), and the
   * focus the browser gives the frame anyway goes back to the terminal.
   */
  private onPress(e: MouseEvent) {
    // A touch is a click only once it lifts, as a tap: its mousedown.
    if (e.type === "pointerdown" && (e as PointerEvent).pointerType === "touch") return;
    // Only a click (the primary button) moves the keyboard. Focus stays where
    // the browser puts it for the others: a context menu's Copy copies the
    // selection of the frame that has it.
    if (e.button !== 0) {
      this.auxPress = true;
      setTimeout(() => (this.auxPress = false), 0);
      return;
    }
    this.pressAt(e);
  }

  /** What a click (SPEC §10.1) at `e`'s target does to the keyboard: a
   * press of the primary button, a tap, or a touch that becomes a drag. */
  private pressAt(e: Event) {
    // A press that focuses an element ends a prefix (SPEC §10.5), and one
    // that takes the keyboard from the surface does.
    this.prefix = false;
    // A surface keeps the keyboard through this press (SPEC §10.1, `keep`):
    // no focus moves, nothing commits and no `blur` is sent. What would
    // move the focus is the browser's default for the mousedown, which is
    // prevented there.
    if (this.heldOff(e)) {
      this.host.clicked(this.name);
      return;
    }
    const el = this.detachedState ? null : focusTargetAt(e, this.hyper);
    // A finger's tap makes its press once it has lifted, and the browser's
    // default for that press moves the focus into the frame. Where nothing
    // takes it, `settle` gives it back, but a moment late: a phone's
    // on-screen keyboard has gone by then. So that default is prevented,
    // and the focus never leaves the terminal. That default also drops the
    // document's selection, which is done here in its place. A mouse's and
    // a pen's press are left alone, whose default starts a selection, and
    // so is a press that comes while the finger is down, a long press's.
    const kept = !el && this.tapPress && e.type === "mousedown";
    if (kept) {
      e.preventDefault();
      this.clearSelection();
    }
    // A focus that waits elsewhere ends: this is a click elsewhere.
    this.host.clicked(this.name, kept);
    // One that waits here ends too. On an element that takes focus, the
    // focus is the user's, and reported; on anything else, the keyboard the
    // surface had goes back, as below.
    if (this.waiting !== null) {
      this.waiting = null;
      if (el) this.keyboard = false;
    }
    if (el) {
      this.pressed = el;
      this.settle();
      return;
    }
    this.pressNothing = true;
    if (this.keyboard) {
      this.commit();
      this.keyboard = false;
      this.told = null;
      this.emit("blur", "");
    }
    this.settle();
  }

  /**
   * Once the browser is done with a press (its default action focuses the
   * frame): an element that takes focus has it, even where the browser does
   * not focus one on a click (a button on a Mac, say); and focus the
   * surface does not hold goes back to the terminal. The frame keeps it
   * until then, so text selection starts as usual.
   */
  private settle() {
    if (this.settling) return;
    this.settling = setTimeout(() => {
      this.settling = null;
      this.focusPressed();
      this.pressed = null;
      this.pressNothing = false;
      if (!this.keyboard && this.frameFocused()) this.giveBack();
    }, 0);
  }

  /** The element a press is to focus (`pressAt`) has the focus. After the
   * browser's own press, where the surface does not have the keyboard: the
   * browser has moved the focus where it moves one. For a `made` press
   * (`tapFrom`) the focus moves as the browser moves it: from another
   * element of the surface too. */
  private focusPressed(made = false) {
    const el = this.pressed;
    if (!el || this.detachedState || !el.isConnected || this.doc.activeElement === el) return;
    if (this.keyboard && !made) return;
    // Focusing the frame while focus is in it would blur its window.
    if (!(made && this.frameFocused())) this.frame.focus({ preventScroll: true });
    el.focus({ preventScroll: true });
  }

  /** An element got focus: the surface takes the keyboard if the element is
   * one that takes focus, and the focus is neither the program's (no echo)
   * nor a detached surface's. The program hears where the user put focus,
   * each time it is another element than the one it knows (SPEC §10.1). */
  private onFocusIn(e: FocusEvent) {
    const el = isElement(e.target as EventTarget) ? (e.target as Element) : null;
    if (this.programFocus) {
      this.told = el;
      return;
    }
    if (this.auxPress || this.mismatchedButton) return;
    if (this.detachedState || this.pressNothing || !el || !takesFocus(el, this.hyper)) {
      this.settle();
      return;
    }
    const gained = !this.keyboard;
    this.keyboard = true;
    if (!gained && el === this.told) return;
    this.told = el;
    // `t`: the nearest element with an id, from the focused one outward.
    this.emit("focus", el.closest('[id]:not([id=""])')?.id ?? "");
  }

  private tabbable(): HTMLElement[] {
    const all = this.doc.querySelectorAll<HTMLElement>(
      "a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex], [contenteditable=''], [contenteditable=true]",
    );
    return Array.from(all)
      .filter((el) => (el.tabIndex >= 0 || (!el.hasAttribute("tabindex") && takesFocus(el, this.hyper))) && this.focusable(el))
      .sort((a, b) => (a.tabIndex > 0 ? a.tabIndex : Infinity) - (b.tabIndex > 0 ? b.tabIndex : Infinity));
  }

  private controlKind(el: Element | null): Control {
    if (!el) return "none";
    const tag = el.localName;
    if (tag === "textarea" || (el as HTMLElement).isContentEditable) return "textarea";
    if (tag === "select") return "select";
    if (tag === "input") {
      const type = this.inputType(el as HTMLInputElement);
      if (FIELD_TYPES.has(type)) return "text";
      if (DATE_TYPES.has(type)) return "date";
      return "activatable";
    }
    if (tag === "button" || tag === "a" || tag === "summary") return "activatable";
    return "none";
  }

  /** Whether the focused element uses the key; if not, the program gets it. */
  private consumes(e: KeyboardEvent, kind: Control): boolean {
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey;
    const k = e.key;
    const printable = [...k].length === 1;
    if (k === "Escape") return false;
    switch (kind) {
      case "date":
        return (plain || (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey)) &&
          (printable || ["Backspace", "Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Enter"].includes(k));
      case "select":
        return plain && (printable || ["ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Enter", " "].includes(k));
      case "activatable":
        return plain && (k === " " || k === "Enter");
      default:
        return false;
    }
  }

  private onKey(e: KeyboardEvent) {
    if (e.isComposing || e.defaultPrevented) return;
    this.fixFocus();
    // The program's menu hides on Escape and on a key it does not list.
    this.host.typed(e);
    // While something is selected, a copy key is the host's (SPEC §11).
    if (this.host.copyKey(e)) {
      e.stopPropagation();
      return;
    }
    if (!this.keyboard) {
      // The frame has the browser's focus without the keyboard, for a moment
      // (a press that took nothing): every key is the terminal's.
      this.settle();
      if (this.host.browserKey(e)) return;
      this.forward(e);
      return;
    }
    // A select's open list has every key, Escape and those its keymap gives
    // the program included (SPEC §10.2). Chromium's list keeps them from
    // the document anyway; where one reaches it, it is the list's.
    if (listOpen(this.focusedControl())) return;
    // After a prefix every key is the program's, Tab and Escape too (SPEC
    // §10.5); the browser's own stay its.
    if (this.prefix) {
      if (!this.host.browserKey(e)) this.forward(e);
      return;
    }
    this.plainKey(e);
  }

  /**
   * A key for the focused element (SPEC §10.2): Tab, a text field's keys,
   * what the element's keymap gives the program, what the element uses, the
   * scroll actions and the keys the document scrolls with; the rest is the
   * program's.
   */
  private plainKey(e: KeyboardEvent) {
    const active = this.focusedControl();
    const kind = this.controlKind(active);
    if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (!e.shiftKey && active && (kind === "text" || kind === "textarea") && this.keymapOf(active, kind === "textarea" ? "multiline" : "input").program("tab")) {
        this.toProgram(e, this.host.encodeKey(e));
        return;
      }
      // Tab moves between controls; past the last one it leaves the surface.
      const order = this.tabbable();
      const at = order.indexOf(this.doc.activeElement as HTMLElement);
      if (!active && order.length) {
        e.preventDefault();
        const next = e.shiftKey ? order[order.length - 1]! : order[0]!;
        next.focus();
        return;
      }
      // A program can focus an element with a negative tabindex. Its
      // place in document order still bounds the next Tab.
      const direction = e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
      const leaving = !order.length || (at < 0 && active
        ? !order.some((el) => active.compareDocumentPosition(el) & direction)
        : e.shiftKey ? at === 0 : at === order.length - 1);
      if (leaving) {
        e.preventDefault();
        this.blur();
      } else {
        this.tabbing = true;
        setTimeout(() => (this.tabbing = false), 0);
      }
      return;
    }
    if (kind === "text" || kind === "textarea") {
      this.scrollDestinations.clear(); // the browser may reveal the caret
      this.fieldKey(e, active!, kind === "textarea");
      return;
    }
    if (this.host.browserKey(e)) return; // the browser's: reload, zoom, …
    const reader = kind === "activatable" ? "button" : kind === "none" ? "element" : kind;
    const keymap = this.keymapOf(active, reader);
    if (keymap.bindings.size && this.programKey(e, keymap)) return;
    if (this.consumes(e, kind)) {
      this.scrollDestinations.clear(); // a native control may move its box
      return;
    }
    if (keymap.bindings.size && this.scrollActionKey(e, active ?? this.doc.body, keymap)) return;
    if (this.axes && this.scrollKey(e)) return;
    if (!this.menuKey(e, active)) this.forward(e);
  }

  /** A key given to the program before the element uses it (§10.2). */
  private programKey(e: KeyboardEvent, keymap: Keymap): boolean {
    const data = this.host.encodeKey(e);
    const keys = asked(keymap, e, data);
    if (!keys.some((k) => keymap.program(k))) return false;
    this.toProgram(e, data);
    if (keys.some((k) => keymap.prefix(k))) this.prefix = true;
    return true;
  }

  /**
   * A key the focused element's keymap binds to a scroll action (SPEC
   * §10.2, *Scrolling keys*), outside a text field, and that the element
   * does not use. Along an axis the document scrolls, it scrolls the
   * nearest box from the element outward that can still move that way, as
   * a gesture goes (§5.3), and never the terminal: where nothing can move,
   * the key is used and does nothing. Along an axis the document does not
   * scroll, it goes on as if its keymap did not bind it. The key is named
   * as in a text field (`fieldKey`).
   */
  private scrollActionKey(e: KeyboardEvent, el: Element, keymap: Keymap): boolean {
    const data = this.host.encodeKey(e);
    const action = asked(keymap, e, data).map((k) => keymap.scroll(k)).find((a) => a !== null);
    const k = action ? SCROLL_ACTIONS[action] : undefined;
    if (!k || !(this.axes & (k.axis === "y" ? 1 : 2))) return false;
    e.preventDefault();
    e.stopPropagation();
    this.scrollAction(el, action!);
    return true;
  }

  /** A delta's or a key's scroll action, confined to this document. */
  private scrollAction(el: Element, action: string) {
    if (!this.placed) return;
    const k = SCROLL_ACTIONS[action];
    if (!k || !(this.axes & (k.axis === "y" ? 1 : 2))) return;
    this.finger?.stopFling();
    this.layoutForScroll();
    const to = this.scroller(el, k.axis, k.sign);
    if (typeof to !== "string") this.scrollBox(to, k);
  }

  /** Scrolls `to` as a key does (`KeyScroll`), by Chromium's amounts. */
  private scrollBox(to: Element, k: KeyScroll) {
    this.finger?.stopFling();
    const y = k.axis === "y";
    const port = y ? to.clientHeight : to.clientWidth;
    const by = k.by === "line" ? LINE_PX : k.by === "page" ? Math.max(1, port * PAGE_FRACTION) : k.by === "half" ? Math.max(1, port / 2) : y ? to.scrollHeight : to.scrollWidth;
    const from = this.scrollDestinations.get(to) ?? { left: to.scrollLeft, top: to.scrollTop };
    const next = { ...from };
    const style = to.ownerDocument.defaultView!.getComputedStyle(to);
    if (y) next.top = Math.max(0, Math.min(to.scrollHeight - to.clientHeight, from.top + k.sign * by));
    else {
      const span = to.scrollWidth - to.clientWidth;
      const [min, max] = style.direction === "rtl" ? [-span, 0] : [0, span];
      next.left = Math.max(min, Math.min(max, from.left + k.sign * by));
    }
    // Auto steps complete immediately, including the browser's snapping.
    // Smooth steps keep their destination until scrollend or a gesture.
    if (style.scrollBehavior === "smooth") this.scrollDestinations.set(to, next);
    else this.scrollDestinations.delete(to);
    to.scrollTo(next);
  }

  /** A key the program has, as xterm.js encoded it (`data`; null when it
   * cannot say, and the key goes through it). Its release follows. */
  private toProgram(e: KeyboardEvent, data: string | null) {
    e.preventDefault();
    e.stopPropagation();
    // The key of an edit command the program takes is the command (§10.6).
    if (e.type === "keydown" && this.host.command(e)) return;
    this.forwarded.add(e.code);
    if (data === null) this.host.key(e);
    else if (data) this.host.sendKey(data);
  }

  // --- Text fields (SPEC §10.2, §10.4) ------------------------------------

  /** An input's type, as the browser has it; the program's for a field
   * that is `text` while focused (`NO_CARET`). */
  private inputType(el: HTMLInputElement): string {
    return el === this.masked ? (this.resolver.get(el, "type") ?? "").toLowerCase() : el.type;
  }

  /** Whether a text field has text selected. */
  private selects(el: HTMLElement): boolean {
    if (isValueField(el)) return el.selectionStart !== el.selectionEnd;
    const sel = this.doc.getSelection();
    return !!sel && !sel.isCollapsed && el.contains(sel.anchorNode);
  }

  /**
   * A key in a text field, offered at most twice (SPEC §10.4). A key that
   * types no text is offered first as pressed, named from the DOM's event
   * by its physical key and its character (`pressNames`), before xterm.js
   * translates it (on a Mac, Option+ArrowLeft is ESC b to the program).
   * Otherwise it is named as the program would read it: from
   * what xterm.js would send the program for it, in the encoding the
   * program enabled, read as SPEC §10.4 says. The field's resolved keymap
   * says what the field does with each key. A key it leaves goes to the
   * program.
   */
  private fieldKey(e: KeyboardEvent, el: HTMLElement, multiline: boolean) {
    if (this.host.browserKey(e)) return; // the browser's: reload, zoom, …
    const keymap = this.keymapOf(el, multiline ? "multiline" : "input");
    // No copy or cut with nothing selected, nor in a password field: the
    // key is the program's (SPEC §10.2).
    const cuts = this.selects(el) && !(el.localName === "input" && this.inputType(el as HTMLInputElement) === "password");
    const lookup = (key: string) => {
      const use = keymap.lookup(key);
      return (use === "copy" || use === "cut") && !cuts ? null : use;
    };
    // The first name of the press that the keymap binds decides alone: the
    // physical key before the character (SPEC §10.4).
    const named = typesNoText(e) ? pressNames(e).find((n) => keymap.binds(n)) : undefined;
    const first = named !== undefined && lookup(named) !== null;
    const data = first ? "" : this.host.encodeKey(e);
    const keys: InputKey[] = first ? [{ key: named!, data: "" }] : named !== undefined ? [{ key: named, data: data ?? "" }] : typedKeys(e, data);
    const uses = keys.map((k) => (k.key === null ? null : lookup(k.key)));
    // A move with Shift selects (§10.2).
    const extend = keys.map((k) => k.key !== null && keymap.selects(k.key));
    if (uses.every((u) => u === null)) {
      // The program's, unless the document scrolls with it (SPEC §5.3); a
      // key bound to `program` or `prefix` is the program's first (§10.2),
      // and a `prefix` begins one (§10.5).
      const program = keys.some((k) => k.key !== null && keymap.program(k.key));
      if (!program && ((this.axes && this.scrollKey(e)) || this.menuKey(e, el))) return;
      this.toProgram(e, data);
      if (keys.some((k) => k.key !== null && keymap.prefix(k.key))) this.prefix = true;
      return;
    }
    const number = el.localName === "input" && this.inputType(el as HTMLInputElement) === "number";
    if (keys.length === 1) {
      const [use, key] = [uses[0], keys[0]!.key!];
      // A character, typed as the browser types it (input methods, the
      // undo history); Enter that submits, as the browser submits a form
      // with it (the default button's click, and `change` first).
      const typed = use === INSERT && !(number && !NUMBER_CHARS.test(keyText(key) ?? ""));
      const enter = use === "submit" && e.key === "Enter" && el.localName === "input";
      // The browser's own paste, where its key is the one pressed.
      const paste = use === "paste" && first && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey;
      if (typed || enter || paste) {
        this.goal = null;
        return;
      }
    }
    e.preventDefault();
    e.stopPropagation();
    keys.forEach((k, i) => {
      const use = uses[i];
      if (use === null) {
        if (k.data) this.host.sendKey(k.data);
      } else if (use === INSERT) {
        const text = keyText(k.key!) ?? "";
        if (text && (!number || NUMBER_CHARS.test(text))) this.edit(el, multiline, { kind: "type", text });
      } else if (use === "submit") {
        // The field committed, then its form submitted, if it is in one
        // (SPEC §10.2): what Enter does in an `input`.
        this.goal = null;
        this.commitField(el);
        submitFrom(el);
      } else if (use === "undo" || use === "redo") this.undo(el, use === "redo");
      else if (use === "copy") this.host.writeClipboard(this.selectedText());
      else if (use === "cut") this.cut(el);
      else if (use === "paste") this.pasteFrom(el, multiline);
      else this.edit(el, multiline, { kind: "action", action: use, extend: extend[i] });
    });
  }

  private keymapOf(el: Element | null, reader: KeyReader) {
    const own = (el ?? this.doc.body).getAttribute("data-keys") ?? "";
    const inner: string[] = [];
    for (let n = el ? el.parentElement : this.doc.body; n; n = n.parentElement) {
      const value = n.getAttribute("data-keys-inner");
      if (value !== null) inner.unshift(value);
    }
    return resolve(this.host.keys.platform, reader, own, ...inner);
  }

  /** Does an action in a field, or types text in it. */
  private edit(el: HTMLElement, multiline: boolean, what: Edit) {
    if (what.kind === "action" && MULTILINE_ACTIONS.has(what.action) && !multiline) return;
    if (el.localName === "input" || el.localName === "textarea") this.editValue(el as HTMLInputElement | HTMLTextAreaElement, multiline, what);
    else this.editHost(el, what);
  }

  /** An input's or a textarea's value: the action's plan, applied with
   * the editing commands, so that the browser sends `input` (and `change`
   * when focus leaves) as for typing. */
  private editValue(el: HTMLInputElement | HTMLTextAreaElement, multiline: boolean, what: Edit) {
    const cl = chars(el.value);
    // Code units at each character boundary.
    const at = [0];
    for (const c of cl) at.push(at[at.length - 1]! + c.length);
    const index = (cu: number) => {
      let i = 0;
      while (i < cl.length && at[i + 1]! <= cu) i++;
      return i;
    };
    const start = index(el.selectionStart ?? el.value.length);
    const end = index(el.selectionEnd ?? el.value.length);
    // The caret is the selection's focus; the other end is its anchor.
    const caret = el.selectionDirection === "backward" ? start : end;
    if (what.kind === "type") {
      this.goal = null;
      this.replace(el, at[start]!, at[end]!, what.text, "typing");
      return;
    }
    const action = what.action;
    const run: Run = action === "newline" ? "typing" : action === "delete-char-backward" || action === "delete-char-forward" ? "deleting" : null;
    // Any other action ends a run of typing or deleting.
    if (run === null) {
      const h = this.histories.get(el);
      if (h) h.run = null;
    }
    const password = el.localName === "input" && this.inputType(el as HTMLInputElement) === "password";
    const text: Text = { chars: cl, start, end, caret, multiline, password };
    const g = this.goal;
    const goal = ROW_ACTIONS.has(action) && g && g.el === el && g.caret === caret ? g.x : null;
    const rows = multiline && ROW_ACTIONS.has(action) ? this.textareaRows(el as HTMLTextAreaElement, cl) : null;
    const p = plan(text, action, rows, goal, what.extend);
    this.goal = p.kind === "move" && p.goal !== undefined ? { el, caret: p.to, x: p.goal } : null;
    if (p.kind === "move") {
      const a = p.anchor ?? p.to;
      el.setSelectionRange(at[Math.min(a, p.to)]!, at[Math.max(a, p.to)]!, a > p.to ? "backward" : "forward");
    }
    else if (p.kind === "replace") this.replace(el, at[p.from]!, at[p.to]!, p.text, run);
  }

  /** Replaces code units `from` to `to` of a field's value with `text`, the
   * caret after it, as typing does: an edit in the `run` for the field's
   * history (SPEC §10.2, undo). */
  private replace(el: HTMLInputElement | HTMLTextAreaElement, from: number, to: number, text: string, run: Run) {
    this.flushCaret(el);
    const before = stateOf(el);
    el.setSelectionRange(from, to);
    if (from === to && !text) return;
    this.pending = { el, before, run };
    this.editing = true;
    try {
      const done = text ? this.doc.execCommand("insertText", false, text) : this.doc.execCommand("delete", false);
      if (done) return;
      el.setRangeText(text, from, to, "end");
      const win = this.frame.contentWindow as unknown as typeof globalThis;
      el.dispatchEvent(new win.InputEvent("input", { bubbles: true, inputType: text ? "insertText" : "deleteContent", data: text || null }));
    } finally {
      this.editing = false;
      this.pending = null;
    }
  }

  /**
   * A textarea's rows as it lays them out (SPEC §10.2: a line that wraps is
   * several rows): a hidden copy of its text, wrapped as it wraps, with
   * every character in an element of its own, measured where each
   * position is. The place along a row is a position's x.
   */
  private textareaRows(el: HTMLTextAreaElement, cl: string[]): Rows {
    const win = this.frame.contentWindow!;
    const cs = win.getComputedStyle(el);
    const copy = this.doc.createElement("hotty-rows");
    for (const p of LAYOUT_STYLES) copy.style.setProperty(p, cs.getPropertyValue(p));
    const width = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    Object.assign(copy.style, {
      display: "block",
      position: "absolute",
      left: "0px",
      top: "0px",
      visibility: "hidden",
      boxSizing: "content-box",
      width: `${Math.max(width, 1)}px`,
      height: "auto",
      border: "0",
      margin: "0",
    });
    const cells = [...cl, "​"].map((c) => {
      const s = this.doc.createElement("hotty-c");
      s.style.cssText = "display:inline;margin:0;padding:0;border:0;font:inherit;letter-spacing:inherit";
      s.textContent = c;
      return s;
    });
    copy.append(...cells);
    this.doc.body.append(copy);
    const pos = cells.map((s) => {
      const r = s.getClientRects()[0] ?? s.getBoundingClientRect();
      return { x: r.left, y: Math.round(r.top) };
    });
    copy.remove();
    const tops = [...new Set(pos.map((p) => p.y))].sort((a, b) => a - b);
    const line = tops.length > 1 ? tops[1]! - tops[0]! : parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
    const shown = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    const n = cl.length;
    return {
      page: Math.max(1, Math.round(shown / line)),
      move(from, by, goal) {
        const g = goal ?? pos[from]!.x;
        const r = tops.indexOf(pos[from]!.y) + by;
        if (r < 0) return { to: 0, goal: g };
        if (r >= tops.length) return { to: n, goal: g };
        let best = -1;
        for (let i = 0; i <= n; i++) {
          if (pos[i]!.y !== tops[r]) continue;
          if (best < 0 || Math.abs(pos[i]!.x - g) < Math.abs(pos[best]!.x - g)) best = i;
        }
        return { to: best, goal: g };
      },
    };
  }

  /**
   * An editing host (`contenteditable`): the actions with the selection's
   * own moves, a character at a time where they need to see the text, so
   * that words and lines are SPEC §10.2's, then the editing commands.
   */
  private editHost(host: HTMLElement, what: Edit) {
    this.goal = null;
    const sel = this.doc.getSelection();
    if (!sel || !sel.rangeCount) return;
    const d = this.doc;
    if (what.kind === "type") {
      d.execCommand("insertText", false, what.text);
      return;
    }
    const action = what.action;
    if (action === "newline") {
      d.execCommand("insertLineBreak", false);
      return;
    }
    if (action === "select-all") {
      sel.selectAllChildren(host);
      return;
    }
    const within = () => sel.focusNode !== null && host.contains(sel.focusNode);
    /** The character next to the selection's focus that way, if any. */
    const next = (dir: "backward" | "forward"): string => {
      const [an, ao, fn, fo] = [sel.anchorNode!, sel.anchorOffset, sel.focusNode!, sel.focusOffset];
      sel.collapse(fn, fo);
      sel.modify("extend", dir, "character");
      const c = within() ? sel.toString() : "";
      sel.setBaseAndExtent(an, ao, fn, fo);
      return c;
    };
    /** Moves (or extends) a character at a time while `go` holds. */
    const walk = (alter: "move" | "extend", dir: "backward" | "forward", go: (c: string) => boolean) => {
      for (let i = 0; i < 100_000; i++) {
        const c = next(dir);
        if (!c || !go(c)) return;
        sel.modify(alter, dir, "character");
      }
    };
    const back = (alter: "move" | "extend", unit: string) => {
      if (unit === "word") {
        walk(alter, "backward", isSpace);
        walk(alter, "backward", (c) => !isSpace(c));
      } else if (unit === "line") walk(alter, "backward", (c) => !isBreak(c));
      else sel.modify(alter, "backward", "character");
    };
    const forward = (alter: "move" | "extend", unit: string) => {
      if (unit === "word") {
        walk(alter, "forward", isSpace);
        walk(alter, "forward", (c) => !isSpace(c));
      } else if (unit === "line") walk(alter, "forward", (c) => !isBreak(c));
      else sel.modify(alter, "forward", "character");
    };
    if (action.startsWith("delete-")) {
      if (sel.isCollapsed) {
        const unit = action.includes("word") ? "word" : action.includes("line") ? "line" : "char";
        if (action.endsWith("backward") || action.endsWith("start")) back("extend", unit);
        else forward("extend", unit);
      }
      if (!sel.isCollapsed) d.execCommand("delete", false);
      return;
    }
    const backward = ["char-backward", "word-backward", "line-start", "line-previous", "page-up", "input-start"].includes(action);
    // With Shift, a move extends from the selection's focus, the caret.
    const alter = what.extend ? "extend" : "move";
    if (!what.extend && !sel.isCollapsed) {
      if (backward) sel.collapseToStart();
      else sel.collapseToEnd();
      if (action === "char-backward" || action === "char-forward") return;
    }
    const by = { "char-backward": "char", "char-forward": "char", "word-backward": "word", "word-forward": "word", "line-start": "line", "line-end": "line" }[action];
    if (by) {
      if (backward) back(alter, by);
      else forward(alter, by);
      return;
    }
    if (action === "input-start" || action === "input-end") {
      sel.modify(alter, backward ? "backward" : "forward", "documentboundary");
      return;
    }
    if (ROW_ACTIONS.has(action)) {
      const rows = action.startsWith("page") ? Math.max(1, Math.round(host.clientHeight / (parseFloat(this.frame.contentWindow!.getComputedStyle(host).lineHeight) || 16))) : 1;
      for (let i = 0; i < rows; i++) {
        const [fn, fo] = [sel.focusNode, sel.focusOffset];
        sel.modify(alter, backward ? "backward" : "forward", "line");
        if (sel.focusNode === fn && sel.focusOffset === fo) {
          // From the first row to the start, from the last to the end.
          sel.modify(alter, backward ? "backward" : "forward", "documentboundary");
          return;
        }
      }
    }
  }

  /** A field that hides its caret (`NO_CARET`) is `text` while focused:
   * from the press that focuses it, so that the caret lands where the
   * press does, or from the focus. */
  private maskField(target: EventTarget | null, focusing: boolean) {
    const el = target as HTMLInputElement | null;
    if (!el || el.nodeType !== 1 || el.localName !== "input" || el === this.masked || this.detachedState) return;
    const type = (this.resolver.get(el, "type") ?? "").toLowerCase();
    if (!NO_CARET.has(type) || el.disabled) return;
    this.unmaskField();
    this.masked = el;
    this.resolver.mask(el, "type", "text");
    if (!el.hasAttribute("inputmode")) this.resolver.setOwn(el, "inputmode", type === "number" ? "decimal" : "email");
    // Focused without a press: as a browser focuses a text field, all of
    // it selected for Tab, the caret at the end otherwise.
    if (focusing) el.setSelectionRange(this.tabbing ? 0 : el.value.length, el.value.length);
  }

  private unmaskField() {
    const el = this.masked;
    if (!el) return;
    this.masked = null;
    this.resolver.removeOwn(el, "inputmode");
    this.resolver.unmask(el, "type");
  }

  /**
   * A key a browser scrolls with, in a document that scrolls (SPEC §5.3):
   * it scrolls the innermost box, from the focused element outward (from
   * the root when none is), that can still move that way. Where none can,
   * the key goes on to the program, as every key the surface does not use
   * does (§10.2), unless `overscroll-behavior` stops it. The addon scrolls
   * the box itself: the browser's own action could be the focused
   * element's instead (a radio button's arrows, a number field's).
   */
  private scrollKey(e: KeyboardEvent): boolean {
    const k = keyScroll(e);
    if (!k) return false;
    const to = this.scroller(this.focusedControl(), k.axis, k.sign);
    if (to === "terminal") return false;
    e.preventDefault();
    if (to === "stop") return true;
    this.scrollBox(to, k);
    return true;
  }

  private forward(e: KeyboardEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "keydown" && this.host.command(e)) return;
    this.forwarded.add(e.code);
    this.host.key(e);
  }

  /** The release of a key the program had: the program hears it too, if it
   *  asked the terminal for releases (SPEC §10.3). */
  private onKeyUp(e: KeyboardEvent) {
    if (!this.forwarded.delete(e.code)) return;
    e.preventDefault();
    e.stopPropagation();
    this.host.key(e);
  }

  // --- Drags (SPEC §9.1) ----------------------------------------------------

  /**
   * A press of a mouse's or a pen's primary button on an element with
   * `drag` in its `data-on` (the nearest, from the pressed one outward, and
   * only if it has an id) starts a drag. The surface then holds the pointer
   * until the release: captured by its root element, which no delta
   * replaces, so every move comes here wherever it is (over the cells,
   * another surface, or outside the page), and nothing else hears it.
   */
  private onDragDown(e: PointerEvent) {
    if (this.detachedState || e.pointerType === "touch" || e.button !== 0 || !e.isPrimary) return;
    let start: Element | null = null;
    for (const n of e.composedPath()) {
      if (isElement(n) && listens(n, "drag")) {
        start = n;
        break;
      }
    }
    if (start) this.startDrag(start, e);
  }

  private startDrag(start: Element, e: PointerEvent, button?: number) {
    const id = start.getAttribute("id");
    if (!id) return;
    const [c, r] = this.cellOf(e);
    const mods = modsOf(e);
    const d: Drag = { pointer: e.pointerId, button, start: id, steps: stepsOf(start), target: id, c, r, mods, step: {}, tstep: {}, clicks: 1, ...this.feedbackFor(start, e.clientX, e.clientY, e.timeStamp, pressureOf(e)) };
    d.step = this.stepIn(d, e.clientX, e.clientY);
    d.path = this.pathFor(start, d, e.timeStamp, e.pointerType === "pen");
    this.drag = d;
    this.emit("dragstart", id, { c, r, mods, button, ...d.step }, this.mark(d.part));
    if (d.part) this.hold.move(d.part, 0, 0);
    this.capture(e);
  }

  /** What a drag of `el` that began at (x, y), time `t`, keeps for what
   * the host shows of it (SPEC §9.11): nothing but its motion where the
   * surface is not paced. */
  private feedbackFor(el: Element, x: number, y: number, t: number, pressure: number | null = null): Pick<Drag, "motion" | "part" | "release" | "geometry" | "aim"> {
    const motion = new Motion(x, y, t);
    if (!this.feeds()) return { motion, part: null, release: null, geometry: null, aim: null };
    const release = parseRelease(el.getAttribute("data-release"));
    const rect = el.getBoundingClientRect();
    const geometry = this.geometry(el, rect, release);
    const ink = el.hasAttribute("data-ink") ? new Ink(el, this.frame, this.host.speaks013() && el.getAttribute("data-ink") === "variable") : null;
    ink?.add(x, y, t, pressure);
    const aims = (release?.kind === "dismiss" || release?.kind === "snap") && listens(el, AIM);
    return {
      motion,
      part: this.hold.start(el, "drag", release?.kind === "grid" ? release.n : 0, ink),
      release,
      geometry,
      aim: aims ? settle(release, [0, 0], [0, 0], geometry).to! : null,
    };
  }

  private geometry(el: Element, box: { left: number; top: number; width: number; height: number }, release: Release | null): Geometry {
    const root = this.doc.documentElement;
    return {
      box: { left: box.left, top: box.top, width: box.width, height: box.height },
      surface: { width: root.clientWidth, height: root.clientHeight },
      root: rootScale(el),
      value: release?.kind === "snap" ? this.doc.defaultView!.getComputedStyle(el).getPropertyValue(release.prop) : "",
    };
  }

  /** Whether the host shows what moves here (SPEC §9.11). */
  private feeds(): boolean {
    return this.host.speaks012() && this.host.paced(this.name);
  }

  private mark(part: Part | null): ((count: number) => void) | undefined {
    return part ? this.hold.mark(part) : undefined;
  }

  /** A position the platform reported of a drag under way. */
  private follow(d: Drag, x: number, y: number, t: number, pressure: number | null = null) {
    d.motion.add(x, y, t);
    d.part?.ink?.add(x, y, t, pressure);
  }

  /** After the events of a move at time `t`: where the element shows, and
   * where a release would take it, if that changed. */
  private showDrag(d: Drag, t: number, dragged: boolean) {
    const translation = d.motion.translation();
    if (d.part) this.hold.move(d.part, ...translation);
    if (d.aim === null) return;
    const { to } = settle(d.release!, translation, d.motion.velocity(t), d.geometry!);
    if (to === undefined || to === d.aim) return;
    d.aim = to;
    this.emit(AIM, d.start, { to }, this.mark(d.part), dragged);
  }

  /** A drag let go at time `t`: what its `dragend` says of it, and where it
   * settles. */
  private letGo(d: Drag, t: number): { detail: Body; settled: Settled | undefined } {
    const translation = d.motion.translation();
    const velocity = d.motion.velocity(t);
    const settled = d.release ? settle(d.release, translation, velocity, d.geometry!) : undefined;
    const moved = this.host.speaks012() ? { translation: floats(translation), velocity: floats(velocity) } : {};
    return { detail: { ...moved, to: settled?.to }, settled };
  }

  private capture(e: PointerEvent) {
    try {
      this.doc.documentElement.setPointerCapture(e.pointerId);
    } catch {
      /* the browser routes a pressed mouse to the frame anyway */
    }
  }

  /** A move during a drag (`moveDrag`): a precise one keeps every point
   * the browser coalesced into it. */
  private onDragMove(e: PointerEvent) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointer) return;
    for (const p of coalesced(e)) {
      this.follow(d, p.clientX, p.clientY, p.timeStamp, pressureOf(p));
      if (d.path) this.addPoint(d, p.clientX, p.clientY, p.timeStamp, p.pressure);
    }
    this.showDrag(d, e.timeStamp, this.moveDrag(d, e.clientX, e.clientY, modsOf(e)));
  }

  /** A drag of `start` is precise where it has `path` in its `data-on`
   * and steps, in a 0.11 session (SPEC §9.1): its points count from the
   * press at `t0`, and a pen's carry its pressure. */
  private pathFor(start: Element, d: Drag, t0: number, pen: boolean): DragPath | undefined {
    if (!d.steps || !listens(start, "path")) return undefined;
    return { t0, pts: [], pressure: pen ? [] : null, ms: 0, last: null };
  }

  /** A point of a precise drag, at (x, y) of the document, at time `t` on
   * the press's clock: its step, 0 on an axis without steps. */
  private addPoint(d: Drag, x: number, y: number, t: number, pressure?: number) {
    const p = d.path;
    if (!p) return;
    const step = this.stepIn(d, x, y);
    p.ms = Math.max(Math.round(t - p.t0), p.ms, 0);
    p.pts.push([step.x ?? 0, step.y ?? 0, p.ms]);
    p.pressure?.push(Math.min(Math.max(pressure ?? 0, 0), 1));
    p.last = [step.x ?? 0, step.y ?? 0];
  }

  /** A release at (x, y) at time `t`: a point where it moved since the
   * last one. */
  private releasePoint(d: Drag, x: number, y: number, t: number, pressure?: number) {
    const p = d.path;
    if (!p) return;
    const step = this.stepIn(d, x, y);
    if (p.last && p.last[0] === (step.x ?? 0) && p.last[1] === (step.y ?? 0)) return;
    this.addPoint(d, x, y, t, pressure);
  }

  /** The points a precise drag's event carries, those since the event
   * before, which it takes. */
  private takePath(d: Drag): { pts?: [number, number, number][]; pressure?: Float[] } {
    const p = d.path;
    if (!p) return {};
    const out = { pts: p.pts, pressure: p.pressure?.length === p.pts.length && p.pts.length ? p.pressure.map(float) : undefined };
    p.pts = [];
    if (p.pressure) p.pressure = [];
    return out;
  }

  /** The pointer or the finger of a drag moved to (x, y) of the document:
   * an event each time its target changes, while it has none each time its
   * cell does, and each time its step does (SPEC §9.1); one for a move that
   * changes more than one. */
  private moveDrag(d: Drag, x: number, y: number, mods: number | undefined): boolean {
    const [c, r] = this.cellAt(x, y);
    const t = this.dragTarget(this.elementAtPoint(x, y, c, r));
    const target = t?.getAttribute("id") ?? "";
    const step = this.stepIn(d, x, y);
    const tstep = stepInTarget(t, x, y);
    const news =
      target !== d.target ||
      (target === "" && (c !== d.c || r !== d.r)) ||
      step.x !== d.step.x ||
      step.y !== d.step.y ||
      tstep.tx !== d.tstep.tx ||
      tstep.ty !== d.tstep.ty;
    if (news) {
      this.emit("drag", target, { c, r, mods, finger: this.fingerOf(d), ...step, ...tstep, ...this.takePath(d) }, this.mark(d.part));
    }
    Object.assign(d, { target, c, r, mods, step, tstep });
    return news;
  }

  /**
   * Where (x, y) of the document is in the element a drag started on, in
   * its steps (SPEC §9.1): measured against its border box where the user
   * sees it now, wherever the point is, and as they last were once the
   * element has left the document. None when it has no steps.
   */
  private stepIn(d: Drag, x: number, y: number): Step {
    const s = d.steps;
    if (!s) return {};
    if (!s.el.isConnected) return d.step;
    const box = s.el.getBoundingClientRect();
    const step: Step = {};
    if (s.x) step.x = stepAt(x - box.left, box.width, s.x);
    if (s.y) step.y = stepAt(y - box.top, box.height, s.y);
    return step;
  }

  /** The release ends the drag, wherever it is. Where it began, it is the
   * click it would have been without the drag; anywhere else, no click. */
  private onDragUp(e: PointerEvent) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointer || e.button !== (d.button ?? 0)) return;
    this.drag = null;
    const [c, r] = this.cellOf(e);
    this.releasePoint(d, e.clientX, e.clientY, e.timeStamp, e.pressure);
    this.follow(d, e.clientX, e.clientY, e.timeStamp, pressureOf(e));
    // The browser's click goes where the capture was (the root), or to
    // where the press and the release meet: the drag reports its own.
    this.endDrag(d, e.clientX, e.clientY, c, r, this.elementAt(e, c, r), modsOf(e), e.timeStamp);
  }

  /** A drag released at (x, y) of the document, cell (c, r), over `at`:
   * `dragend`, then the click it is where it began (SPEC §9.1): where the
   * nearest element that opts in to drags is the one it started on, whatever
   * its target, a drop-only element inside it included. */
  private endDrag(d: Drag, x: number, y: number, c: number, r: number, at: Element | null, mods: number | undefined, time: number) {
    const t = this.dragTarget(at);
    const { detail, settled } = this.letGo(d, time);
    this.emit("dragend", t?.getAttribute("id") ?? "", { c, r, mods, finger: this.fingerOf(d), ...this.stepIn(d, x, y), ...stepInTarget(t, x, y), ...this.takePath(d), ...detail }, d.part ? this.hold.markEnd(d.part) : undefined);
    if (d.part) {
      const coast = d.release?.kind === "coast" ? coastFor(d.release.fast, d.motion.translation(), d.motion.velocity(time), time) : null;
      this.hold.release(d.part, settled, coast);
    }
    this.dragReleased = true;
    setTimeout(() => (this.dragReleased = false), 0);
    if (d.button === undefined && !d.held && at && this.draggedAt(at) === d.start) this.reportClick(ancestry(at), d.clicks, mods, [x, y]);
  }

  /** The browser took the pointer away before the release. */
  private lostPointer(e: PointerEvent) {
    if (e.pointerId === this.buttonHold?.down.pointerId && !this.buttonHold.released) this.buttonHold = null;
    if (this.drag && e.pointerId === this.drag.pointer) this.cancelDrag();
    if (e.pointerId === this.altPointer) this.altPointer = null;
  }

  /**
   * Ends a drag under way without a release (SPEC §9.1: its placement went
   * away, a new document came, or the pointer was lost): `dragend` with no
   * target, at the last cell and step the program heard of.
   */
  cancelDrag() {
    this.cutCoasts();
    this.cancelPointerDrag();
    this.cancelTouchDrag();
    this.endGesture(true);
  }

  /** Stops every coast where it is (SPEC §9.11): `coastcancel` says where.
   * Whether one was stopped. */
  private cutCoasts(): boolean {
    const cut = this.hold.cut();
    for (const { el, translation, mark } of cut) {
      this.emit("coastcancel", el.getAttribute("id") ?? "", { translation: translation.map((n) => float(Math.round(n * 1000) / 1000)) }, mark);
    }
    return cut.length > 0;
  }

  /** `dragend` for a drag that ends with no release, which holds
   * nothing. */
  private cutDrag(d: Drag, taken = false) {
    const { detail } = this.letGo(d, performanceNow(this.doc));
    this.emit("dragend", "", { c: d.c, r: d.r, mods: d.mods, finger: this.fingerOf(d), ...d.step, ...this.cutShort(), ...this.takePath(d), ...detail });
    if (!d.part) return;
    if (!taken) return this.hold.drop(d.part);
    this.hold.release(d.part);
    this.takenOver.push(d.part);
  }

  /** Ends a mouse's or a pen's drag under way (`cancelDrag`). */
  private cancelPointerDrag() {
    if (this.buttonHold) this.buttonHold.element = undefined;
    const d = this.drag;
    if (!d) return;
    this.releaseDrag();
    this.cutDrag(d);
  }

  /** Ends a drag under way, silently (a detached or deleted surface). */
  private dropDrag() {
    this.dropTouchDrag();
    if (this.gest?.raf) this.frame.contentWindow?.cancelAnimationFrame(this.gest.raf);
    if (this.gest?.part) this.hold.drop(this.gest.part);
    this.gest = null;
    if (this.drag?.part) this.hold.drop(this.drag.part);
    this.releaseDrag();
  }

  /** The pointer of a drag under way is let go of. */
  private releaseDrag() {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    try {
      if (this.doc.documentElement.hasPointerCapture(d.pointer)) this.doc.documentElement.releasePointerCapture(d.pointer);
    } catch {
      /* already released */
    }
  }

  /** The surface's cell under the pointer, from its top left (the frame's
   * origin), counting on past its edges. */
  private cellOf(e: MouseEvent): [number, number] {
    return this.cellAt(e.clientX, e.clientY);
  }

  /** The element under the pointer, if it is in the window (SPEC §5.2). */
  private elementAt(e: MouseEvent, c: number, r: number): Element | null {
    return this.elementAtPoint(e.clientX, e.clientY, c, r);
  }

  /** A drag's target, t: the nearest element with an id and `drag` or
   * `drop` in its `data-on`, from `el` outward; null where there is none. */
  private dragTarget(el: Element | null): Element | null {
    for (let n = el; n; n = n.parentElement) {
      if (n.getAttribute("id") && (listens(n, "drag") || listens(n, "drop"))) return n;
    }
    return null;
  }

  /** What a drag would name at a cell's centre (SPEC §9.7), in this
   * document regardless of anything drawn above it. Changes no state. */
  hit(c: number, r: number): Body {
    if (!this.placed || !this.shown) return {};
    const x = (c + 0.5) * this.cellW;
    const y = (r + 0.5) * this.cellH;
    const t = this.dragTarget(this.elementAtPoint(x, y, c, r));
    return t ? { t: t.getAttribute("id")!, ...stepInTarget(t, x, y) } : {};
  }

  /** The id of the nearest element with an id and `drag` in its `data-on`,
   * from `el` outward: a drag that ends where this is the element it began
   * on is a click (SPEC §9.1). "" where there is none. */
  private draggedAt(el: Element): string {
    for (let n: Element | null = el; n; n = n.parentElement) {
      const id = n.getAttribute("id");
      if (id && listens(n, "drag")) return id;
    }
    return "";
  }

  // --- Touch drags (SPEC §9.1) ----------------------------------------------

  /**
   * Where a touch that has just gone past the slop, scrolling by dx, dy so
   * far, goes. A drag, where the touched element opts in and the
   * touch-action that counts for it allows no pan along the touch's first
   * move (the larger delta; a tie pans). Otherwise a pan, as §5.3 and §9
   * have it, whatever touch-action says: where the browser would pan the
   * document but the document's touch-action stops it, the surface scrolls
   * the box itself.
   */
  private claimTouch(dx: number, dy: number, e: TouchEvent, begin: TouchBegin, finger: number, at: Point): boolean | "drag" {
    const el = targetElement(begin.target);
    const pans = this.allowedPans(el);
    if (this.blocks(pans, dx, dy) && this.touchDragStart(e, begin, finger, at)) return "drag";
    // A touch kept only for the long press that would drag it: the pan is
    // the browser's, as it is where the surface leaves a touch alone.
    if (this.engagedForHold) return false;
    this.touchTarget = el;
    this.touchRoutes = {};
    // A touch from a window above has no pan of the browser's here.
    if (this.relayed) return true;
    // The browser's own pan, for a scroll that snaps: panned step by step,
    // it would jump from target to target ahead of the finger.
    if (this.snapsNatively(el, ...mainAxis(dx, dy), pans)) return false;
    // A page that scrolls can keep the browser's native pan and momentum.
    return !this.host.pageScrolls || !this.axes || !pans.x || !pans.y ||
      typeof this.scroller(el, ...mainAxis(dx, dy)) === "string";
  }

  /** Whether a touch on `el` that first moves `delta` along `axis` pans a
   * box that snaps, with room that way, where the browser may pan it. */
  private snapsNatively(el: Element | null, axis: Axis, delta: number, pans: { x: boolean; y: boolean }): boolean {
    if (!(this.axes & (axis === "y" ? 1 : 2)) || !pans[axis]) return false;
    const box = this.scroller(el, axis, delta);
    if (typeof box === "string") return false;
    const type = box.ownerDocument.defaultView!.getComputedStyle(box).scrollSnapType;
    return type !== "" && type !== "none";
  }

  /** A finger beside others drags where a first finger would;
   * it never pans. */
  private claimTouchDrag(dx: number, dy: number, e: TouchEvent, begin: TouchBegin, finger: number, at: Point): boolean {
    const el = targetElement(begin.target);
    return this.blocks(this.allowedPans(el), dx, dy) && this.touchDragStart(e, begin, finger, at);
  }

  /** Where the page scrolls: whether a touch is the surface's to decide.
   * One on an element a long press drags is, for that long press alone. */
  private engages(e: TouchEvent): boolean {
    this.engagedForHold = false;
    if (this.relayed) return true;
    if ((!this.axes && this.inScroller(e.target)) || !this.pansFreely(e.target)) return true;
    return (this.engagedForHold = !this.detachedState && !e.altKey && !!this.holdTarget(e.composedPath()));
  }

  /** The element a long press of a touch along `path` drags (SPEC §9.1):
   * the nearest with `drag` in its `data-on`, where it has an id and
   * `hold` in its `data-drag`, and no element with `contextmenu` is
   * nearer. A 0.11 session reads no `data-drag`. */
  private holdTarget(path: EventTarget[]): Element | undefined {
    if (!this.host.speaks012()) return undefined;
    for (const el of path) {
      if (!isElement(el)) continue;
      if (listens(el, "drag")) return el.getAttribute("id") && dragsOn(el, "hold") ? el : undefined;
      if (listens(el, "contextmenu")) return undefined;
    }
    return undefined;
  }

  /** Whether a first move of dx, dy goes no way the touch-action pans: a
   * tie pans, but only where a pan is allowed at all, so a touch-action
   * that allows none drags every way (SPEC §9.1). */
  private blocks(pans: { x: boolean; y: boolean }, dx: number, dy: number): boolean {
    return panBlocked(pans, dx, dy) || (!pans.x && !pans.y);
  }

  /** Whether the touch-action that counts at `target` allows every pan. */
  private pansFreely(target: EventTarget | null): boolean {
    const p = this.allowedPans(targetElement(target));
    return p.x && p.y;
  }

  /**
   * The pans the document's touch-action allows a touch on `el`, as Pointer
   * Events determine them: its own, with its ancestors' up to the nearest
   * element that scrolls (SPEC §5.3), both included. The root's is the
   * document's only where it differs from the host's (`rootTouchAction`),
   * which is there for the browser's own panning.
   */
  private allowedPans(el: Element | null): { x: boolean; y: boolean } {
    let x = true;
    let y = true;
    const root = this.doc.documentElement;
    const host = rootTouchAction(this.axes, this.host.pageScrolls);
    for (let n = el; n; n = n.parentElement) {
      const s = n.ownerDocument.defaultView!.getComputedStyle(n);
      const value = n === root && s.touchAction === host ? "auto" : s.touchAction;
      const [px, py] = touchPans(value);
      x &&= px;
      y &&= py;
      if (n !== root && this.scrolls(s)) break;
    }
    return { x, y };
  }

  /** Whether an element with this style scrolls (SPEC §5.3): its overflow is
   * `auto` or `scroll` along an axis the document asked to scroll. */
  private scrolls(s: CSSStyleDeclaration): boolean {
    return (!!(this.axes & 1) && /auto|scroll/.test(s.overflowY)) || (!!(this.axes & 2) && /auto|scroll/.test(s.overflowX));
  }

  /**
   * A touch becomes a drag (SPEC §9.1), if it can: one that began without
   * Alt and was not held still past a long press, on an element that opts
   * in and has an id, in a surface not detached. It presses at this moment
   * as a mouse does: `press`, then `dragstart`, both for where it began,
   * then what the press causes; then a `drag` if the finger is by now over
   * another element. `held`: the long press itself began it.
   */
  private touchDragStart(e: TouchEvent, begin: TouchBegin, finger: number, at: Point, held = false): boolean {
    if (this.detachedState || begin.altKey || (!held && e.timeStamp - begin.time >= LONG_PRESS_MS)) return false;
    const el = targetElement(begin.target);
    let start: Element | null = null;
    for (let n = el; n; n = n.parentElement) {
      if (listens(n, "drag")) {
        start = n;
        break;
      }
    }
    const id = start?.getAttribute("id");
    if (!id) return false;
    this.cancelPointerDrag(); // a drag whose release was lost
    this.dropTouchDrag(finger);
    const [c, r] = this.cellAt(begin.x, begin.y);
    const mods = modsOf(begin);
    this.via = "touch";
    // The touch presses now, and that drops what is selected elsewhere.
    this.touchOwes = false;
    this.host.pressed(this.name);
    // The touch's own events have its start as their target, so the
    // press's path is the touched element's.
    this.reportPress(e, el, [begin.x, begin.y]);
    const d: Drag = { pointer: NaN, finger, held, start: id, steps: stepsOf(start!), target: id, c, r, mods, step: {}, tstep: {}, clicks: 1, ...this.feedbackFor(start!, begin.x, begin.y, begin.time) };
    d.step = this.stepIn(d, begin.x, begin.y);
    d.path = this.pathFor(start!, d, begin.time, false);
    this.touchDrags.set(finger, d);
    this.emit("dragstart", id, { c, r, mods, finger: this.fingerOf(d), ...d.step }, this.mark(d.part));
    this.pressAt(e);
    this.followTouch(d, at, e.timeStamp);
    this.addPoint(d, at.x, at.y, e.timeStamp);
    this.showDrag(d, e.timeStamp, this.moveDrag(d, at.x, at.y, modsOf(e)));
    return true;
  }

  /** A touch drag's finger moved to (x, y) of the document: as a pointer's
   * move (`moveDrag`). */
  private touchDragMove(finger: number, at: Point, e: TouchEvent) {
    const d = this.touchDrags.get(finger);
    if (!d) return;
    this.followTouch(d, at, e.timeStamp);
    this.addPoint(d, at.x, at.y, e.timeStamp);
    this.showDrag(d, e.timeStamp, this.moveDrag(d, at.x, at.y, modsOf(e)));
  }

  /** `follow` for a finger at `at`: through what its pointer reported since
   * last taken, where that is known. */
  private followTouch(d: Drag, at: Point, t: number) {
    for (const track of this.tracks.values()) {
      if (Math.abs(track.x - at.x) > 1.5 || Math.abs(track.y - at.y) > 1.5) continue;
      for (const p of track.queue.splice(0)) this.follow(d, p.x, p.y, p.t);
      break;
    }
    this.follow(d, at.x, at.y, t);
  }

  /** A touch drag's finger lifted at (x, y): as a pointer's release
   * (`onDragUp`), a click where it began. */
  private touchDragEnd(finger: number, at: Point, e: TouchEvent) {
    const d = this.touchDrags.get(finger);
    if (!d) return;
    this.touchDrags.delete(finger);
    const [c, r] = this.cellAt(at.x, at.y);
    this.releasePoint(d, at.x, at.y, e.timeStamp);
    this.follow(d, at.x, at.y, e.timeStamp);
    this.via = "touch";
    this.endDrag(d, at.x, at.y, c, r, this.elementAtPoint(at.x, at.y, c, r), modsOf(e), e.timeStamp);
  }

  /** A dragend that no release made: `cut`, so a program can tell it from
   * a release off every element (SPEC §9.1). */
  private cutShort(): { cut: boolean } {
    return { cut: true };
  }

  /** A touch drag's finger; none for a mouse's or a pen's. */
  private fingerOf(d: Drag): number | undefined {
    return d.finger;
  }

  /** A touch drag ends early: `dragend` with no target, at the last cell
   * and step the program heard of; every one without a finger. */
  /** `gesture`: a gesture takes the drag over, and holds what it shows. */
  private cancelTouchDrag(finger?: number, gesture = false) {
    for (const [f, d] of [...this.touchDrags]) {
      if (finger !== undefined && f !== finger) continue;
      this.touchDrags.delete(f);
      this.cutDrag(d, gesture);
    }
  }

  private dropTouchDrag(finger?: number) {
    for (const [f, d] of [...this.touchDrags]) {
      if (finger !== undefined && f !== finger) continue;
      this.touchDrags.delete(f);
      if (d.part) this.hold.drop(d.part);
    }
  }

  /** A finger beside others lifted before the slop: a tap, a press
   * and the click of what it touched, which the browser makes none of. */
  private touchTap(at: Point, e: TouchEvent, begin: TouchBegin) {
    if (this.detachedState || begin.altKey) return;
    const [c, r] = this.cellAt(at.x, at.y);
    const el = this.elementAtPoint(at.x, at.y, c, r);
    if (!el) return;
    this.via = "touch";
    this.reportPress(e, el, [at.x, at.y]);
    this.reportClick(ancestry(el), 1, modsOf(begin), [at.x, at.y]);
  }

  // --- Gestures (SPEC §9) ------------------------------------------------

  /** The element two fingers make a gesture on (SPEC §9.8): the nearest
   * with `gesture` in its `data-on`, from where the first touched outward,
   * if it has an id and the second touched inside it too. `pa` and `pb`
   * are where they touched in the page. */
  private gestureFor(a: TouchBegin, b: TouchBegin, pa: Point, pb: Point): { el: Element; screen: boolean } | null {
    this.cellGest = null;
    if (this.detachedState || a.altKey) return null;
    const n = nearestWith(a.target, "gesture");
    if (!n) {
      // No element asks: a zone beneath may (SPEC §9.13), on the screen.
      this.cellGest = this.host.cellGesture([pa.x, pa.y], [pb.x, pb.y], a);
      return this.cellGest ? { el: this.doc.documentElement, screen: true } : null;
    }
    const bEl = targetElement(b.target);
    if (!n?.getAttribute("id") || !bEl || !n.contains(bEl)) return null;
    return { el: n, screen: false };
  }

  /** Where the fingers' centre is: its cell, and its step in the element's
   * box where it has data-steps. */
  private gestureAt(g: { el: Element; steps: Steps | null }, x: number, y: number): Record<string, number> {
    const [c, r] = this.cellAt(x, y);
    const out: Record<string, number> = { c, r };
    const s = g.steps;
    if (s && g.el.isConnected) {
      const box = g.el.getBoundingClientRect();
      if (s.x) out.x = stepAt(x - box.left, box.width, s.x);
      if (s.y) out.y = stepAt(y - box.top, box.height, s.y);
    }
    return out;
  }

  /** `by`, a distance as drawn, in `el`'s CSS pixels: less the root's
   * scale. */
  private unscaled(el: Element, by: [number, number]): [number, number] {
    const [x, y] = rootScale(el);
    return [by[0] / x, by[1] / y];
  }

  /** `el`'s border box as the document lays it out, before any transform of
   * its own: the frame `transform-origin` counts in. */
  private layoutRect(el: Element): DOMRect {
    const style = (el as HTMLElement).style;
    if (!style) return el.getBoundingClientRect();
    return this.live.lifted(() => {
      const saved = el.getAttribute("style");
      style.setProperty("transition", "none", "important");
      for (const p of ["transform", "translate", "scale", "rotate"]) style.setProperty(p, "none", "important");
      const rect = el.getBoundingClientRect();
      for (const p of ["transform", "translate", "scale", "rotate"]) style.removeProperty(p);
      // Settled before transitions are on again.
      el.getBoundingClientRect();
      if (saved === null) el.removeAttribute("style");
      else el.setAttribute("style", saved);
      return rect;
    });
  }

  private gestureStart(el: Element, points: Point[], e: TouchEvent, pages: Point[]) {
    if (this.cellGest) {
      // A zone's gesture is on the screen (SPEC §9.13): each finger where it
      // was in the page, which a surface moved under a still one keeps.
      this.cellGest.start(pages, modsOf(e));
      return;
    }
    this.endGesture(true);
    const id = el.getAttribute("id") ?? "";
    const tf = transform(points);
    const travel: [number, number] = [0, 0];
    const box = this.layoutRect(el);
    const part = this.feeds() ? this.hold.start(el, "gesture") : null;
    const origin: [number, number] = [tf.cx - box.left, tf.cy - box.top];
    if (part) part.origin = origin;
    const g = { el, id, steps: stepsOf(el), mods: modsOf(e), d0: tf.spread || 1, a0: tf.angle, scale0: 1, angle0: 0, fingers: points.length, lastAngle: tf.angle, part, origin, travel0: travel, centre0: [tf.cx, tf.cy] as [number, number], travel, now: {}, sent: "", raf: 0 };
    this.gest = g;
    this.via = "touch";
    const at = this.gestureAt(g, tf.cx, tf.cy);
    g.now = { scale: float(1), rotation: float(0), fingers: points.length, ...at };
    if (g.part) this.hold.transform(g.part, 1, 0, ...travel);
    g.sent = JSON.stringify([1, 0, at]);
    this.emit("gesturestart", id, { ...at, fingers: points.length, mods: g.mods }, this.mark(g.part));
  }

  /** The fingers moved: the transform since the start, sent at most once a
   * frame. A finger that joins or leaves starts the count again from the
   * transform reached, so nothing jumps. */
  private gestureMove(points: Point[], pages: Point[]) {
    if (this.cellGest) return this.cellGest.move(pages);
    const g = this.gest;
    if (!g) return;
    const tf = transform(points);
    const now = g.now as { scale?: Float; rotation?: Float };
    if (points.length !== g.fingers) {
      g.scale0 = now.scale?.value ?? 1;
      g.angle0 = now.rotation?.value ?? 0;
      g.d0 = tf.spread || 1;
      g.a0 = tf.angle;
      g.lastAngle = tf.angle;
      g.fingers = points.length;
      // The centre jumps; the travel does not.
      g.travel0 = g.travel;
      g.centre0 = [tf.cx, tf.cy];
    }
    g.travel = [g.travel0[0] + tf.cx - g.centre0[0], g.travel0[1] + tf.cy - g.centre0[1]];
    g.angle0 += turn(g.lastAngle, tf.angle);
    g.lastAngle = tf.angle;
    g.a0 = tf.angle;
    const scale = Math.round(g.scale0 * (tf.spread / g.d0) * 1000) / 1000;
    const angle = Math.round(g.angle0 * 10) / 10;
    const at = this.gestureAt(g, tf.cx, tf.cy);
    g.now = { scale: float(scale), rotation: float(angle), fingers: points.length, ...at };
    if (g.part) this.hold.transform(g.part, scale, angle, ...g.travel);
    const key = JSON.stringify([scale, angle, at, points.length]);
    if (key === g.sent || g.raf) return;
    const win = this.frame.contentWindow;
    if (!win) return;
    g.raf = win.requestAnimationFrame(() => {
      g.raf = 0;
      if (this.gest !== g) return;
      const k = JSON.stringify([(g.now.scale as Float).value, (g.now.rotation as Float).value, { c: g.now.c, r: g.now.r, x: g.now.x, y: g.now.y }, g.now.fingers]);
      if (k === g.sent) return;
      g.sent = k;
      this.emit("gesture", g.id, g.now as Body, this.mark(g.part));
    });
  }

  /** What `gestureend` tells the pacer: it ends the gesture's part and the
   * drags it took over. */
  private markGesture(own: Part[]) {
    const parts = [...this.takenOver, ...own];
    if (!parts.length) return undefined;
    const marks = parts.map((p) => this.hold.markEnd(p));
    return (count: number) => marks.forEach((mark) => mark(count));
  }

  /** A gesture's detail with its turn by the session's name for it. */
  private turnNamed({ rotation, ...rest }: Body): Body {
    return { ...rest, [this.host.speaks012() ? "rotation" : "angle"]: rotation };
  }

  /** The gesture ends: fewer than two fingers, or what ends a drag early. */
  private endGesture(cut = false) {
    const cg = this.cellGest;
    this.cellGest = null;
    cg?.end(cut);
    const g = this.gest;
    if (!g) return;
    this.gest = null;
    if (g.raf) this.frame.contentWindow?.cancelAnimationFrame(g.raf);
    const pair = (v: [number, number]) => v.map((n) => float(Math.round(n * 100) / 100));
    const snaps = g.part && !cut ? parseZoom(g.el.getAttribute("data-zoom")) : null;
    const zoom = snaps?.snaps.length ? snaps : null;
    let to: string | undefined;
    const value = zoom && this.doc.defaultView!.getComputedStyle(g.el).getPropertyValue(zoom.prop);
    const settled = !g.part || cut ? null : this.hold.zoom(g.el, zoom && ((scale) => {
      const notch = settleZoom(zoom, value!, scale);
      to = notch.to;
      return notch.scale;
    }));
    const held = [...(g.part ? [g.part] : []), ...(settled ? [settled] : [])];
    const moved = this.host.speaks012() ? { translation: pair(g.travel), origin: pair(this.unscaled(g.el, g.origin)) } : {};
    this.emit("gestureend", g.id, { ...this.turnNamed(g.now as Body), ...moved, to }, this.markGesture(held));
    const parts = [...this.takenOver.splice(0), ...held];
    for (const part of parts) {
      if (cut) this.hold.drop(part);
      else this.hold.release(part);
    }
  }

  /** The surface's cell at (x, y) of the document, counting on past its
   * edges. */
  private cellAt(x: number, y: number): [number, number] {
    return [Math.floor(x / this.cellW), Math.floor(y / this.cellH)];
  }

  /** The element at (x, y) of the document, if cell (c, r) is in the
   * window (SPEC §5.2). */
  private elementAtPoint(x: number, y: number, c: number, r: number): Element | null {
    const w = this.win;
    if (c < w.x || c >= w.x + w.w || r < w.y || r >= w.y + w.h) return null;
    return this.doc.elementFromPoint(x, y);
  }

  // --- Hover and move (SPEC §9.4) -------------------------------------------

  /** `v` from a placement: turned on, the surface starts from out. */
  setHover(on: boolean) {
    if (on && !this.hoverOn) this.hoverHeard = null;
    this.hoverOn = on;
  }

  /**
   * The pointer, a mouse's or a pen's with no button held, is in the window
   * at (x, y) of the page: `hover` where the nearest element with an id
   * under it differs from what the program last heard (with `v`), and
   * `move` over an element with `move` in its `data-on` (a 0.11 session),
   * after `out` for the one it left. A release reports hover only: the
   * next move sends `move`.
   */
  pointerOver(pageX: number, pageY: number, e: PointerEvent, release = false) {
    const box = this.frame.getBoundingClientRect();
    const x = pageX - box.left, y = pageY - box.top;
    const [c, r] = this.cellAt(x, y);
    const el = this.elementAtPoint(x, y, c, r);
    if (this.hoverOn && this.shown && !this.detachedState) {
      let t = "";
      for (let n: Element | null = el; n; n = n.parentElement) {
        const id = n.getAttribute("id");
        if (id) {
          t = id;
          break;
        }
      }
      if (this.hoverHeard !== t) {
        this.hoverHeard = t;
        this.emit("hover", t, { c, r });
      }
    }
    if (release) return;
    const m = el && nearestWith(el, "move");
    const to = m?.getAttribute("id") ? m : null;
    if (this.moveIn && this.moveIn !== to) this.moveOut();
    this.moveIn = to;
    if (!to) return;
    this.lastMove = { x, y, pointer: e.pointerType || "mouse", mods: modsOf(e) ?? 0 };
    this.sendMove();
  }

  /** `move` on the element the pointer is over, from `lastMove`. */
  private sendMove() {
    const m = this.moveIn, at = this.lastMove;
    if (!m || !at) return;
    const [c, r] = this.cellAt(at.x, at.y);
    this.emit("move", m.getAttribute("id") ?? "", { c, r, mods: at.mods || undefined, ...this.stepOn(m, at.x, at.y), pointer: at.pointer });
  }

  /** `move` with `out` on the element the pointer was over. */
  private moveOut() {
    const m = this.moveIn;
    this.moveIn = null;
    this.lastMove = null;
    if (m) this.emit("move", m.getAttribute("id") ?? "", { out: true });
  }

  /** The window lost the pointer: `hover` out, if the program heard it in,
   * and `move` out. Hidden, or detached, it sends no hover, and the
   * program's view stays as it was. */
  pointerOut() {
    if (this.hoverOn && this.hoverHeard !== null && this.shown && !this.detachedState) {
      this.hoverHeard = null;
      this.emit("hover", "", { out: true });
    }
    this.moveOut();
  }

  /** A press on the window: `move` out, and with Alt, which takes the
   * pointer from it, `hover` out too. */
  pressedOn(alt: boolean) {
    if (alt) this.pointerOut();
    else this.moveOut();
  }

  /** The modifiers held changed to `mods` while the pointer is over an
   * element with `move`: it hears them. */
  modsChanged(mods: number) {
    if (!this.moveIn || !this.lastMove || this.lastMove.mods === mods) return;
    this.lastMove.mods = mods;
    this.sendMove();
  }

  // --- Where the pointer passes through (SPEC §9.3) -------------------------

  /**
   * Whether the surface takes the pointer at a point of its frame: CSS hit
   * testing finds an element there for it (SPEC §9.3). Where it finds none,
   * the browser still targets the root, so a root whose `pointer-events`
   * is `none` takes nothing.
   */
  takesPointer(x: number, y: number): boolean {
    return this.takesAt(this.doc.elementFromPoint(x, y));
  }

  /** Whether an event's target, as the browser hit-tested it, is there for
   * the pointer. An event says so by its target, not its point: the window
   * may have moved since the browser picked it (a scroll that goes on). */
  private takesAt(target: EventTarget | null): boolean {
    const el = targetElement(target);
    if (!el) return false;
    if (el !== this.doc.documentElement) return true;
    return this.frame.contentWindow?.getComputedStyle(el).pointerEvents !== "none";
  }

  /** Whether a point in the page is in the window, which is shown. */
  under(x: number, y: number): boolean {
    if (!this.shown) return false;
    const r = this.box.getBoundingClientRect();
    return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
  }

  /** Whether the surface takes the pointer at a point in the page. */
  takesPointerAt(x: number, y: number): boolean {
    const r = this.frame.getBoundingClientRect();
    return this.takesPointer(x - r.left, y - r.top);
  }

  /** The window lets the pointer through, to what the browser finds below
   * it: another window, or the cells, whose terminal does with it what it
   * does over cells (SPEC §9.3). Off, it takes the pointer as any element. */
  passThrough(on: boolean) {
    const v = on ? "none" : "auto";
    if (this.box.style.pointerEvents !== v) this.box.style.pointerEvents = v;
  }

  /** Whether the window lets the pointer through now. */
  get letsThrough(): boolean {
    return this.box.style.pointerEvents === "none";
  }

  /** Where the window is in the stack: its z, then its place in the layer. */
  get stackZ(): number {
    return Number(this.box.style.zIndex) || 0;
  }

  /**
   * A mouse's or a pen's press where the surface takes no pointer, which a
   * move before it did not already send below (a press with no move): the
   * cells', as a press with Alt is (`onAltDown`), any button. The surface
   * hears nothing of it, and the gesture is the cells' to its release
   * (the press decides, SPEC §9.3).
   */
  private onThroughDown(e: PointerEvent): boolean {
    if (e.pointerType === "touch" || e.button < 0 || this.takesAt(e.target)) return false;
    this.cancelPointerDrag();
    this.dropAlt();
    this.pointerPress = true;
    this.altPointer = e.pointerId;
    this.altButton = e.button;
    this.onLeave(e);
    try {
      this.doc.documentElement.setPointerCapture(e.pointerId);
    } catch {
      /* the browser routes a pressed mouse to the frame anyway */
    }
    const [x, y] = this.toPage(e);
    this.host.cells("down", e, x, y, this.altButton);
    return true;
  }

  /**
   * A touch where the surface takes no pointer passes through it (SPEC
   * §9.3), to the topmost window below that takes the pointer there, or
   * else to the cells: its events go to that window (`touchFrom`) or to
   * the terminal's touch, and this surface hears nothing of it: no press,
   * click, focus or long press. Where it began decides, to its last
   * finger's lift. Registered before the surface's own touch listeners,
   * which it stops.
   *
   * So does a touch that landed here only because a window above was let
   * through for a mouse or a pen, where that window takes the pointer: it
   * goes up to that window, the same way (`touchAbove`).
   */
  private passTouches(d: Document) {
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
      d.addEventListener(type, (ev) => {
        const e = ev as TouchEvent;
        // A touch another window passes through to this one is its own.
        if (!e.isTrusted && this.relayed) return;
        // Before the relay, long press and Fingers: a stylus must not
        // start a second drag when it crosses the finger's slop.
        const changed = fingerContacts(e.changedTouches);
        if (e.changedTouches.length && !changed.length) {
          e.stopImmediatePropagation();
          return;
        }
        const touches = fingerContacts(e.touches);
        // A touch with no finger from before: one that passed through and
        // whose end was never heard (its node went) is over. So is one a
        // window above passed down to this one and never ended: that
        // window is hidden or elsewhere now, and tells of nothing.
        if (type === "touchstart" && touches.length === changed.length) {
          this.endThrough();
          if (this.relayed) this.touchLost();
        }
        if (type === "touchstart" && !this.throughTouch) {
          const t = touches.length === 1 ? touches[0] : undefined;
          const r = this.frame.getBoundingClientRect();
          const above = t && e.isTrusted ? this.host.touchAbove(r.left + t.clientX, r.top + t.clientY, this) : null;
          this.throughUp = !!above;
          this.throughTouch = !!t && (!!above || !this.takesAt(t.target));
          if (t && this.throughTouch) this.throughTo = above ?? this.host.touchBelow(r.left + t.clientX, r.top + t.clientY, this);
          // A browser may send a touch into this frame though its window is
          // let through, and the mouse events of its tap by the box, to
          // what is below (WebKit as Playwright drives it). The touch is
          // the surface's own: its window takes the pointer again before
          // they come.
          if (!this.throughTouch && e.isTrusted && this.letsThrough) this.host.touchHanded();
        }
        if (!this.throughTouch) return;
        e.stopImmediatePropagation();
        if (e.cancelable) e.preventDefault();
        if (this.throughTo) this.throughTo.touchFrom(e, this.frame);
        else this.host.touchCells(e, this.frame);
        if ((type === "touchend" || type === "touchcancel") && touches.length === 0) {
          this.throughTouch = false;
          this.throughTo = null;
          if (this.throughUp) this.host.touchHanded();
          this.throughUp = false;
        }
      }, { capture: true, passive: false });
    }
  }

  /** A touch that passes through this window ends here, unheard: the
   * window it went to loses it, as it loses one the browser cancels. */
  private endThrough() {
    if (this.throughTouch) {
      if (this.throughTo) this.throughTo.touchLost();
      else this.host.touchCells(null, this.frame);
    }
    this.throughTouch = false;
    this.throughTo = null;
    if (this.throughUp) this.host.touchHanded();
    this.throughUp = false;
  }

  /**
   * A touch's event from a window above this one, which takes no pointer
   * where the touch began, while this is the topmost below it that does
   * (SPEC §9.3); or from a window below, or from the cells (`from` null:
   * its points are the page's), where the finger landed because a mouse or
   * a pen had been let through this one (`touchAbove`). The browser sends
   * the whole touch to where it landed, so it is made again here, at the
   * same points of the page: the
   * touch event, on the element under the finger where it touched, with
   * the pointer event that comes before it, and after a lift the surface
   * did not cancel, the mouse events and the click a tap ends with
   * (`tapFrom`). From there it is this surface's touch, and what it does
   * with its own it does with this one: a tap, a long press, a pan, a
   * drag and a gesture. It pans by its own scroll alone, never the
   * browser's.
   */
  touchFrom(e: TouchEvent, from: HTMLIFrameElement | null) {
    const win = this.frame.contentWindow as (Window & typeof globalThis) | null;
    if (!win || !this.frame.isConnected) return;
    const a = from ? from.getBoundingClientRect() : { left: 0, top: 0 };
    const b = this.frame.getBoundingClientRect();
    const r = (this.relayed ??= { targets: new Map(), first: -1, x: 0, y: 0, time: 0, far: false, many: false, cancelled: false, down: [] });
    const at = (t: Touch): RelayedTouch => {
      const x = a.left + t.clientX - b.left;
      const y = a.top + t.clientY - b.top;
      let target = r.targets.get(t.identifier);
      if (!target) r.targets.set(t.identifier, (target = this.doc.elementFromPoint(x, y) ?? this.doc.documentElement));
      return {
        identifier: t.identifier, target, clientX: x, clientY: y, pageX: x + win.scrollX, pageY: y + win.scrollY,
        screenX: t.screenX, screenY: t.screenY, radiusX: t.radiusX, radiusY: t.radiusY, rotationAngle: t.rotationAngle, force: t.force,
      };
    };
    const contacts = fingerContacts(e.changedTouches);
    const changed = Array.from(contacts, at);
    const touches = Array.from(fingerContacts(e.touches), at);
    const lead = changed[0];
    if (!lead) return;
    const start = e.type === "touchstart";
    if (r.first < 0) {
      // One that began before this window was the one below does nothing.
      if (!start) {
        this.relayed = null;
        return;
      }
      r.first = lead.identifier;
      r.x = a.left + contacts[0]!.clientX;
      r.y = a.top + contacts[0]!.clientY;
      r.time = win.performance.now();
    }
    r.down = touches;
    const keys = { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey };
    const prevented = this.relay(win, e.type, changed, touches, r.first, keys);
    if (touches.length > 1) r.many = true;
    if (start && prevented) r.cancelled = true;
    if (e.type === "touchmove") {
      const t = Array.from(contacts).find((t) => t.identifier === r.first);
      if (t && Math.hypot(a.left + t.clientX - r.x, a.top + t.clientY - r.y) >= DRAG_SLOP) r.far = true;
    }
    if (start || e.type === "touchmove") return;
    for (const t of changed) r.targets.delete(t.identifier);
    if (touches.length) return;
    this.relayed = null;
    // The lift of a lone finger that stayed within the slop, sooner than a
    // long press, and was not cancelled: a tap.
    if (e.type === "touchend" && !r.many && !r.far && !r.cancelled && !prevented && win.performance.now() - r.time < LONG_PRESS_MS) {
      this.tapFrom(win, lead, keys);
    }
  }

  /** The window above that passed a touch through is gone, or never told
   * of the touch's end: it is cancelled here, as the browser cancels one. */
  touchLost() {
    const r = this.relayed;
    const win = this.frame.contentWindow as (Window & typeof globalThis) | null;
    this.relayed = null;
    if (!r?.down.length || !win || !this.frame.isConnected) return;
    this.relay(win, "touchcancel", r.down, [], r.first, {});
  }

  /** One event of a touch made in this document (`touchFrom`): each
   * changed finger's pointer event, then the touch event, on the element
   * the first of them touched. Whether the touch event was cancelled. */
  private relay(win: Window & typeof globalThis, type: string, changed: RelayedTouch[], touches: RelayedTouch[], first: number, keys: EventModifierInit): boolean {
    const init = { bubbles: true, cancelable: true, composed: true, ...keys };
    const kind = ({ touchstart: "pointerdown", touchmove: "pointermove", touchend: "pointerup", touchcancel: "pointercancel" } as const)[type as "touchstart"];
    const down = type === "touchstart" || type === "touchmove";
    for (const t of changed) {
      t.target.dispatchEvent(new win.PointerEvent(kind, {
        ...init, pointerId: RELAYED_POINTER + t.identifier, pointerType: "touch", isPrimary: t.identifier === first,
        button: type === "touchmove" ? -1 : 0, buttons: down ? 1 : 0, clientX: t.clientX, clientY: t.clientY, screenX: t.screenX, screenY: t.screenY,
      }));
    }
    // Not a TouchEvent of the browser's making: not every browser lets a
    // page make one, and what reads it here reads only these.
    const ev = new win.Event(type, init);
    for (const [k, v] of Object.entries({ touches, targetTouches: touches, changedTouches: changed, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...keys })) {
      Object.defineProperty(ev, k, { value: v });
    }
    changed[0]!.target.dispatchEvent(ev);
    return ev.defaultPrevented;
  }

  /** The mouse events and the click the browser makes of a tap, for one it
   * made none of (`touchFrom`), on what is under the finger where it
   * lifted: the surface's press, focus and click follow from them as from
   * the browser's.
   *
   * The browser's own mousedown moves the focus as its default, before the
   * mouseup. One made here has no default, so the element the press is to
   * focus (`pressAt`) gets the focus here, at that place in the order and
   * within the lift itself: `settle` would give it only a task later,
   * outside the finger's gesture, where a phone opens no keyboard for it,
   * and not at all from another field of the surface.
   * A press held off (`keep`) or on what takes no focus set no such
   * element, and moves none. */
  private tapFrom(win: Window & typeof globalThis, t: RelayedTouch, keys: EventModifierInit) {
    const el = this.doc.elementFromPoint(t.clientX, t.clientY);
    if (!el || !this.takesAt(el)) return;
    const now = win.performance.now();
    const last = this.relayedTap;
    const again = last && now - last.time < TAP_RUN_MS && Math.hypot(t.clientX - last.x, t.clientY - last.y) < 2 * DRAG_SLOP;
    const count = again ? last.count + 1 : 1;
    this.relayedTap = { x: t.clientX, y: t.clientY, time: now, count };
    const at = { bubbles: true, cancelable: true, composed: true, ...keys, detail: count, button: 0, clientX: t.clientX, clientY: t.clientY, screenX: t.screenX, screenY: t.screenY };
    const down = new win.MouseEvent("mousedown", { ...at, buttons: 1 });
    el.dispatchEvent(down);
    if (!down.defaultPrevented) this.focusPressed(true);
    el.dispatchEvent(new win.MouseEvent("mouseup", at));
    el.dispatchEvent(new win.PointerEvent("click", { ...at, pointerId: RELAYED_POINTER + t.identifier, pointerType: "touch", isPrimary: true }));
  }

  // --- Presses with Alt (SPEC §9.2) ---------------------------------------

  /**
   * A press of a mouse's or a pen's primary button with Alt held is the
   * program's: the addon replays it on the cells beneath, and the surface
   * hears nothing of it (no press, drag, click, focus or selection; its
   * mousedown is cancelled). It holds the pointer until the release, as a
   * drag does, so every move and the release go to the cells, wherever the
   * pointer is. Whether it is the program's is decided here, at the press:
   * Alt let go later changes nothing.
   */
  private onAltDown(e: PointerEvent): boolean {
    if (e.pointerType === "touch" || e.button !== 0 || !e.altKey || !e.isPrimary) return false;
    this.cancelPointerDrag(); // a drag whose release was lost
    this.dropAlt();
    this.pointerPress = true;
    this.altPointer = e.pointerId;
    this.altButton = e.button;
    // No longer hovered: a hyperlink under the pointer is left.
    this.onLeave(e);
    try {
      this.doc.documentElement.setPointerCapture(e.pointerId);
    } catch {
      /* the browser routes a pressed mouse to the frame anyway */
    }
    const [x, y] = this.toPage(e);
    this.host.cells("down", e, x, y, this.altButton);
    return true;
  }

  private onAltMove(e: PointerEvent): boolean {
    if (e.pointerId !== this.altPointer) return false;
    const [x, y] = this.toPage(e);
    this.host.cells("move", e, x, y, this.altButton);
    return true;
  }

  private onAltUp(e: PointerEvent): boolean {
    if (e.pointerId !== this.altPointer || e.button !== this.altButton) return false;
    this.dropAlt();
    this.altReleased = true;
    setTimeout(() => (this.altReleased = false), 0);
    const [x, y] = this.toPage(e);
    this.host.cells("up", e, x, y, this.altButton);
    return true;
  }

  /** Ends such a gesture without a release: the frame goes away. */
  private dropAlt() {
    const p = this.altPointer;
    if (p === null) return;
    this.altPointer = null;
    try {
      if (this.doc.documentElement.hasPointerCapture(p)) this.doc.documentElement.releasePointerCapture(p);
    } catch {
      /* already released */
    }
  }

  /** A point of the frame's document in the page. */
  private toPage(e: MouseEvent): [number, number] {
    const r = this.frame.getBoundingClientRect();
    return [r.left + e.clientX, r.top + e.clientY];
  }

  // --- Other buttons (SPEC §9) ---------------------------------------------

  private buttonTarget(path: EventTarget[], button: number, physical = false): Element | undefined {
    for (const el of path) {
      if (!isElement(el)) continue;
      if (button !== 2) {
        if (listens(el, "aux") && !this.isHyperlink(el)) return el;
      } else if (listens(el, "contextmenu") || (physical && listens(el, "rightbutton"))) {
        return el;
      }
    }
    return undefined;
  }

  /** Start a single-button hold. Chords arrive as later pointermoves. */
  private buttonDown(e: PointerEvent): boolean {
    if (e.pointerType === "touch") return false;
    const controlClick = mac && e.button === 0 && e.ctrlKey && e.pointerType === "mouse" && !e.altKey;
    if (e.button === 0 && !controlClick) {
      this.buttonHold = { down: e, buttons: e.buttons, button: 0, route: e.altKey ? "cells" : "primary" };
      return false;
    }
    const button = controlClick ? 2 : e.button;
    if (button === 5 || button < 1) return false;
    // Native back/forward cancellation has been verified in Chromium.
    if (button > 2 && !chromium) return true;
    const physical = e.pointerType === "mouse" && !controlClick;
    const path = e.composedPath();
    const element = this.detachedState || e.shiftKey || e.altKey ? undefined : this.buttonTarget(path, button, physical);
    const pasteField = linux && button === 1 && !e.shiftKey && !e.altKey && !this.detachedState &&
      path.find((el): el is Element => isElement(el) && (this.isTextField(el) || (el as HTMLElement).isContentEditable));
    if (pasteField && !listens(pasteField, "aux")) {
      this.buttonHold = { down: e, buttons: e.buttons, button, route: "browser" };
      return true;
    }
    if (!element && button > 2 && !this.host.tracksMouse() && !e.shiftKey && !e.altKey) {
      this.buttonHold = { down: e, buttons: e.buttons, button, route: "browser" };
      return true;
    }
    const route = !element ? "cells" : button === 2 && !(physical && listens(element, "rightbutton")) ? "menu" : "aux";
    this.buttonHold = { down: e, buttons: e.buttons, button, route, element };
    this.suppressPaste = route === "aux" && button === 1;
    this.capture(e);
    // On Firefox cancellation of pointerdown also cancels the corresponding
    // mousedown. Keep the platform's contextmenu event for a menu gesture.
    e.preventDefault();
    if (route === "cells") this.reportButton("down", e, button, e.altKey && !e.shiftKey);
    return true;
  }

  private reportButton(kind: "down" | "move" | "up", e: PointerEvent, button: number, giveKeyboard = false) {
    const [x, y] = this.toPage(e);
    this.host.reportMouse(kind, e, x, y, button, giveKeyboard);
  }

  private relayCellPointer(e: PointerEvent): boolean {
    if (!this.host.cellPointer(e, this.frame)) return false;
    this.suppressMouse = true;
    e.preventDefault();
    return true;
  }

  private buttonMove(e: PointerEvent) {
    if (this.mismatchedButton || this.relayCellPointer(e)) return;
    const hold = this.buttonHold;
    if (!hold || hold.down.pointerId !== e.pointerId) {
      this.onAltMove(e) || this.onDragMove(e);
      return;
    }
    if (hold.route === "browser") return;
    const changed = hold.buttons ^ e.buttons;
    hold.buttons = e.buttons;
    if (e.button >= 0 && (changed & buttonMask(e.button))) {
      // A change of buttons while any button is held, including release
      // of the original button before a swallowed button is lifted.
      hold.chord = true;
      this.suppressMouse = true;
      e.preventDefault();
      if (e.button === hold.down.button && !hold.released && !(e.buttons & buttonMask(e.button))) {
        this.buttonRelease(hold, e);
      } else if (hold.route === "cells") {
        this.reportButton(e.buttons & buttonMask(e.button) ? "down" : "up", e, e.button);
      }
      return;
    }
    if (hold.released) return;
    if (this.onAltMove(e)) return;
    if (hold.route === "cells") {
      this.reportButton("move", e, hold.button);
    } else if (hold.route === "aux" && !this.drag) {
      const el = hold.element;
      if (el?.isConnected && listens(el, "drag") &&
          Math.hypot(e.clientX - hold.down.clientX, e.clientY - hold.down.clientY) >= DRAG_SLOP) {
        this.startDrag(el, hold.down, hold.button);
      }
    }
    this.onDragMove(e);
  }

  private buttonUp(e: PointerEvent) {
    if (this.mismatchedButton || this.relayCellPointer(e)) return;
    const hold = this.buttonHold;
    if (!hold || hold.down.pointerId !== e.pointerId) {
      this.onAltUp(e) || this.onDragUp(e);
      return;
    }
    if (hold.route === "browser") {
      hold.released = e.buttons === 0;
      return;
    }
    if (hold.down.button === e.button && !hold.released) this.buttonRelease(hold, e);
    else {
      this.suppressMouse = true;
      e.preventDefault();
      if (hold.route === "cells") this.reportButton("up", e, e.button);
    }
  }

  private buttonRelease(hold: ButtonHold, e: PointerEvent) {
    hold.released = true;
    if (hold.route === "primary") {
      this.suppressMouse = false;
      if (this.drag) this.onDragUp(e);
      else if (hold.chord) this.clickAfterChord(hold, e);
      return;
    }
    this.suppressMouse = true;
    e.preventDefault();
    if (this.onAltUp(e)) return;
    if (hold.route === "cells") this.reportButton("up", e, hold.button);
    if (hold.route !== "aux") return;
    if (this.drag) {
      this.onDragUp(e);
      return;
    }
    const [c, r] = this.cellOf(e);
    const at = this.elementAt(e, c, r);
    const el = hold.element;
    if (!at || !el || this.buttonTarget(ancestry(at), hold.button, true) !== el) return;
    const id = el.getAttribute("id") ?? "";
    const link = el.localName === "a" && el.hasAttribute("href") && !this.isHyperlink(el);
    this.emit("auxclick", id, {
      button: hold.button, c, r, mods: modsOf(e),
      area: id || link ? this.areaOf(el) : undefined,
      href: link ? this.resolver.get(el, "href") ?? "" : undefined,
      url: link ? this.urlOf(el) || undefined : undefined,
      value: el.getAttribute("value") ?? undefined,
      ...this.clickStep(el, [e.clientX, e.clientY]),
    });
  }

  /** A chord can suppress the browser's click for the first button. */
  private clickAfterChord(hold: ButtonHold, e: PointerEvent) {
    const target = hold.down.target;
    if (!target || !isElement(target)) return;
    const [c, r] = this.cellOf(e);
    const at = this.elementAt(e, c, r);
    const shared = at && ancestry(at).find((el) => el.contains(target));
    if (!shared) return;
    // Native controls still use the browser click if one arrives. Only the
    // protocol event is coalesced with this report.
    this.reportClick(ancestry(shared), hold.down.detail || 1, modsOf(e), [e.clientX, e.clientY]);
    this.primaryClickEmitted = true;
  }

  private menuKey(e: KeyboardEvent, active: Element | null): boolean {
    if (!active || e.altKey || e.ctrlKey || e.metaKey ||
        !(e.key === "ContextMenu" && !e.shiftKey || e.key === "F10" && e.shiftKey)) return false;
    const el = this.buttonTarget(ancestry(active), 2);
    if (!el) return false;
    e.preventDefault();
    this.reportContext(el, {});
    return true;
  }

  /** `contextmenu` on `el`, with the pointer's step in it where a pointer
   * made it at (x, y) of the document; none from the menu key. */
  private reportContext(el: Element, detail: { c?: number; r?: number; mods?: number }, at?: [number, number]) {
    const id = el.getAttribute("id") ?? "";
    this.emit("contextmenu", id, { ...detail, area: id ? this.areaOf(el) : undefined, ...this.clickStep(el, at) });
  }

  /**
   * Where a pointer's click, press, auxclick or contextmenu at (x, y) of the
   * document is in `el`, the element `t` names, in its steps (SPEC §9,
   * *Steps*): measured against its box as a drag's are. None without a
   * point (the keyboard's), where it has no id or no steps, and in a 0.10
   * session.
   */
  private clickStep(el: Element, at?: [number, number]): Step {
    if (!at || !el.getAttribute("id")) return {};
    return this.stepOn(el, at[0], at[1]);
  }

  /** Where (x, y) of the document is in `el`, in its `data-steps`,
   * measured against its box as a drag's are (SPEC §9.1); none without
   * steps. */
  private stepOn(el: Element, x: number, y: number): Step {
    const s = stepsOf(el);
    if (!s) return {};
    const box = el.getBoundingClientRect();
    const step: Step = {};
    if (s.x) step.x = stepAt(x - box.left, box.width, s.x);
    if (s.y) step.y = stepAt(y - box.top, box.height, s.y);
    return step;
  }

  /**
   * `contextmenu` (SPEC §9, HOST.md §3): the browser's menu opens over a
   * menu gesture the surface took, or over one the program owns (Alt),
   * unless cancelled here. A `contextmenu` with no pointerdown of a
   * secondary button before it is a touch's long press, or a secondary
   * button pressed while another was down (no pointerdown comes of that).
   * Over an element that takes it, it is the same press. A keyboard's menu
   * is a key (§10.2), and Shift is the terminal's: both are left alone.
   */
  private onContextMenu(e: MouseEvent) {
    if (this.mismatchedButton) return;
    if (this.suppressMouse && !this.buttonHold) {
      e.preventDefault();
      return;
    }
    const hold = this.buttonHold;
    if (hold && this.lastDown?.type !== "touch") {
      if (hold.route === "cells" && hold.button === 2 && !hold.down.altKey && (!this.suppressMouse || hold.released)) return;
      e.preventDefault();
      if (hold.route === "menu" && !hold.menuSent && hold.element?.isConnected) {
        hold.menuSent = true;
        const [c, r] = this.cellOf(e);
        const mods = modsOf(hold.down.button === 0
          ? { shiftKey: e.shiftKey, ctrlKey: false, altKey: e.altKey, metaKey: e.metaKey } : e);
        this.reportContext(hold.element, { c, r, mods }, [e.clientX, e.clientY]);
      }
      return;
    }
    if (this.altPointer !== null) {
      e.preventDefault(); // the program's gesture
      return;
    }
    // Nothing was pressed since the last key: a keyboard's menu, which is a
    // key for the program (§10.2), whatever button the browser gives it.
    const down = this.lastDown;
    if (down === null) return;
    const pointer = (e as PointerEvent).pointerType;
    const touch = pointer === "touch" || (down?.type === "touch" && !pointer);
    // The browser's own long press on an element it drags: the same hold.
    if (touch && this.longPress?.drag) {
      e.preventDefault();
      this.longPressed(this.longPress);
      return;
    }
    if (this.detachedState || e.shiftKey || e.altKey || !(touch || e.button === 2) || this.drag) return;
    const el = this.buttonTarget(e.composedPath(), 2);
    if (!el || !touch) return;
    e.preventDefault();
    // A long press the browser made a `contextmenu` of: the same press.
    if (this.longPress?.done) return;
    this.endLongPress();
    this.finger?.take(); // the touch is the surface's to its lift
    this.longPress = { id: -1, x: e.clientX, y: e.clientY, el, mods: undefined, timer: null, done: true };
    const [c, r] = this.cellOf(e);
    this.reportContext(el, { c, r, mods: modsOf(e) }, [e.clientX, e.clientY]);
  }

  /**
   * A touch held still over an element that takes `contextmenu`, past
   * the long-press time (SPEC §9.1), is one. The browser's own long press
   * is a `contextmenu` on mobile and nothing on a desktop's touch screen,
   * so the surface times it. The touch is then the surface's to its lift:
   * it scrolls nothing (`Touch.take`) and its lift is cancelled, so the
   * browser makes no click of it. Shift or Alt held at the touch is the
   * terminal's (§9.2). Over an element a long press drags
   * (`holdTarget`), the long press is its drag instead, with Shift too.
   */
  private longPressStart(e: TouchEvent) {
    this.endLongPress();
    const touches = fingerContacts(e.touches);
    const t = touches.length === 1 ? touches[0] : undefined;
    if (!t || this.detachedState || e.altKey) return;
    const path = e.composedPath();
    const drag = this.holdTarget(path);
    const el = drag ?? (e.shiftKey ? undefined : this.buttonTarget(path, 2));
    if (!el) return;
    const touched = path.find(isElement);
    const lp: LongPress = { id: t.identifier, x: t.clientX, y: t.clientY, el, mods: modsOf(e), timer: null, done: false, drag: !!drag, touched };
    lp.timer = setTimeout(() => this.longPressed(lp), LONG_PRESS_MS);
    this.longPress = lp;
    this.longPressOn(t.target);
  }

  /** A touch's events go to the node it began on, and from one taken out of
   * the document (a delta's) they reach nothing else: not the document,
   * where the long press listens. Without them a touch that had lifted or
   * moved off would be held still for all the timer knows. */
  private longPressOn(node: EventTarget) {
    if (this.longPressNodes.has(node)) return;
    this.longPressNodes.add(node);
    const gone = (type: string, f: (e: TouchEvent) => void) =>
      node.addEventListener(type, (e) => {
        if (!(node as Node).isConnected) f(e as TouchEvent);
      }, { passive: false });
    gone("touchmove", (e) => this.longPressMove(e));
    gone("touchend", (e) => this.longPressEnd(e));
    gone("touchcancel", (e) => this.longPressEnd(e));
  }

  /** The host takes the touch as a long press: a `contextmenu`, or the
   * drag of an element that asked for one (SPEC §9.1). */
  private longPressed(lp: LongPress) {
    if (lp.timer) clearTimeout(lp.timer);
    lp.timer = null;
    if (this.longPress !== lp || lp.done || this.detachedState || !lp.el.isConnected) return;
    lp.done = true;
    if (!lp.drag) {
      this.finger?.take();
      const [c, r] = this.cellAt(lp.x, lp.y);
      this.reportContext(lp.el, { c, r, mods: lp.mods }, [lp.x, lp.y]);
      return;
    }
    // No event of the touch's is at hand: the press is the touched
    // element's, now, with the keys held when it touched.
    const touched = lp.touched?.isConnected ? lp.touched : lp.el;
    const path = ancestry(touched);
    const now = performanceNow(this.doc);
    const dragged = this.finger?.hold(lp.id, (finger, begin, at) => {
      const e = { timeStamp: now, target: touched, composedPath: () => path, shiftKey: begin.shiftKey, ctrlKey: begin.ctrlKey, altKey: begin.altKey, metaKey: begin.metaKey };
      return this.touchDragStart(e as unknown as TouchEvent, { ...begin, target: touched }, finger, at, true);
    });
    if (!dragged) this.endLongPress();
  }

  private longPressMove(e: TouchEvent) {
    const lp = this.longPress;
    if (!lp) return;
    if (lp.done) {
      if (e.cancelable) e.preventDefault();
      return;
    }
    const touches = fingerContacts(e.touches);
    const t = touches.length === 1 ? touches[0] : undefined;
    if (!t || t.identifier !== lp.id || Math.hypot(t.clientX - lp.x, t.clientY - lp.y) >= DRAG_SLOP) this.endLongPress();
  }

  /** The touch lifted or was lost: no long press after this; one that was
   * made cancels its lift. */
  private longPressEnd(e: TouchEvent) {
    const lp = this.longPress;
    if (!lp) return;
    const lifted = !fingerContacts(e.touches).length;
    if (lp.done && e.type === "touchend" && lifted && e.cancelable) e.preventDefault();
    if (lifted || e.type === "touchcancel") this.endLongPress();
  }

  /** A tap on a disabled control, as every control of a detached surface
   * is: the browser makes no press of it, so there is none to prevent
   * (`pressAt`), and moves the focus into the frame all the same. The tap
   * itself is prevented, then: it had nothing to click. A fieldset is no
   * control of its own, and what is in a disabled one is told by itself. */
  private tapOnDisabled(e: TouchEvent) {
    const l = this.lone;
    this.lone = null;
    const t = e.changedTouches[0];
    if (!l || !t || t.identifier !== l.id || e.touches.length || !e.cancelable) return;
    if (e.timeStamp - l.time >= LONG_PRESS_MS || Math.hypot(t.clientX - l.x, t.clientY - l.y) >= DRAG_SLOP) return;
    if (e.composedPath().some((n) => isElement(n) && n.localName !== "fieldset" && n.matches(":disabled"))) e.preventDefault();
  }

  private endLongPress() {
    if (this.longPress?.timer) clearTimeout(this.longPress.timer);
    this.longPress = null;
  }

  /** `press` (SPEC §9), if the surface asked for it (`p`, §5.2): `t` is the
   * nearest element with an id, and the detail its cells, the modifier
   * keys held, and the step in it of `point` of the document, a mouse
   * event's own where none is given. A press on a hyperlink is the
   * terminal's. */
  private reportPress(e: Event, at?: Element | null, point?: [number, number]) {
    if (!this.presses) return;
    const path: EventTarget[] = at ? ancestry(at) : e.composedPath();
    const link = path.find((n) => isElement(n) && n.localName === "a" && n.hasAttribute("href")) as Element | undefined;
    if (link && this.isHyperlink(link)) return;
    const p = point ?? ("clientX" in e ? [(e as MouseEvent).clientX, (e as MouseEvent).clientY] as [number, number] : undefined);
    for (const n of path) {
      const id = isElement(n) ? n.getAttribute("id") : null;
      if (id) {
        this.emit("press", id, { area: this.areaOf(n as Element), mods: modsOf(e as MouseEvent), ...this.clickStep(n as Element, p) });
        return;
      }
    }
    this.emit("press", "", { mods: modsOf(e as MouseEvent) });
  }

  /**
   * The cells an element's border box covers as the user sees it, scrolled
   * included (SPEC §9: `area`), counted from the surface's top left cell:
   * whole, where it is clipped or scrolled away. An edge close enough to a
   * cell's (`slack`) is on it.
   */
  private areaOf(el: Element): Area {
    const b = el.getBoundingClientRect();
    const dpr = this.frame.ownerDocument.defaultView?.devicePixelRatio || 1;
    const c = Math.floor((b.left + slack(b.left, this.cellW, dpr)) / this.cellW);
    const r = Math.floor((b.top + slack(b.top, this.cellH, dpr)) / this.cellH);
    const right = Math.ceil((b.right - slack(b.right, this.cellW, dpr)) / this.cellW);
    const bottom = Math.ceil((b.bottom - slack(b.bottom, this.cellH, dpr)) / this.cellH);
    return { c, r, w: Math.max(0, right - c), h: Math.max(0, bottom - r) };
  }

  // --- Events for the program (PROTOCOL §8) --------------------------------

  private listen() {
    const d = this.doc;
    const win = this.frame.contentWindow!;
    // The kind of pointer of what comes next, and the terminal's
    // `pointer` event, before anything the input itself sends.
    d.addEventListener("pointerdown", (e) => {
      // A press that stops a coast is taken by it: no click.
      if (e.isPrimary) this.caught = this.cutCoasts();
      // A press ends a move before its own events (SPEC §9.4).
      if (e.pointerType !== "touch") this.host.pointerPress(this, e.altKey && e.button === 0 && e.isPrimary);
      this.via = e.pointerType || "mouse";
      this.host.pointerKind(this.via);
    }, true);
    // A touch's pointer, for the moves its touch events leave out.
    const track = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      let t = this.tracks.get(e.pointerId);
      if (!t || e.type === "pointerdown") this.tracks.set(e.pointerId, (t = { x: 0, y: 0, queue: [] }));
      for (const p of coalesced(e)) t.queue.push({ x: p.clientX, y: p.clientY, t: p.timeStamp });
      // What no drag takes is kept no longer than a velocity looks back.
      if (t.queue.length > 64) t.queue.splice(0, t.queue.length - 64);
      t.x = e.clientX;
      t.y = e.clientY;
    };
    d.addEventListener("pointerdown", track, true);
    d.addEventListener("pointermove", track, true);
    d.addEventListener("scroll", () => this.hold.redraw(), true);
    d.addEventListener("wheel", (e) => {
      if (e.isTrusted) this.host.pointerKind("mouse");
    }, { capture: true, passive: true });
    d.addEventListener("keydown", () => {
      this.via = "";
      this.cutCoasts();
    }, true);
    this.passTouches(d);
    // A pointer that moves with no button held: the window lets it through
    // where the surface takes none (SPEC §9.3).
    d.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch" || e.buttons) return;
      const [x, y] = this.toPage(e);
      this.host.pointerMove(x, y, e);
    }, true);
    // A held button holds hover and move to its release (SPEC §9.4).
    d.addEventListener("pointerup", (e) => {
      if (e.pointerType === "touch" && this.touchUp === false) this.touchUp = true;
      if (e.pointerType === "touch" || e.buttons) return;
      const [x, y] = this.toPage(e);
      this.host.pointerRelease(x, y, e);
    }, true);
    d.addEventListener("pointercancel", (e) => {
      if (e.pointerType !== "touch") this.host.pointerRelease(null, null, e);
    }, true);
    d.addEventListener("keydown", (e) => this.host.modsKey(e), true);
    d.addEventListener("keyup", (e) => this.host.modsKey(e), true);
    // A drag's start comes before what the press causes (SPEC §9.1).
    d.addEventListener(
      "pointerdown",
      (e) => {
        this.touchUp = e.pointerType === "touch" ? false : null;
        this.pressBy = this.downBy = e.pointerType;
        if (e.isPrimary) this.touchOwes = false;
        // Older WebKit can label a side button as primary or middle.
        // Leave it to the platform before doing anything for that label.
        this.mismatchedButton = e.pointerType !== "touch" &&
          (e.button === 0 || e.button === 1) && !(e.buttons & buttonMask(e.button));
        if (this.mismatchedButton) return;
        if (e.pointerType !== "touch") this.cancelPointerDrag();
        this.buttonHold = null;
        this.suppressMouse = false;
        this.primaryClickEmitted = false;
        this.suppressPaste = false;
        if (this.relayCellPointer(e)) return;
        // A touch where the surface takes no pointer is the cells'
        // (`passTouches`), and so is a press there (SPEC §9.3).
        if (this.throughTouch || this.onThroughDown(e)) return;
        if (e.pointerType === "touch" && !this.takesAt(e.target)) return;
        this.lastDown = { type: e.pointerType };
        // A secondary press clears no selection (a Mac's Control with the
        // primary button is one), so it comes before `pressed`.
        if (this.buttonDown(e)) return;
        // A finger's comes later, if it presses at all (`touchOwes`).
        if (e.button === 0 && e.isPrimary) {
          if (e.pointerType === "touch") this.touchOwes = true;
          else this.host.pressed(e.altKey ? null : this.name);
        }
        if (this.onAltDown(e)) return;
        if (e.button === 0) this.maskField(e.target, false);
        this.pointerPress = e.pointerType !== "touch";
        if (this.pointerPress && e.button === 0 && e.isPrimary) this.reportPress(e);
        this.onDragDown(e);
        this.onPress(e);
      },
      true,
    );
    d.addEventListener("pointermove", (e) => this.buttonMove(e), true);
    d.addEventListener("pointerup", (e) => this.buttonUp(e), true);
    d.addEventListener("pointercancel", (e) => {
      this.relayCellPointer(e);
      this.lostPointer(e);
    }, true);
    d.addEventListener("lostpointercapture", (e) => this.lostPointer(e), true);
    d.addEventListener(
      "mousedown",
      (e) => {
        const tap = this.touchUp === true && e.button === 0;
        this.touchUp = null;
        const owed = tap && this.touchOwes;
        this.touchOwes = false;
        // Whose press it is: a tap's, or that of the pointer that went
        // down before it. One with no pointer before it is a mouse's.
        this.pressBy = tap ? "touch" : this.downBy;
        this.downBy = "mouse";
        // A surface keeps the keyboard through a finger's or a pen's press
        // (SPEC §10.1, `keep`), whatever its button: the browser's default
        // would give the focus to this frame, or take it from the field in
        // it. A click comes all the same.
        const off = this.heldOff(e);
        this.labelled = off && e.button === 0 ? labelControlAt(e, this.hyper) : null;
        if (off) e.preventDefault();
        if (this.mismatchedButton) {
          // The compatibility press can still focus or select as primary.
          // Leave genuine side-button events to the browser.
          if (e.button === 0 || e.button === 1) e.preventDefault();
          return;
        }
        if (this.buttonHold?.route === "browser") return;
        if (this.altPointer !== null || this.suppressMouse ||
            (this.buttonHold && this.buttonHold.route !== "primary")) {
          // The program's press (SPEC §9.2), or another button's the
          // surface took (§9): no focus, no selection, no drag.
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
        // A tap presses at its lift (SPEC §9.1), whatever the keys held.
        if (owed) this.host.pressed(this.name);
        // A press with no pointerdown before it is a tap's (SPEC §9).
        if (!this.pointerPress && e.button === 0) this.reportPress(e);
        // The press that started a drag: its place in a run of clicks, for
        // the click the drag reports (the pointerdown's detail is 0).
        if (this.drag && e.button === 0 && e.detail > 0) this.drag.clicks = e.detail;
        this.pointerPress = false;
        this.tapPress = tap;
        this.onPress(e);
        this.tapPress = false;
      },
      true,
    );
    // The click of a press that was held off on a label (SPEC §10.1,
    // `keep`). A browser gives the label's control the focus with that
    // click, or, the press's default prevented, does not work the control
    // at all. So the label's own click does nothing, and the control is
    // clicked after it, as the browser does it, which moves no focus.
    d.addEventListener("click", (e) => {
      const control = this.labelled;
      this.labelled = null;
      if (!control || !control.isConnected || labelControlAt(e, this.hyper) !== control) return;
      e.preventDefault();
      setTimeout(() => {
        if (control.isConnected) control.click();
      }, 0);
    }, true);
    d.addEventListener("focusin", (e) => {
      // A focus of its own: what the user edits from here on, focus
      // leaving commits (SPEC §6.4).
      const el = e.target as Element;
      if (isElement(el)) this.dirty.delete(el);
      if (isElement(el) && this.isTextField(el)) this.committed.set(el, el.value);
      this.entered = isElement(el) && this.isTextField(el) ? el : null;
      this.maskField(e.target, true);
      this.onFocusIn(e);
      this.noteCaret();
    }, true);
    d.addEventListener("focusout", (e) => {
      // The field keeps its selection while it is not focused (SPEC §10.2),
      // read while it is still shown as it was focused (`NO_CARET`).
      const el = e.target as Element;
      if (isElement(el) && this.isTextField(el)) {
        this.kept.set(el, fieldSel(el as HTMLInputElement | HTMLTextAreaElement));
        if (this.entered === el) this.entered = null;
        this.flushCaret(el);
        // Focus leaving commits (SPEC §9), whether or not the browser's
        // own `change` came first.
        this.commitField(el);
      }
      if (e.target === this.masked) this.unmaskField();
    }, true);
    // The user moving a field's selection (SPEC §9, `caret`): the browser
    // tells some moves, and every key and press may make one.
    d.addEventListener("selectionchange", () => {
      this.noteCaret();
      this.touchSelected();
    }, true);
    d.addEventListener("pointerup", () => this.noteCaret(), true);
    d.addEventListener("mouseup", () => this.noteCaret(), true);
    d.addEventListener("keyup", () => this.noteCaret(), true);
    // An input method composing text: `a=field` waits for it (SPEC §6.4).
    d.addEventListener("compositionstart", (e) => (this.composing = e.target as Element), true);
    d.addEventListener("compositionend", () => (this.composing = null), true);
    d.addEventListener("click", (e) => this.onClick(e), true);
    d.addEventListener("mouseup", (e) => { if (this.suppressMouse) e.preventDefault(); }, true);
    d.addEventListener("paste", (e) => { if (this.suppressPaste) e.preventDefault(); }, true);
    d.addEventListener("auxclick", (e) => this.onAuxClick(e), true);
    d.addEventListener("contextmenu", (e) => this.onContextMenu(e), true);
    d.addEventListener("pointerdown", () => this.scrollDestinations.clear(), true);
    d.addEventListener("focusin", () => this.scrollDestinations.clear(), true);
    d.addEventListener("touchstart", (e) => {
      this.scrollDestinations.clear();
      const t = e.touches.length === 1 ? e.touches[0] : undefined;
      this.lone = t ? { id: t.identifier, x: t.clientX, y: t.clientY, time: e.timeStamp } : null;
      this.longPressStart(e);
    }, { capture: true, passive: true });
    d.addEventListener("touchmove", (e) => this.longPressMove(e), { capture: true, passive: false });
    d.addEventListener("touchend", (e) => {
      this.tapOnDisabled(e);
      this.longPressEnd(e);
    }, { capture: true, passive: false });
    d.addEventListener("touchcancel", (e) => this.longPressEnd(e), { capture: true, passive: true });
    d.addEventListener("mouseover", (e) => this.onOver(e), true);
    d.addEventListener("mouseout", (e) => this.onOut(e), true);
    d.addEventListener("submit", (e) => this.onSubmit(e as SubmitEvent), true);
    d.addEventListener("change", (e) => this.onChange(e), true);
    d.addEventListener("beforeinput", (e) => this.onBeforeInput(e as InputEvent), true);
    d.addEventListener("input", (e) => this.onInput(e), true);
    d.addEventListener("keydown", (e) => {
      this.lastDown = null;
      this.mismatchedButton = false;
      this.onKey(e);
      this.noteCaret();
    }, true);
    d.addEventListener("keyup", (e) => this.onKeyUp(e), true);
    d.addEventListener("dragstart", (e) => e.preventDefault(), true);
    d.addEventListener("wheel", (e) => this.onWheel(e), { capture: true, passive: false });
    d.addEventListener("scroll", (e) => this.onScroll(e), true);
    // What is in view waits for a scroll to rest (SPEC §9.5).
    d.addEventListener("scroll", (e) => this.viewScrolled(e), true);
    d.addEventListener("scrollend", (e) => this.scrollEnded(e), true);
    // An image or a stylesheet that loads late, a resource's or one fetched
    // from the network (SPEC §7.1, §7.2), and a font: the height may change.
    const resourceSettled = (e: Event) => {
      const el = e.target && isElement(e.target) ? e.target : null;
      if (el?.localName === "link") {
        this.loadingStyles.delete(el as HTMLLinkElement);
        if (e.type === "error") this.failedStyles.add(el);
        else this.failedStyles.delete(el);
      }
      // A style sheet is the document's from here, or its last one is gone
      // for good: what scrolls may have changed, with no delta to say so
      // (SPEC §5.3). A link's, and what a style element imports: its own
      // rules were the document's when it was, and the host's style element
      // says it has loaded each time it is written. A sheet's own imports
      // load before its link says it has.
      if (el?.localName === "link" || (el?.localName === "style" && /@import/i.test(this.resolver.cssOf(el)))) this.clip();
      this.relayout();
    };
    d.addEventListener("load", resourceSettled, true);
    d.addEventListener("error", resourceSettled, true);
    d.fonts.addEventListener("loadingdone", () => this.relayout());
    // What the user does that moves elements without resizing the root or
    // the body: a <details> opened inside a box of fixed height, a
    // transition or an animation that ends (SPEC §9.5).
    for (const kind of ["toggle", "transitionend", "animationend"]) d.addEventListener(kind, () => this.requestView(), true);
    // A touch drag is the terminal's, as a wheel is (SPEC §9); taps and long
    // presses stay the surface's. Where the page scrolls, the browser
    // scrolls it from here, as from the cells, but for a drag on an element
    // it would scroll instead (`inScroller`).
    const toPage = (x: number, y: number): [number, number] => {
      const r = this.frame.getBoundingClientRect();
      return [r.left + x, r.top + y];
    };
    // Follow a claimed pan by axis. When the terminal is embedded in a
    // scrolling page, the browser can still pan and chain to that page.
    // An element that opts in to drags can take a direction its
    // touch-action excludes (§9.1).
    this.finger = new Fingers(
      d,
      this.frame.ownerDocument.defaultView!,
      {
        scroll: (dx, dy, x, y) => this.panTouch(dx, dy, x, y),
        toPage,
        claim: (dx, dy, e, begin, finger, at) => this.claimTouch(dx, dy, e, begin, finger, at),
        claimDrag: (dx, dy, e, begin, finger, at) => this.claimTouchDrag(dx, dy, e, begin, finger, at),
        dragMove: (finger, at, e) => this.touchDragMove(finger, at, e),
        dragEnd: (finger, at, e) => this.touchDragEnd(finger, at, e),
        dragCancel: (finger, gesture) => this.cancelTouchDrag(finger, gesture),
        tap: (_finger, at, e, begin) => this.touchTap(at, e, begin),
        gestureFor: (a, b, pa, pb) => this.gestureFor(a, b, pa, pb),
        gestureStart: (el, points, e, pages) => this.gestureStart(el, points, e, pages),
        gestureMove: (points, _e, pages) => this.gestureMove(points, pages),
        gestureEnd: () => this.endGesture(),
      },
      // Where the page scrolls, the browser pans it from a touch the
      // surface leaves alone.
      this.host.pageScrolls ? (e) => this.engages(e) : undefined,
    );
    // The frame's own focus gives no keyboard: an element in it that takes
    // focus does (`onFocusIn`), or the program (SPEC §10.1).
    win.addEventListener("focus", () => {
      if (!this.programFocus && !this.auxPress && !this.keyboard) this.settle();
    });
    win.addEventListener("blur", () => {
      // A prefix ends with the keyboard (SPEC §10.5).
      this.prefix = false;
      this.commit();
      if (this.keyboard) {
        this.keyboard = false;
        this.told = null;
        this.emit("blur", "");
      }
    });
  }

  /**
   * Nothing in a surface scrolls, and a wheel over it is the terminal's
   * (SPEC §5.3, §9). Wheel events never leave an iframe, so without this
   * the terminal's scrollback (or, on the alternate screen, the program's
   * wheel input) would stall under the pointer. Ctrl and the wheel stay the
   * browser's: its zoom. Where the page scrolls (the `scroll` option), the
   * wheel is the browser's too: nothing in the frame scrolls, so it scrolls
   * the page, as over the cells; but over an element it would scroll
   * instead, the surface scrolls the page itself.
   */
  private onWheel(e: WheelEvent) {
    this.scrollDestinations.clear();
    this.cutCoasts();
    // A zone of the cells beneath takes a burst it began, and a new one
    // where no element here asks for the wheel (SPEC §9.13), whatever
    // would scroll here.
    const at = this.frame.getBoundingClientRect();
    if (this.host.zoneWheel(e, at.left + e.clientX, at.top + e.clientY, () => !this.detachedState && nearestWith(e.target, "wheel") !== null)) {
      e.preventDefault();
      return;
    }
    if (this.wheelFor(e)) return;
    if (e.ctrlKey) return;
    if (this.axes) {
      this.scrollWheel(e);
      return;
    }
    if (this.host.pageScrolls) {
      if (!this.inScroller(e.target)) return;
      e.preventDefault();
      const px = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : 400;
      this.host.scrollPage(e.deltaX * px, e.deltaY * px);
      return;
    }
    e.preventDefault();
    const r = this.frame.getBoundingClientRect();
    this.host.wheel(e, r.left + e.clientX, r.top + e.clientY);
  }

  /**
   * A wheel over an element with `wheel` in its `data-on` (SPEC §9.9), the
   * nearest from the one under the pointer, is the program's: nothing
   * scrolls, Ctrl and the wheel (a touchpad's pinch) included. A gesture
   * that began over it stays its own, and one that began elsewhere does
   * not become its. Where it has an id, the program hears `wheel` with the
   * pixels it would have scrolled, summed and sent at most once a frame,
   * with the pointer's cell and step, and whether the device scrolls by
   * pixels (`precise`: a touchpad) or by a wheel's notches.
   */
  private wheelFor(e: WheelEvent): boolean {
    if (this.detachedState) return false;
    if (!this.host.wheelTaken(this.name, () => (this.wheelEl = nearestWith(e.target, "wheel")) !== null)) return false;
    e.preventDefault();
    const el = this.wheelEl;
    const moves = parseWheel(el?.getAttribute("data-wheel") ?? null) !== null;
    const id = el?.isConnected ? el.getAttribute("id") : null;
    if (!el || !id) return true;
    const box = e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? el.getBoundingClientRect() : null;
    const ux = box ? box.width : e.deltaMode === WheelEvent.DOM_DELTA_LINE ? this.cellW : 1;
    const uy = box ? box.height : e.deltaMode === WheelEvent.DOM_DELTA_LINE ? this.cellH : 1;
    // A gesture keeps the kind its first event had: a touchpad's fling can
    // end in deltas that look like a wheel's.
    const now = e.timeStamp;
    if (now - this.wheelKind.at > WHEEL_GESTURE_MS || e.ctrlKey !== this.wheelKind.ctrl) this.wheelKind.precise = precise(e);
    this.wheelKind.ctrl = e.ctrlKey;
    this.wheelKind.at = now;
    const kind = this.wheelKind.precise;
    let w = this.wheelIn;
    if (w && (w.el !== el || w.mods !== modsOf(e) || w.precise !== kind)) {
      this.sendWheel();
      w = null;
    }
    if (!w) {
      w = { el, id, dx: 0, dy: 0, mods: modsOf(e), precise: kind, x: 0, y: 0, raf: 0, box: moves && this.feeds() ? this.layoutRect(el) : null, part: null, held: false, less: [0, 0] };
      this.wheelIn = w;
    }
    // What the host pans itself goes `data-pan-gain` times as far, and is
    // reported so (SPEC §9.11).
    const gain = w.box && kind && !e.ctrlKey && this.host.speaks013() ? panGain(el.getAttribute("data-pan-gain")) : 1;
    const [dx, dy] = [e.deltaX * ux * gain, e.deltaY * uy * gain];
    w.dx += dx;
    w.dy += dy;
    if (moves) this.wheelMove(w, e, dx, dy, kind);
    w.x = e.clientX;
    w.y = e.clientY;
    const win = this.frame.contentWindow;
    if (!w.raf && win) w.raf = win.requestAnimationFrame(() => this.sendWheel());
    return true;
  }

  /** `data-wheel="move"` or `"move hold"` (SPEC §9.11): on a paced surface
   * the wheel moves what the host shows, and Ctrl with it scales that about
   * the pointer. */
  private wheelMove(w: NonNullable<Surface["wheelIn"]>, e: WheelEvent, dx: number, dy: number, precise: boolean) {
    if (!w.box) return;
    const rest = this.wheelRest(w);
    // `hold` holds the plain wheel's moves alone: Ctrl's scaling goes round
    // by round, beneath the held moves, as the program scales the element
    // before it moves it by `wheelend`'s translation. Its pivot, and
    // `offset`, is the pointer less the translation held: the point under
    // the pointer, where the program has not moved the element yet.
    const under = rest.hold ? rest.held : null;
    const held = e.ctrlKey && under ? null : rest.held;
    w.held = held !== null;
    const part = (w.part = held ?? w.part ?? this.hold.start(w.el, "wheel", 0, null, under));
    if (!e.ctrlKey) {
      rest.total = [rest.total[0] - dx, rest.total[1] - dy];
      return this.hold.scrolled(part, dx, dy);
    }
    w.less = under ? [rest.total[0], rest.total[1]] : [0, 0];
    const q: [number, number] = [e.clientX - w.box.left - w.less[0], e.clientY - w.box.top - w.less[1]];
    if (precise) rest.pinch = q;
    this.hold.zoomed(part, Math.exp(-dy / (precise ? ZOOM_PRECISE : ZOOM_NOTCH)), q, precise, under);
  }

  /** The wheel's moves of an element since it last rested, its rest put off
   * by this event. A policy that settles a place, or `"move hold"`, holds
   * them as one, as a drag's; otherwise they go round by round. */
  private wheelRest(w: NonNullable<Surface["wheelIn"]>): WheelRest {
    let rest = this.wheelRests.get(w.id);
    if (!rest) {
      const release = parseRelease(w.el.getAttribute("data-release"));
      const places = release !== null && release.kind !== "stay" && release.kind !== "coast";
      const hold = parseWheel(w.el.getAttribute("data-wheel")) === "hold";
      const held = places || hold ? this.hold.start(w.el, "wheel", places && release.kind === "grid" ? release.n : 0) : null;
      rest = { total: [0, 0], pinch: null, held, hold, release: places ? release : null, box: w.box!, timer: 0 };
      this.wheelRests.set(w.id, rest);
    }
    clearTimeout(rest.timer);
    rest.timer = window.setTimeout(() => this.wheelEnd(w.id), WHEEL_REST_MS);
    return rest;
  }

  private wheelEnd(id: string) {
    const rest = this.wheelRests.get(id);
    this.wheelRests.delete(id);
    const el = this.doc.getElementById(id);
    if (!rest || !el) return;
    if (this.wheelIn?.id === id) this.sendWheel();
    const settled = rest.release ? settle(rest.release, rest.total, [0, 0], this.geometry(el, rest.box, rest.release)) : undefined;
    // With nothing held, a part that shows nothing waits for the answer.
    const part = rest.held ?? this.hold.start(el, "wheel");
    let to = settled?.to;
    const snaps = rest.pinch && parseZoom(el.getAttribute("data-zoom"));
    const value = snaps && this.doc.defaultView!.getComputedStyle(el).getPropertyValue(snaps.prop);
    // Under `hold` the program scales to `to` before it moves the element by
    // `translation`: the snap goes beneath what is held.
    const zoomed = !rest.pinch ? null : this.hold.zoom(el, snaps && snaps.snaps.length ? (scale) => {
      const snap = settleZoom(snaps, value!, scale);
      to = snap.to;
      return snap.scale;
    } : null, rest.pinch, rest.hold ? rest.held : null);
    const translation = rest.total.map((n) => float(Math.round(n * 1000) / 1000));
    const held = [part, ...(zoomed ? [zoomed] : [])];
    const marks = held.map((p) => this.hold.markEnd(p));
    this.emit("wheelend", id, { translation, to }, (count) => marks.forEach((mark) => mark(count)));
    this.hold.release(part, settled);
    if (zoomed) this.hold.release(zoomed);
    this.hold.rested(el);
  }

  private dropWheelRests() {
    for (const rest of this.wheelRests.values()) clearTimeout(rest.timer);
    this.wheelRests.clear();
  }

  private sendWheel() {
    const w = this.wheelIn;
    if (!w) return;
    this.wheelIn = null;
    if (w.raf) this.frame.contentWindow?.cancelAnimationFrame(w.raf);
    if (!w.dx && !w.dy) return w.part && !w.held ? this.hold.drop(w.part) : undefined;
    const [c, r] = this.cellAt(w.x, w.y);
    const at: Record<string, number> = { c, r };
    const s = stepsOf(w.el);
    if (s && w.el.isConnected) {
      const box = w.el.getBoundingClientRect();
      if (s.x) at.x = stepAt(w.x - box.left, box.width, s.x);
      if (s.y) at.y = stepAt(w.y - box.top, box.height, s.y);
    }
    this.via = "mouse";
    const offset = w.box ? this.unscaled(w.el, [w.x - w.box.left - w.less[0], w.y - w.box.top - w.less[1]]).map((n) => float(Math.round(n * 100) / 100)) : undefined;
    this.emit("wheel", w.id, { dx: float(Math.round(w.dx * 100) / 100), dy: float(Math.round(w.dy * 100) / 100), ...at, mods: w.mods, precise: w.precise, offset }, w.part && !w.held ? this.hold.markEnd(w.part) : undefined);
  }

  /** Whether a wheel or a touch at target would scroll an element of the
   * document, overflowing with `overflow: auto` or `scroll`: the browser
   * gives the gesture to it before the page, and nothing in a surface
   * scrolls (SPEC §5.3), so the gesture would go nowhere. */
  private inScroller(target: EventTarget | null): boolean {
    for (let n = targetElement(target); n; n = n.parentElement) {
      const s = n.ownerDocument.defaultView!.getComputedStyle(n);
      const y = /auto|scroll/.test(s.overflowY) && n.scrollHeight > n.clientHeight;
      const x = /auto|scroll/.test(s.overflowX) && n.scrollWidth > n.clientWidth;
      if (x || y) return true;
    }
    return false;
  }

  /**
   * A wheel over a document that scrolls (SPEC §5.3). A gesture's first
   * wheel decides where all of it goes, as a browser latches scrolling to
   * what it began on: while an element under the pointer can still move
   * that way, the browser scrolls it; where none can, the gesture goes on
   * to the terminal, as over the cells beneath (§9), unless
   * `overscroll-behavior` stops it. A gesture the document took goes no
   * further when it reaches the end there, as in a browser. Where the page
   * scrolls (the `scroll` option), the page is the terminal, and the
   * browser chains to it from the document natively. A wheel the browser
   * does not let the page cancel is the browser's already.
   */
  private scrollWheel(e: WheelEvent) {
    if (this.host.pageScrolls || !e.cancelable) return;
    const [axis, d] = mainAxis(e.deltaX, e.deltaY);
    const protectEdge = this.protectScrollAxis(axis);
    const target = e.target && isElement(e.target) ? e.target : null;
    const route = this.host.wheelGesture(this.name, axis, () => {
      const to = this.scroller(target, axis, d);
      this.wheelBoxes[axis] = typeof to === "string" ? undefined : to;
      return to === "terminal" && protectEdge ? "doc" : typeof to === "string" ? to : "doc";
    });
    const box = this.wheelBoxes[axis];
    const scroll = (to: Element) => {
      const px = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? (axis === "y" ? to.clientHeight : to.clientWidth) : 1;
      to.scrollBy(e.deltaX * px, e.deltaY * px);
    };
    if (route === "doc" && box && this.canMove(box, axis, d)) {
      if (this.wheelsRoot(box, axis)) return;
      e.preventDefault();
      scroll(box);
      return;
    }
    e.preventDefault();
    if (protectEdge && (route === "terminal" || route === "doc")) {
      const to = this.scroller(target, axis, d);
      if (typeof to !== "string") scroll(to);
      return;
    }
    if (route !== "terminal") return;
    const r = this.frame.getBoundingClientRect();
    this.host.wheel(e, r.left + e.clientX, r.top + e.clientY);
  }

  /** Whether the browser scrolls `box` by the wheel: WebKit scrolls no
   * frame whose root stops overscroll. */
  private wheelsRoot(box: Element, axis: Axis): boolean {
    if (box !== this.doc.documentElement || !this.frame.sandbox.contains("allow-scripts")) return true;
    const s = this.frame.contentWindow!.getComputedStyle(box);
    return (axis === "y" ? s.overscrollBehaviorY : s.overscrollBehaviorX) === "auto";
  }

  private panTouch(dx: number, dy: number, x: number, y: number) {
    const [axis, delta] = mainAxis(dx, dy);
    const protect = this.protectScrollAxis(axis);
    const route = this.touchRoutes[axis] ??= this.touchRoute(axis, delta, protect);
    if (route === "stop") return;
    if (route === "chain" || (route === "terminal" && protect)) {
      this.scrollTouch(dx, dy, x, y);
    } else if (typeof route !== "string") {
      route.scrollBy({ left: dx, top: dy, behavior: "instant" });
    } else if (this.host.pageScrolls) {
      this.host.scrollPage(dx, dy);
    } else {
      this.host.wheel(new WheelEvent("wheel", { deltaX: dx, deltaY: dy }), x, y);
    }
  }

  private touchRoute(axis: Axis, delta: number, protect: boolean): TouchRoute {
    const to = this.scroller(this.touchTarget, axis, delta);
    if (to === "terminal" && protect) return "chain";
    if (typeof to === "string") return to;
    return !this.host.pageScrolls && !this.canMove(to, axis, delta, Math.abs(delta)) ? "chain" : to;
  }

  private scrollTouch(dx: number, dy: number, x: number, y: number) {
    const [axis, delta] = mainAxis(dx, dy);
    const pos = axis === "y" ? "scrollTop" : "scrollLeft";
    let left = delta;
    while (Math.abs(left) > 0.5) {
      const box = this.scroller(this.touchTarget, axis, left);
      if (box === "stop") return;
      if (box === "terminal") {
        if (!this.protectScrollAxis(axis)) {
          const fraction = left / delta;
          this.host.wheel(new WheelEvent("wheel", { deltaX: dx * fraction, deltaY: dy * fraction }), x, y);
        }
        return;
      }
      const before = box[pos];
      const step = Math.sign(left) * Math.min(Math.abs(left), this.scrollRoom(box, axis, left, before));
      const fraction = step / delta;
      box.scrollBy({ left: dx * fraction, top: dy * fraction, behavior: "instant" });
      const moved = box[pos] - before;
      // Chain only the part beyond this box's edge. Snapping inside the
      // box is not an edge, even if it consumes less than we asked for.
      if (Math.abs(moved - step) > 0.5 || Math.abs(step) <= 0.5) return;
      left -= step;
    }
  }

  private protectScrollAxis(axis: Axis): boolean {
    return !!(this.axes & (axis === "y" ? 1 : 2)) && this.host.stopEdgeScroll();
  }

  /** Whether a box that scrolls can still move along `axis`, `d`'s way. */
  private canMove(el: Element, axis: Axis, d: number, distance = 0.5): boolean {
    if (!d || !(this.axes & (axis === "y" ? 1 : 2))) return false;
    const dest = this.scrollDestinations.get(el);
    const at = axis === "y" ? dest?.top ?? el.scrollTop : dest?.left ?? el.scrollLeft;
    return this.scrollRoom(el, axis, d, at) > distance;
  }

  private scrollRoom(el: Element, axis: Axis, d: number, at: number): number {
    const span = axis === "y" ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
    // Across a right-to-left box, scrollLeft runs from -span to 0.
    const rtl = axis === "x" && this.frame.contentWindow!.getComputedStyle(el).direction === "rtl";
    const [min, max] = rtl ? [-span, 0] : [0, span];
    return Math.max(0, d > 0 ? max - at : at - min);
  }

  /**
   * What a scroll along `axis`, `d`'s way, from `from` (an element, or the
   * root for none) moves in a document that scrolls (SPEC §5.3): the
   * innermost box, from `from` outward, that the user scrolls along it
   * (`overflow` `auto` or `scroll`; the root's, unless `hidden` or `clip`),
   * that overflows there, and that can still move that way. At a box that
   * cannot, the scroll stops if its `overscroll-behavior` is `contain` or
   * `none`, and goes on outward otherwise. Past the root, and along an axis
   * the document did not ask for, it is the terminal's.
   */
  private scroller(from: Element | null, axis: Axis, d: number): Element | "terminal" | "stop" {
    if (!d || !(this.axes & (axis === "y" ? 1 : 2))) return "terminal";
    const win = this.frame.contentWindow!;
    const root = this.doc.documentElement;
    const body = this.doc.body;
    const rootStyle = win.getComputedStyle(root);
    // The viewport takes the root's overflow, or the body's where the root's
    // is visible both ways; the body then scrolls nothing itself.
    const fromBody = rootStyle.overflowX === "visible" && rootStyle.overflowY === "visible";
    const prop = axis === "y" ? "overflowY" : "overflowX";
    for (let el: Element | null = from ?? root; el; el = el.parentElement) {
      if (el === body && fromBody) continue;
      const s = el === root ? rootStyle : win.getComputedStyle(el);
      const scrolls = el === root ? !/hidden|clip/.test((fromBody ? win.getComputedStyle(body) : s)[prop]) : /auto|scroll/.test(s[prop]);
      const span = axis === "y" ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
      if (!scrolls || span < 1) continue;
      if (this.canMove(el, axis, d)) return el;
      const stops = axis === "y" ? s.overscrollBehaviorY : s.overscrollBehaviorX;
      if (stops === "contain" || stops === "none") return "stop";
    }
    return "terminal";
  }

  /** Whatever the browser scrolled along an axis the document did not ask
   * for (a focused element into view, say) goes back to zero. A text
   * field's own text follows its caret (SPEC §5.3). */
  private onScroll(e: Event) {
    if (this.axes === 3) return;
    const t = e.target;
    const el = t === this.doc ? this.doc.scrollingElement : t && isElement(t) ? t : null;
    if (!el || (t !== this.doc && (el.localName === "input" || el.localName === "textarea"))) return;
    const x = !(this.axes & 2) && el.scrollLeft !== 0;
    const y = !(this.axes & 1) && el.scrollTop !== 0;
    if (x || y) el.scrollTo(x ? 0 : el.scrollLeft, y ? 0 : el.scrollTop);
  }


  /** An event for the program (SPEC §9); a detached surface sends none (§5.5). */
  private emit(kind: string, target: string, detail?: Body, mark?: (count: number) => void, follows?: boolean) {
    if (this.detachedState || this.gone) return;
    if (this.via && POINTER_KINDS.has(kind)) detail = { ...detail, pointer: this.via };
    this.host.event(this.name, kind, target, detail, mark, follows);
  }

  private linkIn(e: Event): Element | null {
    for (const n of e.composedPath()) {
      if (isElement(n) && n.localName === "a" && n.hasAttribute("href")) return n;
    }
    return null;
  }

  /** A link's `url` (SPEC §9): its href resolved against the document's
   * base, or "" under hotty.invalid or when it is no URL. */
  private urlOf(link: Element): string {
    const href = this.resolver.get(link, "href") ?? "";
    let url = "";
    try {
      url = new URL(href, this.base).href;
    } catch {
      /* not a URL */
    }
    return url.startsWith(NO_BASE) ? "" : url;
  }

  /** The link's box in the page (the iframe may be offset for a window). */
  private pageBox(el: Element): DOMRect {
    const f = this.frame.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return new DOMRect(f.left + r.left, f.top + r.top, r.width, r.height);
  }

  /** A hyperlink (SPEC §9): a link with target="_blank" and a `url`. One
   * without a url is the program's, as any other link. */
  private isHyperlink(link: Element): boolean {
    return (link.localName === "a" || link.localName === "area") && link.hasAttribute("href") &&
      link.getAttribute("target") === "_blank" && this.urlOf(link) !== "";
  }

  private readonly hyper = (link: Element) => this.isHyperlink(link);

  /** A link's click (SPEC §9). A hyperlink is the terminal's, as an OSC 8
   * one is, and not reported; any other link is the program's: an event,
   * with or without an id. The host opens nothing itself. */
  private onLink(link: Element, e: MouseEvent) {
    e.preventDefault();
    const url = this.urlOf(link);
    if (this.isHyperlink(link)) {
      if (e.button === 0) this.host.hyperlink("activate", e, url, this.pageBox(link));
      return;
    }
    const detail: Record<string, Value | undefined> = { href: this.resolver.get(link, "href") ?? "" };
    if (url) detail.url = url;
    detail.area = this.areaOf(link);
    detail.mods = modsOf(e);
    const n = this.host.clickCount(this.name, link, e.detail);
    if (n > 1) detail.count = n;
    Object.assign(detail, this.clickStep(link, e.detail > 0 ? [e.clientX, e.clientY] : undefined));
    this.emit("click", link.getAttribute("id") ?? "", detail);
  }

  /** Other buttons on a link do nothing: no navigation, no new tab. */
  private onAuxClick(e: MouseEvent) {
    if (this.suppressMouse || this.linkIn(e)) e.preventDefault();
  }

  private hovered: { link: Element; url: string } | null = null;

  /** The pointer onto a hyperlink: the terminal hears it, as it does over
   * an OSC 8 one. */
  private onOver(e: MouseEvent) {
    if (this.altPointer !== null || this.buttonHold && !this.buttonHold.released && this.buttonHold.route !== "primary") return; // the program's gesture (SPEC §9.2)
    const link = this.linkIn(e);
    const hyper = link && this.isHyperlink(link) ? link : null;
    if (hyper === this.hovered?.link) return;
    this.onLeave(e);
    const url = hyper ? this.urlOf(hyper) : "";
    if (hyper) {
      this.hovered = { link: hyper, url };
      this.host.hyperlink("hover", e, url, this.pageBox(hyper));
    }
  }

  private onOut(e: MouseEvent) {
    if (this.altPointer !== null || this.buttonHold && !this.buttonHold.released && this.buttonHold.route !== "primary") return;
    const to = e.relatedTarget as Node | null;
    if (this.hovered && to && this.hovered.link.contains(to)) return;
    this.onLeave(e);
  }

  private onLeave(e: MouseEvent) {
    const h = this.hovered;
    if (!h) return;
    this.hovered = null;
    this.host.hyperlink("leave", e, h.url, this.pageBox(h.link));
  }

  private onClick(e: MouseEvent) {
    if (this.mismatchedButton && e.detail !== 0) {
      e.preventDefault();
      return;
    }
    const link = this.linkIn(e);
    if (this.primaryClickEmitted && e.detail > 0) {
      if (link) e.preventDefault();
      return;
    }
    if ((this.suppressMouse && e.detail !== 0) || this.altReleased) {
      // The release of a press with Alt held: the program's (SPEC §9.2).
      this.altReleased = false;
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (this.dragReleased) {
      // A drag's release: it reported its click itself (onDragUp).
      this.dragReleased = false;
      if (link) e.preventDefault();
      return;
    }
    if (link) {
      this.onLink(link, e);
      return;
    }
    // From the keyboard, no pointer; else the click's own kind, where the
    // browser gives it one. WebKit/Safari reports `pointerType: "mouse"` on a
    // touch or pen tap's `click`, so keep `pointerdown`'s kind when `click`
    // only claims `"mouse"`.
    const pt = (e as PointerEvent).pointerType;
    if (e.detail === 0) this.via = "";
    else if (pt && !(pt === "mouse" && this.lastDown?.type && this.lastDown.type !== "mouse")) this.via = pt;
    this.reportClick(e.composedPath(), e.detail, modsOf(e), e.detail > 0 ? [e.clientX, e.clientY] : undefined);
  }

  /** The click of the nearest element on `path` that reports one (SPEC §9),
   * the `count`th of its run as the platform counts clicks (`detail`; a
   * drag's release is the first), with the modifier keys held at its
   * release, and its step where a pointer released it at (x, y) of the
   * document. */
  private reportClick(path: EventTarget[], count = 1, mods?: number, at?: [number, number]) {
    if (this.caught) return;
    for (const n of path) {
      if (!isElement(n)) continue;
      if (n.localName === "a" && n.hasAttribute("href")) {
        // A link's own click (a drag's release on one): the program's, unless
        // it is a hyperlink, which is the terminal's.
        if (this.isHyperlink(n)) return;
        const url = this.urlOf(n);
        const detail: Record<string, Value | undefined> = { href: this.resolver.get(n, "href") ?? "" };
        if (url) detail.url = url;
        detail.area = this.areaOf(n);
        detail.mods = mods;
        const c = this.host.clickCount(this.name, n, count);
        if (c > 1) detail.count = c;
        Object.assign(detail, this.clickStep(n, at));
        this.emit("click", n.getAttribute("id") ?? "", detail);
        return;
      }
      const el = n;
      const tag = el.localName;
      const type = (el.getAttribute("type") ?? "").toLowerCase();
      const wants = (el.getAttribute("data-on") ?? "").split(/\s+/).includes("click");
      const reportable = tag === "button" || tag === "a" || tag === "summary" || (tag === "input" && ["button", "submit", "reset"].includes(type)) || wants;
      if (!reportable) continue;
      const id = el.getAttribute("id");
      if (id) {
        const detail: Record<string, Value | undefined> = {};
        const href = this.resolver.get(el, "href");
        if (href !== null) detail.href = href;
        const value = this.resolver.get(el, "value");
        if (value !== null) detail.value = value;
        detail.area = this.areaOf(el);
        detail.mods = mods;
        const c = this.host.clickCount(this.name, el, count);
        if (c > 1) detail.count = c;
        Object.assign(detail, this.clickStep(el, at));
        this.emit("click", id, detail);
      }
      break;
    }
  }

  private onSubmit(e: SubmitEvent) {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const id = form.getAttribute("id");
    if (!id) return;
    // Each field is a name and a value, in tree order, two of one name as
    // two; a form with none sends `[]` (SPEC §9).
    const fields: [string, string][] = [];
    const data = new (this.frame.contentWindow as unknown as typeof globalThis).FormData(form, e.submitter ?? undefined);
    for (const [k, v] of data) if (typeof v === "string") fields.push([k, v]);
    this.emit("submit", id, { fields });
  }

  /** A control's value committed (SPEC §9): a toggle, a check or a pick at
   * once, a text field's edits on Enter or as focus leaves it
   * (`commitField`). Each toggle and check is one more `rev`, and so is a
   * pick that no `input` counted (§6.4). */
  private onChange(e: Event) {
    if (this.applying) return;
    const el = e.target as HTMLInputElement;
    if (!isElement(el) || !isControl(el)) return;
    const check = el.localName === "input" && (el.type === "checkbox" || el.type === "radio");
    if (check) this.bump(el);
    else if (this.isTextField(el)) return this.commitField(el);
    else if (!this.picked.delete(el)) this.bump(el);
    this.flushCaret(el);
    const id = el.getAttribute("id");
    if (!id) return;
    const rev = this.revOf(el);
    this.emit("change", id, check ? { checked: el.checked, value: el.value, rev } : { value: el.value, rev });
  }

  /** A text field's edits committed (SPEC §9 `change`): by Enter in an
   * `input`, whose `change` the browser fires, by the `submit` action
   * (§10.2), or by focus leaving it. Only the user's edits, and only a
   * value changed since the field last committed: a field that only
   * a=field changed sends none (§6.4), one committed already none again
   * when the browser's own `change` follows, and one edited back to what
   * it was none at all. */
  private commitField(el: Element) {
    if (this.documentCommits) {
      this.documentCommits.add(el);
      return;
    }
    if (!this.dirty.delete(el) || !el.isConnected) return;
    const value = (el as HTMLInputElement | HTMLTextAreaElement).value;
    if (this.committed.get(el) === value) return;
    this.committed.set(el, value);
    this.flushCaret(el);
    const id = el.getAttribute("id");
    if (id) this.emit("change", id, { value, rev: this.revOf(el) });
  }

  /** An edit the browser makes (typing, a paste): what the field was, for
   *  its history (SPEC §10.2, undo). A move of the caret before it is
   *  heard before it (`caret`). */
  private onBeforeInput(e: InputEvent) {
    const el = e.target as HTMLInputElement;
    if (this.applying || this.editing) return;
    if (isElement(el)) this.flushCaret(el);
    if (!isValueField(el) || e.inputType.startsWith("history")) return;
    this.pending = { el, before: stateOf(el), run: runOf(e.inputType) };
  }

  /** Puts an edit in its field's history: the one pending, else one from
   *  where the field last was. Undo's and redo's own are not edits. */
  private record(e: Event) {
    const el = e.target as HTMLInputElement;
    const p = this.pending;
    this.pending = null;
    if (!isValueField(el) || (e as InputEvent).inputType?.startsWith("history")) return;
    let h = this.histories.get(el);
    if (!h) this.histories.set(el, (h = new History()));
    const before = p?.el === el ? p.before : h.after;
    if (before) edited(h, before, stateOf(el), p?.el === el ? p.run : null);
  }

  /** Undoes a field's last edit, or with `redo` redoes the one last undone
   *  (SPEC §10.2), sending `input` as for an edit. An editing host has the
   *  browser's own history. */
  private undo(el: HTMLElement, redo: boolean) {
    this.goal = null;
    if (!isValueField(el)) {
      this.doc.execCommand(redo ? "redo" : "undo", false);
      return;
    }
    const h = this.histories.get(el);
    const s = h ? step(h, stateOf(el), redo) : null;
    if (!s) return;
    this.flushCaret(el);
    el.value = s.value;
    el.setSelectionRange(s.start, s.end, s.backward ? "backward" : "forward");
    const win = this.frame.contentWindow as unknown as typeof globalThis;
    el.dispatchEvent(new win.InputEvent("input", { bubbles: true, inputType: redo ? "historyRedo" : "historyUndo" }));
  }

  /** Cuts a field's selection to the clipboard (SPEC §10.2). */
  private cut(el: HTMLElement) {
    this.goal = null;
    if (!isValueField(el)) {
      const sel = this.doc.getSelection();
      if (!sel || sel.isCollapsed) return;
      this.host.writeClipboard(sel.toString());
      this.doc.execCommand("delete", false);
      return;
    }
    const [from, to] = [el.selectionStart ?? 0, el.selectionEnd ?? 0];
    this.host.writeClipboard(el.value.slice(from, to));
    this.replace(el, from, to, "", null);
  }

  /** Types the clipboard's text in place of a field's selection, as
   *  `paste` does where the browser does not (SPEC §10.2): an `input`
   *  drops line breaks. */
  private pasteFrom(el: HTMLElement, multiline: boolean) {
    void this.host.readClipboard().then((t) => {
      if (t === null || t === "" || this.doc.activeElement !== el) return;
      const text = multiline ? t.replace(/\r\n?/g, "\n") : t.replace(/[\r\n]/g, "");
      if (!isValueField(el)) {
        this.doc.execCommand("insertText", false, text);
        return;
      }
      this.replace(el, el.selectionStart ?? 0, el.selectionEnd ?? 0, text, null);
    });
  }

  /** An edit of a control's value, or a pick (SPEC §9): one more `rev`
   * (§6.4), and `input` with `data-on~=input`, its selection with it in a
   * text field with `data-on~=caret`; without `input`, that field's
   * `caret` says the edit. A toggle and a check count at their `change`;
   * a change of a=field's is none of these. */
  private onInput(e: Event) {
    if (this.applying) return;
    this.record(e);
    const el = e.target as HTMLInputElement;
    if (!isElement(el) || !isControl(el)) return;
    if (el.localName === "input" && (el.type === "checkbox" || el.type === "radio")) return; // reported as `change`
    this.bump(el);
    const text = this.isTextField(el);
    if (text) this.dirty.add(el);
    else this.picked.add(el);
    const id = el.getAttribute("id");
    if (!id || !listens(el, "input")) {
      this.noteCaret(el);
      return;
    }
    const rev = this.revOf(el);
    if (text && listens(el, "caret")) {
      const sel = wireSel(el.value, this.selectionOf(el));
      this.heard.set(el, { sel, rev });
      this.emit("input", id, { value: el.value, rev, sel });
    } else this.emit("input", id, { value: el.value, rev });
  }

  // --- Fields (SPEC §6.4) ---------------------------------------------------

  /**
   * `a=field`: changes a control as the program says, focused or not, if
   * the user has not changed it since `rev`, and sends nothing back. It is
   * checked whole before anything changes: the error is the first of
   * `EDETACHED`, `ENOTARGET` (no element `target`), `EINVAL` and `ESTALE`
   * (the user changed it since, or an input method composes in it) that
   * holds, as a `FieldError`. Positions come last, `EINVAL` past the end
   * or inside a code point only when the command is not stale: they count
   * bytes of the value the program heard.
   */
  field(target: string | undefined, body: Uint8Array) {
    if (this.detachedState) throw new FieldError("EDETACHED", `surface ${this.name} is detached`);
    if (!target) throw new FieldError("EINVAL", "a=field needs t");
    const el = this.doc.getElementById(target);
    if (!el) throw new FieldError("ENOTARGET", target);
    const change = readField(body);
    const invalid = (why: string) => new FieldError("EINVAL", why);
    const kind = this.fieldKind(el);
    if (kind === null) throw invalid(`${target} is not a control`);
    if (kind !== "text" && (change.text !== undefined || change.sel !== undefined)) throw invalid("text, from, to and sel are for text fields");
    if (kind === "check" && change.value !== undefined) throw invalid("value is not for checkboxes and radio buttons");
    if (kind !== "check" && change.checked !== undefined) throw invalid("checked is for checkboxes and radio buttons");
    const stale = () => {
      const rev = this.revOf(el);
      if (change.rev !== rev || this.composing === el) throw new FieldError("ESTALE", String(rev));
    };
    if (kind === "text") {
      this.fieldText(el as HTMLInputElement | HTMLTextAreaElement, change, stale);
      return;
    }
    if (kind === "select") {
      const s = el as HTMLSelectElement;
      const i = Array.from(s.options).findIndex((o) => o.value === change.value);
      if (i < 0) throw invalid(`${target} has no option ${JSON.stringify(change.value)}`);
      stale();
      s.selectedIndex = i; // disabled or not
      return;
    }
    stale();
    const c = el as HTMLInputElement;
    if (kind === "check") c.checked = change.checked!; // unchecks the rest of a radio group
    else c.value = change.value!; // sanitized as its type says
  }

  /** `a=field` in a text field (SPEC §6.4): if it is not stale, positions
   * checked against its value, `sel` against the new one, then the edit
   * made as one of its history, and the selection set, or kept while it is
   * not focused. */
  private fieldText(f: HTMLInputElement | HTMLTextAreaElement, change: FieldChange, stale: () => void) {
    const invalid = (why: string) => new FieldError("EINVAL", why);
    // Positions come last (§6.4): a stale command is ESTALE whatever they are.
    stale();
    const now = f.value;
    const sel = this.selectionOf(f);
    let value = now;
    let edit: { from: number; to: number; text: string } | null = null;
    let after: Sel = sel;
    if (change.value !== undefined) {
      value = this.sanitized(f, change.value);
      edit = { from: 0, to: now.length, text: value };
      after = { start: value.length, end: value.length, backward: false };
    } else if (change.text !== undefined) {
      let [from, to] = [sel.start, sel.end];
      if (change.from !== undefined) {
        const a = unitAt(now, change.from);
        const b = unitAt(now, change.to!);
        if (a === null || b === null) throw invalid("from or to is negative, past the end of the value, or inside a code point");
        [from, to] = [a, b];
      }
      // As a paste (§10.2): an input drops its line breaks.
      const text = f.localName === "textarea" ? change.text.replace(/\r\n?/g, "\n") : change.text.replace(/[\r\n]/g, "");
      value = now.slice(0, from) + text + now.slice(to);
      edit = { from, to, text };
      after = { start: from + text.length, end: from + text.length, backward: false };
    }
    if (change.sel !== undefined) {
      const [a, c] = change.sel.map((b) => unitAt(value, b));
      if (a == null || c == null) throw invalid("sel is negative, past the end of the value, or inside a code point");
      // An end inside a character moves to its start.
      const [anchor, caret] = [clusterStart(value, a), clusterStart(value, c)];
      after = { start: Math.min(anchor, caret), end: Math.max(anchor, caret), backward: anchor > caret };
    }
    const focused = this.doc.activeElement === f;
    this.applying = true;
    try {
      if (edit && focused) this.insert(f, edit.from, edit.to, edit.text, value);
      else if (edit) f.value = value;
      if (focused) f.setSelectionRange(after.start, after.end, after.backward ? "backward" : "forward");
      else this.kept.set(f, after);
    } finally {
      this.applying = false;
    }
    // One edit of the field's history, which ends a run of typing; `sel`
    // alone edits nothing, and ends it too (§10.2).
    let h = this.histories.get(f);
    if (!h) this.histories.set(f, (h = new History()));
    edited(h, { value: now, ...sel }, { value, ...after }, null);
    if (this.pending?.el === f) this.pending = null;
    if (this.goal?.el === f) this.goal = null;
    // The program knows where it put the selection.
    if (this.caretField === f) this.caretField = null;
    if (listens(f, "caret")) this.heard.set(f, { sel: wireSel(value, after), rev: this.revOf(f) });
  }

  /** Puts `text` in place of code units `from` to `to` of a focused field
   * as a paste does, the editing command's events the field's own
   * (`applying`): the browser commits it with the user's edits as focus
   * leaves. Its value is then `value`, as the command left it or as set
   * where the command does not (a `maxlength`, a read-only field). */
  private insert(f: HTMLInputElement | HTMLTextAreaElement, from: number, to: number, text: string, value: string) {
    f.setSelectionRange(from, to);
    if (text) this.doc.execCommand("insertText", false, text);
    else if (from !== to) this.doc.execCommand("delete", false);
    if (f.value !== value) f.setRangeText(value, 0, f.value.length, "end");
  }

  /** `value` as `f` takes it from a script (SPEC §6.4): sanitized as its
   * type says, the program's for a field shown as `text` (`NO_CARET`). */
  private sanitized(f: HTMLInputElement | HTMLTextAreaElement, value: string): string {
    if (f.localName === "textarea") return value.replace(/\r\n?/g, "\n");
    const probe = f.cloneNode(false) as HTMLInputElement;
    if (f === this.masked) probe.setAttribute("type", this.resolver.get(f, "type") ?? "text");
    probe.value = value;
    return probe.value;
  }

  /** What `a=field` takes `el` for (SPEC §6.4): a text field, a checkbox
   * or a radio button, a select, another control; null for what is none. */
  private fieldKind(el: Element): "text" | "check" | "select" | "other" | null {
    if (el.localName === "textarea") return "text";
    if (el.localName === "select") return "select";
    if (el.localName !== "input") return null;
    const type = this.inputType(el as HTMLInputElement);
    if (FIELD_TYPES.has(type)) return "text";
    if (type === "checkbox" || type === "radio") return "check";
    return NOT_CONTROLS.has(type) ? null : "other";
  }

  /** A text field of §10.2: an input of a text type, or a textarea. */
  private isTextField(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
    return this.fieldKind(el) === "text";
  }

  /** A control's `rev` (SPEC §6.4); a radio button's is its group's. */
  private revOf(el: Element): number {
    const group = radioGroup(el);
    return group ? Math.max(0, ...group.map((b) => this.revs.get(b) ?? 0)) : (this.revs.get(el) ?? 0);
  }

  /** One more change of the user's to `el`: to its whole group, for a
   * radio button. */
  private bump(el: Element) {
    const rev = this.revOf(el) + 1;
    for (const b of radioGroup(el) ?? [el]) this.revs.set(b, rev);
  }

  /** A text field's selection: its own while focused, the one it keeps
   * otherwise (SPEC §10.2), the caret at the end of the value if none. A
   * field the focus is leaving keeps its own from here on, as its
   * `focusout` will find it: what it kept until now is from before it had
   * the focus, and a `caret` checked before its `change` would say that. */
  private selectionOf(f: HTMLInputElement | HTMLTextAreaElement): Sel {
    if (this.doc.activeElement === f) return fieldSel(f);
    if (this.entered === f) {
      this.entered = null;
      this.kept.set(f, fieldSel(f));
    }
    return this.keptSel(f);
  }

  /** The selection a field keeps while it is not focused. */
  private keptSel(f: HTMLInputElement | HTMLTextAreaElement): Sel {
    const n = f.value.length;
    const k = this.kept.get(f);
    return k ? { start: Math.min(k.start, n), end: Math.min(k.end, n), backward: k.backward } : { start: n, end: n, backward: false };
  }

  /** `a=focus` gives a field its selection back as it was (SPEC §10.1). */
  private restoreSelection(f: HTMLInputElement | HTMLTextAreaElement) {
    const s = this.keptSel(f);
    f.setSelectionRange(s.start, s.end, s.backward ? "backward" : "forward");
    if (this.caretField === f) this.caretField = null;
    if (listens(f, "caret")) this.heard.set(f, { sel: wireSel(f.value, s), rev: this.revOf(f) });
  }

  /** A delta set a field's value (SPEC §6.2): its caret goes to the end,
   * where the program knows it is. */
  private valueSet(el: Element) {
    if (!this.isTextField(el)) return;
    this.kept.delete(el);
    if (this.doc.activeElement === el) el.setSelectionRange(el.value.length, el.value.length);
    if (this.caretField === el) this.caretField = null;
    const end = byteAt(el.value, el.value.length);
    if (listens(el, "caret")) this.heard.set(el, { sel: [end, end], rev: this.revOf(el) });
  }

  /** The user may have moved the selection of the focused field, or `el`
   * (SPEC §9, `caret`): the next frame checks it, once however often it
   * moved meanwhile. Another field's check, waiting, is made first. */
  private noteCaret(el: Element | null = this.focusedControl()) {
    if (!el || this.detachedState || !this.isTextField(el) || !listens(el, "caret")) return;
    if (this.caretField && this.caretField !== el) this.flushCaret(this.caretField);
    this.caretField = el;
    if (this.caretFrame) return;
    this.caretFrame = this.frame.ownerDocument.defaultView!.requestAnimationFrame(() => {
      this.caretFrame = 0;
      const f = this.caretField;
      this.caretField = null;
      if (f) this.checkCaret(f);
    });
  }

  /** Makes `el`'s check now, if one waits: before another event of the
   * field (SPEC §9). */
  private flushCaret(el: Element) {
    if (this.caretField !== el) return;
    this.caretField = null;
    this.checkCaret(el);
  }

  /** `caret`, if the field's selection or its `rev` is not what the program
   * last heard: the user moved it, or edited a field that sends no
   * `input`. */
  private checkCaret(el: Element) {
    if (!el.isConnected || this.detachedState || !this.isTextField(el) || !listens(el, "caret")) return;
    const sel = wireSel(el.value, this.selectionOf(el));
    const rev = this.revOf(el);
    const end = byteAt(el.value, el.value.length);
    const h = this.heard.get(el) ?? { sel: [end, end], rev: 0 };
    if (h.sel[0] === sel[0] && h.sel[1] === sel[1] && h.rev === rev) return;
    this.heard.set(el, { sel, rev });
    const id = el.getAttribute("id");
    if (id) this.emit("caret", id, { sel, rev });
  }
}

/** The input types that are no control (SPEC §6.4). */
const NOT_CONTROLS = new Set(["hidden", "button", "submit", "reset", "image", "file"]);

/** An element whose value the user changes: an `input`, a `textarea`, a
 * `select`. */
function isControl(el: Element): el is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  const n = el.localName;
  return n === "input" || n === "textarea" || n === "select";
}

/** The radio buttons of `el`'s group, `el` among them (HTML's: one name,
 * in one form, in one document); null for any other element, and for a
 * radio button with no name, which is in none. */
function radioGroup(el: Element): HTMLInputElement[] | null {
  const b = el as HTMLInputElement;
  if (b.localName !== "input" || b.type !== "radio") return null;
  const name = b.getAttribute("name");
  if (!name || !b.isConnected) return null;
  return Array.from(b.ownerDocument.querySelectorAll<HTMLInputElement>("input")).filter((r) => r.type === "radio" && r.getAttribute("name") === name && r.form === b.form);
}

/** A focused text field's selection, as the browser has it. */
function fieldSel(f: HTMLInputElement | HTMLTextAreaElement): Sel {
  const n = f.value.length;
  return { start: f.selectionStart ?? n, end: f.selectionEnd ?? n, backward: f.selectionDirection === "backward" };
}

/** An `input` or a `textarea`, whose value a history keeps. */
function isValueField(el: EventTarget | null): el is HTMLInputElement | HTMLTextAreaElement {
  const n = (el as Element | null)?.localName;
  return n === "input" || n === "textarea";
}

/** Elements from the iframe's realm fail `instanceof Element` here. */
function isElement(n: EventTarget): n is Element {
  return (n as Node).nodeType === 1;
}

/** An event target's element: WebKit sets `Touch.target` to a Text node
 * (`nodeType === 3`) when a finger lands on text or an icon glyph. */
function targetElement(n: EventTarget | null): Element | null {
  if (!n) return null;
  if (isElement(n)) return n;
  return (n as Node).nodeType === 3 ? (n as Node).parentElement : null;
}

/** The Pointer Events `buttons` bit for a DOM button number. */
export function buttonMask(button: number): number {
  return button === 1 ? 4 : button === 2 ? 2 : button === 0 ? 1 : 1 << button;
}

/** The events whose detail says the kind of pointer that made them
 * (SPEC §9). */
/** The most one event of a touchpad's pinch moves. */
const PINCH_MAX_PX = 40;

/** The wheel's pixels that scale by e with Ctrl: a touchpad's, a notch's. */
/** A wheel this long past its last event over an element has rested. */
const WHEEL_REST_MS = 150;

interface WheelRest {
  /** The sum of the scrolls shown, as the element moved. */
  total: [number, number];
  /** Where the last precise Ctrl wheel was, in the element's box. */
  pinch: [number, number] | null;
  held: Part | null;
  /** `data-wheel="move hold"`: `held` holds the plain wheel's moves only. */
  hold: boolean;
  release: Release | null;
  box: { left: number; top: number; width: number; height: number };
  timer: number;
}

const ZOOM_PRECISE = 100;
const ZOOM_NOTCH = 500;

const POINTER_KINDS = new Set(["click", "press", "contextmenu", "dragstart", "gesturestart", "wheel"]);

/** Wheel events further apart than this, in milliseconds, are two gestures. */
const WHEEL_GESTURE_MS = 150;

/**
 * Whether a wheel event comes from a device that scrolls by pixels, a
 * touchpad, rather than a wheel's notches. A browser does not say, so this
 * guesses as pages do: lines or pages are a wheel's; a move across, or a
 * legacy `wheelDeltaY` that is no multiple of a notch's 120, a touchpad's;
 * and without `wheelDeltaY` (Firefox in pixels), a delta under a notch's.
 */
export function precise(e: WheelEvent): boolean {
  if (e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return false;
  // A touchpad's pinch comes as Ctrl and small deltas, which Chromium gives
  // a notch's legacy ticks; no notch is as small.
  if (e.ctrlKey && Math.abs(e.deltaY) < PINCH_MAX_PX) return true;
  // A notch with Ctrl in pixels is a round hundred, whose legacy ticks
  // Firefox does not make multiples of 120.
  if (e.ctrlKey && e.deltaY % 100 === 0) return false;
  if (e.deltaX !== 0) return true;
  const legacy = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
  if (typeof legacy === "number" && legacy !== 0) {
    // Chromium divides it by the device pixel ratio.
    const dpr = e.view?.devicePixelRatio || 1;
    return ![legacy, legacy * dpr].some((v) => Math.abs(v / 120 - Math.round(v / 120)) < 0.01);
  }
  return Math.abs(e.deltaY) < 50;
}

/** The nearest element from `target` outward whose `data-on` lists `what`. */
function nearestWith(target: EventTarget | null, what: string): Element | null {
  for (let n = targetElement(target); n; n = n.parentElement) if (listens(n, what)) return n;
  return null;
}

/** Whether `el`'s `data-on` lists `what`. */
function listens(el: Element, what: string): boolean {
  return (el.getAttribute("data-on") ?? "").split(/\s+/).includes(what);
}

/** Whether `el`'s `data-drag` lists `what` (SPEC §9.1). */
function dragsOn(el: Element, what: string): boolean {
  return (el.getAttribute("data-drag") ?? "").split(/\s+/).includes(what);
}

/** The steps of a drag of `el`, from its `data-steps` when the drag starts
 * (SPEC §9.1); null when it has none. */
function stepsOf(el: Element): Steps | null {
  const n = parseSteps(el.getAttribute("data-steps"));
  return n && { el, x: n[0], y: n[1] };
}

/** Where (x, y) of the document is in `t`, a drag's target, in t's steps
 * (SPEC §9.1): `tx` and `ty`, measured against its border box where the user
 * sees it now, by the counts it has now. None when it has no `drop` in its
 * `data-on`, or no steps. */
function stepInTarget(t: Element | null, x: number, y: number): TargetStep {
  const n = t && listens(t, "drop") && parseSteps(t.getAttribute("data-steps"));
  if (!t || !n) return {};
  const box = t.getBoundingClientRect();
  const step: TargetStep = {};
  if (n[0]) step.tx = stepAt(x - box.left, box.width, n[0]);
  if (n[1]) step.ty = stepAt(y - box.top, box.height, n[1]);
  return step;
}

/** The moves the browser coalesced into `e`, or `e` itself. */
function coalesced(e: PointerEvent): PointerEvent[] {
  const all = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
  return all.length ? all : [e];
}

/** A pen's pressure, 0 included; null for a pointer that has none. A mouse
 * reports a constant that means nothing. */
function pressureOf(e: PointerEvent): number | null {
  return e.pointerType === "pen" ? e.pressure : null;
}

/** Now, on the clock of the document's events' `timeStamp`s. */
function performanceNow(doc: Document): number {
  return doc.defaultView!.performance.now();
}

const floats = ([x, y]: [number, number]): Float[] => [float(Math.round(x * 1000) / 1000 + 0), float(Math.round(y * 1000) / 1000 + 0)];

/** `el` and its ancestors, as an event's path would have them. */
function ancestry(el: Element): Element[] {
  const out: Element[] = [];
  for (let n: Element | null = el; n; n = n.parentElement) out.push(n);
  return out;
}

/** The modifier keys held, as bits (SPEC §9): 1 shift, 2 alt, 4 ctrl, 8
 * super. Undefined when none is, since a body leaves the field out. */
function modsOf(e: { shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }): number | undefined {
  const bits = (e.shiftKey ? 1 : 0) | (e.altKey ? 2 : 0) | (e.ctrlKey ? 4 : 0) | (e.metaKey ? 8 : 0);
  return bits || undefined;
}

/**
 * Whether a click focuses `el` (SPEC §10.1), unless it is disabled: `input`,
 * `select`, `textarea` and `button`; a link with an href, except a
 * hyperlink (`hyper`), which is the terminal's whatever its tabindex; the
 * first summary of a details; an editing host; any element with a tabindex
 * of 0 or more.
 */
function takesFocus(el: Element, hyper: (link: Element) => boolean): boolean {
  if (el.matches(":disabled")) return false;
  switch (el.localName) {
    case "button":
    case "select":
    case "textarea":
      return true;
    case "input":
      return (el as HTMLInputElement).type !== "hidden";
    case "a":
    case "area":
      if (el.hasAttribute("href")) return !hyper(el);
      break;
    case "summary": {
      const d = el.parentElement;
      if (d?.localName === "details" && d.querySelector(":scope > summary") === el) return true;
      break;
    }
  }
  // An editing host: the element whose contenteditable makes it one.
  const ce = el.getAttribute("contenteditable");
  if (ce !== null && ce.toLowerCase() !== "false" && (el as HTMLElement).isContentEditable) return true;
  return el.hasAttribute("tabindex") && (el as HTMLElement).tabIndex >= 0;
}

/** Whether a click on `el`, which takes focus, does its work without it
 * where a surface keeps the keyboard (SPEC §10.1, `keep`): a button, a
 * link, a `summary`, a checkbox, a radio button, and an element that takes
 * focus only by its `tabindex`. Any other control takes the focus as ever:
 * a text field, a `select`, a slider, an editing host. */
function actsUnfocused(el: Element): boolean {
  switch (el.localName) {
    case "button":
    case "summary":
    case "a":
    case "area":
      return true;
    case "select":
    case "textarea":
      return false;
    case "input":
      return ["checkbox", "radio", "button", "submit", "reset", "image"].includes((el as HTMLInputElement).type);
  }
  return !(el as HTMLElement).isContentEditable;
}

/** The control of the label a press at `e` is on, where the press is not
 * on the control itself or on anything else that takes focus. */
function labelControlAt(e: Event, hyper: (link: Element) => boolean): HTMLElement | null {
  for (const n of e.composedPath()) {
    if (!isElement(n)) continue;
    if (takesFocus(n, hyper)) return null;
    if (n.localName === "label") return (n as HTMLLabelElement).control;
  }
  return null;
}

/** The element a press focuses: the nearest one, from its target outward,
 * that takes focus, or a label's control; null if there is none, or if the
 * press is on a hyperlink. */
function focusTargetAt(e: Event, hyper: (link: Element) => boolean): HTMLElement | null {
  for (const n of e.composedPath()) {
    if (!isElement(n)) continue;
    if (n.localName === "a" && n.hasAttribute("href") && hyper(n)) return null;
    if (takesFocus(n, hyper)) return n as HTMLElement;
    const control = n.localName === "label" ? (n as HTMLLabelElement).control : null;
    if (control) return takesFocus(control, hyper) ? control : null;
  }
  return null;
}

/** A scroll's main axis, and its delta along it. */
function mainAxis(dx: number, dy: number): [Axis, number] {
  return Math.abs(dy) >= Math.abs(dx) ? ["y", dy] : ["x", dx];
}

/** The scroll a key makes in a browser, if it makes one (SPEC §5.3): the
 * arrows by a line, Page Up, Page Down, Space and Shift+Space by a page,
 * Home and End to the ends. */
function keyScroll(e: KeyboardEvent): KeyScroll | null {
  if (e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.shiftKey) return e.key === " " ? { axis: "y", sign: -1, by: "page" } : null;
  switch (e.key) {
    case "ArrowDown":
      return { axis: "y", sign: 1, by: "line" };
    case "ArrowUp":
      return { axis: "y", sign: -1, by: "line" };
    case "ArrowRight":
      return { axis: "x", sign: 1, by: "line" };
    case "ArrowLeft":
      return { axis: "x", sign: -1, by: "line" };
    case "PageDown":
    case " ":
      return { axis: "y", sign: 1, by: "page" };
    case "PageUp":
      return { axis: "y", sign: -1, by: "page" };
    case "End":
      return { axis: "y", sign: 1, by: "end" };
    case "Home":
      return { axis: "y", sign: -1, by: "end" };
  }
  return null;
}

/** Whether `el` is a select with its list open (`:open`, where the browser
 * has it). */
function listOpen(el: Element | null): boolean {
  if (el?.localName !== "select") return false;
  try {
    return el.matches(":open");
  } catch {
    return false;
  }
}

/** A key that types no text (SPEC §10.4): one that is not a character, or a
 * character with Control or Meta. A field is offered it as pressed first;
 * typing comes only as the program would read it. */
function typesNoText(e: KeyboardEvent): boolean {
  if (e.getModifierState?.("AltGraph")) return false;
  if ([...e.key].length === 1) return e.ctrlKey || e.metaKey;
  return !NOT_KEYS.has(e.key);
}

/** A key as the program would read it (SPEC §10.4), from what xterm.js
 * sends for it (`data`; null when it cannot say, and the key is named from
 * the event, as a character where it is one). xterm.js drops a Meta it has
 * no encoding for, so Meta+Backspace is DEL: such a key is none the surface
 * reads, and goes on as it came. */
function typedKeys(e: KeyboardEvent, data: string | null): InputKey[] {
  if (data === null) return [{ key: pressNames(e).at(-1) ?? null, data: "" }];
  const keys = inputKeys(data);
  return e.metaKey ? keys.map((k) => (k.key !== null && !/(^|\+)super\+/.test(k.key) ? { ...k, key: null } : k)) : keys;
}

/** The names to ask an element's keymap about a key (SPEC §10.4): the first
 * name as pressed that it binds, alone, for a key that types no text;
 * otherwise the keys as the program would read it. */
function asked(keymap: Keymap, e: KeyboardEvent, data: string | null): string[] {
  const named = typesNoText(e) ? pressNames(e).find((n) => keymap.binds(n)) : undefined;
  return named !== undefined ? [named] : typedKeys(e, data).flatMap((k) => (k.key === null ? [] : [k.key]));
}

/**
 * Submits a field's form as Enter in a text field does (HTML's implicit
 * submission): through its default button, which is clicked; with none,
 * the form itself, unless more than one of its fields would take Enter.
 */
function submitFrom(el: HTMLElement) {
  const form = (el as HTMLInputElement).form ?? el.closest("form");
  if (!form) return;
  const controls = Array.from(form.elements) as HTMLInputElement[];
  const button = controls.find((c) => (c.localName === "button" && (c.type || "submit") === "submit") || (c.localName === "input" && (c.type === "submit" || c.type === "image")));
  if (button) {
    if (!button.disabled) button.click();
    return;
  }
  const blocking = controls.filter((c) => c.localName === "input" && (FIELD_TYPES.has(c.type) || DATE_TYPES.has(c.type)));
  if (blocking.length <= 1) form.requestSubmit();
}
