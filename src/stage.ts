// The motion stage (SPEC §5.6): one placement on the alternate screen whose
// views sample sources, which are documents of their own and take no input,
// and at most one rectangle of live cells. The plan says where the views are
// and where each gesture takes them; the stage moves them itself, and tells
// the program one thing when a gesture is done (§9.12).

import { Motion } from "./motion.ts";
import type { Op } from "./delta.ts";
import { float, type Body } from "./msgpack.ts";
import { type Camera, FAR, overlap, type Plan, type Point, type Pose, type Rect, type Route, uncovered, type View, ZOOM_MAX, ZOOM_MIN } from "./plan.ts";
import type { Surface } from "./surface.ts";
import { glassOffset } from "./touch.ts";

export interface StageHost {
  /** The screen's layer, which the stage sits in. */
  layer: HTMLElement;
  /** Another surface in `layer` that shows what `from` does. */
  copy(from: Surface, layer: HTMLElement): Surface;
  /** The most copies at once. */
  copies: number;
  /** The painted cells, as elements at the screen's origin. */
  snapshot(): HTMLElement | null;
  /** An event of the stage's surface. */
  emit(kind: "motion" | "camera", action: string, detail: Body): void;
  /** A pointer went down on the stage, which may yet be a pan: the
   * terminal takes the focus where no surface has the keyboard, and
   * nothing else changes. */
  touched(): void;
  /** A press on the stage by a pointer of the kind `by` (a pointer
   * event's `pointerType`): the keyboard goes to the terminal, and what is
   * selected in a surface is dropped. */
  pressed(by: string): void;
  /** Whether a mouse gesture that began on the cells is under way. */
  cellsHeld(): boolean;
  /** A press with Alt held on the stage, a move of its gesture or its
   * release (SPEC §9.2): the same on the cells beneath. */
  cells(kind: "down" | "move" | "up", e: PointerEvent, button: number): void;
  /** The terminal's background. */
  background(): string;
  /** Takes an element of the stage out of the document: now, or when the
   * fingers in its frames are up (`leave.ts`). */
  leave(el: HTMLElement): void;
}

interface Source {
  /** Its surface, which is made when it is first needed: a program prepares
   * many more than the user comes to see. */
  surface: Surface | null;
  make(): Surface;
  /** The stage it is bound to, and which document that surface had. */
  stage: string;
  generation: number;
  /** More of it, for a frame that shows it more than once. */
  copies: Surface[];
}

/** A view where it is drawn, in the stage's pixels. */
interface Drawn extends View {
  /** It shows the cells frozen, not its source. */
  frozen: boolean;
}

interface Drag {
  view?: View;
  button: number;
  /** A finger began it. */
  touch: boolean;
  /** The kind of pointer that began it (`pointerType`). */
  by: string;
  /** Where it went down in the stage, for the view it carries. */
  origin: Point;
  /** Where its way counts from, on the glass (`glass`, `way`): where it
   * went down, the middle of two fingers when the second came, or where a
   * move that played was landed. A pinch's camera counts on from its last
   * step. */
  from: Point;
  /** The zoom a pinch began at. */
  zoom0?: number;
  samples: Motion;
  moved: boolean;
  sort: boolean;
  dir?: "left" | "right" | "up" | "down";
  camera?: Camera;
  /** How far apart two fingers were. */
  pinch?: number;
  action?: string;
  /** The action is a divider's. */
  resizes: boolean;
  /** How far along the action's route, in pixels and as a part of it. */
  distance: number;
  progress: number;
  offset: number;
  /** It turned out to press, and the host was told (`press`). */
  pressed?: boolean;
}

/** What has a stage's camera (SPEC §9.12). */
type Phase = "held" | "coast" | "rest";

interface Burst {
  action: string;
  axis: 0 | 1;
  sign: number;
  travel: Point;
  threshold: number;
  distance: number;
  progress: number;
}

/** How far a press goes before it drags. */
const SLOP = 8;
/** How long a press holds before it moves a view in its order. */
const HOLD_MS = 380;
/** How long a wheel rests before its gesture ends. */
const REST_MS = 90;
/** How long after it commits a wheel starts nothing. */
const QUIET_MS = 150;
/** Camera events go out at most this often. */
const CAMERA_MS = 120;
const ROLLBACK_MS = 200;
const COMMIT_MS = 300;
/** Where a view that changes its source changes it. */
const SWITCH = 0.65;
const COAST_MS = 275;
const COAST_MAX = 2.8;
const COAST_MIN = 0.025;

const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const contains = ([x, y, w, h]: Rect, [u, v]: Point) => u >= x && u < x + w && v >= y && v < y + h;
const mix = (a: Rect, b: Rect, p: number) => a.map((n, i) => n + p * (b[i]! - n)) as Rect;

export class MotionStage {
  private readonly host: StageHost;
  private readonly root: HTMLDivElement;
  /** What takes the pointer over the cells, where a view above them does. */
  private readonly shield: HTMLDivElement;
  private readonly sources = new Map<string, Source>();
  private readonly abort = new AbortController();
  private copies = 0;

  private placed: string | null = null;
  private size: Point = [0, 0];
  private plan: Plan | null = null;
  /** The confirmed plan, until the flight to it is over. */
  private queued: Plan | null = null;
  /** The plan a flight that no gesture began is to. */
  private coming: Plan | null = null;
  /** The action the program has yet to answer. */
  private pending = "";
  private offsets = new Map<string, number>();
  private pose: Drawn[] = [];
  private shown = new Set<HTMLElement>();
  private frozen: HTMLElement | null = null;
  private tip = "";

  private frame = 0;
  /** What the move that plays does when it ends. */
  private landing: (() => void) | null = null;
  /** A tap made while a move played, which acts when it has landed: the
   * view's id and its action. */
  private tapped: [string, string] | null = null;
  private coast = 0;
  /** The frame a camera move waits for to write its views. */
  private late = 0;
  /** A stage at rest has yet to draw what changed under it (`redraw`). */
  private owed = false;
  private hold = 0;
  private cameraTimer = 0;
  private wheelTimer = 0;
  private quietUntil = 0;
  private burst: Burst | null = null;
  private drag: Drag | null = null;
  /** A press the program has, to its release (SPEC §9.2): its pointer, its
   * button and its newest event, which says where a release is that the
   * browser tells no place of. */
  private passed: { pointer: number; button: number; last: PointerEvent } | null = null;
  private pointers = new Map<number, Point>();
  /** The same pointers on the glass (`glass`). */
  private glasses = new Map<number, Point>();
  /** A primary button that went down where the stage takes no gesture
   * (it waits for the program, or a move plays over the cells' picture):
   * its lift in place is a click still, and a press (`press`). Where it
   * went down, on the glass. */
  private bare: { pointer: number; at: Point; by: string } | null = null;
  /** What has the camera, as the program was last told or takes it to be
   * (SPEC §9.12). */
  private phase: Phase = "rest";
  /** The pointers that hold the camera, each with its kind: those of a
   * gesture and those the gesture left on the glass when it ended, to the
   * last one's lift. */
  private holding = new Map<number, string>();

  constructor(host: StageHost) {
    this.host = host;
    const make = (name: string) => {
      const el = document.createElement("div");
      el.className = name;
      Object.assign(el.style, { position: "absolute", left: "0", top: "0", overflow: "hidden", touchAction: "none", userSelect: "none", visibility: "hidden" });
      host.layer.append(el);
      return el;
    };
    this.root = make("hotty-motion");
    this.shield = make("hotty-motion-shield");
    this.shield.style.pointerEvents = "none";
    const signal = this.abort.signal;
    for (const el of [this.root, this.shield]) {
      const on = <K extends keyof HTMLElementEventMap>(type: K, f: (e: HTMLElementEventMap[K]) => void) => el.addEventListener(type, f, { passive: false, signal });
      on("pointerdown", (e) => this.down(e));
      on("pointermove", (e) => this.move(e));
      on("pointerup", (e) => {
        this.up(e);
        this.letGo(e.pointerId);
      });
      // Cancelled, or its capture lost: nobody let go. After a lift the
      // capture is lost as well, and that pointer holds nothing by then.
      on("pointerleave", () => this.tooltip(""));
      for (const type of ["pointercancel", "lostpointercapture"] as const) {
        on(type, (e) => {
          this.lost(e);
          this.letGo(e.pointerId, true);
        });
      }
      on("wheel", (e) => this.wheel(e));
      on("contextmenu", (e) => e.preventDefault());
      // xterm.js listens around the stage, and none of this is for the cells:
      // but a release there ends what it began on them.
      for (const type of ["pointerdown", "wheel", "contextmenu", "mousedown", "click", "dblclick", "auxclick", "touchstart", "touchmove", "touchend", "touchcancel"] as const) {
        on(type, (e) => e.stopPropagation());
      }
      for (const type of ["mousemove", "mouseup"] as const) {
        on(type, (e) => {
          if (!host.cellsHeld()) e.stopPropagation();
        });
      }
    }
    // A touchpad's pinch is Ctrl and the wheel, which the cells have no use
    // for, and the browser would zoom the page.
    host.layer.parentElement?.addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey && !this.contains(e.target) && (this.plan?.camera || this.plan?.reveal) && contains([0, 0, ...this.size], this.point(e))) this.wheel(e);
      },
      { capture: true, passive: false, signal },
    );
    window.addEventListener("blur", () => {
      if (this.drag) this.rollback();
      this.letGo(undefined, true);
      this.tooltip("");
    }, { signal });
    // A hidden page has no frames: nothing waits for one there.
    document.addEventListener("visibilitychange", () => this.flush(), { signal });
  }

  dispose() {
    this.forgo();
    this.end();
    this.abort.abort();
    for (const name of [...this.sources.keys()]) this.forget(name);
    this.host.leave(this.root);
    this.host.leave(this.shield);
  }

  // --- Sources --------------------------------------------------------------

  /** What a source's surface is made in. */
  get layer(): HTMLElement {
    return this.root;
  }

  /** `name` is a source of the document `generation` of `stage`, whose
   * surface `make` gives. */
  bind(name: string, stage: string, generation: number, make: () => Surface) {
    const old = this.sources.get(name);
    this.sources.set(name, { surface: old?.surface ?? null, make, stage, generation, copies: old?.copies ?? [] });
    for (const copy of old?.copies ?? []) this.match(copy, old!.surface!);
    this.redraw();
  }

  /** The surface of a source was made. */
  made(surface: Surface) {
    this.inert(surface);
    const src = this.sources.get(surface.name);
    if (src) src.surface = surface;
  }

  isSource(name: string): boolean {
    return this.sources.has(name);
  }

  boundTo(name: string, stage: string, generation: number): boolean {
    const s = this.sources.get(name);
    return s !== undefined && s.stage === stage && s.generation === generation;
  }

  forget(name: string) {
    for (const copy of this.sources.get(name)?.copies ?? []) this.drop(copy);
    this.sources.delete(name);
  }

  /** The source's document took `ops`. */
  delta(name: string, ops: Op[]) {
    for (const copy of this.sources.get(name)?.copies ?? []) copy.delta(ops);
  }

  *allCopies(): Iterable<Surface> {
    for (const s of this.sources.values()) yield* s.copies;
  }

  /** A surface that nobody reaches: it is drawn, and no more. */
  private inert(s: Surface) {
    s.box.inert = true;
    Object.assign(s.box.style, { pointerEvents: "none", transformOrigin: "0 0", visibility: "inherit", display: "none" });
  }

  private match(copy: Surface, from: Surface) {
    copy.copy(from);
    copy.setSize(from.cols, from.rows, from.cellW, from.cellH);
  }

  private drop(copy: Surface) {
    this.shown.delete(copy.box);
    copy.destroy();
    this.copies--;
  }

  /** The copy number `n` of a source, 0 its own surface; null past what the
   * stage may hold. */
  private instance(src: Source, n: number, used: Set<HTMLElement>): HTMLElement | null {
    const surface = (src.surface ??= src.make());
    if (n === 0) return surface.box;
    const old = src.copies[n - 1];
    if (old) return old.box;
    if (this.copies >= this.host.copies && !this.evict(used)) return null;
    const copy = this.host.copy(surface, this.root);
    this.inert(copy);
    this.match(copy, surface);
    copy.box.dataset.copy = String(n);
    src.copies.push(copy);
    this.copies++;
    return copy.box;
  }

  /** Lets go of a copy this frame has no use for. */
  private evict(used: Set<HTMLElement>): boolean {
    for (const s of this.sources.values()) {
      const last = s.copies[s.copies.length - 1];
      if (!last || used.has(last.box) || this.shown.has(last.box)) continue;
      s.copies.pop();
      this.drop(last);
      return true;
    }
    return false;
  }

  // --- The placement ----------------------------------------------------------

  /** The surface that is the stage, null while none is. */
  get name(): string | null {
    return this.placed;
  }

  /** Whether a view moves, or a gesture holds one. */
  get busy(): boolean {
    return this.frame !== 0 || this.coast !== 0 || this.drag !== null || this.burst !== null;
  }

  /** The plan's revision; 0 before the first. */
  get rev(): number {
    return (this.queued ?? this.plan)?.rev ?? 0;
  }

  /** The camera where the user has it. */
  get camera(): number[] | undefined {
    return this.plan?.camera?.slice();
  }

  contains(target: EventTarget | null): boolean {
    return target instanceof Node && (this.root.contains(target) || this.shield.contains(target));
  }

  /** Whether the stage covers a surface in the same layer at (x, y) of the
   * page. */
  over(box: HTMLElement, x: number, y: number): boolean {
    if (this.placed === null) return false;
    const r = this.root.getBoundingClientRect();
    if (!contains([r.left, r.top, r.width, r.height], [x, y])) return false;
    const [mine, its] = [Number(this.root.style.zIndex) || 0, Number(box.style.zIndex) || 0];
    return its < mine || (its === mine && !(this.root.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING));
  }

  /** Where the stage is: from the screen's origin, `width` by `height`. */
  place(name: string, width: number, height: number, z: number) {
    this.placed = name;
    this.size = [width, height];
    for (const el of [this.root, this.shield]) {
      Object.assign(el.style, { width: `${width}px`, height: `${height}px`, zIndex: String(z), visibility: "visible" });
    }
    this.root.style.pointerEvents = "auto";
  }

  /** The cell's size or the theme changed: `cells` is where the live ones
   * are now. */
  relayout(width: number, height: number, cells: (name: string) => Rect | null) {
    this.size = [width, height];
    for (const el of [this.root, this.shield]) Object.assign(el.style, { width: `${width}px`, height: `${height}px` });
    for (const plan of this.plans()) {
      for (const v of plan.views) {
        const at = v.cells === undefined ? null : cells(v.cells);
        if (at) v.r = at;
      }
    }
    this.redraw();
  }

  /** A new plan, read already, whose revision is past the last one's. */
  install(next: Plan) {
    // A flight starts from where the camera is, not from where it was drawn.
    this.flush();
    // And from the plan as it is now: what a stage at rest has yet to draw
    // (`redraw`) this plan draws, with its flight's first frame or itself.
    if (this.owed) {
      this.owed = false;
      this.thaw();
      this.tip = "";
      if (this.plan) this.pose = this.project(this.plan);
    }
    const confirmed = this.pending !== "" && next.ack === this.pending;
    // An answer that comes quickly does not cut the flight short.
    if (this.frame && (confirmed || this.queued)) {
      this.queued = next;
      return;
    }
    const from = this.pose;
    if (this.plan && !confirmed && next.ms && !reduced()) {
      this.freeze();
      this.stop();
      this.coming = next;
      this.animate(from, this.project(next), next.shift, 0, 1, next.ms, () => this.settle(next));
      return;
    }
    this.stop();
    this.settle(next);
  }

  /** The cells surface `name` is not on the screen any more. */
  release(name: string) {
    for (const plan of this.plans()) for (const v of plan.views) if (v.cells === name) v.cells = undefined;
    this.redraw();
  }

  /** The motion is over: the sources stay. */
  end() {
    this.forgo();
    // The stage goes under a press the program has: it is released here,
    // since no release may reach a stage that is gone.
    this.passedUp();
    if (this.placed === null) return;
    this.stop();
    this.thaw();
    this.placed = null;
    this.plan = null;
    this.pose = [];
    this.tip = "";
    this.offsets.clear();
    this.quietUntil = 0;
    for (const el of this.shown) el.style.display = "none";
    this.shown.clear();
    this.guard([]);
    delete this.root.dataset.rev;
    for (const el of [this.root, this.shield]) el.style.visibility = "hidden";
  }

  /** Cuts a gesture or a flight short, back to the plan's own pose. */
  cancel() {
    if (!this.plan) return;
    // The program has no part in this cut: it is told that the camera
    // rests, and, where an input held it, that nobody let go.
    this.free();
    this.tell("rest", this.phase === "held");
    this.stop();
    this.idle();
  }

  private plans(): Plan[] {
    return [this.plan, this.queued, this.coming].filter((p) => p !== null);
  }

  private settle(p: Plan) {
    this.plan = p;
    this.queued = null;
    this.coming = null;
    this.pending = "";
    this.root.dataset.rev = String(p.rev);
    this.idle();
  }

  /** Where the cells show through, everything else of the stage hides them. */
  private ground() {
    const opaque = this.frozen !== null || this.plans().some((p) => p.views.some((v) => v.cells !== undefined));
    this.root.style.background = opaque ? this.host.background() : "transparent";
  }

  // --- Drawing ----------------------------------------------------------------

  private route(action: string): Route | undefined {
    return this.plan?.routes.get(action);
  }

  private project(p: Pose): Drawn[] {
    const [cx, cy, k] = p.camera ?? [0, 0, 1];
    return p.views.map((v) => {
      const [x, y, w, h] = v.r;
      return { ...v, frozen: false, r: v.world ? [cx + x * k, cy + y * k, w * k, h * k] : [x, y - (this.offsets.get(v.scroll) ?? 0), w, h] };
    });
  }

  /** Copies the cells the plan shows live, as they are painted now. */
  private freeze() {
    const live = this.plan?.views.find((v) => v.cells !== undefined);
    if (this.frozen || !live) return;
    const cells = this.host.snapshot();
    if (!cells) return;
    const [x, y, w, h] = live.r;
    const box = document.createElement("div");
    box.className = "hotty-frozen";
    box.inert = true;
    Object.assign(box.style, {
      position: "absolute", left: "0", top: "0", width: `${w}px`, height: `${h}px`, overflow: "hidden",
      pointerEvents: "none", transformOrigin: "0 0", background: this.host.background(),
    });
    Object.assign(cells.style, { position: "absolute", left: `${-x}px`, top: `${-y}px` });
    box.append(cells);
    this.root.append(box);
    this.frozen = box;
  }

  private thaw() {
    if (this.frozen) this.shown.delete(this.frozen);
    this.frozen?.remove();
    this.frozen = null;
  }

  /** At rest: the plan's own pose, the cells live. */
  private idle() {
    this.owed = false;
    this.thaw();
    this.tip = "";
    if (this.plan) this.draw(this.project(this.plan), true);
  }

  /** Draws again what changed under a stage at rest: a source's document
   * or size, the cells' size, a cells surface that left. A flight's next
   * frame does, and a gesture's next move.
   *
   * Several come in one write, a document for each of a plan's views and
   * then often the plan, so it draws once, when whoever called is through:
   * in a microtask, which runs before anything is painted and before any
   * input is heard, in a frame's callback and in a hidden page too. Not at
   * all where the plan's own draw comes first (`install`). */
  private redraw() {
    if (this.owed || !this.rests()) return;
    this.owed = true;
    queueMicrotask(() => {
      if (!this.owed) return;
      this.owed = false;
      if (this.rests()) this.idle();
    });
  }

  /** Placed, with a plan, and nothing that moves it or waits for one. */
  private rests(): boolean {
    return this.placed !== null && this.plan !== null && !this.frame && !this.drag && !this.burst && !this.pending;
  }

  private draw(views: Drawn[], rest = false) {
    // Whatever waited for the frame is older than this.
    this.forgo();
    this.pose = views;
    this.ground();
    const [width, height] = this.size;
    const visible = new Set<HTMLElement>();
    const counts = new Map<string, number>();
    const live = rest ? views.findIndex((v) => v.cells !== undefined) : -1;
    for (const [i, v] of views.entries()) {
      if (i === live || v.alpha === 0 || !overlap(v.r, [0, 0, width, height]) || (v.clip && !overlap(v.r, v.clip))) continue;
      let box = v.frozen ? this.frozen : null;
      if (!box) {
        const src = this.sources.get(v.src);
        if (!src) continue;
        const n = counts.get(v.src) ?? 0;
        counts.set(v.src, n + 1);
        box = this.instance(src, n, visible);
        if (!box) continue;
      }
      const [x, y, w, h] = v.r;
      const sx = w / parseFloat(box.style.width);
      const sy = h / parseFloat(box.style.height);
      Object.assign(box.style, {
        display: "block",
        transform: `translate(${x}px, ${y}px) scale(${sx}, ${sy})`,
        opacity: String(v.alpha),
        zIndex: String(i),
        clipPath: v.clip ? clipTo(v.clip, v.r, sx, sy) : "",
      });
      visible.add(box);
    }
    for (const el of this.shown) if (!visible.has(el)) el.style.display = "none";
    this.shown = visible;
    this.open(views, live);
  }

  /** Opens the stage over the live cells, but where a later view covers
   * them, and takes the pointer for the views above them that want it. */
  private open(views: Drawn[], live: number) {
    const cells = this.above(views, live);
    if (!cells) {
      this.root.style.clipPath = "";
      this.guard([]);
      return;
    }
    const box = ([x, y, w, h]: Rect) => `M${x} ${y}h${w}v${h}h${-w}Z`;
    this.root.style.clipPath = `path(evenodd, "${[[0, 0, ...this.size] as Rect, ...uncovered(cells.at, cells.covers)].map(box).join("")}")`;
    this.guard(cells.takes);
  }

  /** Where the cells' view, `views[live]`, is on the stage, and where the
   * views after it lie over it: those that cover the cells (a source), and
   * those that take the pointer there (a zone). Null with no such view on
   * the stage. */
  private above(views: Drawn[], live: number): { at: Rect; covers: Rect[]; takes: Rect[] } | null {
    const at = live < 0 ? null : overlap(views[live]!.r, [0, 0, ...this.size]);
    if (!at) return null;
    const covers: Rect[] = [];
    const takes: Rect[] = [];
    for (const v of views.slice(live + 1)) {
      const r = v.alpha > 0 ? overlap(at, v.clip ? (overlap(v.r, v.clip) ?? [0, 0, 0, 0]) : v.r) : null;
      if (r && v.src) covers.push(r);
      if (r && v.hit) takes.push(r);
    }
    return { at, covers, takes };
  }

  /** A point is the cells' in the picture of a move that plays: on the view
   * that shows them live in the plan it ends in, where it is drawn now,
   * and under no later view that covers them or takes the pointer. At rest
   * the stage is open there and the terminal has the pointer (`open`);
   * while the move plays the cells are a picture of themselves, somewhere
   * else perhaps, and a press on it is neither's. */
  private onCells(at: Point): boolean {
    const id = (this.coming ?? this.plan)?.views.find((v) => v.cells !== undefined)?.id;
    const cells = id === undefined ? null : this.above(this.pose, this.pose.findIndex((v) => v.id === id));
    return cells !== null && contains(cells.at, at) && ![...cells.covers, ...cells.takes].some((r) => contains(r, at));
  }

  /** The same boxes stay the same elements: one made anew under the pointer
   * would be a leave and an enter. */
  private guard(takes: Rect[]) {
    const key = JSON.stringify(takes);
    if (this.shield.dataset.at === key) return;
    this.shield.dataset.at = key;
    this.shield.replaceChildren(...takes.map(([x, y, w, h]) => {
      const el = document.createElement("div");
      Object.assign(el.style, { position: "absolute", pointerEvents: "auto", left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
      return el;
    }));
  }

  /** The views a part `p` of the way from one pose to another. One that is
   * in both goes from its box to the other; the rest slide in and out by
   * `shift`, or fade without one. */
  private between(from: Drawn[], to: Drawn[], [dx, dy]: Point, p: number): Drawn[] {
    const slide = (v: Drawn, d: number, fade: number): Drawn => {
      const by = ([x, y, w, h]: Rect): Rect => [x + dx * d, y + dy * d, w, h];
      return { ...v, r: by(v.r), clip: v.clip && by(v.clip), alpha: v.alpha * (dx || dy ? 1 : fade) };
    };
    // The cells under a view that has them are frozen for the whole flight:
    // the new ones are the plan's it ends in.
    const start = (v: Drawn): Drawn => ({ ...v, frozen: v.frozen || (v.cells !== undefined && this.frozen !== null), cells: undefined });
    const left = new Map(from.map((v) => [v.id, start(v)]));
    const coming = to.map((v) => {
      const old = left.get(v.id);
      left.delete(v.id);
      if (!old) return slide({ ...v, cells: undefined }, p - 1, p);
      const keep = p < SWITCH || !v.src;
      return {
        ...v,
        cells: undefined,
        src: keep ? old.src : v.src,
        frozen: keep && old.frozen,
        r: mix(old.r, v.r, p),
        clip: old.clip || v.clip ? mix(old.clip ?? old.r, v.clip ?? v.r, p) : undefined,
        alpha: old.alpha + (v.alpha - old.alpha) * p,
      };
    });
    return [...Array.from(left.values(), (v) => slide(v, p, 1 - p)), ...coming];
  }

  /** A gesture holds the stage a part `p` of the way to `to`. */
  private scrub(to: Route, p: number) {
    if (!this.plan || reduced()) return;
    this.freeze();
    this.draw(this.between(this.project(this.plan), this.project(to), to.shift, p));
  }

  private animate(from: Drawn[], to: Drawn[], shift: Point, a: number, b: number, ms: number, done: () => void) {
    const start = performance.now();
    const duration = reduced() ? 0 : ms * Math.abs(b - a);
    const tick = (now: number) => {
      const t = duration ? clamp((now - start) / duration) : 1;
      this.draw(this.between(from, to, shift, b + (a - b) * (1 - t) ** 3));
      this.frame = t < 1 ? requestAnimationFrame(tick) : 0;
      if (t >= 1) this.land();
    };
    this.landing = done;
    tick(start);
  }

  /** The move that plays is over, where it ends: in time, or now, because
   * a gesture that began under it is under way. Then a tap made meanwhile
   * acts, if the plan still has its view with that action. */
  private land() {
    const done = this.landing;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.landing = null;
    done?.();
    const d = this.drag;
    const tap = this.tapped;
    this.tapped = null;
    if (!this.plan || this.placed === null) return;
    if (d?.sort) {
      // Held long enough while the move played: it is carried from here.
      const at = this.pointers.values().next().value ?? d.origin;
      this.lift(d, at[0] - d.origin[0], at[1] - d.origin[1]);
    } else if (tap && !d && this.ready() && this.plan.views.some((v) => v.id === tap[0] && v.hit?.tap === tap[1])) this.activate(tap[1]);
  }

  // --- Gestures ---------------------------------------------------------------

  /** The stage is at rest: a gesture may act. */
  private ready(): boolean {
    return this.plan !== null && this.placed !== null && !this.frame && !this.pending;
  }

  /** A pointer may be taken: at rest, and while a move plays that no action
   * waits behind, a plan's own or a rollback. That move plays on under a
   * press, and is over where it ends once the pointer has moved or a second
   * finger is down (`land`). While an action waits for its answer nothing
   * is taken (SPEC §9.12). */
  private takes(): boolean {
    return this.plan !== null && this.placed !== null && !this.pending;
  }

  private clearGesture() {
    this.flush();
    clearTimeout(this.hold);
    clearTimeout(this.wheelTimer);
    this.burst = null;
    this.drag = null;
    const pointers = [...this.pointers.keys()];
    this.pointers.clear();
    this.glasses.clear();
    // A pointer that still holds the camera keeps its capture, so that its
    // lift is heard wherever it is.
    for (const id of pointers) if (!this.holding.has(id) && this.root.hasPointerCapture(id)) this.root.releasePointerCapture(id);
  }

  private stop() {
    this.rested();
    this.clearGesture();
    this.stopCoast();
    this.stopCamera();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.landing = null;
    this.tapped = null;
    this.pending = "";
    this.queued = null;
    this.coming = null;
  }

  /** Back along `action`'s route, with nothing told. */
  private back(action: string | undefined, progress: number) {
    const to = action ? this.route(action) : undefined;
    this.clearGesture();
    if (!to || !this.plan || progress === 0) return this.idle();
    this.freeze();
    this.animate(this.project(this.plan), this.project(to), to.shift, progress, 0, ROLLBACK_MS, () => this.idle());
  }

  private rollback() {
    // Under a move that plays, a press was no gesture yet: it is let go and
    // the move plays on, with its cells as they are.
    if (this.frame) return this.clearGesture();
    this.back(this.drag?.action, this.drag?.progress ?? 0);
  }

  private activate(action: string, travel: Point = [0, 0], progress = 0, drop = "") {
    const from = this.plan!;
    this.rested();
    this.stopCoast();
    this.stopCamera();
    this.clearGesture();
    this.tooltip("");
    const to = this.route(action);
    if (to) {
      this.freeze();
      this.animate(this.project(from), this.project(to), to.shift, progress, 1, from.ms || COMMIT_MS, () => {
        if (this.queued) this.settle(this.queued);
      });
    }
    this.pending = action;
    this.host.emit("motion", action, { rev: from.rev, travel: travel.map(float), drop, camera: (from.camera ?? [0, 0, 1]).map(float) });
  }

  /** Lays the route `action` over the stage, while the pointer is on what
   * names it. */
  private tooltip(action: string) {
    if (this.tip === action || !this.ready() || this.drag || this.burst) return;
    this.tip = action;
    const over = action ? this.route(action) : undefined;
    if (over) this.draw([...this.project(this.plan!), ...this.project(over).map((v) => ({ ...v, hit: undefined }))], true);
    else this.idle();
  }

  /** The view at a point. While a move plays, the one drawn there now, of
   * those the plan it ends in has: a view that is leaving is nothing to
   * press, and its zone is the old plan's. */
  private pick(at: Point): View | undefined {
    const end = this.coming ?? this.plan;
    if (!end) return undefined;
    const rest = this.project(end);
    const under = (v: Drawn) => v.alpha > 0 && contains(v.r, at) && (!v.clip || contains(v.clip, at));
    if (!this.frame) return rest.findLast((v) => v.hit && under(v));
    const zones = new Map(rest.filter((v) => v.hit).map((v) => [v.id, v]));
    const drawn = this.pose.findLast((v) => zones.has(v.id) && under(v));
    return drawn && zones.get(drawn.id);
  }

  /** Moves the camera. The views are written once a frame, however many
   * pointer events it brings: two fingers bring two. `now` is for a caller
   * that is in a frame's callback itself. */
  private look(to: Camera, now = false) {
    const p = this.plan!;
    p.camera = [clamp(to[0], -FAR, FAR), clamp(to[1], -FAR, FAR), to[2]];
    if (now || document.visibilityState === "hidden") this.draw(this.project(p), true);
    else {
      this.late ||= requestAnimationFrame(() => {
        this.late = 0;
        if (this.placed !== null && this.plan) this.draw(this.project(this.plan), true);
      });
    }
    this.cameraTimer ||= window.setTimeout(() => {
      this.cameraTimer = 0;
      // A wheel's report says no phase: when it stops, nothing tells. Under
      // a pointer that holds the camera it says so all the same.
      this.host.emit("camera", "", { rev: p.rev, camera: p.camera!.map(float), ...(this.phase !== "rest" && { phase: this.phase }) });
    }, CAMERA_MS);
  }

  /** What has the camera changed (SPEC §9.12): told at once, where the camera
   * is, in place of a report that waits. During a plan's move, with the plan
   * and the camera it ends in. `cut`: it rests because the input that held
   * it was cancelled or lost its capture, and nobody let go. */
  private tell(phase: Phase, cut = false) {
    if (phase === this.phase) return;
    this.phase = phase;
    const p = this.coming ?? this.plan;
    if (!p?.camera) return;
    this.stopCamera();
    this.host.emit("camera", "", { rev: p.rev, camera: p.camera.map(float), phase, ...(cut && { cut: true }) });
  }

  /** A pointer that held the camera is up or, `cut`, lost, or with no `id`
   * all of them are: when none holds it any more, it coasts or it rests.
   * Of several, the last to end says which: a lift after another's cancel
   * is a lift. */
  private letGo(id?: number, cut = false) {
    if (id === undefined) {
      if (!this.holding.size) return;
      this.free();
    } else if (!this.holding.delete(id) || this.holding.size) return;
    if (this.coast) this.tell("coast");
    else this.tell("rest", cut);
  }

  /** No pointer holds the camera any more, whatever is still down. */
  private free() {
    const ids = [...this.holding.keys()];
    this.holding.clear();
    for (const id of ids) if (this.root.hasPointerCapture(id)) this.root.releasePointerCapture(id);
  }

  /** A plan or a committed action ends what had the camera: it is at rest
   * with nothing told, and the pointers from before tell nothing more. */
  private rested() {
    this.free();
    this.phase = "rest";
  }

  /** Writes now what waited for the frame: the plan's pose under the camera
   * as it is. */
  private flush() {
    if (!this.late) return;
    this.forgo();
    if (this.placed !== null && this.plan) this.draw(this.project(this.plan), true);
  }

  /** Nothing waits for the frame any more. */
  private forgo() {
    cancelAnimationFrame(this.late);
    this.late = 0;
  }

  private stopCamera() {
    clearTimeout(this.cameraTimer);
    this.cameraTimer = 0;
  }

  private stopCoast() {
    cancelAnimationFrame(this.coast);
    this.coast = 0;
  }

  private glide(velocity: Point) {
    if (reduced()) return;
    let [vx, vy] = velocity.map((n) => clamp(n, -COAST_MAX, COAST_MAX)) as Point;
    let last = performance.now();
    const tick = (now: number) => {
      const [x, y, k] = this.plan!.camera!;
      const decay = Math.exp(-Math.max(0, now - last) / COAST_MS);
      last = now;
      this.look([x + vx * COAST_MS * (1 - decay), y + vy * COAST_MS * (1 - decay), k], true);
      vx *= decay;
      vy *= decay;
      this.coast = Math.hypot(vx, vy) > COAST_MIN ? requestAnimationFrame(tick) : 0;
      if (!this.coast && this.phase === "coast") this.tell("rest");
    };
    if (Math.hypot(vx, vy) > COAST_MIN) this.coast = requestAnimationFrame(tick);
  }

  /** What was at `from` under the camera `c` is at `at`, `ratio` times as
   * large. A `wheel` all the way in on a view of the world taps that view.
   * An input that holds the camera taps nothing there, nor does a wheel
   * under one (SPEC §9.12): its lift's report has the scale, and the
   * program decides. */
  private zoom([x, y, s]: Camera, from: Point, at: Point, ratio: number, wheel = false) {
    const k = clamp(s * ratio, ZOOM_MIN, ZOOM_MAX);
    this.look([at[0] + ((x - from[0]) * k) / s, at[1] + ((y - from[1]) * k) / s, k]);
    if (!wheel || this.phase === "held" || k < ZOOM_MAX || ratio <= 1) return;
    const v = this.pick(at);
    if (v?.world && v.hit?.tap) this.activate(v.hit.tap);
  }

  /** Scrolls the views of the group `name`, each within its clip. */
  private scroll(name: string, offset: number) {
    let max = 0;
    for (const { scroll, r, clip } of this.plan!.views) if (scroll === name && clip) max = Math.max(max, r[1] + r[3] - clip[1] - clip[3]);
    this.offsets.set(name, clamp(offset, 0, max));
    this.idle();
  }

  private point(e: MouseEvent): Point {
    const r = this.root.getBoundingClientRect();
    return [((e.clientX - r.left) * this.size[0]) / (r.width || 1), ((e.clientY - r.top) * this.size[1]) / (r.height || 1)];
  }

  /** Where a pointer is on the glass, in CSS pixels: the event's own
   * point less the visual viewport's offset (`glassOffset`), and nothing
   * of where the stage lies. How far a pointer went is measured between
   * two of these (`way`): its slop, a pan's step, a scrub's and a swipe's
   * distance, its speed. `point` is where it is in the stage, for what it
   * is over. The two differ when the page moves under a pointer that
   * stands still, with the visual viewport or by its own layout: its place
   * changes, and it went nowhere. */
  private glass(e: MouseEvent): Point {
    const [ox, oy] = glassOffset(window);
    return [e.clientX - ox, e.clientY - oy];
  }

  /** The way between two points of the glass, or a speed on it, in the
   * stage's pixels: by the stage's scale, as it is now. */
  private way(from: Point, to: Point): Point {
    const r = this.root.getBoundingClientRect();
    return [((to[0] - from[0]) * this.size[0]) / (r.width || 1), ((to[1] - from[1]) * this.size[1]) / (r.height || 1)];
  }

  /** The middle of two fingers in the stage, and how far apart they are:
   * that on the glass, as every distance. */
  private fingers(): [Point, number] {
    const [[x, y], [a, b]] = [...this.pointers.values()] as [Point, Point];
    const [p, q] = [...this.glasses.values()] as [Point, Point];
    return [[(x + a) / 2, (y + b) / 2], Math.max(1, Math.hypot(...this.way(p, q)))];
  }

  /** The middle of two fingers on the glass. */
  private amid(): Point {
    const [[x, y], [a, b]] = [...this.glasses.values()] as [Point, Point];
    return [(x + a) / 2, (y + b) / 2];
  }

  private down(e: PointerEvent) {
    // The browser makes no mouse events of it, which would focus the page.
    e.preventDefault();
    // It may be a pan or a pinch, which press nothing (SPEC §9.1): the
    // keyboard and what is selected stay until it turns out to press
    // (`press`).
    this.host.touched();
    this.bare = null;
    // A mouse's or a pen's press with Alt held is the program's (SPEC
    // §9.2), never the stage's: a press on the cells beneath, with every
    // move and the release, wherever the pointer goes. The press decides,
    // and Alt let go later changes nothing. A finger's is the stage's
    // whatever the keys.
    if (e.altKey && e.pointerType !== "touch" && !this.drag && !this.passed) {
      this.tooltip("");
      this.passed = { pointer: e.pointerId, button: e.button, last: e };
      try {
        this.root.setPointerCapture(e.pointerId);
      } catch {
        /* the browser routes a pressed mouse here anyway */
      }
      // The program's press is a press now.
      this.host.pressed(e.pointerType);
      this.host.cells("down", e, e.button);
      return;
    }
    // A touch that is the first finger has no other finger down. One still
    // counted here lifted without its lift being heard: what it began is let
    // go as a lost pointer's is, so that this touch is a press of its own
    // and no second finger of a pinch.
    if (e.pointerType === "touch" && e.isPrimary && this.drag?.touch) this.rollback();
    // The plan a move that plays ends in is the one this press is for.
    const camera = (this.coming ?? this.plan)?.camera;
    const at = this.point(e);
    const g = this.glass(e);
    if (this.passed || !this.takes() || this.pointers.size >= 2 || (e.button !== 0 && !(e.button === 1 && camera)) || (this.frame && this.onCells(at))) {
      // No gesture of the stage's. A click it is all the same, if it lifts
      // where it went down: not a secondary button's, which presses
      // nothing, and not a further finger's beside a gesture.
      if (!this.passed && !this.drag && e.button === 0) this.bare = { pointer: e.pointerId, at: g, by: e.pointerType };
      return;
    }
    // Another gesture begins: a tap that waited for the move is none.
    this.tapped = null;
    // A second finger ends the move now, and the two pinch from where it
    // ended; one alone leaves it playing until it has moved.
    if (this.frame && this.pointers.size) this.land();
    if (this.burst) this.back(this.burst.action, 0);
    this.tooltip("");
    const caught = this.coast !== 0;
    this.stopCoast();
    if (camera) {
      // A touch whose finger is the first has no other finger down: one that
      // still counts as holding lifted unheard.
      if (e.pointerType === "touch" && e.isPrimary) for (const [id, kind] of this.holding) if (kind === "touch") this.holding.delete(id);
      this.holding.set(e.pointerId, e.pointerType);
      this.tell("held");
    }
    const view = this.pick(at);
    this.root.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, at);
    this.glasses.set(e.pointerId, g);
    const d: Drag = (this.drag = {
      view, origin: at, from: g, samples: new Motion(g[0], g[1], e.timeStamp), button: e.button, touch: e.pointerType === "touch", by: e.pointerType, sort: false, resizes: false, moved: caught,
      camera, offset: this.offsets.get(view?.scroll ?? "") ?? 0, distance: 0, progress: 0,
    });
    clearTimeout(this.hold);
    if (this.pointers.size === 2) {
      this.idle();
      [d.origin, d.pinch] = this.fingers();
      d.from = this.amid();
      d.zoom0 = camera?.[2];
      d.moved = true;
    } else if (view?.hit?.reorder && !d.camera) {
      this.hold = window.setTimeout(() => {
        d.sort = true;
        // The long press the stage takes is the press.
        if (this.drag === d) this.press(d);
        // Under a move that plays it is drawn as carried when that is over.
        if (!this.frame) this.lift(d, 0, 0);
      }, HOLD_MS);
    }
  }

  /**
   * The program's press (SPEC §9.2) is over: released at `e`, or, with
   * none, where it was last, because its pointer was lost or the stage
   * ends under it. The cells hear one release, so that the terminal holds
   * no button; a release the browser brings later finds nothing to end.
   */
  private passedUp(e?: PointerEvent) {
    const p = this.passed;
    if (!p) return;
    this.passed = null;
    if (this.root.hasPointerCapture(p.pointer)) this.root.releasePointerCapture(p.pointer);
    const { clientX, clientY, screenX, screenY, altKey, ctrlKey, shiftKey, metaKey, pointerId, pointerType } = p.last;
    const at = { clientX, clientY, screenX, screenY, altKey, ctrlKey, shiftKey, metaKey, pointerId, pointerType };
    this.host.cells("up", e ?? new PointerEvent("pointerup", { ...at, button: p.button, buttons: 0 }), p.button);
  }

  /** Draws the view under the pointer as carried by it. */
  private lift(d: Drag, x: number, y: number) {
    const base = this.project(this.plan!);
    const v = base.find((b) => b.id === d.view!.id);
    if (!v) return;
    this.draw([...base, { ...v, hit: undefined, cells: undefined, clip: undefined, r: [v.r[0] + x, v.r[1] + y, v.r[2], v.r[3]], alpha: 0.86 }], true);
  }

  private move(e: PointerEvent) {
    if (this.passed) {
      if (this.passed.pointer !== e.pointerId) return;
      this.passed.last = e;
      this.host.cells("move", e, this.passed.button);
      return;
    }
    const at = this.point(e);
    const d = this.drag;
    if (!d) {
      if (!e.buttons && e.pointerType !== "touch") this.tooltip(this.pick(at)?.hit?.tip ?? "");
      return;
    }
    if (!this.takes() || !this.pointers.has(e.pointerId)) return;
    const g = this.glass(e);
    this.pointers.set(e.pointerId, at);
    this.glasses.set(e.pointerId, g);
    if (d.pinch !== undefined) return this.pinched(d, d.pinch);
    // How far it went, on the glass.
    let [dx, dy] = this.way(d.from, g);
    d.samples.add(g[0], g[1], e.timeStamp);
    if (!d.moved && !d.sort && Math.hypot(dx, dy) < SLOP) return;
    if (this.frame) {
      // The gesture is under way: the move it began under is over, where it
      // ends. A pan goes on from this point, so that the pointer's first
      // pixels add nothing to that step; a swipe counts from the press, as
      // its threshold does.
      this.land();
      if (d.camera) {
        d.from = g;
        dx = dy = 0;
      }
    }
    clearTimeout(this.hold);
    d.moved = true;
    if (d.camera) return this.look([d.camera[0] + dx, d.camera[1] + dy, this.plan!.camera![2]]);
    const hit = d.view?.hit;
    if (!hit) return;
    if (!d.dir && hit.reorder && e.pointerType === "mouse" && Math.abs(dy) > Math.abs(dx)) d.sort = true;
    if (d.sort) {
      this.press(d);
      // The view it carries is where the pointer is in the stage.
      return this.lift(d, at[0] - d.origin[0], at[1] - d.origin[1]);
    }
    d.dir ??= Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? "left" : "right") : dy < 0 ? "up" : "down";
    const vertical = d.dir === "up" || d.dir === "down";
    const by = vertical ? dy : dx;
    // A divider moves across its length.
    d.resizes = hit.resize !== undefined && vertical === d.view!.r[2] > d.view!.r[3];
    d.action = d.resizes ? hit.resize + (by < 0 ? "L" : "R") : hit[d.dir];
    const to = d.action ? this.route(d.action) : undefined;
    if (to) {
      d.distance = Math.max(0, d.resizes ? Math.abs(by) : d.dir === "up" || d.dir === "left" ? -by : by);
      d.progress = clamp(d.distance / Math.max(1, to.distance));
      // A scrub is a drag of the stage's: it presses as it begins.
      this.press(d);
      this.scrub(to, d.progress);
    } else if (vertical && d.view?.scroll) this.scroll(d.view.scroll, d.offset - dy);
  }

  private pinched(d: Drag, span0: number) {
    const [middle, span] = this.fingers();
    if (d.camera) {
      // By steps, so that no move counts twice: the camera goes by the
      // middle's way on the glass since the last step, and then zooms, by
      // what the fingers' spread has changed, about where the middle is in
      // the stage now. A viewport that moves under fingers that stand still
      // changes that place and nothing else, and so moves nothing.
      const g = this.amid();
      const [mx, my] = this.way(d.from, g);
      const [x, y, k] = d.camera;
      const to = clamp((d.zoom0 ?? k) * (span / span0), ZOOM_MIN, ZOOM_MAX);
      this.zoom([x + mx, y + my, k], middle, middle, to / k);
      d.from = g;
      d.camera = this.plan!.camera!.slice() as Camera;
      return;
    }
    const to = this.route(this.plan!.reveal);
    if (!to) return;
    d.action = this.plan!.reveal;
    d.resizes = false;
    d.progress = clamp((1 - span / span0) * 2);
    this.scrub(to, d.progress);
  }

  private up(e: PointerEvent) {
    if (this.passed?.pointer === e.pointerId) return this.passedUp(e);
    const at = this.point(e);
    const g = this.glass(e);
    if (this.bare?.pointer === e.pointerId) {
      const { at: from, by } = this.bare;
      this.bare = null;
      if (Math.hypot(...this.way(from, g)) < SLOP) this.host.pressed(by);
      return;
    }
    const d = this.drag;
    if (!d || !this.pointers.has(e.pointerId)) return;
    const hit = d.view?.hit;
    const travel = this.way(d.from, g);
    // Lifted where it went down: a tap, or a click. It presses now, before
    // what it activates is told, so the program hears the `blur` first.
    if (!d.moved && !d.sort && d.button === 0) this.press(d);
    if (!this.ready()) {
      // Let go while the move still plays, having moved nowhere: a tap, for
      // when the move has landed. The last one, if there are several.
      if (this.takes() && !d.moved && !d.sort && d.button === 0 && hit?.tap) this.tapped = [d.view!.id, hit.tap];
      return this.clearGesture();
    }
    if (d.sort && hit?.reorder) {
      const drop = this.pick(at)?.hit?.reorder;
      if (drop && drop !== hit.reorder) return this.activate(hit.reorder, travel, 0, drop);
    } else if (!d.moved && d.button === 0 && hit?.tap) {
      return this.activate(hit.tap);
    } else if (d.action) {
      const to = this.route(d.action);
      if (to && (d.pinch !== undefined ? d.progress > 0.25 : d.distance >= (d.resizes ? 1 : to.threshold) && d.distance > 0)) {
        // A resize names its divider, and settles where it was let go.
        return this.activate(d.resizes ? hit!.resize! : d.action, travel, d.progress);
      }
    }
    const coasts = d.camera && d.moved && d.pinch === undefined;
    const velocity = this.way([0, 0], d.samples.velocity(e.timeStamp));
    if (!coasts) return this.rollback();
    this.clearGesture();
    this.glide(velocity);
  }

  /** The input that began `d` turned out to press (SPEC §9.1): a tap or a
   * click, a scrub or a reorder as it begins, a long press the stage takes.
   * A pan, a pinch, a coast and a wheel press nothing, and neither does an
   * input that is cut. Once for an input. */
  private press(d: Drag) {
    if (d.pressed) return;
    d.pressed = true;
    this.host.pressed(d.by);
  }

  private lost(e: PointerEvent) {
    if (this.bare?.pointer === e.pointerId) this.bare = null;
    if (this.passed?.pointer === e.pointerId) return this.passedUp();
    if (this.pointers.has(e.pointerId)) this.rollback();
  }

  private wheel(e: WheelEvent) {
    e.preventDefault();
    e.stopPropagation();
    // Not while a move plays, unlike a pointer (`takes`), and on purpose. A
    // wheel has no press to miss: what falls inside the move is all that is
    // lost, and the next one works. And a touchpad's momentum goes on
    // wheeling with no hand on it, which the browser does not tell apart:
    // if a wheel ended a move, the tail of a swipe would cut whatever move
    // the program began meanwhile.
    if (!this.ready() || this.drag) return;
    const p = this.plan!;
    const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? this.size[1] : 1;
    const across = e.shiftKey && !e.deltaX;
    const dx = (across ? e.deltaY : e.deltaX) * unit;
    const dy = across ? 0 : e.deltaY * unit;
    const precise = unit === 1 && (dx !== 0 || Math.abs(dy) < 50 || !Number.isInteger(dy));
    const now = performance.now();
    if (now < this.quietUntil) {
      // The momentum of the swipe that committed goes on past it.
      if (precise) this.quietUntil = now + QUIET_MS;
      return;
    }
    this.stopCoast();
    if (this.phase === "coast") this.tell("rest");
    this.tooltip("");
    const at = this.point(e);
    if (p.camera) {
      if (e.ctrlKey || (!precise && !dx)) this.zoom(p.camera, at, at, Math.exp(-dy * 0.009), true);
      else this.look([p.camera[0] - dx, p.camera[1] - dy, p.camera[2]]);
      return;
    }
    const b = (this.burst ??= this.begin(e, at, dx, dy, precise));
    if (!b) return;
    b.travel = [b.travel[0] - dx, b.travel[1] - dy];
    const to = this.route(b.action)!;
    b.distance = Math.max(0, b.sign * b.travel[b.axis]);
    b.progress = clamp(b.distance / Math.max(1, to.distance));
    this.scrub(to, b.progress);
    clearTimeout(this.wheelTimer);
    this.wheelTimer = window.setTimeout(() => {
      if (b.distance < b.threshold || b.distance === 0) return this.back(b.action, b.progress);
      this.quietUntil = performance.now() + QUIET_MS;
      this.activate(b.action, b.travel, b.progress);
    }, REST_MS);
  }

  /** The gesture a wheel begins, or null where it does all it does now. */
  private begin(e: WheelEvent, at: Point, dx: number, dy: number, precise: boolean): Burst | null {
    const axis = Math.abs(dx) > Math.abs(dy) ? 0 : 1;
    const view = this.pick(at);
    const action = e.ctrlKey ? (dy > 0 ? this.plan!.reveal : "") : view?.hit?.[axis ? (dy > 0 ? "up" : "down") : dx > 0 ? "left" : "right"];
    if (!action) {
      if (view?.scroll && !e.ctrlKey) this.scroll(view.scroll, (this.offsets.get(view.scroll) ?? 0) + dy);
      return null;
    }
    const to = this.route(action);
    if (!precise || !to) {
      this.quietUntil = performance.now() + QUIET_MS;
      this.activate(action, [-dx, -dy]);
      return null;
    }
    return { action, axis, sign: -Math.sign(axis ? dy : dx), travel: [0, 0], threshold: e.ctrlKey ? 15 : to.threshold, distance: 0, progress: 0 };
  }
}

function reduced(): boolean {
  return matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** A clip of the stage, for a box drawn at `r`, scaled. */
function clipTo([l, t, w, h]: Rect, [x, y, c, d]: Rect, sx: number, sy: number): string {
  return `inset(${(t - y) / sy}px ${(x + c - l - w) / sx}px ${(y + d - t - h) / sy}px ${(l - x) / sx}px)`;
}
