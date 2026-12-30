// hotty for xterm.js: the addon.
//
//   const term = new Terminal();
//   term.loadAddon(new HottyAddon());
//   term.open(element);
//
// Commands arrive on OSC 7279 (PROTOCOL §2); replies and events leave through
// `term.input(…, false)`, the same path as typing, so they reach the program
// on its stdin. Surfaces are sandboxed iframes in a layer over the screen.
// On the normal buffer a surface hangs from a marker (public API, unlike
// decorations, which need allowProposedApi): it scrolls with the text, stays
// visible while any of its rows is, and dies when its line leaves the
// scrollback. On the alternate buffer, where markers do not work (as
// xterm.js's own image addon notes), it sits on fixed cells.

import type { IBufferRange, IDisposable, IMarker, ITerminalAddon, Terminal } from "@xterm/xterm";
import { boxBackground, hostCss, palette } from "./hostcss.ts";
import { DeltaError, readDelta } from "./delta.ts";
import { FieldError } from "./field.ts";
import { Float, float, Writer, type Body, type Value } from "./msgpack.ts";
import { clean, type Policy } from "./network.ts";
import { Store } from "./resources.ts";
import { displayKey, EDIT_ACTIONS, editAction, editOf, type Platform, pressNames, readKey } from "./keys.ts";
import { entries, find, hides, isGroup, type Menu, type MenuEntry, Menus, readMenu, readSeq, shownLevel } from "./menu.ts";
import { type Plan, PlanError, readPlan, type Rect } from "./plan.ts";
import { MotionStage } from "./stage.ts";
import { Frames } from "./frames.ts";
import { buttonMask, frameSpec, precise, type KeySettings, type Route, type Scheme, Surface, type SurfaceHost } from "./surface.ts";
import { fingerContacts } from "./fingers.ts";
import { areaAt, areaDrags, LONG_PRESS_MS, modBits, readTouchAreas, Touch, type CellGesture, type Swipe, type TouchArea, type TouchBegin } from "./touch.ts";
import { readZones, stillAsks, zoneAt, ZoneGesture, ZoneSwipe, type Zone, type ZoneOut } from "./zones.ts";
import { HOST, VERSION } from "./version.ts";
import { Assembler, Control, encode, MAX_COMMAND, OSC, strictText, type Command, type Decoded } from "./wire.ts";
import { DEFAULT_FRAME, Pacer, readAck, type PaceEvent } from "./pace.ts";

/** One finger over the terminal. The origin is a zero-based screen cell.
 * Displacement from the press is in CSS pixels, positive right and down. */
export interface CellSwipe {
  phase: "start" | "update" | "end" | "cancel";
  col: number;
  row: number;
  dx: number;
  dy: number;
}

/** The most frames made ahead: beside the cells, and in a stage. */
const SPARES = 4;
const SPARE_SOURCES = 16;

export interface HottyOptions {
  /** Most surfaces at once (reported under `limits`). Default 64. */
  maxSurfaces?: number;
  /** Most empty frames kept ready for new surfaces, in the stage and beside
   * the cells, where there are never more than 4. A program gets as many as
   * it has shown at one go, or has sent as sources, and one that shows a
   * surface at a time none. 0 makes none ahead. Default 16. */
  spareFrames?: number;
  /** Bytes of resources (reported under `limits`). Default 64 MB. */
  resourceQuota?: number;
  /** Called once per applied command batch, with timings, for measurements. */
  onFrame?: (f: FrameStats) => void;
  /** Called for commands that could not be decoded. */
  onInvalid?: (reason: string) => void;
  /**
   * What surfaces may fetch from the network: the host's half of the network
   * policy (SPEC §7.2), directive to sources, e.g.
   * `{ "img-src": ["https://example.com"] }`. A document gets what it asks
   * for (`<meta name="hotty-network">`) and this allows. Default: nothing.
   * The embedding page's own CSP must allow these sources too.
   */
  network?: Policy;
  /**
   * Touch on the whole terminal (SPEC §9): a drag scrolls, over the cells
   * and the surfaces alike, and a tap on the cells is a click for the
   * program. In the cells a program names with `a=touch` (§9.6), a drag
   * the way one drags is the program's mouse instead. This replaces
   * xterm.js's own touch handling, which in 6.1 sends wheel reports with no
   * position (NaN) and turns taps into nothing. Default true.
   */
  touch?: boolean;
  /**
   * Offer a finger drag outside the program's touch areas to the page
   * before scrolling. Return true on start (zero displacement, once past
   * the tap slop) to receive the first and subsequent updates and one end
   * or cancel. Only the return value on start matters. Requires terminal
   * touch handling. Taps and pen input are never offered. A program's
   * swipe zone (`a=zones`, SPEC §9.13) comes first: only a drag no zone
   * takes is offered.
   *
   * @deprecated A program takes swipes over its cells with `a=zones`
   * (SPEC §9.13). Kept through 0.13 for pages that have not moved.
   */
  onCellSwipe?: (event: CellSwipe) => boolean | void;
  /**
   * What a wheel or a touch drag scrolls, over the cells and the surfaces
   * alike (SPEC §9). `"terminal"` (the default): the terminal's scrollback,
   * or on the alternate screen the program's wheel input. `"page"`: the page
   * the terminal is in, for a page that shows a program's output whole, with
   * the terminal as tall as what it shows. Neither the addon nor xterm.js
   * takes a wheel or a touch then: the browser scrolls the page, natively,
   * and the program hears no wheel. `touch` does nothing in this mode.
   */
  scroll?: "terminal" | "page";
  /**
   * Keys the browser keeps: they never reach the program, from the terminal
   * or from a surface holding the keyboard, and the browser acts on them.
   * A terminal cannot know which keys a program binds, so these are the
   * browser's own. Default: `browserKeys`, which covers reload, zoom, full
   * screen, the developer tools, and on a Mac everything with Cmd.
   */
  browserKeys?: (e: KeyboardEvent) => boolean;
  /**
   * Keys that copy what is selected on the cells to the clipboard. While
   * something is selected there they reach neither a surface nor the
   * program; with nothing selected they go where they would, so Ctrl+C
   * still interrupts. Default: `copyKeys`, Ctrl+C and Cmd+C. `() => false`
   * leaves copying the cells to the browser alone. A surface's selection
   * is copied by its keymap (SPEC §10.2, §11), Ctrl+C and Cmd+C by
   * default, whatever this says.
   */
  copyKeys?: (e: KeyboardEvent) => boolean;
  /**
   * The URL of the package's `fonts/` directory, as the embedding page
   * serves it: AdwaitaMono Nerd Font Propo, the font hotty hosts ship. The
   * surfaces take it as their monospace font, just before `monospace`, so
   * Nerd Font icons draw without an installed font. Each surface's CSP
   * allows that directory for fonts; an embedder's own CSP must too. Not in
   * the spec: a document can't count on it. Default: none.
   */
  fonts?: string;
  /**
   * The most rounds of a paced surface's events out at once (SPEC §9.10):
   * a test keeps it at 1 (SPEC §16), so that what a paced surface holds
   * does not depend on the estimate. Default: the estimate (HOST.md §6),
   * from how long answers take and how often they come.
   */
  paceWindow?: number;
}

const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** The browser's own keys (the default for `browserKeys`): reload (F5, Ctrl
 * or Cmd with R), zoom (Ctrl or Cmd with +, - or 0), full screen (F11), the
 * developer tools (F12, Ctrl+Shift with I, J or C), and on a Mac everything
 * with Cmd. */
export function browserKeys(e: KeyboardEvent): boolean {
  if (e.key === "F5" || e.key === "F11" || e.key === "F12") return true;
  if (mac && e.metaKey) return true;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && !e.altKey && k === "r") return true;
  if (mod && ["=", "+", "-", "0"].includes(e.key)) return true;
  if (e.ctrlKey && e.shiftKey && ["i", "j", "c"].includes(k)) return true;
  return false;
}

/** The `fonts` option as a surface uses it: absolute, against the page,
 * since a surface's base is its document's, and ending in a slash, so a
 * CSP source allows the files in it. "" without it, or when it is no URL. */
function fontsUrl(fonts: string | undefined): string {
  if (!fonts) return "";
  try {
    const u = new URL(fonts, document.baseURI);
    if (!u.pathname.endsWith("/")) u.pathname += "/";
    u.search = u.hash = "";
    return u.href;
  } catch {
    return "";
  }
}

/** The copy keys (the default for `copyKeys`): Ctrl+C, and Cmd+C (Meta). */
export function copyKeys(e: KeyboardEvent): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c";
}

export interface FrameStats {
  commands: number;
  /** Milliseconds spent applying them. */
  applyMs: number;
}

export interface Looked {
  props: Record<string, number | null>;
  attrs: Record<string, string | null>;
  active: boolean;
  ink: boolean;
}

export interface Inspected {
  tag: string;
  attrs: Record<string, string>;
  text: string;
  children: [string, string | null, string][];
}

/** A wheel this soon after the one before belongs to the same gesture, in
 * milliseconds: a wheel's notches, or a touchpad's scroll and its momentum. */
const GESTURE_MS = 150;

/** The hotty versions the addon speaks (SPEC §4), highest first. The first
 * is VERSION's MAJOR.MINOR (gov P-5 rule 6). */
export const SPEAKS = ["0.13", "0.12", "0.11"];

/**
 * The version a query is answered in (SPEC §4): the highest the addon
 * speaks of those its `v` lists, comma-separated. A version has one
 * spelling (`major.minor`, no leading zeros), so an entry is one only
 * exactly: `0.20` is not 0.2. None, as with no `v` at all, is `EVERSION`,
 * its detail the versions the addon speaks (§3.6), lowest first as a query
 * lists them (`0.11,0.12,0.13`).
 */
function answerIn(v: string | undefined): string {
  const listed = (v ?? "").split(",");
  const shared = SPEAKS.find((s) => listed.includes(s));
  if (shared === undefined) throw new Failure("EVERSION", [...SPEAKS].reverse().join(","));
  return shared;
}

/** The longest label a menu shows, in characters; the rest is cut. */
const LABEL_CHARS = 32;
/** The most items a column of a menu holds. */
const COLUMN_ITEMS = 10;

/** Where a placement goes (SPEC §5.2): the cursor's cell when its command
 * came. On the normal buffer a marker holds its line; on the alternate,
 * fixed cells. */
interface Spot {
  kind: "normal" | "alt";
  col: number;
  row: number;
  marker?: IMarker;
  /** On the alternate screen, which one (`altScreens`). */
  alt?: number;
  /** Held in a batch (`hold`): the rows it measured as it came. */
  rows?: number;
}

interface Placement {
  surface: Surface;
  kind: "normal" | "alt";
  col: number;
  row: number;
  marker?: IMarker;
  disposables: IDisposable[];
  /** It is the motion stage (SPEC §5.6). */
  motion: boolean;
}

/** Where a cells surface (SPEC §5.6) is placed. */
interface Grid {
  spot: Spot;
  cols: number;
  rows: number;
  gone?: IDisposable;
}

/** A command held while synchronized output is on, and for `a=place`,
 * where it came (`hold`). */
interface Held {
  cmd: Command;
  at?: Spot;
}

class Failure extends Error {
  readonly code: string;
  constructor(code: string, detail: string) {
    super(detail);
    this.code = code;
  }
}

/** The most pixels of the display a stage or a source has. */
const MAX_PIXELS = 16_777_216;

/** A size that is given whole, as a stage, a source and cells have it. */
function fixedSize(c: Control): { cols: number; rows: number } {
  const size = (k: string) => {
    const text = c.get(k) ?? "";
    const n = Number(text);
    if (!/^[0-9]+$/.test(text) || n < 1 || n > 1000) throw new Failure("EINVAL", `${k} is a whole number from 1 to 1000`);
    return n;
  };
  return { cols: size("c"), rows: size("r") };
}

/** What `a=place` does not take for a cells surface. */
const NOT_OF_CELLS = ["x", "y", "w", "h", "z", "b", "p", "f", "v", "pace", "motion"];

function gridSize(c: Control): { cols: number; rows: number } {
  const other = NOT_OF_CELLS.find((k) => c.get(k) !== undefined);
  if (other) throw new Failure("EINVAL", `cells are placed without ${other}`);
  return fixedSize(c);
}

/** The optional features the addon has (SPEC §4). It lets the pointer pass
 * through a surface where it takes none (`passthrough`, §9.3). It sends no
 * `hover` (§9.4), and draws no backdrop (`backdrop`, §5.2): it ignores `b`,
 * so a program that asks for one gets a surface above the cells, as SPEC
 * §4 says. */
const FEATURES = ["passthrough", "count", "menu", "hover", "feedback"];

type Reply = { extra?: [string, string][]; body?: Body };

/** Where xterm.js sends what the program reads (its core service). */
type DataSink = { triggerDataEvent(data: string, wasUserInput?: boolean): void };
type Input = Parameters<DataSink["triggerDataEvent"]>;
type PendingInput = { input?: Input };

/** The modifier keys an event has held. */
type Keys = Pick<MouseEvent, "altKey" | "ctrlKey" | "shiftKey" | "metaKey">;
const keysOf = (e: Keys): Keys => ({ altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, metaKey: e.metaKey });

/** An input to xterm's mouse protocol encoder. */
type TerminalMouseReport = {
  col: number; row: number; x: number; y: number;
  button: number; action: number;
  ctrl: boolean; alt: boolean; shift: boolean;
};

/** What `pressCells` replays of a mouse event: a surface's, or a finger's
 * as the mouse (SPEC §9.6). */
type MouseLike = Keys & Pick<MouseEvent, "screenX" | "screenY" | "buttons" | "detail"> & { pointerType?: string };

export class HottyAddon implements ITerminalAddon {
  private term!: Terminal;
  /** The motion stage and its sources (SPEC §5.6), once a program has one. */
  private motion: MotionStage | null = null;
  /** A terminal reset (RIS) is taking the surfaces away. */
  private resetting = false;
  /** The cells surfaces (SPEC §5.6), and where each is placed. */
  private readonly grids = new Map<string, Grid | null>();
  /** The sources (SPEC §5.6) whose surfaces are not made yet. */
  private readonly drafts = new Map<string, { html: string; cols: number; rows: number }>();
  /** The session's query was answered in 0.13, which its motion and cells
   * need: what a program sends before one has none. */
  private motions = false;
  private readonly opts: Required<Pick<HottyOptions, "maxSurfaces" | "resourceQuota" | "spareFrames">> & HottyOptions;
  private readonly store: Store;
  private readonly surfaces = new Map<string, Surface>();
  private readonly pool = new Frames(() => this.cellHold !== null || (this.motion?.busy ?? false));
  private readonly placements = new Map<string, Placement>();
  private readonly assembler = new Assembler();
  /** Replies' and events' bodies (SPEC §3.3), each sent as it is written. */
  private readonly writer = new Writer();
  private readonly disposables: IDisposable[] = [];
  private layer: HTMLDivElement | null = null;
  /** The terminal's element, whose presses drop the surfaces' selections,
   * and whose focus moves an `a=focus` that waits (`watch`). */
  private pressed: HTMLElement | null = null;
  private readonly dropSelections = () => {
    for (const s of this.surfaces.values()) s.clearSelection();
  };
  /** A press on the cells drops the surfaces' selections. A click (SPEC
   * §10.1: the primary button, without Alt) also ends an `a=focus` that
   * waits: the keyboard comes back to the terminal. */
  private readonly cellsPressed = (e: MouseEvent) => {
    this.dropSelections();
    if (e.button === 0 && !e.altKey) for (const s of this.surfaces.values()) s.dropWait(true);
    const by = this.cellBy;
    this.cellBy = "mouse";
    if (this.holder(by)) this.holdFocus(e);
  };
  /** The kind of pointer whose press on the cells comes next
   * (`pointerType`): that of the pointer last down, on the cells or in a
   * surface. WebKit gives the cells the mousedown of a finger's tap on what
   * a surface lets through, with no pointer of theirs before it. A press
   * with no pointer before it at all is a mouse's. */
  private cellBy = "mouse";
  /** The terminal's own field takes no focus (`holdFocus`). */
  private focusHeld = false;
  /** The surface that keeps the keyboard through a press elsewhere by a
   * pointer of the kind `by` (SPEC §10.1, `keep`), if one does now. A
   * finger's and a pen's press are held off; a mouse's takes the keyboard
   * as without `keep`. */
  private holder(by: string | undefined): Surface | null {
    if (by !== "touch" && by !== "pen") return null;
    for (const s of this.surfaces.values()) if (s.holds()) return s;
    return null;
  }

  /** A press on the cells while a surface keeps the keyboard: xterm.js
   * focuses its textarea at every mousedown on its element, and the
   * browser's default takes the focus from the frame. Neither happens for
   * this press, which is otherwise what it is: xterm.js's own, reported or
   * selecting. The textarea takes focus again once the event is through:
   * past xterm.js's listener on the element, or stopped on its way. */
  private holdFocus(e: MouseEvent) {
    e.preventDefault();
    const ta = this.term.textarea;
    const view = ta?.ownerDocument.defaultView;
    if (!ta || !view || this.focusHeld) return;
    this.focusHeld = true;
    Object.defineProperty(ta, "focus", { value: () => {}, configurable: true });
    const free = () => {
      if (!this.focusHeld) return;
      this.focusHeld = false;
      delete (ta as { focus?: unknown }).focus;
      view.removeEventListener("mousedown", free);
      clearTimeout(timer);
    };
    view.addEventListener("mousedown", free);
    const timer = setTimeout(free, 0);
  }

  /** A mouse gesture that started on the cells can cross into an iframe. */
  private cellHold: { pointer: number; buttons: number } | null = null;
  private readonly cellPointerDown = (e: PointerEvent) => {
    this.cellBy = e.pointerType;
    if (e.pointerType === "touch" || e.button < 0 || !(e.buttons & buttonMask(e.button)) || this.motion?.contains(e.target)) return;
    this.cellHold = { pointer: e.pointerId, buttons: e.buttons };
    // Keep xterm's native mouse listeners in the parent document.
    if (this.term.modes.mouseTrackingMode !== "none" && e.target instanceof Element) {
      try {
        e.target.setPointerCapture(e.pointerId);
      } catch {
        // The iframe can relay the rest of the hold if capture fails.
      }
    }
  };
  private readonly cellPointerChange = (e: PointerEvent) => {
    const hold = this.cellHold;
    if (!hold || hold.pointer !== e.pointerId) return;
    if (e.type === "pointercancel" || !e.buttons) this.cellHold = null;
    else hold.buttons = e.buttons;
  };

  /** Focus comes into the terminal, and not by a click (Tab, or the page
   * focusing it): an `a=focus` that waited moves now. */
  private readonly focusIn = () => {
    for (const s of this.surfaces.values()) s.takeFocus();
  };
  /** Commands held while synchronized output is on (PROTOCOL §5). */
  private held: Held[] = [];
  /** How many times the alternate screen was entered: a placement held on
   * one that has gone since goes with it. */
  private altScreens = 0;
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  private css = "";
  private readonly policy: Policy;
  /** The `fonts` option, absolute, ending in a slash; "" without it. */
  private readonly fonts: string;
  private metrics = { cellW: 0, cellH: 0, key: "" };
  /** The capabilities the program last heard (SPEC §4), from its query or a
   * `caps` event; null while it has asked for none. */
  private heard: Body | null = null;
  /** The hotty version the session speaks (SPEC §4, HOST.md §5.1): the one
   *  the last query was answered in, until a full reset (RIS). Before a
   *  query it is the highest the addon speaks. */
  private version = SPEAKS[0]!;
  /** The font and the cell (CSS px) it heard them with: a new cell is owed
   * as `cellcss` when the font changed, or by more than a device pixel's
   * rounding (SPEC §5.3). */
  private told = { cellW: 0, cellH: 0, font: "" };
  private capsTimer: ReturnType<typeof setTimeout> | null = null;
  private pixelWatch: IDisposable | null = null;
  /** A surface's key is being forwarded to the terminal (`key`), and the
   * terminal's own focus is held off meanwhile. A program in the page may
   * answer the key inside its dispatch, since xterm.js parses what follows
   * user input at once: a surface that gives the keyboard back then has
   * its focus carried out once the key is through. */
  private forwarding = false;
  private focusAfter = false;
  /** The wheel gesture under way: the surface its last wheel was over ("" for
   * the cells), where it goes, and when that wheel came. */
  private gesture: { surface: string; routes: Partial<Record<"x" | "y", Route>>; at: number; taken?: boolean } | null = null;
  /** How keys are read (SPEC §10.4): `mod` is `super` on a Mac, `ctrl` elsewhere. */
  private readonly keys: KeySettings;
  /** The edit commands the program takes on each screen (SPEC §10.6). */
  private readonly taken = { normal: new Set<string>(), alternate: new Set<string>() };
  /** Keys whose keydown was a command: their release sends nothing. */
  private readonly commandCodes = new Set<string>();
  /** A paste command waiting for the browser's paste, which brings the
   * clipboard's text: the key, and the fallback that reads it instead. */
  private pasting: { finish: (text: string) => void; read: () => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private inputQueue: PendingInput[] = [];
  private drainInput: (() => void) | null = null;
  private restoreInput: (() => void) | null = null;
  /** `encodeKey` runs a key through xterm.js: it is not typed. */
  private encoding = false;
  /** The program's menu on each screen (SPEC §10.7). */
  private readonly menus = new Menus();
  /** The cells where a finger drags as the mouse, on each screen (SPEC
   * §9.6). */
  private readonly touchAreas: Record<"normal" | "alternate", TouchArea[]> = { normal: [], alternate: [] };
  /** The program's input zones on each screen (SPEC §9.13), and whether
   * the session's query was answered with `zones`, which they need. */
  private readonly zones: Record<"normal" | "alternate", Zone[]> = { normal: [], alternate: [] };
  private zonesOn = false;
  /** What a zone has captured: a swipe, a gesture, and the wheel's stream
   * (its zone, or null for none, its modifiers, its kind and when its last
   * event came), with what of it is summed for the next frame. */
  private zoneSwipe: ZoneSwipe | null = null;
  private zoneGest: ZoneGesture | null = null;
  private zoneLatch: { id: string | null; mods: number; precise: boolean; at: number; drain: boolean } | null = null;
  private zoneWheelIn: { id: string; dx: number; dy: number; mods: number; precise: boolean; c: number; r: number; raf: number } | null = null;
  /** The wheels the addon replays on the screen (`forwardWheel`): already
   * routed. */
  private readonly forwarded = new WeakSet<Event>();
  /** The keys of the level shown (`a=menu:show=1`), null when none is, and
   * where it shows. */
  private shownSeq: string[] | null = null;
  private menuEl: HTMLDivElement | null = null;
  /** The terminal's element, whose paste a `paste` command takes. */
  private pasteOn: HTMLElement | null = null;
  /** Paces the events of the surfaces placed with `pace=1`, and of the
   * terminal's stream on a screen whose `a=edit` has it (SPEC §9.10), and
   * counts every event the program is sent, which its acks count. */
  private pacer = new Pacer();
  /** Whether each screen's `a=edit` asked for `pace=1` (SPEC §10.6). */
  private readonly editPace = { normal: false, alternate: false };
  /** The frame that sends what a paced surface may send without an
   * answer, and when the last one came (`paceFrame`). */
  private paceRaf = 0;
  private lastFrameAt = 0;
  /** The latest frames' lengths, in ms, of which the pacer takes the median. */
  private frames: number[] = [];
  /** The addon is writing to the program: what it writes goes through the
   * terminal's input, which sends what is held before anything else. */
  private writing = 0;

  constructor(options: HottyOptions = {}) {
    // Left out or undefined, or no count: the default.
    const spareFrames = Number.isInteger(options.spareFrames) ? Math.max(0, options.spareFrames!) : SPARE_SOURCES;
    this.opts = { maxSurfaces: 64, resourceQuota: 64 << 20, ...options, spareFrames };
    const platform: Platform = { mod: mac ? "super" : "ctrl" };
    this.keys = { platform };
    this.policy = clean(options.network);
    this.fonts = fontsUrl(options.fonts);
    this.store = new Store(this.opts.resourceQuota);
    this.pacer.limit = options.paceWindow ?? 0;
    this.store.onChange = (names) => {
      for (const s of this.surfaces.values()) s.refresh(names);
      for (const s of this.motion?.allCopies() ?? []) s.refresh(names);
    };
  }

  /** Alternate scroll (`CSI ? 1007 h`): on the alternate screen, with no
   * mouse reports, a wheel or a touch drag is arrow keys. Off until a
   * program sets it, as in hottyterm: on, a wheel meant for a surface
   * reaches a hotty program as keys. RIS turns it off. */
  private alternateScroll = false;

  activate(term: Terminal): void {
    this.term = term;
    this.orderInput();
    // xterm.js turns a wheel into arrow keys on the alternate screen when
    // the program takes no mouse reports; this handler lets it only while
    // alternate scroll is on. It also gates wheel reports, which it lets
    // through. The page cannot attach its own: xterm.js keeps one.
    term.attachCustomWheelEventHandler(
      () => this.alternateScroll || term.buffer.active.type !== "alternate" || term.modes.mouseTrackingMode !== "none",
    );
    // The browser's keys: xterm.js leaves them alone, and the browser acts.
    // A key of an edit command the program takes is the command (SPEC
    // §10.6), after the terminal's selection is copied.
    term.attachCustomKeyEventHandler((e) => {
      if (this.copyKey(e)) return false;
      if (!this.encoding) {
        if (e.type === "keyup" && this.commandCodes.delete(e.code)) return false;
        if (e.type === "keydown") {
          this.menuKey(e);
          if (this.command(e)) return false;
        }
      }
      return !this.browserKey(e);
    });
    const seen = () => this.pool.seen(!document.hidden);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", seen);
      this.disposables.push({ dispose: () => document.removeEventListener("visibilitychange", seen) });
    }
    // One selection (SPEC §11): a selection made on the cells drops a
    // surface's, as a press there does (`ensureLayer`).
    this.disposables.push(
      term.onSelectionChange(() => {
        if (term.hasSelection()) this.dropSelections();
      }),
    );
    const p = term.parser;
    this.disposables.push(
      p.registerOscHandler(OSC, (data) => this.onOsc(data)),
      // `CSI ? 2026 l` ends a synchronized batch: apply what was held, then
      // let xterm handle the mode as usual.
      p.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
        if (params.some((x) => x === 2026)) this.release();
        if (params.some((x) => x === 1007)) this.alternateScroll = false;
        return false;
      }),
      p.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
        if (params.some((x) => x === 1007)) this.alternateScroll = true;
        return false;
      }),
      // RIS: every surface goes (PROTOCOL §4).
      p.registerEscHandler({ final: "c" }, () => {
        // What a zone captured is discarded unsaid, before the reset cuts
        // the touch under way (SPEC §9.13).
        this.zonesOn = false;
        this.discardZones();
        this.resetting = true;
        this.reset();
        this.resetting = false;
        this.alternateScroll = false;
        this.clearPaste();
        this.cellHold = null;
        this.store.clear();
        this.assembler.reset();
        this.version = SPEAKS[0]!; // the session ends with the reset
        this.motions = false;
        this.taken.normal.clear();
        this.taken.alternate.clear();
        this.editPace.normal = this.editPace.alternate = false;
        this.pacer = new Pacer();
        this.pacer.limit = this.opts.paceWindow ?? 0;
        this.touchAreas.normal = [];
        this.touchAreas.alternate = [];
        this.menus.clear();
        this.shownSeq = null;
        this.drawMenu();
        return false;
      }),
      term.buffer.onBufferChange((b) => this.onBufferChange(b.type)),
      term.onRender(() => {
        this.bindPointerKind();
        this.bindPen();
        this.bindTouch();
        this.bindPaste();
        this.checkMetrics();
      }),
      term.onResize(() => {
        this.cellTouch?.cancelSwipe(undefined, true);
        this.checkMetrics();
      }),
      term.onScroll(() => this.reposition()),
      term.onWriteParsed(() => {
        this.reposition();
        // Losing mouse reporting cuts what a zone captured (SPEC §9.13),
        // and releases a pen's press.
        if (this.term.modes.mouseTrackingMode === "none") {
          this.cutZones();
          this.penRelease();
        }
      }),
    );
    this.watchPixels();
  }

  /** A zoom, or a display with another pixel density, changes
   * `--hotty-px` (SPEC §5.3, §8) even where nothing is drawn: the media
   * query for the current density stops matching when it changes. */
  private watchPixels() {
    this.pixelWatch?.dispose();
    const query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const changed = () => {
      this.checkMetrics();
      this.watchPixels();
    };
    query.addEventListener("change", changed, { once: true });
    this.pixelWatch = { dispose: () => query.removeEventListener("change", changed) };
  }

  dispose(): void {
    if (this.paceRaf) cancelAnimationFrame(this.paceRaf);
    this.paceRaf = 0;
    this.clearPaste();
    this.pasteOn?.removeEventListener("paste", this.onPaste, true);
    this.pasteOn = null;
    this.menuEl?.remove();
    this.menuEl = null;
    this.cellTouch?.dispose();
    this.cellTouch = null;
    this.reset();
    this.handed = null;
    this.watchFingers();
    this.store.clear();
    this.assembler.reset();
    if (this.capsTimer) clearTimeout(this.capsTimer);
    this.capsTimer = null;
    this.pixelWatch?.dispose();
    this.pixelWatch = null;
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.pool.drop();
    // The page wants its element back at once: a frame that waited for its
    // fingers lets their pointers go, and leaves with the layer.
    this.pool.leaving.dispose();
    this.layer?.remove();
    this.layer = null;
    this.unwatch();
  }

  /**
   * An element of a surface as the program wrote it (tag, attributes, text,
   * child elements): the shape the shared conformance vectors check
   * (conformance/README.md). `null` if there is no such surface or element.
   */
  inspect(surface: string, id: string): Inspected | null {
    const s = this.surfaces.get(surface);
    const el = s?.doc.getElementById(id);
    if (!s || !el) return null;
    return s.asProgram(() => ({
      tag: el.localName,
      attrs: Object.fromEntries(s.resolver.attributes(el)),
      text: el.textContent ?? "",
      children: Array.from(el.children, (c): [string, string | null, string] => [c.localName, c.getAttribute("id"), c.textContent ?? ""]),
    }));
  }

  /**
   * What the addon shows of an element that its document does not have
   * (SPEC §9.11), as the shared vectors' `look` steps check it: each of
   * `props` as the number the addon set, `aria-busy` as shown, whether it
   * is `:active`, and whether a provisional stroke is on it. `null` if
   * there is no such surface or element.
   */
  look(surface: string, id: string, props: string[] = []): Looked | null {
    return this.surfaces.get(surface)?.look(id, props) ?? null;
  }

  /** Stops what the motion stage (SPEC §5.6) has under way, a gesture or a
   * flight, and shows its plan's own pose: for a page that takes the user
   * elsewhere meanwhile, as its Back does. */
  cancelMotion(): void {
    this.motion?.cancel();
  }

  /** The motion stage's camera where the user has it now, which the last
   * `camera` event may be behind; undefined without one. */
  get motionCamera(): number[] | undefined {
    return this.motion?.camera;
  }

  // --- Wire -----------------------------------------------------------------

  private onOsc(data: string): boolean | Promise<boolean> {
    const decoded = this.assembler.feed(data);
    // Only zlib makes decoding async; the parser waits for it, so order holds.
    if (decoded instanceof Promise) return decoded.then((d) => this.run(d)).then(() => true);
    const r = this.run(decoded);
    return r instanceof Promise ? r.then(() => true) : true;
  }

  private run(decoded: Decoded[]): void | Promise<void> {
    let chain: Promise<void> | undefined;
    for (const d of decoded) {
      if (d.kind === "invalid") this.opts.onInvalid?.(d.reason);
      if (d.kind !== "command") continue;
      const cmd = d.command;
      chain = sequence(chain, () => this.submit(cmd));
    }
    return chain;
  }

  private submit(cmd: Command): void | Promise<void> {
    if (this.term.modes.synchronizedOutputMode && !["q", "hit"].includes(cmd.control.get("a") ?? "")) {
      const at = cmd.control.get("a") === "place" ? this.hold(cmd.control) : undefined;
      this.held.push({ cmd, at });
      // xterm gives up on a batch that never ends after a second; so do we.
      this.heldTimer ??= setTimeout(() => this.release(), 1000);
      return;
    }
    return this.apply([{ cmd }]);
  }

  /**
   * A placement held in a batch is drawn when the batch ends (SPEC §6.3),
   * but it goes where the cursor is as it comes, and unless `C=1` it moves
   * the cursor below it then (§5.2), so what the batch writes next is below
   * it. How far is its rows: for `r=auto` only the document can tell, so
   * what the batch held before it is applied first (and may be drawn
   * before the batch ends). A place that will fail moves nothing.
   */
  private hold(c: Control): Spot {
    const at = this.cursorSpot();
    if (c.get("C") === "1") return at;
    const r = c.get("r");
    if (r === undefined || r === "auto") this.release();
    try {
      // A surface the batch creates before it is placed too.
      const name = this.surfaceName(c);
      if (this.cellsHeld(name)) {
        at.rows = gridSize(c).rows;
        this.moveCursorBelow(at.rows);
        return at;
      }
      if (!this.surfaces.has(name) && !this.held.some((h) => h.cmd.control.get("a") === "doc" && h.cmd.control.get("s") === name)) return at;
      const { cellW, cellH } = this.cell();
      const { rows, win } = this.measure(c, (cols) => this.existing(c).contentRows(cols, cellW, cellH));
      at.rows = rows;
      this.moveCursorBelow(win.h);
      // Laid out unseen, it shows as it was placed until the batch ends.
      const p = this.placements.get(name);
      if (p) this.position(p);
    } catch {
      // It fails as it is applied.
    }
    return at;
  }

  /** Whether `name` is a cells surface once what the batch holds is
   * applied. */
  private cellsHeld(name: string): boolean {
    const last = this.held.findLast(({ cmd }) => ["doc", "cells"].includes(cmd.control.get("a") ?? "") && cmd.control.get("s") === name);
    return last ? last.cmd.control.get("a") === "cells" : this.grids.has(name);
  }

  private release() {
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    const batch = this.held;
    this.held = [];
    if (batch.length) void this.apply(batch);
  }

  private apply(batch: Held[]): void | Promise<void> {
    this.pool.busy();
    const t0 = performance.now();
    let chain: Promise<void> | undefined;
    for (const { cmd, at } of batch) chain = sequence(chain, () => this.handle(cmd, at));
    const done = () => this.opts.onFrame?.({ commands: batch.length, applyMs: performance.now() - t0 });
    if (chain) return chain.then(done);
    done();
  }

  private handle(cmd: Command, at?: Spot): void | Promise<void> {
    const action = cmd.control.get("a") ?? "";
    // Only errors, unless asked (SPEC §3.5): a query and a command with `n`
    // are answered, any other command only when it fails.
    const quiet = Number(cmd.control.get("q") ?? (action === "q" || action === "hit" || cmd.control.get("n") !== undefined ? "0" : "1"));
    const ok = (r: Reply | void) => {
      if (quiet === 0) this.reply("ok", cmd, r ?? {});
    };
    const fail = (e: unknown) => {
      const code = e instanceof Failure || e instanceof DeltaError || e instanceof FieldError ? e.code : "EINVAL";
      const detail = e instanceof Error ? e.message : String(e);
      // A delta's error names the op at fault by its index (SPEC §6.1).
      const extra: [string, string][] = e instanceof DeltaError && e.i !== undefined ? [["i", String(e.i)]] : [];
      if (quiet < 2) this.reply("err", cmd, { extra, body: { code, detail } });
    };
    // A command's `ack` answers its surface's rounds, or the stream's without
    // `s` (SPEC §9.10), whether the command succeeds or fails; one that is not
    // a whole number is EINVAL, and the command is not applied.
    const given = action !== "q" ? cmd.control.get("ack") : undefined;
    const ack = given === undefined ? null : readAck(given);
    if (given !== undefined && ack === null) {
      fail(new Failure("EINVAL", "ack is a whole number from 0 to 2^53 - 1"));
      return;
    }
    const answer = () => {
      if (ack !== null) this.answer(cmd.control.get("s") ?? "", ack);
    };
    try {
      const r = this.dispatch(action, cmd, at);
      if (r instanceof Promise) {
        return r.then(
          (v) => {
            answer();
            ok(v);
          },
          (e) => {
            answer();
            fail(e);
          },
        );
      }
      answer();
      ok(r);
    } catch (e) {
      answer();
      fail(e);
    }
  }

  private reply(kind: "ok" | "err", cmd: Command, r: Reply) {
    const c = new Control().set("a", kind);
    for (const k of ["n", "s"]) {
      const v = cmd.control.get(k);
      if (v !== undefined) c.set(k, v);
    }
    c.set("re", cmd.control.get("a") ?? "");
    for (const [k, v] of r.extra ?? []) c.set(k, v);
    const message = encode(c, r.body ? this.writer.body(r.body) : "");
    // What is held goes before the reply (SPEC §9.10). The stream counts
    // from each reply to a query.
    this.flushHeld();
    if (kind === "ok" && c.get("re") === "q") this.pacer.restart("");
    this.write(message);
  }

  // --- Pacing (SPEC §9.10) ----------------------------------------------------

  /** Writes to the program's input, as typing does. */
  private write(message: string) {
    this.writing++;
    try {
      this.term.input(message, false);
    } finally {
      this.writing--;
    }
  }

  /** An event for the program (SPEC §9): paced, so that it may be held, or
   * send what is held before it. */
  private sendEvent(e: PaceEvent) {
    this.writeEvents(this.pacer.pace(performance.now(), [e]));
  }

  private writeEvents(events: PaceEvent[]) {
    if (events.length) this.write(events.map((e) => this.encodeEvent(e)).join(""));
    this.schedulePace();
  }

  /** `a=ev` with its surface, kind and element; a detail with no field is no
   * payload (SPEC §9). */
  private encodeEvent(e: PaceEvent): string {
    const c = new Control().set("a", "ev");
    if (e.s !== "") c.set("s", e.s);
    c.set("e", e.e);
    if (e.t !== "") c.set("t", e.t);
    const d = e.detail;
    const fields = d !== undefined && Object.values(d).some((v) => v != null);
    return encode(c, fields ? this.writer.body(d) : "");
  }

  /** Everything held goes now, before what the host writes next. */
  private flushHeld() {
    if (this.pacer.any()) this.writeEvents(this.pacer.flush(performance.now()));
  }

  /** An answer, `ack`, to surface `s` or "" the stream: what it releases
   * goes now. */
  private answer(s: string, ack: number) {
    const now = performance.now();
    this.pacer.answer(now, s, ack);
    this.writeEvents(this.pacer.pace(now, []));
    if (this.pacer.paced(s)) this.surfaces.get(s)?.answered(ack);
  }

  /** Pacing on or off for surface `s`, or "" the stream; off, what it held
   * goes now. */
  private setPaced(s: string, on: boolean) {
    const now = performance.now();
    this.pacer.setPaced(now, s, on);
    if (!this.pacer.paced(s)) this.surfaces.get(s)?.dropFeedback();
    this.writeEvents(this.pacer.pace(now, []));
  }

  /** The stream is paced while the screen in use asked for it (SPEC
   * §10.6). */
  private paceStream() {
    this.setPaced("", this.editPace[this.term.buffer.active.type]);
  }

  /**
   * Frames are the browser's: while a paced surface holds what its window
   * may send without an answer, each frame sends what is due, and measures
   * how long a frame is, the median of the latest, a 60 Hz frame at most
   * (HOST.md §6).
   */
  private schedulePace() {
    if (this.paceRaf || typeof requestAnimationFrame !== "function") return;
    if (this.pacer.next(performance.now()) === null) {
      this.lastFrameAt = 0;
      return;
    }
    this.paceRaf = requestAnimationFrame((t) => this.paceFrame(t));
  }

  private paceFrame(t: number) {
    this.paceRaf = 0;
    if (this.lastFrameAt && t > this.lastFrameAt) {
      this.frames = [...this.frames, t - this.lastFrameAt].slice(-15);
      const sorted = [...this.frames].sort((a, b) => a - b);
      this.pacer.frame = Math.min(sorted[sorted.length >> 1]!, DEFAULT_FRAME);
    }
    this.lastFrameAt = t;
    this.writeEvents(this.pacer.pace(performance.now(), []));
  }

  /**
   * Whatever the program reads from the terminal, a key's bytes, a paste or
   * a mouse report, goes after what is held (SPEC §9.10): the core service
   * that sends it (private in xterm.js) sends what is held first.
   */
  private orderInput() {
    const cs = (this.term as unknown as { _core?: { coreService?: DataSink & { triggerBinaryEvent?(data: string): void } } })._core?.coreService;
    if (!cs || typeof cs.triggerDataEvent !== "function") return;
    const data = cs.triggerDataEvent;
    cs.triggerDataEvent = (d: string, user?: boolean) => {
      if (!this.writing) this.flushHeld();
      data.call(cs, d, user);
    };
    const binary = cs.triggerBinaryEvent;
    if (typeof binary === "function") {
      cs.triggerBinaryEvent = (d: string) => {
        if (!this.writing) this.flushHeld();
        binary.call(cs, d);
      };
    }
  }

  // --- Commands (PROTOCOL §3-§6) -------------------------------------------

  private dispatch(action: string, cmd: Command, at?: Spot): Reply | void | Promise<Reply | void> {
    const c = cmd.control;
    switch (action) {
      case "q":
        // Answered at once, `late=1` or not: the addon is attached to its
        // terminal from the start, so it holds no query (§4). What the
        // program hears is what a `caps` event differs from (§9).
        return { body: this.hear(this.capabilities(answerIn(c.get("v")))) };
      case "hit": {
        const s = this.existing(c);
        if (s.detached) throw new Failure("EDETACHED", `surface ${s.name} is detached`);
        const cell = (key: string): number => {
          const value = c.get(key) ?? "";
          const n = Number(value);
          if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(n)) throw new Failure("EINVAL", `${key} is a whole decimal cell`);
          return n;
        };
        return { body: s.hit(cell("c"), cell("r")) };
      }
      case "doc": {
        const name = this.surfaceName(c);
        // A document that is not UTF-8 changes nothing (SPEC §3.3).
        const doc = strictText(cmd.payload);
        if (doc === null) throw new Failure("EINVAL", "payload is not UTF-8");
        const source = this.motions ? c.get("source") : undefined;
        const bound = source === undefined ? null : this.sourceOf(name, source, c);
        // Another type of surface by its name goes first (SPEC §5.6), and
        // the stage's plan with the document it was for.
        if (this.grids.has(name) || (this.motion?.isSource(name) ?? false) !== (bound !== null)) this.remove(name);
        else this.endMotion(name);
        if (bound) {
          this.defineSource(name, source!, bound, doc);
          return;
        }
        let s = this.surfaces.get(name);
        if (!s) {
          this.room();
          s = new Surface(name, this.host(), this.hostCss(), this.scheme());
          this.surfaces.set(name, s);
          // Its events count from here (SPEC §9.10).
          this.pacer.restart(name);
        }
        // A new document ends a drag under way (SPEC §9.1); d=1 ends it
        // silently, detaching the surface.
        if (c.get("d") !== "1") s.cancelDrag();
        // d=1: detached at once, for a document the program only shows (§5.5).
        // scroll: the axes it scrolls along, a bitmask; anything else is none.
        const scroll = c.get("scroll");
        s.setDocument(doc, c.get("d") === "1", scroll === "1" || scroll === "2" || scroll === "3" ? Number(scroll) : 0);
        return;
      }
      case "cells": {
        if (!this.motions || !this.paintsCells()) throw new Failure("EINVAL", "unknown action a=cells");
        const name = this.surfaceName(c);
        if (cmd.payload.length || ["c", "r", "x", "y", "w", "h"].some((k) => c.get(k) !== undefined)) throw new Failure("EINVAL", "a=cells has no size and no payload");
        if (this.grids.has(name)) return;
        if (this.surfaces.has(name) || this.drafts.has(name)) this.remove(name);
        this.room();
        this.grids.set(name, null);
        return;
      }
      case "place":
        try {
          if (this.grids.has(c.get("s") ?? "")) return this.placeCells(this.surfaceName(c), c, at);
          if (this.motions && c.get("motion") === "1") return this.placeStage(this.existing(c), c, cmd.payload, at);
          return this.place(this.existing(c), c, at);
        } catch (e) {
          at?.marker?.dispose();
          throw e;
        }
      case "hide": {
        // The document stays; the keyboard goes back to the terminal (§5.4),
        // and a drag under way ends (§9.1).
        if (this.grids.has(c.get("s") ?? "")) {
          this.unplaceCells(c.get("s")!);
          return;
        }
        const s = this.existing(c);
        s.cancelDrag();
        if (s.hasKeyboard()) s.blur();
        this.unplace(s.name);
        return;
      }
      case "delta": {
        // Checked whole first, then applied in order as one unit; the first
        // op that failed is the error (SPEC §6.1).
        const s = this.existing(c);
        const ops = readDelta(cmd.payload);
        const failed = s.delta(ops);
        this.motion?.delta(s.name, ops);
        if (failed) throw failed;
        return;
      }
      case "res": {
        const id = c.get("id");
        if (!id) throw new Failure("EINVAL", "res needs id=<name>");
        try {
          this.store.put(id, c.get("type") ?? "application/octet-stream", cmd.payload);
        } catch (e) {
          throw new Failure("EQUOTA", (e as Error).message);
        }
        return;
      }
      case "del": {
        const id = c.get("id");
        if (id !== undefined) {
          this.store.remove(id);
          return;
        }
        const name = c.get("s");
        if (name === undefined) {
          this.reset();
          return;
        }
        if (!this.surfaces.has(name) && !this.grids.has(name) && !this.drafts.has(name)) throw new Failure("ENOENT", `no surface ${name}`);
        this.remove(name);
        return;
      }
      case "detach":
        // The program is done with the surface: it reports nothing more,
        // and never takes the keyboard (§5.5). Detaching twice does nothing.
        this.existing(c).detach();
        this.endMotion(c.get("s")!);
        return;
      case "focus": {
        const s = this.existing(c);
        if (s.detached) throw new Failure("EDETACHED", `surface ${s.name} is detached`);
        if (this.motion?.isSource(s.name) || this.motion?.name === s.name) throw new Failure("EINVAL", `${s.name} takes no keyboard on a motion stage`);
        // a=focus moves the keyboard within the terminal (§10.1). From a
        // control of the page around the terminal it takes no focus, as a
        // native terminal's takes none from another window: the surface has
        // the keyboard, and the page's focus once the terminal has it.
        const now = this.focusInside();
        try {
          s.focus(c.get("t"), now);
        } catch (e) {
          throw new Failure("ENOTARGET", (e as Error).message);
        }
        // The keyboard is this surface's: one that waited elsewhere moved.
        for (const o of this.surfaces.values()) if (o !== s) o.dropWait(false);
        if (!now) this.watch();
        return;
      }
      case "blur":
        this.existing(c).blur();
        return;
      case "field":
        // Checked whole, then applied, whether the control is focused or
        // not, with nothing sent back (SPEC §6.4).
        this.existing(c).field(c.get("t"), cmd.payload);
        return;
      case "edit": {
        // The commands the program on this screen takes (SPEC §10.6); a
        // name the addon does not know is ignored. `pace` belongs to the
        // screen too: a held key's repeats are paced while it has it, and
        // a change of what it takes, or pacing turned off, sends a repeat
        // held first.
        const screen = this.term.buffer.active.type;
        const take = new Set((c.get("take") ?? "").split(",").filter((n) => (EDIT_ACTIONS as readonly string[]).includes(n)));
        const was = this.taken[screen];
        if (take.size !== was.size || [...take].some((n) => !was.has(n))) this.releaseStream();
        this.taken[screen] = take;
        this.editPace[screen] = c.get("pace") === "1";
        this.paceStream();
        return;
      }
      case "ready":
        // An answer, which changes nothing (SPEC §9.10): its `ack` answers.
        if (c.get("s") !== undefined) this.existing(c);
        return;
      case "touch":
        // The cells where a finger drags as the mouse (SPEC §9.6), on this
        // screen; no body leaves none. A drag under way goes on.
        this.touchAreas[this.term.buffer.active.type] = readTouchAreas(cmd.payload);
        return;
      case "zones": {
        // The program's input zones on this screen (SPEC §9.13), replaced
        // whole; no body leaves none. Only in a session whose query was
        // answered with `zones`.
        if (!this.zonesOn) throw new Failure("EINVAL", "a=zones needs a query answered in 0.13 with zones");
        let list: Zone[];
        try {
          list = readZones(cmd.payload);
        } catch (e) {
          throw new Failure("EINVAL", e instanceof Error ? e.message : String(e));
        }
        this.zones[this.term.buffer.active.type] = list;
        this.checkZoneCaptures();
        return;
      }
      case "menu": {
        // The program's menu (SPEC §10.7): set or left none, or a level of
        // it shown or hidden.
        const screen = this.term.buffer.active.type;
        const show = c.get("show");
        if (show !== undefined && show !== "0" && show !== "1") throw new Failure("EINVAL", "show is 0 or 1");
        if (show === "1") {
          this.shownSeq = readSeq(cmd.payload);
        } else if (show === "0") {
          this.shownSeq = null;
        } else {
          this.menus.set(screen, cmd.payload.length ? readMenu(cmd.payload) : null);
        }
        this.drawMenu();
        return;
      }
      case "":
        throw new Failure("EINVAL", "missing a=<action>");
      default:
        throw new Failure("EINVAL", `unknown action a=${action}`);
    }
  }

  /** The capabilities (SPEC §4) in version `v`, each field as its type. */
  private capabilities(v: string): Body {
    const { cellW, cellH } = this.cell();
    const scale = window.devicePixelRatio || 1;
    // A limit is an int; an embedder's Infinity is none, and left out.
    const limit = (n: number) => (Number.isFinite(n) ? Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER) : undefined);
    return {
      v,
      cellcss: { w: float(cellW), h: float(cellH) },
      scale: float(scale),
      scheme: this.scheme(),
      mod: this.keys.platform.mod,
      features: v === "0.13" ? [...FEATURES, "motion", ...(this.paintsCells() ? ["cells"] : []), ...(this.pageScrolls ? [] : ["zones"]), "keep"] : FEATURES,
      limits: { resources: limit(this.store.quota), surfaces: limit(this.opts.maxSurfaces), message: MAX_COMMAND },
      net: this.policy,
      edit: editOf(this.keys.platform),
      host: HOST,
      version: VERSION,
    };
  }

  private surfaceName(c: Control): string {
    const s = c.get("s");
    if (s === undefined) throw new Failure("EINVAL", "missing s=<surface>");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(s)) throw new Failure("EINVAL", `bad surface name ${JSON.stringify(s)}`);
    return s;
  }

  private existing(c: Control): Surface {
    const name = this.surfaceName(c);
    if (this.grids.has(name)) throw new Failure("EINVAL", `${name} is a cells surface`);
    const s = this.surfaces.get(name) ?? (this.drafts.has(name) ? this.makeSource(name) : undefined);
    if (!s) throw new Failure("ENOENT", `no surface ${name}`);
    return s;
  }

  /** Room for one surface more. */
  private room() {
    if (this.surfaces.size + this.grids.size + this.drafts.size >= this.opts.maxSurfaces) throw new Failure("EQUOTA", `at most ${this.opts.maxSurfaces} surfaces`);
  }

  // --- Motion and cells (SPEC §5.6) -----------------------------------------

  private stage(): MotionStage {
    if (this.motion) return this.motion;
    this.motion = new MotionStage({
      layer: this.ensureLayer(),
      copy: (from, layer) => this.source(from.name, layer),
      copies: this.opts.maxSurfaces,
      snapshot: () => this.snapshot(),
      emit: (e, t, detail) => {
        const s = this.motion?.name;
        if (s) this.sendEvent({ s, e, t, detail, finger: -1 });
      },
      touched: () => {
        for (const s of this.surfaces.values()) if (s.hasKeyboard()) return;
        this.term.focus();
      },
      pressed: (by) => {
        // A surface that keeps the keyboard through the press keeps it,
        // and its field its own selection (SPEC §10.1, §11).
        const held = this.holder(by);
        for (const s of this.surfaces.values()) {
          s.dropWait(true);
          s.clearSelection();
          if (!held && s.hasKeyboard()) s.blur();
        }
        if (!held) this.term.focus();
      },
      cellsHeld: () => this.cellHold !== null,
      // As from a surface: the primary button is xterm.js's own press on
      // the cells, another is its report.
      cells: (kind, e, button) => {
        // A reset takes the stage from under the press: the program hears
        // no release then, as it hears none from a surface, and xterm.js
        // lets go of the button with the mouse mode. Where it reads no
        // mouse, the terminal's own selection still ends.
        if (this.resetting && this.term.modes.mouseTrackingMode !== "none") return;
        if (button === 0) this.pressCells(kind, e, e.clientX, e.clientY);
        else this.reportMouse(kind, e, e.clientX, e.clientY, button, true);
      },
      background: () => palette(this.term.options.theme).bg,
      leave: (el) => this.pool.leaving.out(el),
    });
    this.spares(this.motion.layer, SPARE_SOURCES);
    return this.motion;
  }

  /** `a=doc` with `source`: the document `doc`, for the stage's views. */
  private defineSource(name: string, stage: string, { cols, rows, generation }: { cols: number; rows: number; generation: number }, doc: string) {
    const s = this.surfaces.get(name);
    if (s) {
      const { cellW, cellH } = this.cell();
      s.setDocument(doc);
      s.setSize(cols, rows, cellW, cellH);
    } else {
      if (!this.drafts.has(name)) {
        this.room();
        this.pacer.restart(name);
      }
      this.drafts.set(name, { html: doc, cols, rows });
    }
    this.stage().bind(name, stage, generation, () => this.makeSource(name));
    this.expectSources();
  }

  /** The surface of a source that has none yet. */
  private makeSource(name: string): Surface {
    const { html, cols, rows } = this.drafts.get(name)!;
    this.drafts.delete(name);
    this.expectSources();
    const { cellW, cellH } = this.cell();
    const s = this.source(name, this.stage().layer);
    this.surfaces.set(name, s);
    s.setDocument(html);
    s.setSize(cols, rows, cellW, cellH);
    this.stage().made(s);
    return s;
  }

  /** A surface of the stage's: the program hears nothing of it. */
  private source(name: string, layer: HTMLElement): Surface {
    return new Surface(name, { ...this.host(), layer, event: () => {} }, this.hostCss(), this.scheme());
  }

  /** Whether the cells are elements, whose painted rows can be copied:
   * xterm.js's DOM renderer, before it opens too, not its WebGL one. */
  private paintsCells(): boolean {
    const screen = this.term.element?.querySelector(".xterm-screen");
    return !screen || screen.querySelector(":scope > .xterm-rows") !== null;
  }

  /** The cells as they are painted, with what is selected of them. */
  private snapshot(): HTMLElement | null {
    const parts = this.term.element?.querySelectorAll(".xterm-screen > .xterm-rows, .xterm-screen > .xterm-selection");
    if (!parts?.length) return null;
    const out = document.createElement("div");
    out.setAttribute("aria-hidden", "true");
    out.append(...Array.from(parts, (p) => p.cloneNode(true)));
    return out;
  }

  /** What a source (`a=doc` with `source`) is: its size, and which document
   * of its stage it is bound to. */
  private sourceOf(name: string, stage: string, c: Control): { cols: number; rows: number; generation: number } {
    const owner = this.surfaces.get(stage);
    if (!owner || stage === name || owner.detached || this.motion?.isSource(stage)) throw new Failure("EINVAL", "source names an attached document of another surface");
    const { cols, rows } = fixedSize(c);
    this.drawable(cols, rows);
    return { cols, rows, generation: owner.generation };
  }

  /** What a stage or a source may be as drawn, in the display's pixels. */
  private drawable(cols: number, rows: number) {
    const { cellW, cellH } = this.cell();
    const scale = window.devicePixelRatio || 1;
    if (cols * cellW * rows * cellH * scale * scale > MAX_PIXELS) throw new Failure("EINVAL", "more pixels than a stage draws");
  }

  /** `a=place` with `motion=1`: checked whole before anything changes. */
  private placeStage(s: Surface, c: Control, payload: Uint8Array, at?: Spot): Reply {
    const stage = this.stage();
    const bad = (why: string) => new Failure("EINVAL", why);
    if (stage.isSource(s.name)) throw bad(`${s.name} is a source`);
    if (s.detached) throw bad(`${s.name} is detached`);
    if (stage.name !== null && stage.name !== s.name) throw bad(`${stage.name} is the stage`);
    const { cols, rows } = fixedSize(c);
    if (c.get("C") !== "1" || c.get("b") === "1" || ["x", "y", "w", "h"].some((k) => c.get(k) !== undefined)) throw bad("a stage has C=1 and no window");
    this.drawable(cols, rows);
    const spot = at ?? this.cursorSpot();
    if (spot.kind !== "alt" || spot.col || spot.row || !this.onScreen(spot)) {
      if (!at) spot.marker?.dispose();
      throw bad("a stage is at the top left of the alternate screen");
    }
    let plan: Plan;
    try {
      plan = readPlan(payload, {
        source: (name) => stage.boundTo(name, s.name, s.generation),
        cells: (name) => this.cellsOn(name, cols, rows),
      });
    } catch (e) {
      throw e instanceof PlanError ? bad(e.message) : e;
    }
    if (stage.name === s.name && plan.rev <= stage.rev) throw bad(`rev ${plan.rev} is not past ${stage.rev}`);
    const reply = this.place(s, c, spot, true);
    const { cellW, cellH } = this.cell();
    stage.place(s.name, cols * cellW, rows * cellH, s.stackZ);
    stage.install(plan);
    return reply;
  }

  /** The stage's motion ends, if `name` is the stage. */
  private endMotion(name: string) {
    if (this.motion?.name !== name) return;
    this.motion.end();
    const p = this.placements.get(name);
    if (p) this.position(p);
  }

  /** Lets frames be made ahead in `layer`, as many as the program shows it
   * has use for (`Frames`). */
  private spares(layer: HTMLElement, most: number) {
    this.pool.allow(layer, Math.min(most, this.opts.spareFrames), () => frameSpec({ ...this.host(), layer }, this.hostCss(), this.scheme()));
  }

  /** The stage's sources that have no surface yet may all come at once. */
  private expectSources() {
    if (this.motion) this.pool.expect(this.motion.layer, this.drafts.size);
  }

  /** The session speaks no 0.13 any more, or the program's surfaces go. */
  private dropMotion() {
    const motion = this.motion;
    if (motion?.name) this.endMotion(motion.name);
    for (const name of [...this.surfaces.keys(), ...this.drafts.keys()]) if (motion?.isSource(name)) this.remove(name);
    for (const name of [...this.grids.keys()]) this.remove(name);
    if (motion) this.pool.drop(motion.layer);
    motion?.dispose();
    this.motion = null;
  }

  private placeCells(name: string, c: Control, at?: Spot): Reply {
    const { cols, rows } = gridSize(c);
    const spot = at ?? this.cursorSpot();
    this.unplaceCells(name, false);
    const grid: Grid = { spot, cols, rows, gone: spot.marker?.onDispose(() => this.unplaceCells(name)) };
    this.grids.set(name, grid);
    if (spot.marker?.isDisposed) this.unplaceCells(name);
    else if (spot.alt !== undefined && !this.onScreen(spot)) this.remove(name);
    if (!at && c.get("C") !== "1") this.moveCursorBelow(rows);
    return { extra: [["c", String(cols)], ["r", String(rows)]] };
  }

  /** The cells surface keeps its name and loses its place. A plan that shows
   * it goes on with its source, until `released` is false: placed again, it
   * is where it was until the next plan. */
  private unplaceCells(name: string, released = true) {
    const grid = this.grids.get(name);
    if (grid) {
      this.grids.set(name, null);
      grid.gone?.dispose();
      grid.spot.marker?.dispose();
    }
    if (released) this.motion?.release(name);
  }

  /** Where the cells surface `name` is on a stage of `cols` by `rows`. */
  private cellsOn(name: string, cols: number, rows: number): Rect | null {
    const g = this.grids.get(name);
    if (!g || g.spot.kind !== "alt" || !this.onScreen(g.spot) || g.spot.col + g.cols > cols || g.spot.row + g.rows > rows) return null;
    const { cellW, cellH } = this.cell();
    return [g.spot.col * cellW, g.spot.row * cellH, g.cols * cellW, g.rows * cellH];
  }

  /** Whether the alternate screen a place was made on still shows. */
  private onScreen(spot: Spot): boolean {
    return this.term.buffer.active.type === "alternate" && spot.alt === this.altScreens;
  }

  /** `at`: where it was held in a batch (`hold`), not where the cursor is
   * now; the cursor moved then. */
  private place(s: Surface, c: Control, at?: Spot, motion = false): Reply {
    if (this.motion?.isSource(s.name)) throw new Failure("EINVAL", `${s.name} is a source`);
    const { cellW, cellH } = this.cell();
    const { cols, rows, auto, win, z } = this.measure(c, (cols) => at?.rows ?? s.contentRows(cols, cellW, cellH));
    s.autoRows = auto;
    if (!motion) this.endMotion(s.name);
    s.setSize(cols, rows, cellW, cellH, win);
    s.setZ(z);
    this.unplace(s.name, motion);
    // What the program hears (SPEC §5.2): `p`, `f` and `v` belong to the
    // surface, 1 on and 0 off, held until sent again; anything else is as
    // if absent.
    const flag = (k: string) => (c.get(k) === "1" ? true : c.get(k) === "0" ? false : undefined);
    s.presses = flag("p") ?? s.presses;
    s.fits = flag("f") ?? s.fits;
    const hover = flag("v");
    if (hover !== undefined) s.setHover(hover);
    // `pace` (SPEC §9.10), in a 0.11 session.
    const pace = flag("pace");
    if (pace !== undefined) this.setPaced(s.name, pace);
    // Fit counts from the placement's own rows. The placement keeps its
    // size: re-placing is the program's to do.
    s.setFit(s.fits ? rows : null);
    // View (SPEC §9.5): its first goes out once drawn, if it differs from
    // what the program last heard.
    s.beginPlacement();
    // `keep` is the placement's, as `z` is (SPEC §5.2): any value but 1 is
    // as none.
    s.setKeep(c.get("keep") === "1");

    const spot = at ?? this.cursorSpot();
    const p: Placement = { surface: s, kind: spot.kind, col: spot.col, row: spot.row, marker: spot.marker, disposables: [], motion };
    // Scrolled out of the scrollback: the placement dies (PROTOCOL §4).
    if (p.marker) p.disposables.push(p.marker.onDispose(() => this.unplace(s.name)));
    this.placements.set(s.name, p);
    const buf = this.term.buffer.active;
    // Held in a batch, its line or its screen may have gone before the
    // batch ended, and it with them.
    if (p.marker?.isDisposed) this.unplace(s.name);
    else if (spot.alt !== undefined && (buf.type !== "alternate" || spot.alt !== this.altScreens)) this.remove(s.name);
    else this.position(p);

    if (!at && c.get("C") !== "1") this.moveCursorBelow(win.h);
    return { extra: [["c", String(cols)], ["r", String(rows)]] };
  }

  /** A placement's size, window and z (SPEC §5.2), as its command gives
   * them; `contentRows` lays the document out for `r=auto`. */
  private measure(c: Control, contentRows: (cols: number) => number) {
    const cols = Number(c.get("c"));
    if (c.get("c") === undefined || !Number.isInteger(cols)) throw new Failure("EINVAL", "place needs c=<cols>");
    if (cols < 1 || cols > 1000) throw new Failure("EINVAL", "c out of range");
    const r = c.get("r");
    const auto = r === undefined || r === "auto";
    const rows = auto ? contentRows(cols) : Number(r);
    if (!Number.isInteger(rows) || rows < 1 || rows > 1000) throw new Failure("EINVAL", "r out of range");
    // The window: the part of the surface the placement shows (§5.2).
    const cell = (k: string, d: number) => {
      const v = c.get(k);
      if (v === undefined) return d;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) throw new Failure("EINVAL", `bad ${k}`);
      return n;
    };
    const x = cell("x", 0);
    const y = cell("y", 0);
    const win = { x, y, w: cell("w", cols - x), h: cell("h", rows - y) };
    if (win.w < 1 || win.h < 1 || x + win.w > cols || y + win.h > rows) {
      throw new Failure("EINVAL", "the window is not inside the surface");
    }
    // Stacking (SPEC §5.2): z, then the order the surfaces were created in,
    // which is the boxes' order in the layer.
    const z = c.get("z") === undefined ? 0 : Number(c.get("z"));
    if (!Number.isInteger(z) || z < -1000 || z > 1000) throw new Failure("EINVAL", "z is an integer from -1000 to 1000");
    return { cols, rows, auto, win, z };
  }

  /** The cursor's cell now, where a placement goes. */
  private cursorSpot(): Spot {
    const buf = this.term.buffer.active;
    const at: Spot = { kind: buf.type === "normal" ? "normal" : "alt", col: buf.cursorX, row: buf.cursorY };
    if (buf.type === "alternate") at.alt = this.altScreens;
    if (at.kind === "normal") {
      const marker = this.term.registerMarker(0);
      if (marker) at.marker = marker;
      else at.kind = "alt";
    }
    return at;
  }

  /** As the native host: index `rows` times, then carriage return. */
  private moveCursorBelow(rows: number) {
    // Private, as the official image addon does it (addon-image ImageStorage.ts:230).
    const core = (this.term as unknown as { _core?: { _inputHandler?: { lineFeed(): void }; buffer?: { x: number } } })._core;
    const ih = core?._inputHandler;
    if (ih && core?.buffer) {
      for (let i = 0; i < rows; i++) ih.lineFeed();
      core.buffer.x = 0;
    }
  }

  /** Puts every placed surface where its cells are now. */
  private reposition() {
    for (const p of this.placements.values()) this.position(p);
  }

  private position(p: Placement) {
    const { cellW, cellH } = this.cell();
    const s = p.surface;
    if (p.motion && this.motion?.name === s.name) {
      // The stage shows its plan in place of its document.
      s.park();
      return;
    }
    let row = p.row;
    if (p.kind === "normal") {
      const buf = this.term.buffer.active;
      if (buf.type !== "normal" || !p.marker || p.marker.line < 0) {
        s.hide();
        return;
      }
      row = p.marker.line - buf.viewportY;
    }
    if (row + s.win.h <= 0 || row >= this.term.rows) {
      s.hide();
      return;
    }
    s.setSize(s.cols, s.rows, cellW, cellH, s.win);
    s.show(Math.round(p.col * cellW), row * cellH);
  }

  private unplace(name: string, motion = false) {
    const p = this.placements.get(name);
    if (!p) return;
    this.placements.delete(name);
    if (!motion) this.endMotion(name);
    for (const d of p.disposables) d.dispose();
    p.marker?.dispose();
    p.surface.setFit(null);
    p.surface.endPlacement();
    this.handedLost(p.surface);
    p.surface.park();
  }

  private remove(name: string) {
    if (this.grids.has(name)) {
      this.unplaceCells(name);
      this.grids.delete(name);
      return;
    }
    this.unplace(name);
    this.drafts.delete(name);
    this.expectSources();
    this.motion?.forget(name);
    const s = this.surfaces.get(name);
    if (s && this.pointerIn === s) this.pointerIn = null;
    if (s && this.holding?.s === s) this.holding.s = null;
    if (s) this.handedLost(s);
    s?.destroy();
    this.surfaces.delete(name);
    this.pacer.forget(name);
  }

  private reset() {
    this.cellTouch?.cancelSwipe();
    this.dropMotion();
    for (const name of Array.from(this.surfaces.keys())) this.remove(name);
    for (const h of this.held) h.at?.marker?.dispose();
    this.held = [];
  }

  private onBufferChange(type: "normal" | "alternate") {
    this.cellTouch?.cancelSwipe(undefined, true);
    // A screen change cuts what a zone captured (SPEC §9.13), and leaving
    // the alternate screen drops its zones.
    this.cutZones();
    if (type === "normal") this.zones.alternate = [];
    if (type === "alternate") this.altScreens++;
    for (const p of Array.from(this.placements.values())) {
      // Surfaces placed on the alternate screen die with it (PROTOCOL §4).
      if (p.kind === "alt" && type === "normal") this.remove(p.surface.name);
    }
    for (const [name, g] of [...this.grids]) if (g?.spot.kind === "alt" && type === "normal") this.remove(name);
    // Leaving the alternate screen drops the commands taken, the touch
    // areas and the menu there, and any change hides the level shown (SPEC
    // §9.6, §10.6, §10.7).
    if (type === "normal") {
      this.taken.alternate.clear();
      this.editPace.alternate = false;
      this.touchAreas.alternate = [];
    }
    // A switch of screen sends a repeat held first, and the stream is
    // paced as the screen now in use asks (SPEC §9.10).
    this.releaseStream();
    this.paceStream();
    this.menus.change(type);
    this.shownSeq = null;
    this.drawMenu();
    this.reposition();
  }

  // --- Geometry and look ---------------------------------------------------

  /** The run of clicks the last click was in (SurfaceHost.clickCount). */
  private clickRun: { surface: string; el: Element; base: number } | null = null;

  private host(): SurfaceHost {
    return {
      layer: this.ensureLayer(),
      frames: this.pool,
      store: this.store,
      speaks013: () => this.version === "0.13",
      speaks012: () => this.version !== "0.11",
      pointerKind: (kind) => {
        this.cellBy = kind;
        this.pointerKind(kind);
      },
      event: (surface, kind, target, detail, mark, follows) => {
        const finger = detail?.finger;
        this.sendEvent({ s: surface, e: kind, t: target, detail, finger: typeof finger === "number" ? finger : -1, marks: mark && [mark], follows });
      },
      paced: (surface) => this.pacer.paced(surface),
      browserKey: (e) => this.browserKey(e),
      copyKey: (e) => this.copyKey(e),
      writeClipboard: (text) => void navigator.clipboard?.writeText(text).catch(() => {}),
      readClipboard: () => navigator.clipboard?.readText().catch(() => null) ?? Promise.resolve(null),
      pressed: (keep) => {
        if (keep !== null) this.term.clearSelection();
        for (const [name, s] of this.surfaces) if (name !== keep) s.clearSelection();
      },
      key: (e) => this.terminalKey(e),
      encodeKey: (e) => {
        // What xterm.js sends for the key, kept from the program: its
        // keyboard handling ends in the core service's triggerDataEvent,
        // which is private.
        const cs = (this.term as unknown as { _core?: { coreService?: DataSink } })._core?.coreService;
        if (typeof cs?.triggerDataEvent !== "function") return null;
        let data = "";
        const own = Object.prototype.hasOwnProperty.call(cs, "triggerDataEvent");
        const prev = cs.triggerDataEvent;
        cs.triggerDataEvent = (d: string) => void (data += d);
        this.encoding = true;
        try {
          this.terminalKey(e);
        } finally {
          this.encoding = false;
          if (own) cs.triggerDataEvent = prev;
          else delete (cs as { triggerDataEvent?: unknown }).triggerDataEvent;
        }
        return data;
      },
      keys: this.keys,
      command: (e) => this.command(e, true),
      typed: (e) => this.menuKey(e),
      sendKey: (data) => {
        const cs = (this.term as unknown as { _core: { coreService: DataSink } })._core.coreService;
        this.throughTerminal(() => cs.triggerDataEvent(data, true));
      },
      focusTerminal: () => {
        if (this.forwarding) this.focusAfter = true;
        else this.term.focus();
      },
      held: () => this.holder("touch") !== null,
      clicked: (name, kept) => {
        for (const [n, s] of this.surfaces) {
          if (n === name) continue;
          s.dropWait(true);
          // The browser moves no focus for this click, so the surface that
          // has the keyboard does not see it leave: it gives it back here.
          if (kept && s.hasKeyboard()) s.blur();
        }
      },
      policy: this.policy,
      fonts: this.fonts,
      pageScrolls: this.pageScrolls,
      scrollPage: (dx, dy) => this.scrollPage(dx, dy),
      stopEdgeScroll: () => this.term.buffer.active.type === "alternate" && this.term.modes.mouseTrackingMode === "none",
      wheelGesture: (surface, axis, decide) => {
        const now = performance.now();
        const g = this.gesture;
        const recent = g !== null && now - g.at < GESTURE_MS;
        const routes = recent && g.surface === surface ? g.routes : {};
        const previous = recent ? g.routes[axis] : undefined;
        const route = routes[axis] ?? (previous === "terminal" ? previous : decide());
        routes[axis] = route;
        this.gesture = { surface, routes, at: now };
        return route;
      },
      wheelTaken: (surface, decide) => {
        const now = performance.now();
        const g = this.gesture;
        if (g !== null && now - g.at < GESTURE_MS) {
          g.at = now;
          return g.surface === surface && g.taken === true;
        }
        const taken = decide();
        this.gesture = { surface, routes: {}, at: now, taken };
        return taken;
      },
      // A hyperlink (SPEC §9) goes where xterm.js sends an OSC 8 one: the
      // terminal's linkHandler, or its confirm-then-open default, and only
      // for http and https unless the handler allows other schemes.
      // The platform counts clicks (MouseEvent.detail), by the user's own
      // settings; a run is kept to one element of one surface (SPEC §9).
      clickCount: (surface, el, detail) => {
        if (detail < 1) {
          this.clickRun = null;
          return 1;
        }
        const r = this.clickRun;
        if (detail === 1 || !r || r.surface !== surface || r.el !== el) this.clickRun = { surface, el, base: detail };
        return detail - this.clickRun!.base + 1;
      },
      hyperlink: (kind, e, url, box) => {
        const handler = this.term.options.linkHandler;
        if (!handler?.allowNonHttpProtocols) {
          try {
            if (!["http:", "https:"].includes(new URL(url).protocol)) return;
          } catch {
            return;
          }
        }
        const range = this.cellRange(box);
        if (kind === "activate") {
          if (handler) handler.activate(e, url, range);
          else openAfterConfirm(url);
        } else if (kind === "hover") handler?.hover?.(e, url, range);
        else handler?.leave?.(e, url, range);
      },
      // Replayed on the terminal's screen, where xterm handles it as its own:
      // scrollback, or mouse reports on the alternate screen.
      wheel: (e, x, y) => this.forwardWheel(e, x, y),
      cells: (kind, e, x, y, button) => this.pressCells(kind, e, x, y, button),
      tracksMouse: () => this.term.modes.mouseTrackingMode !== "none",
      cellPointer: (e, frame) => this.relayCellPointer(e, frame),
      pointerMove: (x, y, e) => this.pointerMove(x, y, e),
      pointerPress: (s, alt) => this.pointerPress(s, alt),
      pointerRelease: (x, y, e) => this.pointerRelease(x, y, e),
      modsKey: (e) => this.modsKey(e),
      touchCells: (e, frame) => this.touchCells(e, frame),
      zoneWheel: (e, x, y, surfaceTakes) => this.zoneWheel(e, x, y, surfaceTakes),
      cellGesture: (a, b, keys) => (keys.altKey ? null : this.cellGesture(a, b)),
      touchBelow: (x, y, above) => this.below(x, y, above),
      touchAbove: (x, y, below) => this.above(x, y, below),
      touchHanded: () => this.fingersHave(),
      reportMouse: (kind, e, x, y, button, giveKeyboard) => this.reportMouse(kind, e, x, y, button, giveKeyboard),
    };
  }

  /**
   * A key through xterm.js's own keyboard handling, so it is encoded the
   * way the program asked: DECCKM, modifyOtherKeys, the kitty keyboard
   * protocol. A printable key xterm.js leaves to keypress (legacy input)
   * gets one.
   */
  private terminalKey(e: KeyboardEvent) {
    const ta = this.term.textarea;
    if (!ta) return;
    const core = (this.term as unknown as { _core?: {
      coreService?: DataSink;
      _keyboardService?: { useKitty: boolean; useWin32InputMode: boolean };
    } })._core;
    const init = {
      key: e.key,
      code: e.code,
      location: e.location,
      repeat: e.repeat,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      shiftKey: e.shiftKey,
      metaKey: e.metaKey,
      keyCode: e.keyCode,
      which: e.which,
      bubbles: true,
      cancelable: true,
    };
    this.throughTerminal(() => {
      const ev = new KeyboardEvent(e.type, init);
      ta.dispatchEvent(ev);
      if (e.type !== "keydown" || ev.defaultPrevented) return;
      if (e.key === "ContextMenu" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey &&
          !core?._keyboardService?.useKitty &&
          !core?._keyboardService?.useWin32InputMode && !this.browserKey(e)) {
        core?.coreService?.triggerDataEvent("\x1b[29~", true);
      } else if ([...e.key].length === 1) {
        const c = e.key.codePointAt(0)!;
        ta.dispatchEvent(new KeyboardEvent("keypress", { ...init, charCode: c, keyCode: c, which: c }));
      }
    });
  }

  /** Something a surface sends through the terminal (a key, or what one
   * stands for). xterm.js focuses the terminal on every keyup; the surface
   * keeps the keyboard, so its focus does nothing meanwhile, and a surface
   * the program blurs meanwhile gives the keyboard back once it is
   * through. */
  private throughTerminal(fn: () => void) {
    const ta = this.term.textarea;
    if (ta) Object.defineProperty(ta, "focus", { value: () => {}, configurable: true });
    this.forwarding = true;
    try {
      fn();
    } finally {
      if (ta) delete (ta as { focus?: unknown }).focus;
      this.forwarding = false;
      if (this.focusAfter) {
        this.focusAfter = false;
        this.term.focus();
      }
    }
  }

  private cellTouch: Touch | null = null;
  private pageScrollBound = false;

  /** Whether the page scrolls, not the terminal (the `scroll` option). */
  private get pageScrolls(): boolean {
    return this.opts.scroll === "page";
  }

  /**
   * Wheels and touches on the cells left to the browser, which scrolls the
   * page (`scroll: "page"`): they stop at the terminal's element, before
   * xterm.js, which would take them for its scrollback and cancel the
   * browser's scroll. Nothing here cancels it.
   */
  private bindPageScroll(el: HTMLElement) {
    if (this.pageScrollBound) return;
    this.pageScrollBound = true;
    const stop = (e: Event) => {
      if (!this.motion?.contains(e.target)) e.stopPropagation();
    };
    for (const type of ["wheel", "touchstart", "touchmove", "touchend", "touchcancel"]) {
      el.addEventListener(type, stop, { capture: true, passive: true });
      this.disposables.push({ dispose: () => el.removeEventListener(type, stop, { capture: true }) });
    }
  }

  /** Scrolls what scrolls the terminal's page: its nearest ancestor that
   * scrolls, or the document. */
  private scrollPage(dx: number, dy: number) {
    let el = this.term.element?.parentElement ?? null;
    for (; el; el = el.parentElement) {
      const o = getComputedStyle(el).overflowY;
      if (/auto|scroll/.test(o) && el.scrollHeight > el.clientHeight) break;
    }
    (el ?? document.scrollingElement ?? document.documentElement).scrollBy(dx, dy);
  }

  private cellWheelBound = false;

  /** A wheel over the cells begins or goes on with a gesture of the
   * terminal's: a document that scrolls under the pointer as the terminal
   * scrolls takes none of it (`wheelGesture`). */
  private bindCellWheel(el: HTMLElement) {
    if (this.cellWheelBound) return;
    this.cellWheelBound = true;
    const wheel = (ev: Event) => {
      const e = ev as WheelEvent;
      // A modified wheel a zone takes goes no further (SPEC §9.13): not to
      // xterm.js's scrollback or mouse reports.
      if (!this.forwarded.has(e) && this.zoneWheel(e, e.clientX, e.clientY, undefined, !!this.motion?.contains(e.target))) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (!e.isTrusted) return;
      const { deltaX, deltaY } = e;
      const axis = Math.abs(deltaX) > Math.abs(deltaY) ? "x" : "y";
      const now = performance.now();
      const g = this.gesture;
      const routes = g?.surface === "" && now - g.at < GESTURE_MS ? g.routes : {};
      routes[axis] = "terminal";
      this.gesture = { surface: "", routes, at: now };
    };
    el.addEventListener("wheel", wheel, { capture: true, passive: false });
    this.disposables.push({ dispose: () => el.removeEventListener("wheel", wheel, { capture: true }) });
  }

  // --- Input over cells (SPEC §9.13) -----------------------------------------

  /** Where zone events go: the terminal's stream, with `t` the zone. They
   * count in it, and are never held (§9.10). */
  private readonly zoneOut: ZoneOut = {
    emit: (kind, id, detail) => this.sendEvent({ s: "", e: kind, t: id, detail, finger: -1 }),
    cell: (x, y) => this.screenCell(x, y, false),
    origin: () => {
      const r = this.term.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
      return [r?.left ?? 0, r?.top ?? 0];
    },
    frame: (f) => requestAnimationFrame(f),
    cancelFrame: (n) => cancelAnimationFrame(n),
  };

  /** Zones take input only as touch areas do (§9.6): while the program
   * reads the mouse and the screen, not its scrollback, is shown. */
  private zonesLive(): boolean {
    const t = this.term;
    const b = t.buffer.active;
    return this.zonesOn && t.modes.mouseTrackingMode !== "none" && !t.options.mouseEventsRequireAlt && b.viewportY === b.baseY;
  }

  /** The zones of the screen shown. */
  private activeZones(): Zone[] {
    return this.zones[this.term.buffer.active.type];
  }

  /** A swipe a zone takes, begun at a cell: its moves, lift and cut. */
  private zoneSwipeOf(zone: Zone, col: number, row: number): Swipe {
    this.zoneSwipe?.cut();
    const sw = new ZoneSwipe(zone.id, [col, row], "touch", this.zoneOut);
    this.zoneSwipe = sw;
    const swipe: Swipe = (phase, dx, dy, velocity) => {
      if (phase === "update") return sw.update(dx, dy);
      if (phase === "end") sw.end(dx, dy, velocity);
      else sw.cut();
      if (this.zoneSwipe === sw) this.zoneSwipe = null;
    };
    swipe.zone = true;
    return swipe;
  }

  /**
   * Two fingers that began at `a` and `b`, points of the page, in one zone
   * that asks for gestures (SPEC §9.13): its gesture once it starts. Over a
   * surface, only where no element there asks for gestures.
   */
  private cellGesture(a: [number, number], b: [number, number]): CellGesture | null {
    if (!this.zonesLive()) return null;
    const cellOf = (p: [number, number]) => this.screenCell(p[0], p[1], false);
    const [ca, ra] = cellOf(a);
    const [cb, rb] = cellOf(b);
    const zone = zoneAt(this.activeZones(), ca, ra, "gesture");
    if (!zone || zoneAt(this.activeZones(), cb, rb, "gesture")?.id !== zone.id) return null;
    const g = new ZoneGesture(zone.id, this.zoneOut);
    return {
      start: (points, mods) => {
        // A zone that no longer asks has nothing to start.
        if (!this.zonesLive() || !stillAsks(this.activeZones(), g.id, "gesture")) return g.discard();
        this.zoneGest?.end(true);
        this.zoneGest = g;
        g.start(points, mods);
      },
      move: (points) => g.move(points),
      end: (cut) => {
        g.end(cut);
        if (this.zoneGest === g) this.zoneGest = null;
      },
      joins: (x, y) => {
        const [c, r] = this.screenCell(x, y, false);
        return zoneAt(this.activeZones(), c, r, "gesture")?.id === g.id;
      },
    };
  }

  /**
   * A wheel at a point of the page: whether a zone takes it (SPEC §9.13).
   * Without phases, a burst is the wheels that keep coming within 150 ms
   * with the same modifiers and precision: its first decides its owner, a
   * zone or none, and the rest keep it, over a surface or a stage that
   * opens beneath too. A zone that goes away drains the rest of its burst.
   * A new burst is hit-tested: a stage (`onStage`) and a surface's element
   * that asks for the wheel (`surfaceTakes`) keep theirs, and elsewhere a
   * zone takes it where it asks for exactly the modifiers held. What a zone
   * takes is summed and sent at most once a frame, never across zones,
   * modifiers or kinds.
   */
  private zoneWheel(e: WheelEvent, x: number, y: number, surfaceTakes?: () => boolean, onStage = false): boolean {
    const mods = modBits(e) ?? 0;
    const kind = precise(e);
    const now = performance.now();
    const l = this.zoneLatch;
    if (l && now - l.at < GESTURE_MS && l.mods === mods && l.precise === kind) {
      l.at = now;
      if (l.id === null) return false;
      if (!l.drain && (!this.zonesLive() || !stillAsks(this.activeZones(), l.id, ["wheel", mods]))) {
        this.sendZoneWheel();
        l.drain = true;
      }
      if (l.drain) return true;
      return this.takeWheel(l.id, e, x, y, mods, kind);
    }
    let id: string | null = null;
    if (mods !== 0 && !onStage && this.zonesLive() && !surfaceTakes?.()) {
      const [c, r] = this.screenCell(x, y, false);
      const t = this.term;
      if (c >= 0 && r >= 0 && c < t.cols && r < t.rows) id = zoneAt(this.activeZones(), c, r, ["wheel", mods])?.id ?? null;
    }
    this.zoneLatch = { id, mods, precise: kind, at: now, drain: false };
    return id !== null && this.takeWheel(id, e, x, y, mods, kind);
  }

  private takeWheel(id: string, e: WheelEvent, x: number, y: number, mods: number, kind: boolean): boolean {
    const zone = this.activeZones().find((z) => z.id === id)!;
    const { cellW, cellH } = this.cell();
    const [ux, uy] = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? [cellW, cellH] : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? [zone.w * cellW, zone.h * cellH] : [1, 1];
    let w = this.zoneWheelIn;
    if (w && (w.id !== id || w.mods !== mods || w.precise !== kind)) {
      this.sendZoneWheel();
      w = null;
    }
    if (!w) w = this.zoneWheelIn = { id, dx: 0, dy: 0, mods, precise: kind, c: 0, r: 0, raf: 0 };
    w.dx += e.deltaX * ux;
    w.dy += e.deltaY * uy;
    [w.c, w.r] = this.screenCell(x, y, true);
    this.pointerKind("mouse");
    if (!w.raf) w.raf = requestAnimationFrame(() => this.sendZoneWheel());
    return true;
  }

  private sendZoneWheel() {
    const w = this.zoneWheelIn;
    if (!w) return;
    this.zoneWheelIn = null;
    if (w.raf) cancelAnimationFrame(w.raf);
    if (!w.dx && !w.dy) return;
    const px = (n: number) => float(Math.round(n * 100) / 100);
    this.zoneOut.emit("wheel", w.id, { c: w.c, r: w.r, pointer: "mouse", mods: w.mods, precise: w.precise, dx: px(w.dx), dy: px(w.dy) });
  }

  /** What a zone captured whose zone no longer asks for it is cut; one
   * moved keeps it (SPEC §9.13). */
  private checkZoneCaptures() {
    const list = this.activeZones();
    if (this.zoneSwipe && !stillAsks(list, this.zoneSwipe.id, "swipe")) {
      this.zoneSwipe.cut();
      this.zoneSwipe = null;
    }
    if (this.zoneGest && !stillAsks(list, this.zoneGest.id, "gesture")) {
      this.zoneGest.end(true);
      this.zoneGest = null;
    }
    const l = this.zoneLatch;
    if (l?.id && !l.drain && !stillAsks(list, l.id, ["wheel", l.mods])) {
      this.sendZoneWheel();
      l.drain = true;
    }
  }

  /** A screen change, losing mouse reporting or the focus, or the
   * platform's cancel: each capture is cut once, and the rest of its input
   * drained (SPEC §9.13). */
  private cutZones() {
    this.zoneSwipe?.cut();
    this.zoneSwipe = null;
    this.zoneGest?.end(true);
    this.zoneGest = null;
    this.sendZoneWheel();
    if (this.zoneLatch?.id) this.zoneLatch.drain = true;
  }

  /** A terminal reset or the loss of negotiation: the lists go, and what
   * was captured is dropped unsaid. */
  private discardZones() {
    this.zones.normal = [];
    this.zones.alternate = [];
    this.zoneSwipe?.discard();
    this.zoneSwipe = null;
    this.zoneGest?.discard();
    this.zoneGest = null;
    if (this.zoneWheelIn?.raf) cancelAnimationFrame(this.zoneWheelIn.raf);
    this.zoneWheelIn = null;
    // The rest of a burst a zone took is drained, not replayed.
    if (this.zoneLatch?.id) this.zoneLatch.drain = true;
  }

  /** The kind of pointer the program last heard of (`pointer`, SPEC §9):
   * "" before the session's first press, touch or scroll. */
  private lastPointer = "";
  private pointerBound = false;
  /** A pen's primary press on the cells that the addon replays as the
   * mouse: its pointer, and where and how it last was. */
  private penHold: { pointer: number; x: number; y: number; e: MouseLike } | null = null;
  /** Until when a trusted mouse event on the terminal is a pen's
   * compatibility event. */
  private penQuiet = 0;
  private penBound = false;

  /** Presses, touches and scrolls over the cells say what kind of pointer
   * the user has, before the terminal handles them. A move alone
   * says nothing: platforms make mouse moves of touches. A wheel the
   * addon makes of a touch (isTrusted false) is no mouse. */
  private bindPointerKind() {
    const el = this.term.element;
    if (this.pointerBound || !el) return;
    this.pointerBound = true;
    const down = (e: PointerEvent) => this.pointerKind(e.pointerType || "mouse");
    const wheel = (e: WheelEvent) => {
      if (e.isTrusted) this.pointerKind("mouse");
    };
    el.addEventListener("pointerdown", down, true);
    el.addEventListener("wheel", wheel, { capture: true, passive: true });
    this.disposables.push({
      dispose: () => {
        el.removeEventListener("pointerdown", down, true);
        el.removeEventListener("wheel", wheel, { capture: true });
      },
    });
  }

  /**
   * A pen on the cells while the program reads the mouse: its primary
   * press, moves and release, replayed as the mouse's primary button, as
   * a finger in a touch area is (SPEC §9.6). A platform may make no
   * mouse events of a pen's drag (iPadOS's Apple Pencil makes none), so
   * xterm.js would report nothing. The press's pointerdown is cancelled,
   * which stops the compatibility mouse events where a browser makes them;
   * any trusted one that still comes, during the press or for a moment
   * after (a tap's, which comes late), is the pen's and goes nowhere,
   * unless a mouse presses first. Bound after `bindPointerKind`, so the
   * program hears the `pen` kind before the press. A surface's pen input
   * stays its own: its events stay in its frame.
   */
  private bindPen() {
    const el = this.term.element;
    const doc = el?.ownerDocument;
    const win = doc?.defaultView;
    if (this.penBound || !el || !doc || !win) return;
    this.penBound = true;
    const down = (e: PointerEvent) => this.penDown(e);
    // A mouse pressed anywhere after a pen's lift is the mouse's.
    const anyDown = (e: PointerEvent) => {
      if (e.pointerType === "mouse") this.penQuiet = 0;
    };
    const change = (e: PointerEvent) => this.penChange(e);
    // While the pen is held, its moves and its release are its own
    // anywhere, since xterm.js follows a held button in the whole document;
    // after its lift, only what lands on this terminal is.
    const mouse = (e: MouseEvent) => {
      if (!e.isTrusted) return;
      const here = e.target instanceof Node && el.contains(e.target);
      const pens = this.penHold ? here || e.type !== "mousedown" : here && e.timeStamp < this.penQuiet;
      if (!pens) return;
      e.stopImmediatePropagation();
      e.preventDefault();
    };
    const lost = () => this.penRelease();
    const visibility = () => {
      if (doc.visibilityState === "hidden") lost();
    };
    const pointers = ["pointermove", "pointerup", "pointercancel", "lostpointercapture"] as const;
    const mice = ["mousedown", "mousemove", "mouseup"] as const;
    el.addEventListener("pointerdown", down, true);
    doc.addEventListener("pointerdown", anyDown, true);
    for (const kind of pointers) doc.addEventListener(kind, change, true);
    for (const kind of mice) win.addEventListener(kind, mouse, true);
    win.addEventListener("blur", lost);
    win.addEventListener("pagehide", lost);
    doc.addEventListener("visibilitychange", visibility);
    this.disposables.push({
      dispose: () => {
        this.penRelease();
        el.removeEventListener("pointerdown", down, true);
        doc.removeEventListener("pointerdown", anyDown, true);
        for (const kind of pointers) doc.removeEventListener(kind, change, true);
        for (const kind of mice) win.removeEventListener(kind, mouse, true);
        win.removeEventListener("blur", lost);
        win.removeEventListener("pagehide", lost);
        doc.removeEventListener("visibilitychange", visibility);
      },
    });
  }

  /** Whether a pen's press on the cells would be the program's mouse. */
  private penTakes(e: Keys): boolean {
    return this.term.modes.mouseTrackingMode !== "none" && (!this.term.options.mouseEventsRequireAlt || e.altKey);
  }

  private penDown(e: PointerEvent) {
    if (e.pointerType !== "pen" || !e.isPrimary || e.button !== 0 || this.penHold) return;
    const screen = this.term.element?.querySelector(".xterm-screen");
    const t = e.target;
    if (!(t instanceof Node) || !screen?.contains(t) || this.layer?.contains(t) || this.motion?.contains(t)) return;
    if (!this.penTakes(e)) return;
    e.preventDefault();
    try {
      (t as Element).setPointerCapture(e.pointerId);
    } catch {
      // A surface the pen crosses relays the rest (relayCellPointer).
    }
    this.penHold = { pointer: e.pointerId, x: e.clientX, y: e.clientY, e };
    this.pressCells("down", e, e.clientX, e.clientY, 0);
  }

  private penChange(e: PointerEvent) {
    const h = this.penHold;
    if (!h || h.pointer !== e.pointerId) return;
    this.penAt(e, e.clientX, e.clientY);
  }

  /** A pen's event at a point in the page, from the page or relayed from a
   * surface it crossed. */
  private penAt(e: PointerEvent, x: number, y: number) {
    const h = this.penHold!;
    // A move with the tip up is a release that went missing; a lost
    // capture, one that may not come here.
    if (e.type === "pointermove" && e.buttons & 1) {
      Object.assign(h, { x, y, e });
      this.pressCells("move", e, x, y, 0);
      return;
    }
    if (e.type === "pointerup") Object.assign(h, { x, y, e });
    this.penRelease();
  }

  /** A pen's press ends: lifted, cancelled, or the page or the mouse's
   * reporting lost. One release, where it last was. */
  private penRelease() {
    const h = this.penHold;
    if (!h) return;
    this.penHold = null;
    const { e } = h;
    this.pressCells("up", { screenX: e.screenX, screenY: e.screenY, buttons: 0, detail: e.detail, altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, metaKey: e.metaKey }, h.x, h.y, 0);
    this.penQuiet = performance.now() + 500;
  }

  /** The terminal's `pointer` event (SPEC §9), when the kind changes. */
  private pointerKind(kind: string) {
    if (!this.heard || kind === this.lastPointer) return;
    this.lastPointer = kind;
    this.sendEvent({ s: "", e: "pointer", t: "", detail: { pointer: kind }, finger: -1 });
  }

  /** Touch on the cells (the `touch` option), once the terminal is open. */
  private bindTouch() {
    const el = this.term.element;
    if (el && this.pageScrolls) return this.bindPageScroll(el);
    if (el) this.bindCellWheel(el);
    if (this.cellTouch || !el || this.opts.touch === false) return;
    {
      // Losing the focus cuts a swipe or a gesture, a zone's (SPEC §9.13)
      // or the page's.
      const doc = el.ownerDocument;
      const win = doc.defaultView!;
      const cancel = () => {
        this.cellTouch?.cancelSwipe();
        this.cutZones();
      };
      const visibility = () => { if (doc.hidden) cancel(); };
      win.addEventListener("blur", cancel);
      win.addEventListener("pagehide", cancel);
      doc.addEventListener("visibilitychange", visibility);
      this.disposables.push({ dispose: () => {
        win.removeEventListener("blur", cancel);
        win.removeEventListener("pagehide", cancel);
        doc.removeEventListener("visibilitychange", visibility);
      } });
    }
    const screen = () => el.querySelector(".xterm-screen");
    {
      // Where a finger's long press is the secondary button, the browser's
      // own menu for it is not shown as well, and xterm.js makes nothing of
      // it. A browser asks for its menu before our time, after it, or only
      // at the lift. So one that comes for a touch already taken as a long
      // press is stopped whatever the cell holds by then: the program has
      // heard the press and may have drawn its own menu over the link. Any
      // other is stopped where the long press would be taken. Not every
      // browser says what kind of pointer asked: a menu with no kind, asked
      // for while a finger is on the cells or after a long press, is the
      // finger's. A mouse or a pen presses before it asks for a menu, which
      // a finger's menu does not: that press ends what the long press left,
      // so that its own menu is never taken for the finger's.
      const menu = (e: MouseEvent) => {
        const t = e.target;
        const kind = (e as PointerEvent).pointerType;
        const pressed = !!this.cellTouch?.longPressed;
        if (kind !== "touch" && (kind || !(pressed || this.cellTouch?.touching))) return;
        if (!pressed) {
          if (!(t instanceof Node) || !screen()?.contains(t) || this.layer?.contains(t) || this.motion?.contains(t)) return;
          if (!this.longPressLink(e.clientX, e.clientY, e.altKey)) return;
        }
        e.preventDefault();
        e.stopPropagation();
      };
      const other = (e: PointerEvent) => {
        if (e.pointerType !== "touch") this.cellTouch?.forget();
      };
      el.addEventListener("contextmenu", menu, true);
      el.addEventListener("pointerdown", other, { capture: true, passive: true });
      this.disposables.push({
        dispose: () => {
          el.removeEventListener("contextmenu", menu, true);
          el.removeEventListener("pointerdown", other, true);
        },
      });
    }
    this.cellTouch = new Touch(
      el,
      el.ownerDocument.defaultView!,
      {
        scroll: (dx, dy, x, y) => this.forwardWheel(new WheelEvent("wheel", { deltaX: dx, deltaY: dy, deltaMode: 0 }), x, y),
        longPress: (x, y, begin) => {
          if (!this.longPressLink(x, y, begin.altKey)) return false;
          // The program knows a finger's press from a mouse's by the
          // pointer's kind, told before the press.
          this.pointerKind("touch");
          const keys = { altKey: false, ctrlKey: begin.ctrlKey, metaKey: begin.metaKey, shiftKey: false, screenX: 0, screenY: 0, detail: 1 };
          this.pressCells("down", { ...keys, buttons: 2, pointerType: "touch" }, x, y, 2);
          this.pressCells("up", { ...keys, buttons: 0 }, x, y, 2);
          return true;
        },
        // A tap is the press and release a click would make: xterm.js
        // reports them to the program as it reports a mouse.
        tap: (x, y, e) => {
          if (this.tapLink(x, y, e)) return;
          const at = { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true, view: el.ownerDocument.defaultView };
          this.cellBy = "touch";
          screen()?.dispatchEvent(new MouseEvent("mousedown", { ...at, buttons: 1 }));
          el.ownerDocument.dispatchEvent(new MouseEvent("mouseup", { ...at, buttons: 0 }));
        },
        toPage: (x, y) => [x, y],
        claim: (dx, dy, e, begin) => this.claimCells(dx, dy, e, begin),
        dragMove: (x, y, e) => this.fingerMouse("move", x, y, e),
        dragEnd: (x, y, e) => this.fingerMouse("up", x, y, e),
        dragCancel: () => {
          const f = this.finger;
          if (f) this.fingerMouse("up", f.x, f.y, f.keys);
        },
        gestureFor: (a, b, e) => (e.altKey ? null : this.cellGesture(a, b)),
      },
      true,
      // The motion stage has its own. A pen's touches, which WebKit sends
      // beside its pointer events, are the pen's (`bindPen`) while the
      // program reads the mouse, and the page's swipe's never.
      (e) => !this.motion?.contains(e.target) && ((!this.opts.onCellSwipe && !this.penTakes(e)) || fingerContacts(e.touches).length > 0),
    );
  }

  /**
   * A tap on a cell that holds an OSC 8 link opens the link, and the
   * program hears nothing of the tap: through the terminal's linkHandler,
   * or as xterm.js does without one, for the schemes xterm.js opens. It is
   * done within the lift itself, where a browser still lets a page open a
   * tab. Not with Alt held, whose press is the program's (SPEC §9.2), and
   * not in an area the program named while it reads the mouse, where a tap
   * is its press (§9.6). A link some other provider guessed from the text
   * is none: the tap is the click it was.
   */
  private tapLink(x: number, y: number, e: TouchEvent): boolean {
    if (e.altKey) return false;
    const t = this.term;
    const buf = t.buffer.active;
    const [col, row] = this.screenCell(x, y, false);
    if (col < 0 || row < 0 || col >= t.cols || row >= t.rows) return false;
    const reads = t.modes.mouseTrackingMode !== "none" && !t.options.mouseEventsRequireAlt;
    if (reads && buf.viewportY === buf.baseY && areaAt(this.touchAreas[buf.type], col, row)) return false;
    const link = this.linkAt(x, y, row);
    if (!link) return false;
    const { shiftKey, ctrlKey, metaKey } = e;
    link.activate(new MouseEvent("mouseup", { clientX: x, clientY: y, button: 0, buttons: 0, shiftKey, ctrlKey, metaKey, bubbles: true, cancelable: true, view: t.element!.ownerDocument.defaultView }));
    return true;
  }

  /**
   * Whether a finger that has rested at a point of the page is a long press
   * the host takes: on a cell that holds an OSC 8 link, while the program
   * reads the mouse and the screen is shown. It is then the mouse's
   * secondary button, pressed and released on that cell, which xterm.js
   * reports in the program's mode and encoding: the program opens its menu
   * for the link. SPEC §9.6 leaves a long press to the host, in an area the
   * program named too. On any other cell a finger that rests is what it
   * was, and one that moves after it still swipes. Not with Alt held, whose
   * press is the program's (§9.2).
   */
  private longPressLink(x: number, y: number, altKey: boolean): boolean {
    if (altKey) return false;
    const t = this.term;
    const buf = t.buffer.active;
    if (t.modes.mouseTrackingMode === "none" || t.options.mouseEventsRequireAlt || buf.viewportY !== buf.baseY) return false;
    const [col, row] = this.screenCell(x, y, false);
    if (col < 0 || row < 0 || col >= t.cols || row >= t.rows) return false;
    return this.linkAt(x, y, row) !== null;
  }

  /** A look for a cell's link is under way (`linkAt`): what its mouse
   * hovers is told to nobody. */
  private linkLook = false;

  /**
   * The OSC 8 link of the cell at a point of the page, on the screen's row
   * `row`, as xterm.js has it, with what opens it.
   *
   * xterm.js gives no way to read a cell's link, and finds one only for a
   * mouse that moves over it: its link finder listens on the screen for
   * the mouse, asks its providers at once, and tells the one for OSC 8 links
   * through the terminal's linkHandler. So the mouse is moved here, by
   * events that do not bubble: they reach the link finder alone, never the
   * mouse reports, which listen on the terminal around it, so that a
   * program that reads every motion (1003) hears none. A handler of ours
   * stands in for that moment, which names the link the finder hovers and
   * passes nothing on, so that no hover is told and none stays.
   *
   * The finder keeps the last cell it saw and the links of that cell's row,
   * each bound to the handler of the time. So the mouse goes to another row
   * first, to have this one asked anew, and ends on another row, with the
   * links there bound to the handler of ours. That one may stay: for a
   * mouse it is the terminal's own, and while a later look is under way it
   * is as silent as that look's, but for the leave of a hover it told.
   */
  private linkAt(x: number, y: number, row: number): { activate(e: MouseEvent): void } | null {
    const t = this.term;
    const screen = t.element?.querySelector(".xterm-screen");
    if (!screen || t.rows < 2) return null;
    const away = y + (screen.getBoundingClientRect().height / t.rows) * (row ? -1 : 1);
    const view = screen.ownerDocument.defaultView;
    const mouse = (type: string, clientY: number) => screen.dispatchEvent(new MouseEvent(type, { clientX: x, clientY, view }));
    const real = t.options.linkHandler;
    const open = (e: MouseEvent, uri: string, range: IBufferRange) => (real ? real.activate(e, uri, range) : openAfterConfirm(uri));
    // Only the hover at the tapped cell is the link: the other row may hold
    // one of its own.
    let there = false;
    let told = false;
    let found: { activate(e: MouseEvent): void } | null = null;
    t.options.linkHandler = {
      allowNonHttpProtocols: real?.allowNonHttpProtocols,
      activate: open,
      hover: (e, uri, range) => {
        if (there) found = { activate: (click) => open(click, uri, range) };
        if (this.linkLook) return;
        told = true;
        real?.hover?.(e, uri, range);
      },
      leave: (e, uri, range) => {
        if (!told) return;
        told = false;
        real?.leave?.(e, uri, range);
      },
    };
    this.linkLook = true;
    try {
      mouse("mousemove", away);
      there = true;
      mouse("mousemove", y);
      there = false;
      mouse("mouseleave", y);
      mouse("mousemove", away);
      mouse("mouseleave", away);
    } finally {
      this.linkLook = false;
      t.options.linkHandler = real;
    }
    return found;
  }

  /** Where the finger of a drag that is the program's mouse (SPEC §9.6)
   * last was, in the page, with the keys held then. */
  private finger: { x: number; y: number; keys: Keys } | null = null;

  /**
   * A touch on the cells that has just gone past the slop, by dx, dy so far
   * (SPEC §9.6). One that began in an area the program named, without Alt
   * and not held as a long press, whose first move goes a way the area
   * drags, is the mouse's primary button: pressed on the cell where it
   * began, then moved to the finger's cell if that is another. Every other
   * touch scrolls, unless the page claims a swipe outside these areas.
   */
  private claimCells(dx: number, dy: number, e: TouchEvent, begin: TouchBegin): true | "drag" | Swipe {
    if (begin.altKey) return true;
    const t = this.term;
    const buf = t.buffer.active;
    if (buf.viewportY !== buf.baseY) return true;
    const [col, row] = this.screenCell(begin.x, begin.y, false);
    if (col < 0 || row < 0 || col >= t.cols || row >= t.rows) return true;
    const area = t.modes.mouseTrackingMode !== "none" && !t.options.mouseEventsRequireAlt
      ? areaAt(this.touchAreas[buf.type], col, row) : null;
    const drags = !!area && e.timeStamp - begin.time < LONG_PRESS_MS && areaDrags(area, dx, dy);
    if (!drags) {
      // An unmodified finger in a swipe zone is the zone's (SPEC §9.13),
      // a slow start too; the page has what no zone takes.
      const zone = this.zonesLive() && !modBits(begin) && !modBits(e) ? zoneAt(this.activeZones(), col, row, "swipe") : null;
      if (zone) return this.zoneSwipeOf(zone, col, row);
    }
    if (!area) {
      // A slow start can still be a page swipe. Only the program's mouse
      // drag has the long press cutoff (§9.6).
      const offer = this.opts.onCellSwipe;
      if (offer?.({ phase: "start", col, row, dx: 0, dy: 0 }) !== true) return true;
      return (phase, dx, dy) => offer({ phase, col, row, dx, dy });
    }
    if (!drags) return true;
    // The cells' Touch measures in the page: the finger is dx, dy back
    // from where it began.
    const [x, y] = [begin.x - dx, begin.y - dy];
    this.fingerMouse("down", begin.x, begin.y, { ...keysOf(e), altKey: false });
    const [c, r] = this.screenCell(x, y, true);
    if (c !== col || r !== row) this.fingerMouse("move", x, y, e);
    return "drag";
  }

  /** The cell of the screen at a point in the page, from 0 at its top
   * left; `clamp`ed onto the screen as xterm.js reports a mouse past its
   * edge. */
  private screenCell(x: number, y: number, clamp: boolean): [number, number] {
    const screen = this.term.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
    const { cellW, cellH } = this.cell();
    const col = Math.floor((x - (screen?.left ?? 0)) / cellW);
    const row = Math.floor((y - (screen?.top ?? 0)) / cellH);
    if (!clamp) return [col, row];
    return [Math.min(Math.max(col, 0), this.term.cols - 1), Math.min(Math.max(row, 0), this.term.rows - 1)];
  }

  /**
   * The finger of a drag in an area (SPEC §9.6) as the mouse's primary
   * button, pressed, moved or released at a point in the page: replayed on
   * the cells (`pressCells`), so that xterm.js reports it as a mouse's, in
   * the program's mode and encoding, with the keys held. Never with Shift,
   * which on a press makes xterm.js select instead of reporting (but on a
   * Mac), and nothing is selected.
   */
  private fingerMouse(kind: "down" | "move" | "up", x: number, y: number, keys: Keys) {
    const held = { altKey: keys.altKey, ctrlKey: keys.ctrlKey, metaKey: keys.metaKey, shiftKey: false };
    this.finger = kind === "up" ? null : { x, y, keys: held };
    this.pressCells(kind, { ...held, screenX: 0, screenY: 0, buttons: kind === "up" ? 0 : 1, detail: kind === "move" ? 0 : 1, pointerType: "touch" }, x, y);
  }

  /** A wheel, at a point in the page, replayed on the terminal's screen,
   * where xterm.js handles it as its own: scrollback, or mouse reports on
   * the alternate screen (arrow keys only with alternate scroll on). */
  private forwardWheel(e: WheelEvent, x: number, y: number) {
    const ev = new WheelEvent("wheel", {
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      deltaMode: e.deltaMode,
      clientX: x,
      clientY: y,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      bubbles: true,
      cancelable: true,
    });
    legacyWheelDelta(ev, e);
    this.forwarded.add(ev);
    this.term.element?.querySelector(".xterm-screen")?.dispatchEvent(ev);
  }

  /**
   * A press with Alt held on a surface, a move of its gesture, or its
   * release (SPEC §9.2), or a finger's as the mouse (§9.6, `fingerMouse`),
   * replayed on the cells beneath, where xterm.js handles them as its own
   * mouse: a report to the program, with Alt, or its selection
   * (rectangular, with Alt). The press goes to the screen, where xterm.js
   * listens for presses; the moves and the release to its
   * document, where it listens while a button is held. The keyboard goes
   * back to the terminal first, as on a click on the cells (§10.1): a
   * surface that had it sends `blur`.
   */
  private pressCells(kind: "down" | "move" | "up", e: MouseLike, x: number, y: number, button = 0) {
    const el = this.term.element;
    if (!el) return;
    const init: MouseEventInit = {
      clientX: x,
      clientY: y,
      screenX: e.screenX,
      screenY: e.screenY,
      button,
      buttons: e.buttons,
      // xterm.js selects on a press whose detail is the click count.
      detail: kind === "down" ? e.detail || 1 : e.detail,
      altKey: e.altKey,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      metaKey: e.metaKey,
      bubbles: true,
      cancelable: true,
      view: el.ownerDocument.defaultView,
    };
    if (kind === "down") {
      // Not from a surface that keeps it through the press (`cellsPressed`).
      this.cellBy = e.pointerType ?? "mouse";
      if (!this.holder(this.cellBy)) for (const s of this.surfaces.values()) if (s.hasKeyboard()) s.blur();
      el.querySelector(".xterm-screen")?.dispatchEvent(new MouseEvent("mousedown", init));
      return;
    }
    el.ownerDocument.dispatchEvent(new MouseEvent(kind === "move" ? "mousemove" : "mouseup", init));
  }

  /** Use xterm's protocol and encoding for another button from an iframe.
   * Its DOM handler focuses the terminal and maps buttons above 2 to NONE.
   * The underlying encoder already supports the extended button codes. */
  private reportMouse(kind: "down" | "move" | "up", e: MouseEvent, x: number, y: number, button: number, giveKeyboard = false) {
    if (giveKeyboard && !this.holder((e as PointerEvent).pointerType)) for (const s of this.surfaces.values()) if (s.hasKeyboard()) s.blur();
    if (this.term.modes.mouseTrackingMode === "none" || e.shiftKey ||
        (this.term.options.mouseEventsRequireAlt && !e.altKey) || button > 4) return;
    const core = (this.term as unknown as { _core?: {
      _mouseService?: { _triggerMouseEvent(event: TerminalMouseReport): boolean };
    } })._core;
    const screen = this.term.element?.querySelector(".xterm-screen");
    if (!screen || !core?._mouseService?._triggerMouseEvent) return;
    const rect = screen.getBoundingClientRect();
    const px = Math.max(0, Math.min(rect.width - 1, x - rect.left));
    const py = Math.max(0, Math.min(rect.height - 1, y - rect.top));
    core._mouseService._triggerMouseEvent({
      col: Math.floor(px * this.term.cols / rect.width), row: Math.floor(py * this.term.rows / rect.height),
      x: Math.floor(px), y: Math.floor(py),
      button: button > 2 ? button + 5 : button,
      action: kind === "down" ? 1 : kind === "up" ? 0 : 32,
      ctrl: e.ctrlKey, alt: e.altKey && !this.term.options.mouseEventsRequireAlt, shift: e.shiftKey,
    });
  }

  /** The windows under a point of the page, topmost first: the layer
   * stacks them by z, then by their order in it. */
  private stackAt(x: number, y: number): Surface[] {
    const under = [...this.surfaces.values()].filter((s) => s.under(x, y) && !this.motion?.over(s.box, x, y));
    const order = (s: Surface) => Array.prototype.indexOf.call(this.layer?.children ?? [], s.box);
    return under.sort((a, b) => b.stackZ - a.stackZ || order(b) - order(a));
  }

  /** The topmost window below `above` at a point of the page that takes
   * the pointer there (SPEC §9.3): where a touch that `above` does not
   * take goes, which has no move before it for `routePointer` to route.
   * Null where it is the cells'. */
  private below(x: number, y: number, above: Surface): Surface | null {
    const under = this.stackAt(x, y);
    return under.slice(under.indexOf(above) + 1).find((s) => s.takesPointerAt(x, y)) ?? null;
  }

  /** The topmost window above `below` at a point of the page that takes
   * the pointer there and is let through: a mouse or a pen was let through
   * it elsewhere, and a finger that should be its own went through it too
   * (`handFinger`). */
  private above(x: number, y: number, below: Surface): Surface | null {
    const under = this.stackAt(x, y);
    return under.slice(0, Math.max(0, under.indexOf(below))).find((s) => s.letsThrough && s.takesPointerAt(x, y)) ?? null;
  }

  /** A touch that went down on the cells and is a window's (`handFinger`):
   * the window, null once it is gone, to the last finger's lift. */
  private handed: { to: Surface | null } | null = null;
  /** The document listened to for such a touch (`watchFingers`). */
  private fingersDoc: Document | null = null;

  /**
   * A finger after a mouse or a pen (SPEC §9.3). A window is let through
   * for a mouse or a pen by a move with no button held (`routePointer`),
   * and stays so while that pointer rests: its whole box, also where its
   * surface takes the pointer. A finger has no move before its touch, and
   * the browser has hit-tested it against that box before anything here
   * runs: on the window's content it lands on the cells, or in a window
   * below. So a touch that goes down on the cells while a window is let
   * through is routed again where it went down: if the topmost window that
   * takes the pointer there is one let through, the touch is that window's,
   * whole, made again in it (`Surface.touchFrom`) to its last finger's
   * lift, and the cells hear nothing of it: no tap, swipe, zone or mouse
   * event. One that lands in a window below goes up from there the same
   * way (`above`).
   *
   * The windows stay let through until that lift, so that a second finger
   * lands where the first did and is the same touch's: one that landed in
   * the window's own frame would be a touch of its own there. Then every
   * window takes the pointer again, until the mouse's next move.
   *
   * Heard on the document, before the terminal's element and its own touch
   * listeners, and only while a window is let through or such a touch is
   * on: its start must be cancellable, which no touch of a page that
   * scrolls by itself should wait for otherwise.
   */
  private readonly handFinger = (ev: Event) => {
    const e = ev as TouchEvent;
    const el = this.term.element;
    if (!e.isTrusted || !el || !(e.target instanceof Node) || !el.contains(e.target)) return;
    const touches = fingerContacts(e.touches);
    if (e.type === "touchstart" && touches.length === fingerContacts(e.changedTouches).length) {
      // One whose end was never heard is over.
      if (this.handed) this.handedLost();
      const t = touches.length === 1 ? touches[0]! : null;
      const to = t && !this.motion?.contains(e.target) ? this.stackAt(t.clientX, t.clientY).find((s) => s.takesPointerAt(t.clientX, t.clientY)) : null;
      if (to?.letsThrough) this.handed = { to };
    }
    const h = this.handed;
    if (!h) return;
    e.stopImmediatePropagation();
    if (e.cancelable) e.preventDefault();
    h.to?.touchFrom(e, null);
    if ((e.type === "touchend" || e.type === "touchcancel") && touches.length === 0) {
      this.handed = null;
      this.fingersHave();
    }
  };

  /** The window a finger was handed to is gone or hidden, or the touch's
   * end was never heard: the touch is cancelled there, and its rest is
   * nobody's. */
  private handedLost(gone?: Surface) {
    const h = this.handed;
    if (!h || (gone && h.to !== gone)) return;
    h.to?.touchLost();
    h.to = null;
    if (!gone) this.handed = null;
    this.fingersHave();
  }

  /** Every window takes the pointer again: the fingers' from here on,
   * until a mouse's or a pen's next move. */
  private fingersHave() {
    for (const s of this.surfaces.values()) s.passThrough(false);
    this.watchFingers();
  }

  /** Listens for a finger on the cells while a window is let through or a
   * touch handed to one is on (`handFinger`), and not otherwise. */
  private watchFingers() {
    let on = this.handed !== null;
    if (!on) for (const s of this.surfaces.values()) on ||= s.letsThrough;
    const doc = on ? this.term.element?.ownerDocument ?? null : null;
    if (doc === this.fingersDoc) return;
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
      this.fingersDoc?.removeEventListener(type, this.handFinger, { capture: true });
      doc?.addEventListener(type, this.handFinger, { capture: true, passive: false });
    }
    this.fingersDoc = doc;
  }

  /**
   * Where the pointer passes through (SPEC §9.3), at a point in the page,
   * for a mouse or a pen with no button held: of the windows under it, the
   * topmost whose surface takes the pointer there takes it, and the ones
   * above it let it through, so the browser's own hit testing sends the
   * next press there, or to the cells, whose terminal handles it as its
   * own. A window not under it takes the pointer again, for a touch, which
   * has no move before its press; a touch on one that stays let through is
   * routed where it goes down (`handFinger`). Decided with no button held
   * only, so a gesture stays where its press was.
   */
  private routePointer(x: number, y: number): Surface | null {
    for (const s of this.surfaces.values()) if (!s.under(x, y)) s.passThrough(false);
    const under = this.stackAt(x, y);
    let taker: Surface | null = null;
    for (const s of under) {
      const takes: boolean = !taker && s.takesPointerAt(x, y);
      s.passThrough(!taker && !takes);
      if (takes) taker = s;
    }
    this.watchFingers();
    return taker;
  }

  // --- Hover and move (SPEC §9.4) --------------------------------------------

  /** The window that has the pointer: null on the cells, or out of the
   * terminal's element. */
  private pointerIn: Surface | null = null;
  /** A press on a surface holds hover and move to its release: the surface
   * that reports where the pointer is then, null after a press with Alt,
   * which reports nothing. */
  private holding: { s: Surface | null } | null = null;

  /** A mouse's or a pen's move with no button held, at a point in the page:
   * the window that takes the pointer there (SPEC §9.3) has it, after the
   * one that had it hears it leave. */
  private pointerMove(x: number, y: number, e: PointerEvent) {
    const taker = this.routePointer(x, y);
    if (this.holding) return;
    this.pointerTo(taker);
    taker?.pointerOver(x, y, e);
  }

  /** `s` has the pointer now: the window that had it loses it first. */
  private pointerTo(s: Surface | null) {
    if (this.pointerIn && this.pointerIn !== s) this.pointerIn.pointerOut();
    this.pointerIn = s;
  }

  private pointerPress(s: Surface, alt: boolean) {
    if (this.holding) return;
    this.holding = { s: alt ? null : s };
    this.pointerIn?.pressedOn(alt);
    if (alt) this.pointerIn = null;
  }

  /**
   * Every button is up: the surface pressed reports where the pointer is
   * now, after the release's other events (`dragend`, `click`), which the
   * browser sends in the same task; another window the pointer is in hears
   * it at the next move. A cancelled press (no point) reports nothing.
   */
  private pointerRelease(x: number | null, y: number | null, e: PointerEvent) {
    const h = this.holding;
    if (!h) return;
    this.holding = null;
    if (x === null || y === null) {
      this.pointerIn = null;
      return;
    }
    setTimeout(() => {
      if (this.holding) return;
      const taker = this.routePointer(x, y);
      const s = h.s && this.surfaces.get(h.s.name) === h.s ? h.s : null;
      if (s && taker === s) s.pointerOver(x, y, e, true);
      else if (s) s.pointerOut();
      this.pointerIn = s && taker === s ? s : null;
    });
  }

  /** A modifier key down or up: the window with the pointer hears the
   * modifiers held where it has an element with `move` under it. */
  private modsKey(e: KeyboardEvent) {
    if (!["Shift", "Control", "Alt", "Meta"].includes(e.key) || !this.pointerIn || this.holding) return;
    const mods = (e.shiftKey ? 1 : 0) | (e.altKey ? 2 : 0) | (e.ctrlKey ? 4 : 0) | (e.metaKey ? 8 : 0);
    this.pointerIn.modsChanged(mods);
  }

  /** The pointer moves over the cells, or over a window that lets it
   * through: which window takes it is decided again. */
  private readonly cellsMoved = (e: PointerEvent) => {
    if (e.pointerType === "touch" || e.buttons || !this.surfaces.size) return;
    this.pointerMove(e.clientX, e.clientY, e);
  };

  /** The pointer leaves the terminal: every window takes it again, for a
   * touch that may come next, and none has the pointer. */
  private readonly cellsLeft = () => {
    for (const s of this.surfaces.values()) s.passThrough(false);
    this.watchFingers();
    if (!this.holding) this.pointerTo(null);
  };

  /** A move in the page outside the terminal's element, or out of the
   * browser's window: no window has the pointer. */
  private readonly pageMoved = (e: PointerEvent) => {
    if (e.pointerType === "touch" || e.buttons || this.holding || !this.pointerIn) return;
    const el = this.term.element;
    if (el && e.target instanceof Node && el.contains(e.target)) return;
    this.pointerTo(null);
  };

  private readonly pageOut = (e: MouseEvent) => {
    if (!e.relatedTarget && !this.holding) this.pointerTo(null);
  };

  /** A release in the page, outside every surface. */
  private readonly pageUp = (e: PointerEvent) => {
    if (e.pointerType !== "touch" && !e.buttons) this.pointerRelease(e.clientX, e.clientY, e);
  };

  private readonly pageKey = (e: KeyboardEvent) => this.modsKey(e);

  /**
   * A touch's event on a surface where it takes no pointer (SPEC §9.3),
   * replayed on the terminal's element, at the same points in the page,
   * where the addon's touch on the cells takes it as its own: a drag
   * scrolls, a tap is a click for the program. That touch already makes
   * events of its own (wheels and mouse events), never the browser's.
   */
  private touchCells(e: TouchEvent | null, frame: HTMLIFrameElement) {
    if (!e) {
      this.cellTouch?.cancelSwipe(frame);
      return;
    }
    const el = this.term.element;
    const win = el?.ownerDocument.defaultView as (Window & typeof globalThis) | null;
    if (!el || !win) return;
    const r = frame.getBoundingClientRect();
    const at = (list: TouchList) => Array.from(fingerContacts(list), (t) => ({
      identifier: t.identifier,
      // Remember the source so losing this frame cancels only its swipe.
      target: frame,
      clientX: r.left + t.clientX,
      clientY: r.top + t.clientY,
      pageX: r.left + t.clientX + win.scrollX,
      pageY: r.top + t.clientY + win.scrollY,
      screenX: t.screenX,
      screenY: t.screenY,
      radiusX: t.radiusX,
      radiusY: t.radiusY,
      rotationAngle: t.rotationAngle,
      force: t.force,
    }));
    // Plain Event rather than TouchEvent: WebKit (iOS/iPadOS Safari) has no
    // constructible TouchEvent, and `Touch` in touch.ts reads only these.
    const touches = at(e.touches);
    const ev = new win.Event(e.type, { bubbles: true, cancelable: true, composed: true });
    // The finger's own time, on the page's clock: the replay's would give a
    // swipe or a fling the speed of this code. A frame counts its time from
    // its own start.
    const from = (frame.contentWindow ?? win).performance.timeOrigin - win.performance.timeOrigin;
    for (const [k, v] of Object.entries({
      timeStamp: e.timeStamp + from,
      touches,
      targetTouches: touches,
      changedTouches: at(e.changedTouches),
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
    })) {
      Object.defineProperty(ev, k, { value: v });
    }
    el.dispatchEvent(ev);
  }

  private relayCellPointer(e: PointerEvent, frame: HTMLIFrameElement): boolean {
    if (this.penHold?.pointer === e.pointerId && e.pointerType === "pen") {
      const rect = frame.getBoundingClientRect();
      this.penAt(e, rect.left + e.clientX, rect.top + e.clientY);
      return true;
    }
    const hold = this.cellHold;
    if (!hold || hold.pointer !== e.pointerId || e.pointerType === "touch") return false;
    const rect = frame.getBoundingClientRect();
    const x = rect.left + e.clientX, y = rect.top + e.clientY;
    const finalRelease = e.type === "pointerup" && !e.buttons;
    const changed = hold.buttons ^ e.buttons;
    for (const button of [0, 1, 2, 3, 4]) {
      const mask = buttonMask(button);
      if (!(changed & mask) || (finalRelease && button === e.button && button <= 2)) continue;
      this.reportMouse(e.buttons & mask ? "down" : "up", e, x, y, button);
    }
    // A native mouseup on the parent document also retires xterm's
    // drag listeners. Its DOM path cannot encode a side-button release.
    if (finalRelease) this.pressCells("up", e, x, y, e.button);
    if (e.type === "pointermove" && !changed) {
      const button = [0, 1, 2, 3, 4].find((n) => e.buttons & buttonMask(n));
      if (button !== undefined) this.reportMouse("move", e, x, y, button);
    }
    if (e.type === "pointercancel" || !e.buttons) this.cellHold = null;
    else hold.buttons = e.buttons;
    return true;
  }

  private ensureLayer(): HTMLDivElement {
    if (this.layer?.isConnected) return this.layer;
    const screen = this.term.element?.querySelector(".xterm-screen");
    if (!screen) throw new Failure("EINVAL", "terminal is not open");
    const layer = document.createElement("div");
    layer.className = "hotty-layer";
    // The screen's size, clipping surfaces that are partly scrolled away.
    Object.assign(layer.style, { position: "absolute", inset: "0", overflow: "hidden", zIndex: "6", pointerEvents: "none" });
    screen.append(layer);
    this.layer = layer;
    this.watch();
    return layer;
  }

  /** Binds the terminal's element. A press on the cells drops a surface's
   * selection: there is one (SPEC §11). A press in a surface stays in its
   * frame. Focus coming into the element moves an `a=focus` that waits. */
  private watch() {
    const el = this.term.element;
    if (!el || this.pressed === el) return;
    this.unwatch();
    el.addEventListener("mousedown", this.cellsPressed, true);
    el.addEventListener("pointerdown", this.cellPointerDown, true);
    for (const kind of ["pointermove", "pointerup", "pointercancel"] as const) {
      el.ownerDocument.addEventListener(kind, this.cellPointerChange, true);
    }
    el.addEventListener("pointermove", this.cellsMoved, true);
    el.addEventListener("pointerleave", this.cellsLeft);
    el.addEventListener("focusin", this.focusIn, true);
    const doc = el.ownerDocument;
    doc.addEventListener("pointermove", this.pageMoved, true);
    doc.addEventListener("mouseout", this.pageOut, true);
    doc.addEventListener("pointerup", this.pageUp, true);
    doc.addEventListener("keydown", this.pageKey, true);
    doc.addEventListener("keyup", this.pageKey, true);
    this.pressed = el;
  }

  private unwatch() {
    this.pressed?.removeEventListener("mousedown", this.cellsPressed, true);
    this.pressed?.removeEventListener("pointerdown", this.cellPointerDown, true);
    for (const kind of ["pointermove", "pointerup", "pointercancel"] as const) {
      this.pressed?.ownerDocument.removeEventListener(kind, this.cellPointerChange, true);
    }
    this.pressed?.removeEventListener("pointermove", this.cellsMoved, true);
    this.pressed?.removeEventListener("pointerleave", this.cellsLeft);
    const doc = this.pressed?.ownerDocument;
    doc?.removeEventListener("pointermove", this.pageMoved, true);
    doc?.removeEventListener("mouseout", this.pageOut, true);
    doc?.removeEventListener("pointerup", this.pageUp, true);
    doc?.removeEventListener("keydown", this.pageKey, true);
    doc?.removeEventListener("keyup", this.pageKey, true);
    this.cellHold = null;
    this.pressed?.removeEventListener("focusin", this.focusIn, true);
    this.pressed = null;
  }

  /** Whether the page's focus is in the terminal, or nowhere: where
   * `a=focus` may move it. */
  private focusInside(): boolean {
    const el = this.term.element;
    if (!el) return true;
    const doc = el.ownerDocument;
    let a = doc.activeElement;
    while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
    return !a || a === doc.body || a === doc.documentElement || el.contains(a);
  }

  // --- Commands in the cells and the menu (SPEC §10.6) -----------------

  /** The paste a `paste` command's key brings (SPEC §10.6), heard before
   * xterm.js's own on its textarea: its text goes with the command, and
   * xterm.js pastes nothing. */
  private bindPaste() {
    const el = this.term.element;
    if (!el || this.pasteOn === el) return;
    this.pasteOn?.removeEventListener("paste", this.onPaste, true);
    el.addEventListener("paste", this.onPaste, true);
    this.pasteOn = el;
  }

  private readonly onPaste = (e: ClipboardEvent) => {
    const p = this.pasting;
    if (!p) return;
    this.pasting = null;
    clearTimeout(p.timer);
    e.preventDefault();
    e.stopImmediatePropagation();
    p.finish(e.clipboardData?.getData("text/plain") ?? "");
  };

  /**
   * A key of an edit command the program on the active screen takes (SPEC
   * §10.6), named as pressed: the command goes to the program, in place of
   * the key's bytes. A `paste` brings the clipboard's text, from the
   * browser's paste where the key makes one, or else read.
   */
  private command(e: KeyboardEvent, fromSurface = false): boolean {
    const taken = this.taken[this.term.buffer.active.type];
    if (taken.size === 0) return false;
    // A press has two names, looked up physical first (§10.4). The command
    // carries the one its bytes would have, the character's where it has
    // one: `ctrl+c`, never `ctrl+key_c` (§10.6).
    const names = pressNames(e);
    let name: string | null = null;
    for (const key of names) {
      name = editAction(this.keys.platform, key);
      if (name !== null) break;
    }
    const k = names[names.length - 1] ?? "";
    if (name === null || !taken.has(name)) return false;
    this.commandCodes.add(e.code);
    if (name !== "paste") {
      e.preventDefault();
      this.sendCommand(name, k, undefined, e.repeat);
      return true;
    }
    // Native paste supplies text on the cells. A surface's cancelled
    // keydown uses the clipboard API instead. Reserve the input slot now.
    if (this.pasting) {
      clearTimeout(this.pasting.timer);
      this.pasting.read();
    }
    const finish = this.beginPaste(k);
    const read = () => {
      this.pasting = null;
      void this.readPaste().then(finish);
    };
    if (!e.isTrusted || this.forwarding || fromSurface) {
      e.preventDefault();
      read();
    } else this.pasting = { finish, read, timer: setTimeout(read, 0) };
    return true;
  }

  private async readPaste(): Promise<string> {
    try {
      return await navigator.clipboard?.readText() ?? "";
    } catch {
      return "";
    }
  }

  private beginPaste(key?: string): (text: string) => void {
    const sink = (this.term as unknown as { _core?: { coreService?: DataSink } })._core?.coreService;
    if (!sink) return (text) => this.sendCommand("paste", key, text);
    const queue = this.inputQueue;
    const pending: PendingInput = {};
    queue.push(pending);
    if (!this.restoreInput) {
      const original = sink.triggerDataEvent;
      const own = Object.hasOwn(sink, "triggerDataEvent");
      sink.triggerDataEvent = (...input) => { queue.push({ input }); };
      this.restoreInput = () => {
        if (own) sink.triggerDataEvent = original;
        else delete (sink as Partial<DataSink>).triggerDataEvent;
        this.restoreInput = null;
        this.drainInput = null;
      };
      this.drainInput = () => {
        // Keep the interception in place while emitting. An onData listener
        // may synchronously send more input, which belongs at the tail.
        while (queue[0]?.input) original.apply(sink, queue.shift()!.input!);
        if (!queue.length) this.restoreInput?.();
      };
    }
    return (text) => {
      if (this.inputQueue !== queue) return;
      pending.input = [this.commandMessage("paste", key, text), false];
      this.drainInput?.();
    };
  }

  private clearPaste() {
    if (this.pasting) clearTimeout(this.pasting.timer);
    this.pasting = null;
    this.inputQueue.length = 0;
    this.inputQueue = [];
    this.restoreInput?.();
    this.commandCodes.clear();
  }

  /** The event `command` (SPEC §10.6): of no surface and no element, with
   * the key that made it where one did. A paste's text is left out where
   * the clipboard holds none. A held key's repeat may be held, on a screen
   * that paces them, and merged with others into one with `times`. */
  private sendCommand(name: string, key?: string, text?: string, repeat = false) {
    this.sendEvent(this.commandEvent(name, key, text, repeat));
  }

  private commandEvent(name: string, key?: string, text?: string, repeat = false): PaceEvent {
    return { s: "", e: "command", t: "", detail: { name, key, text: text || undefined }, finger: -1, repeat };
  }

  /** A command, written where the input queue keeps its place: with what
   * is held before it, all counted as they go. */
  private commandMessage(name: string, key?: string, text?: string): string {
    return this.pacer.pace(performance.now(), [this.commandEvent(name, key, text)]).map((e) => this.encodeEvent(e)).join("");
  }

  /** What the stream holds goes now, as a round. */
  private releaseStream() {
    const now = performance.now();
    this.pacer.release(now, "");
    this.writeEvents(this.pacer.pace(now, []));
  }

  // --- The program's menu (SPEC §10.7) --------------------------------------

  /** A key's name as this host reads it (`mod` read), or null. */
  private readonly read = (k: string) => readKey(this.keys.platform, k);
  /** A key as the menu shows it (myelin key names §6): read, with arrows
   * and Tab as symbols. */
  private readonly show = (k: string) => displayKey(this.read(k) ?? k);

  /** The program's menu on the active screen. */
  private menu(): Menu | null {
    return this.menus.get(this.term.buffer.active.type);
  }

  /** The level shown: the keyed items of the level `shownSeq` reaches. */
  private level() {
    const m = this.menu();
    return m && this.shownSeq ? shownLevel(m, this.shownSeq, this.read) : null;
  }

  /**
   * The keyed items of the level shown, as the program sent them, or null
   * when none shows: what the conformance vectors' `menu: shown` checks.
   */
  shownMenu(): { key: string; label: string; group: boolean; enabled: boolean }[] | null {
    const l = this.level();
    return l ? l.items.map((i) => ({ key: i.key, label: i.label, group: isGroup(i), enabled: i.enabled })) : null;
  }

  /**
   * The items of the active screen's menu that have a name (SPEC §10.7), in
   * its order, for a page that lists them in a command palette of its own:
   * each under its groups' labels, with the keys that reach it, `mod` read
   * as the platform does, in myelin key names (a page shows them with
   * `displayKey`, §6). The addon draws no palette; `pick` runs an item.
   */
  menuItems(): MenuEntry[] {
    const m = this.menu();
    return m ? entries(m, (k) => this.read(k) ?? k) : [];
  }

  /**
   * Picks the item the active screen's menu names `name` (SPEC §10.7), for
   * a page's own command palette: `command` goes to the program with just
   * the name. A `copy` while the terminal has text selected copies it
   * instead, and a `paste` brings the clipboard's text, as the terminal's
   * Edit menu does. Returns whether anything was picked: not a disabled
   * item, a name no item has, or no menu.
   */
  pick(name: string): boolean {
    const m = this.menu();
    const item = m && find(m, name);
    if (!item?.enabled) return false;
    if (name === "copy" && this.term.hasSelection()) {
      navigator.clipboard?.writeText(this.term.getSelection()).catch(() => {});
    } else if (name === "paste") {
      const finish = this.beginPaste();
      void this.readPaste().then(finish);
    } else this.sendCommand(name);
    return true;
  }

  /** A key typed on the cells or in a surface while a level of the
   * program's menu shows (SPEC §10.7): Escape, and a key the level does not
   * list, hide it. The key still goes where it would without the menu. */
  private menuKey(e: KeyboardEvent) {
    const keys = pressNames(e);
    if (this.shownSeq === null || keys.length === 0) return;
    // A level that shows nothing lists no key: any key hides it.
    if (!hides(this.level()?.items ?? [], keys, this.read)) return;
    this.shownSeq = null;
    this.drawMenu();
  }

  /**
   * Draws the level of the program's menu shown (SPEC §10.7) at the bottom
   * right of the screen, on cells, over the surfaces too. A title row, the
   * keys typed and their group's label, then each key that can follow with
   * what it does, in columns of at most `COLUMN_ITEMS`. A group's label has
   * a `+`, and a disabled item is dimmed.
   */
  private drawMenu() {
    const m = this.level();
    if (!m) {
      this.menuEl?.remove();
      this.menuEl = null;
      return;
    }
    let layer: HTMLDivElement;
    try {
      layer = this.ensureLayer();
    } catch {
      return; // not open yet
    }
    const { cellW, cellH } = this.cell();
    const o = this.term.options;
    const p = palette(o.theme);
    const accent = p.ansi[p.dark ? 12 : 4]!;
    const el = (this.menuEl ??= document.createElement("div"));
    el.className = "hotty-menu";
    el.replaceChildren();
    Object.assign(el.style, {
      position: "absolute",
      left: "0",
      top: "0",
      width: "",
      height: "",
      boxSizing: "border-box",
      padding: `0 ${cellW}px`,
      background: boxBackground(p),
      color: p.fg,
      fontFamily: o.fontFamily ?? "monospace",
      fontSize: `${o.fontSize ?? 15}px`,
      lineHeight: `${cellH}px`,
      whiteSpace: "pre",
      zIndex: "7",
      pointerEvents: "none",
    });
    const span = (text: string, style: Partial<CSSStyleDeclaration>) => {
      const s = document.createElement("span");
      s.textContent = text;
      Object.assign(s.style, style);
      return s;
    };
    const title = document.createElement("div");
    title.append(span(this.shownSeq!.map(this.show).join(" "), { color: accent }));
    if (m.label) title.append(" " + m.label);
    const cols = document.createElement("div");
    Object.assign(cols.style, { display: "flex", gap: `${2 * cellW}px` });
    const per = Math.max(1, Math.ceil(m.items.length / Math.max(1, Math.ceil(m.items.length / COLUMN_ITEMS))));
    for (let i = 0; i < m.items.length; i += per) {
      const col = document.createElement("div");
      for (const item of m.items.slice(i, i + per)) {
        const group = isGroup(item);
        let label = group && !item.label.startsWith("+") ? `+${item.label}` : item.label;
        const chars = [...label];
        if (chars.length > LABEL_CHARS) label = chars.slice(0, LABEL_CHARS - 1).join("") + "…";
        const row = document.createElement("div");
        row.style.height = `${cellH}px`;
        if (!item.enabled) row.style.opacity = "0.5";
        else if (group) row.style.color = p.ansi[5]!;
        row.append(span(this.show(item.key), { color: accent, fontWeight: "bold" }), " " + label);
        col.append(row);
      }
      cols.append(col);
    }
    el.append(title, cols);
    if (el.parentElement !== layer) layer.append(el);
    // On whole cells, in the bottom right corner of the screen.
    const w = Math.min(this.term.cols, Math.ceil(el.offsetWidth / cellW));
    const h = Math.min(this.term.rows, Math.ceil(el.offsetHeight / cellH));
    Object.assign(el.style, {
      width: `${w * cellW}px`,
      height: `${h * cellH}px`,
      left: `${(this.term.cols - w) * cellW}px`,
      top: `${(this.term.rows - h) * cellH}px`,
      overflow: "hidden",
    });
  }

  private browserKey(e: KeyboardEvent): boolean {
    return (this.opts.browserKeys ?? browserKeys)(e);
  }

  /** A copy key while something is selected (SPEC §11): the selection goes
   * to the clipboard, and the key no further, the browser's copy included.
   * A selection in a surface's document is copied by its keymap, which may
   * leave the key to the program; one on the cells by `copyKeys`. A focused
   * text field's selection is the field's keymap's (Surface.fieldKey). */
  private copyKey(e: KeyboardEvent): boolean {
    const surfaces = [...this.surfaces.values()].sort((a, b) => Number(b.hasKeyboard()) - Number(a.hasKeyboard()));
    for (const s of surfaces) {
      const got = s.selectionCopy(e);
      if (got === null) continue;
      if (got === false) return false;
      return this.copied(e, got);
    }
    if (!(this.opts.copyKeys ?? copyKeys)(e) || !this.term.hasSelection()) return false;
    return this.copied(e, this.term.getSelection());
  }

  /** `text` goes to the clipboard, and the key `e` no further. */
  private copied(e: KeyboardEvent, text: string): true {
    e.preventDefault();
    if (e.type === "keydown") navigator.clipboard?.writeText(text).catch(() => {});
    return true;
  }

  /** A box in the page as the buffer cells it covers (1-based, as xterm.js
   * gives an OSC 8 link's range). */
  private cellRange(box: DOMRect): IBufferRange {
    const screen = this.term.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
    const { cellW, cellH } = this.cell();
    const top = this.term.buffer.active.viewportY;
    const at = (x: number, y: number) => ({
      x: Math.floor((x - (screen?.left ?? 0)) / cellW) + 1,
      y: top + Math.floor((y - (screen?.top ?? 0)) / cellH) + 1,
    });
    return { start: at(box.left, box.top), end: at(box.right - 1, box.bottom - 1) };
  }

  /** Cell size in CSS pixels (private in xterm.js), with a measured fallback. */
  private cell(): { cellW: number; cellH: number } {
    const dims = (this.term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } } })._core?._renderService?.dimensions?.css?.cell;
    if (dims && dims.width > 0 && dims.height > 0) return { cellW: dims.width, cellH: dims.height };
    const screen = this.term.element?.querySelector(".xterm-screen") as HTMLElement | null;
    if (screen && this.term.cols > 0) return { cellW: screen.clientWidth / this.term.cols, cellH: screen.clientHeight / this.term.rows };
    return { cellW: 9, cellH: 17 };
  }

  private hostCss(): string {
    const { cellW, cellH } = this.cell();
    const o = this.term.options;
    this.css = hostCss(o.theme, { cellW, cellH, px: this.px(), fontFamily: o.fontFamily ?? "monospace", fontSize: o.fontSize ?? 15, fonts: this.fonts });
    return this.css;
  }

  /** One device pixel in CSS pixels (`--hotty-px`, SPEC §8), the opposite of
   * `scale`. */
  private px(): number {
    return 1 / (window.devicePixelRatio || 1);
  }

  private scheme(): Scheme {
    return palette(this.term.options.theme).dark ? "dark" : "light";
  }

  /** On every render: did the cell size, font, theme or pixel density
   * change? A new pixel density (a zoom) changes `--hotty-px` and draws the
   * surfaces again, and tells the program nothing (SPEC §5.3). */
  private checkMetrics() {
    const { cellW, cellH } = this.cell();
    const o = this.term.options;
    const key = `${cellW}x${cellH}|${this.px()}|${this.font()}|${JSON.stringify(o.theme ?? {})}`;
    if (key === this.metrics.key) return;
    const first = this.metrics.cellW === 0;
    this.metrics = { cellW, cellH, key };
    if (first) this.told = { cellW, cellH, font: this.font() };
    else this.settle();
    if (this.surfaces.size === 0) return;
    const css = this.hostCss();
    const scheme = this.scheme();
    for (const s of this.surfaces.values()) s.setHostCss(css, scheme);
    this.resizeStage(css, scheme);
    this.reposition();
  }

  /** The sources are laid out, and the stage placed, at the new cell. */
  private resizeStage(css: string, scheme: Scheme) {
    const motion = this.motion;
    if (!motion) return;
    const { cellW, cellH } = this.cell();
    for (const s of motion.allCopies()) {
      s.setHostCss(css, scheme);
      s.setSize(s.cols, s.rows, cellW, cellH);
    }
    for (const s of this.surfaces.values()) if (motion.isSource(s.name)) s.setSize(s.cols, s.rows, cellW, cellH);
    const s = motion.name === null ? undefined : this.surfaces.get(motion.name);
    if (s) motion.relayout(s.cols * cellW, s.rows * cellH, (name) => this.cellsOn(name, s.cols, s.rows));
  }

  /** What sets the cell's size, besides the pixel density. */
  private font(): string {
    const o = this.term.options;
    return `${o.fontFamily}|${o.fontSize}|${o.lineHeight}|${o.letterSpacing}`;
  }

  /** The capabilities the program hears: it asked for them with its query,
   * and answers differ from them in `caps` (SPEC §4). */
  private hear(caps: Body): Body {
    const { cellW, cellH } = this.cell();
    this.heard = caps;
    this.lastPointer = "";
    this.version = String(caps.v);
    this.motions = this.version === "0.13";
    if (!this.motions) this.dropMotion();
    else if (this.term.element) this.spares(this.ensureLayer(), SPARES);
    // Zones need a session that has them (SPEC §9.13): a query answered
    // without them drops what the program had.
    const zones = Array.isArray(caps.features) && caps.features.includes("zones");
    if (!zones && this.zonesOn) this.discardZones();
    this.zonesOn = zones;
    // An 0.11 session shows none of §9.11.
    if (this.version === "0.11") for (const surface of this.surfaces.values()) surface.dropFeedback();
    this.told = { cellW, cellH, font: this.font() };
    return caps;
  }

  /** Once the cell, font and theme settle, the program hears what changed.
   * xterm.js may take a font and its cell in two renders, so this waits for
   * both. */
  private settle() {
    if (this.capsTimer) clearTimeout(this.capsTimer);
    this.capsTimer = setTimeout(() => {
      this.capsTimer = null;
      this.tellCaps();
    }, 100);
  }

  /**
   * Sends `caps` (SPEC §4, §9) with every field that differs from what the
   * program last heard, to a program that asked for the capabilities. A
   * zoom changes `scale` alone and sends nothing, and moves the cell only by
   * device pixel rounding, with the font kept: that is not a new `cellcss`.
   */
  private tellCaps() {
    const { cellW, cellH } = this.cell();
    const font = this.font();
    const t = this.told;
    const owed = (font !== t.font && (cellW !== t.cellW || cellH !== t.cellH)) || Math.abs(cellW - t.cellW) > 1 || Math.abs(cellH - t.cellH) > 1;
    if (owed) this.told = { cellW, cellH, font };
    const heard = this.heard;
    if (!heard) return;
    const now = this.capabilities(String(heard.v));
    const same = (a: unknown, b: unknown) => JSON.stringify(a, plain) === JSON.stringify(b, plain);
    const changed: Record<string, Value> = {};
    for (const [k, v] of Object.entries(now)) {
      if (v == null || (k === "cellcss" && !owed) || same(v, heard[k])) continue;
      changed[k] = v;
    }
    if (Object.keys(changed).every((k) => k === "scale")) return;
    this.heard = { ...heard, ...changed };
    this.sendEvent({ s: "", e: "caps", t: "", detail: changed, finger: -1 });
  }
}

/** A body's value as JSON would show it, a `Float` by its value. */
const plain = (_: string, x: unknown) => (x instanceof Float ? { float: x.value } : x);

/** Runs `f` after `chain`, synchronously when nothing before it was async. */
function sequence(chain: Promise<void> | undefined, f: () => void | Promise<void>): Promise<void> | undefined {
  if (chain) return chain.then(f);
  const r = f();
  return r instanceof Promise ? r : undefined;
}

/** xterm.js's default for an OSC 8 link with no linkHandler, as it has it:
 * ask, then open without an opener. */
function openAfterConfirm(uri: string): void {
  if (!confirm(`Do you want to navigate to ${uri}?\n\nWARNING: This link could potentially be dangerous`)) return;
  const w = window.open();
  if (!w) {
    console.warn("Opening link blocked as opener could not be cleared");
    return;
  }
  try {
    w.opener = null;
  } catch {
    // Electron can throw
  }
  w.location.href = uri;
}

/**
 * xterm.js scrolls its scrollback with VS Code's scrollable, which reads the
 * legacy `wheelDeltaX`/`wheelDeltaY` wherever the browser has them (Chromium,
 * WebKit), before `deltaX`/`deltaY`. A real wheel's own values are kept. On
 * a constructed event (a touch drag's) they are the browser's guess: 0 in
 * some versions, in Chromium 15x the delta itself, with the sign of a wheel
 * the other way, so the drag scrolled backwards. Its values are worked out
 * here instead, so that the scrollback moves as far as the finger, and the
 * way it moves: the scrollable moves 50 pixels per 120 of wheelDelta.
 */
function legacyWheelDelta(ev: WheelEvent, from: WheelEvent) {
  if (!("wheelDeltaY" in WheelEvent.prototype)) return; // Firefox reads deltaY
  const legacy = from as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
  const real = from.isTrusted;
  const pixels = from.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : from.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : 400;
  const x = (real && legacy.wheelDeltaX) || -from.deltaX * pixels * (120 / 50);
  const y = (real && legacy.wheelDeltaY) || -from.deltaY * pixels * (120 / 50);
  Object.defineProperty(ev, "wheelDeltaX", { value: x });
  Object.defineProperty(ev, "wheelDeltaY", { value: y });
}
