// Opt-in single-stage counterpart to the native pod canvas experiment.
// Only the embedding page talks to browser navigation. The terminal emits
// ordinary OSC events and knows nothing about visits.
import { Motion } from "./motion.ts";
import { readDelta } from "./delta.ts";
import { read, Float, float, type Body } from "./msgpack.ts";
import type { Surface } from "./surface.ts";
import { strictText } from "./wire.ts";

// The general decoder preserves the wire distinction between int and
// float. Experimental geometry accepts either, including integral scales.
export function numbers(value: unknown): unknown {
  if (value instanceof Float) return value.value;
  if (Array.isArray(value)) return value.map(numbers);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === null) {
    for (const [k, v] of Object.entries(value)) (value as Record<string, unknown>)[k] = numbers(v);
  }
  return value;
}
type Point = [number, number];
type Camera = [number, number, number];
type Rect = [number, number, number, number];
type Hit = Partial<Record<"tap" | "left" | "right" | "up" | "down" | "reorder" | "resize" | "tip", string>>;
interface View {
  id: string;
  src: string;
  r: Rect;
  clip?: Rect;
  alpha?: number;
  cells?: Rect;
  world?: boolean;
  scroll?: string;
  hit?: Hit;
}
interface Pose {
  views: View[];
  camera?: Camera;
}
interface Route extends Pose {
  shift?: Point;
  threshold?: number;
  distance?: number;
}
interface Plan extends Pose {
  rev: number;
  ms: number;
  ack: string;
  reveal: string;
  routes: Record<string, Route>;
}
interface Source {
  cols: number;
  rows: number;
  html: string;
  copies: Surface[];
}
interface Drag {
  view?: View;
  origin: Point;
  samples: Motion;
  moved: boolean;
  sort: boolean;
  dir?: "left" | "right" | "up" | "down";
  camera?: Camera;
  pinch?: number;
  token?: string;
  progress: number;
  offset: number;
}
const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const contains = ([x, y, w, h]: Rect, [u, v]: Point) => u >= x && u < x + w && v >= y && v < y + h;
const mix = (a: Rect, b: Rect, p: number) => a.map((n, i) => n + p * (b[i] - n)) as Rect;
const vector = (v: unknown, n: number) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
const tokenRE = /^[a-zA-Z0-9._-]{0,128}$/;
const validRect = (r: Rect) => vector(r, 4) && r[2] > 0 && r[3] > 0;

export class MotionStage {
  private stage = document.createElement("div");
  private sources = new Map<string, Source>();
  private shown = new Set<HTMLElement>();
  private offsets = new Map<string, number>();
  private plan?: Plan;
  private pending = "";
  private frame = 0;
  private coast = 0;
  get cameraPosition() {
    return this.plan?.camera?.slice();
  }
  private frozen?: HTMLElement;
  private pointers = new Map<number, Point>();
  private drag?: Drag;
  private hold = 0;
  private cameraTimer = 0;
  private tip = "";
  private abort = new AbortController();
  private instances = 0;

  private make: (name: string, layer: HTMLElement) => Surface;
  private cell: () => { cellW: number; cellH: number };
  private snapshot: () => HTMLElement | undefined;
  private emit: (kind: string, token: string, body: Body) => void;
  private focus: () => void;
  private limit: number;
  constructor(
    layer: HTMLElement,
    make: MotionStage["make"],
    cell: MotionStage["cell"],
    snapshot: MotionStage["snapshot"],
    emit: MotionStage["emit"],
    focus: MotionStage["focus"],
    limit: number,
  ) {
    this.make = make;
    this.cell = cell;
    this.snapshot = snapshot;
    this.emit = emit;
    this.focus = focus;
    this.limit = limit;
    const s = this.stage;
    s.className = "hotty-motion";
    Object.assign(s.style, {
      position: "absolute",
      inset: "0",
      overflow: "hidden",
      background: "#17181a",
      touchAction: "none",
      pointerEvents: "auto",
      userSelect: "none",
      visibility: "hidden",
    });
    layer.append(s);
    s.onpointerdown = (e) => this.down(e);
    s.onpointermove = (e) => this.move(e);
    s.onpointerup = (e) => this.up(e);
    s.onpointerleave = () => this.tooltip("");
    s.onpointercancel = s.onlostpointercapture = (e) => {
      if (this.pointers.has(e.pointerId)) this.rollback();
    };
    s.addEventListener("wheel", (e) => this.wheel(e), { passive: false });
    // A pinch simulated as Ctrl+wheel may start through the hole. Leave
    // normal wheel events over cells with the terminal.
    layer.parentElement?.addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey && !s.contains(e.target as Node) && this.plan) this.wheel(e);
      },
      { capture: true, passive: false, signal: this.abort.signal },
    );
    window.addEventListener(
      "blur",
      () => {
        if (this.drag) this.rollback();
        this.tooltip("");
      },
      { signal: this.abort.signal },
    );
  }

  source(name: string, cols: number, rows: number, bytes: Uint8Array) {
    if (![cols, rows].every((n) => Number.isInteger(n) && n > 0 && n <= 1000)) throw Error("invalid source size");
    const { cellW, cellH } = this.cell();
    if (cols * rows * cellW * cellH > 16777216) throw Error("oversize source");
    const html = strictText(bytes);
    if (html === null) throw Error("invalid source document");
    const old = this.sources.get(name);
    if (!old && this.sources.size >= this.limit) throw Error("motion source limit");
    const next = { cols, rows, html, copies: old?.copies ?? [] };
    this.sources.set(name, next);
    for (const surface of next.copies) this.populate(surface, next);
  }
  private populate(s: Surface, src: Source) {
    const { cellW, cellH } = this.cell();
    s.setSize(src.cols, src.rows, cellW, cellH);
    s.setDocument(src.html, true);
    s.box.inert = true;
    Object.assign(s.box.style, { pointerEvents: "none", transformOrigin: "0 0", visibility: "visible" });
  }
  delta(name: string, bytes: Uint8Array) {
    const src = this.sources.get(name);
    if (!src) return false;
    const ops = readDelta(bytes);
    for (const s of src.copies) {
      const error = s.delta(ops);
      if (error) throw error;
    }
    return true;
  }
  forget(name: string) {
    const src = this.sources.get(name);
    if (!src) return false;
    for (const s of src.copies) {
      this.shown.delete(s.box);
      s.destroy();
      this.instances--;
    }
    return this.sources.delete(name);
  }
  dispose() {
    this.stop();
    this.abort.abort();
    for (const name of this.sources.keys()) this.forget(name);
    this.stage.remove();
  }
  private check(p: Pose) {
    if (
      !Array.isArray(p.views) ||
      p.views.length > 512 ||
      (p.camera && (!vector(p.camera, 3) || p.camera[2] < 0.035 || p.camera[2] > 1.5))
    )
      throw Error("invalid pose");
    const ids = new Set<string>();
    for (const v of p.views) {
      if (
        typeof v.id !== "string" ||
        ids.has(v.id) ||
        !validRect(v.r) ||
        (v.clip && !validRect(v.clip)) ||
        (v.src !== "" && !this.sources.has(v.src)) ||
        (v.world && !p.camera) ||
        (v.hit && Object.values(v.hit).some((t) => typeof t !== "string" || !tokenRE.test(t))) ||
        (v.alpha !== undefined && !Number.isFinite(v.alpha))
      )
        throw Error("invalid view " + v.id);
      ids.add(v.id);
    }
  }
  place(bytes: Uint8Array) {
    if (bytes.length > 1 << 20) throw Error("oversize plan");
    const next = numbers(read(bytes)) as Plan;
    this.check(next);
    if (
      !Number.isSafeInteger(next.rev) ||
      next.rev <= (this.plan?.rev ?? 0) ||
      !Number.isFinite(next.ms) ||
      Object.keys(next.routes).length > 128
    )
      throw Error("invalid plan");
    if (next.reveal !== undefined && (typeof next.reveal !== "string" || !tokenRE.test(next.reveal)))
      throw Error("invalid reveal");
    for (const r of Object.values(next.routes)) {
      this.check(r);
      if (
        (r.distance !== undefined && !Number.isFinite(r.distance)) ||
        (r.threshold !== undefined && !Number.isFinite(r.threshold)) ||
        (r.shift && !vector(r.shift, 2))
      )
        throw Error("invalid route");
    }
    const cells = next.views.filter((v) => v.cells);
    if (cells.length > 1) throw Error("only one active cell region");
    if (cells.length) {
      const v = cells[0],
        { cellW, cellH } = this.cell();
      const bounds = [cellW, cellH, cellW, cellH];
      if (
        !validRect(v.cells!) ||
        v.world ||
        !v.cells!.every((n, i) => Number.isInteger(n) && n >= 0 && Math.abs(v.r[i] - n * bounds[i]) < 0.5)
      )
        throw Error("invalid cell region");
    }
    const before = this.plan;
    const confirmed = this.pending && next.ack === this.pending && this.route(this.pending);
    // A quick client must not shorten a flight. Its VT may already be live
    // behind the opaque stage when the acknowledgement arrives.
    if (confirmed && this.frame) {
      this.queued = next;
      return;
    }
    this.stop();
    this.stage.style.visibility = "visible";
    if (before && !confirmed && next.ms) this.animate(before, next, 0, 1, next.ms, () => this.install(next));
    else this.install(next);
  }
  private queued?: Plan;
  private install(p: Plan) {
    this.plan = p;
    this.queued = undefined;
    this.pending = "";
    this.stage.dataset.rev = String(p.rev);
    this.idle();
  }
  private route(t: string) {
    return this.plan && Object.hasOwn(this.plan.routes, t) ? this.plan.routes[t] : undefined;
  }
  private project(p: Pose): View[] {
    const [cx, cy, k] = p.camera ?? [0, 0, 1];
    return p.views.map((v) => {
      const [x, y, w, h] = v.r;
      const dy = this.offsets.get(v.scroll ?? "") ?? 0;
      return { ...v, r: v.world ? [cx + x * k, cy + y * k, w * k, h * k] : [x, y - dy, w, h] };
    });
  }
  private pick(pt: Point) {
    return (
      this.plan &&
      this.project(this.plan).findLast((v) => v.hit && contains(v.r, pt) && (!v.clip || contains(v.clip, pt)))
    );
  }
  private freeze() {
    if (this.frozen || !this.plan) return;
    const live = this.plan.views.find((v) => v.cells);
    if (!live) return;
    const rows = this.snapshot();
    if (!rows) return;
    const [x, y, w, h] = live.r;
    const box = document.createElement("div");
    box.className = "hotty-frozen";
    box.inert = true;
    Object.assign(box.style, {
      position: "absolute",
      left: "0",
      top: "0",
      width: w + "px",
      height: h + "px",
      overflow: "hidden",
      pointerEvents: "none",
      transformOrigin: "0 0",
      background: "#202124",
    });
    Object.assign(rows.style, { position: "absolute", left: -x + "px", top: -y + "px" });
    box.append(rows);
    this.stage.append(box);
    this.frozen = box;
  }
  private idle() {
    this.frozen?.remove();
    this.frozen = undefined;
    this.tip = "";
    if (this.plan) this.draw(this.project(this.plan), true);
  }
  private draw(views: View[], rest = false) {
    const used = new Map<string, number>();
    const visible = new Set<HTMLElement>();
    const width = this.stage.clientWidth,
      height = this.stage.clientHeight;
    let hole = "";
    // A floating layer can occlude the cells. Keep the captured grid below
    // it until the grid is fully exposed and can receive native input.
    const live = views.findIndex((v) => v.cells);
    const covered =
      live >= 0 &&
      views.slice(live + 1).some((v) => {
        const [x, y, w, h] = views[live].r,
          [a, b, c, d] = v.r;
        return v.src && x < a + c && a < x + w && y < b + d && b < y + h;
      });
    if (rest && covered) this.freeze();
    for (const [i, v] of views.entries()) {
      if (!v.src || v.alpha === 0) continue;
      const [x, y, w, h] = v.r;
      if (x >= width || y >= height || x + w <= 0 || y + h <= 0) continue;
      if (v.cells && rest && !covered) {
        hole = `polygon(evenodd,0 0,100% 0,100% 100%,0 100%,0 0,${x}px ${y}px,${x + w}px ${y}px,${x + w}px ${y + h}px,${x}px ${y + h}px,${x}px ${y}px)`;
        continue;
      }
      let box = v.cells && this.frozen;
      if (!box) {
        const src = this.sources.get(v.src);
        if (!src) continue;
        const index = used.get(v.src) ?? 0;
        used.set(v.src, index + 1);
        let s = src.copies[index];
        if (!s) {
          if (this.instances >= this.limit) continue;
          s = this.make(v.src, this.stage);
          this.populate(s, src);
          src.copies.push(s);
          this.instances++;
        }
        box = s.box;
      }
      const st = box.style;
      const sx = w / parseFloat(st.width),
        sy = h / parseFloat(st.height);
      st.transform = `translate3d(${x}px,${y}px,0) scale(${sx},${sy})`;
      st.opacity = String(v.alpha ?? 1);
      st.zIndex = String(i);
      if (v.clip) {
        const [l, t, c, d] = v.clip;
        st.clipPath = `inset(${(t - y) / sy}px ${(x + w - l - c) / sx}px ${(y + h - t - d) / sy}px ${(l - x) / sx}px)`;
      } else st.clipPath = "";
      st.display = "block";
      visible.add(box);
    }
    this.stage.style.clipPath = hole;
    for (const el of this.shown) if (!visible.has(el)) el.style.display = "none";
    this.shown = visible;
  }

  private blend(from: Pose, to: Route, p: number) {
    this.freeze();
    const [dx, dy] = to.shift ?? [0, 0];
    const slide = (v: View, d: number, fade: number) => {
      const move = ([x, y, w, h]: Rect): Rect => [x + dx * d, y + dy * d, w, h];
      return { ...v, r: move(v.r), clip: v.clip && move(v.clip), alpha: (v.alpha ?? 1) * (dx || dy ? 1 : fade) };
    };
    const left = new Map(
      this.project(from)
        .filter((v) => v.src)
        .map((v) => [v.id, v]),
    );
    const incoming = this.project(to)
      .filter((v) => v.src)
      .map((v) => {
        const old = left.get(v.id);
        left.delete(v.id);
        if (!old) return slide({ ...v, cells: undefined }, p - 1, p);
        return {
          ...v,
          src: p < 0.65 ? old.src : v.src,
          cells: old.cells,
          r: mix(old.r, v.r, p),
          clip: old.clip || v.clip ? mix(old.clip ?? old.r, v.clip ?? v.r, p) : undefined,
          alpha: (old.alpha ?? 1) * (1 - p) + (v.alpha ?? 1) * p,
        };
      });
    this.draw([...Array.from(left.values(), (v) => slide(v, p, 1 - p)), ...incoming]);
  }
  private animate(from: Pose, to: Route, a: number, b: number, ms: number, done: () => void) {
    const start = performance.now();
    const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : clamp(ms, 0, 600) * Math.abs(b - a);
    const tick = (now: number) => {
      const p = duration ? clamp((now - start) / duration) : 1;
      this.blend(from, to, b + (a - b) * (1 - p) ** 3);
      if (p < 1) this.frame = requestAnimationFrame(tick);
      else {
        this.frame = 0;
        done();
      }
    };
    tick(start);
  }
  private clearGesture() {
    clearTimeout(this.hold);
    clearTimeout(this.wheelTimer);
    this.burst = undefined;
    this.drag = undefined;
    for (const id of this.pointers.keys()) if (this.stage.hasPointerCapture(id)) this.stage.releasePointerCapture(id);
    this.pointers.clear();
  }
  private stop() {
    this.clearGesture();
    this.stopCoast();
    clearTimeout(this.cameraTimer);
    this.cameraTimer = 0;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.pending = "";
    this.queued = undefined;
  }
  cancel() {
    this.stop();
    this.idle();
  }
  private rollback() {
    const d = this.drag;
    this.clearGesture();
    const to = d?.token && this.route(d.token);
    if (to && this.plan) this.animate(this.plan, to, d!.progress, 0, 200, () => this.idle());
    else this.idle();
  }
  private activate(token: string, travel: Point = [0, 0], p = 0, drop = "") {
    const from = this.plan!;
    this.stopCoast();
    this.clearGesture();
    this.tooltip("");
    this.pending = token;
    const to = this.route(token);
    if (to)
      this.animate(from, to, p, 1, from.ms || 300, () => {
        if (this.queued) this.install(this.queued);
      });
    this.emit("x-blitz-motion", token, {
      rev: from.rev,
      travel: travel.map(float),
      drop,
      camera: (from.camera ?? []).map(float),
    });
  }
  private tooltip(token: string) {
    if (this.tip === token || this.frame || this.pending) return;
    this.tip = token;
    const overlay = this.route(token);
    if (overlay && this.plan) this.draw([...this.project(this.plan), ...this.project(overlay)], true);
    else this.idle();
  }
  private camera(c: Camera) {
    const p = this.plan!;
    p.camera = c;
    this.draw(this.project(p), true);
    if (!this.cameraTimer)
      this.cameraTimer = window.setTimeout(() => {
        this.cameraTimer = 0;
        this.emit("x-blitz-camera", "", { rev: p.rev, camera: p.camera!.map(float) });
      }, 120);
  }
  private stopCoast() {
    cancelAnimationFrame(this.coast);
    this.coast = 0;
  }
  private glide(velocity: Point) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let [vx, vy] = velocity.map((n) => clamp(n, -2.8, 2.8));
    let last = performance.now();
    const tick = (now: number) => {
      const [x, y, k] = this.plan!.camera!;
      const decay = Math.exp(-Math.max(0, now - last) / 275);
      last = now;
      this.camera([x + vx * 275 * (1 - decay), y + vy * 275 * (1 - decay), k]);
      vx *= decay;
      vy *= decay;
      this.coast = Math.hypot(vx, vy) > 0.025 ? requestAnimationFrame(tick) : 0;
    };
    if (Math.hypot(vx, vy) > 0.025) this.coast = requestAnimationFrame(tick);
  }
  private zoom([x, y, s]: Camera, [ox, oy]: Point, pt: Point, ratio: number) {
    const k = clamp(s * ratio, 0.035, 1.5);
    this.camera([pt[0] + ((x - ox) * k) / s, pt[1] + ((y - oy) * k) / s, k]);
    if (k === 1.5 && ratio > 1) {
      const t = this.pick(pt)?.hit?.tap;
      if (t && this.route(t)) this.activate(t);
    }
  }
  private scroll(name: string, offset: number) {
    let max = 0;
    for (const { scroll, r, clip } of this.plan!.views)
      if (scroll === name && clip) max = Math.max(max, r[1] + r[3] - clip[1] - clip[3]);
    this.offsets.set(name, clamp(offset, 0, max));
    this.idle();
  }
  private point(e: MouseEvent): Point {
    const r = this.stage.getBoundingClientRect();
    return [
      ((e.clientX - r.left) * this.stage.clientWidth) / r.width,
      ((e.clientY - r.top) * this.stage.clientHeight) / r.height,
    ];
  }
  private fingers(): [Point, number] {
    const [[x, y], [a, b]] = this.pointers.values();
    return [[(x + a) / 2, (y + b) / 2], Math.max(1, Math.hypot(x - a, y - b))];
  }
  private down(e: PointerEvent) {
    if (
      !this.plan ||
      this.frame ||
      this.pending ||
      (e.button !== 0 && !(this.plan.camera && e.button === 1)) ||
      this.pointers.size >= 2
    )
      return;
    const caught = !!this.coast;
    this.stopCoast();
    if (this.burst) {
      this.clearGesture();
      this.idle();
    }
    e.preventDefault();
    e.stopPropagation();
    this.focus();
    this.tooltip("");
    const pt = this.point(e),
      view = this.pick(pt);
    this.stage.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, pt);
    const d: Drag = (this.drag = {
      origin: pt,
      samples: new Motion(pt[0], pt[1], e.timeStamp),
      view,
      sort: false,
      moved: caught,
      camera: this.plan.camera,
      offset: this.offsets.get(view?.scroll ?? "") ?? 0,
      progress: 0,
    });
    if (this.pointers.size === 2) {
      clearTimeout(this.hold);
      [d.origin, d.pinch] = this.fingers();
      d.moved = true;
    } else if (view?.hit?.reorder) {
      this.hold = window.setTimeout(() => {
        d.sort = true;
        this.ghost(d, 0, 0);
      }, 380);
    }
  }
  private ghost(d: Drag, x: number, y: number) {
    const v = d.view!;
    this.draw(
      [
        ...this.project(this.plan!),
        { ...v, clip: undefined, r: [v.r[0] + x, v.r[1] + y, v.r[2], v.r[3]], alpha: 0.86 },
      ],
      true,
    );
  }
  private move(e: PointerEvent) {
    if (!this.plan || this.pending || this.frame) return;
    const d = this.drag,
      pt = this.point(e);
    if (!d) {
      if (!e.buttons && !e.pressure && e.pointerType !== "touch") this.tooltip(this.pick(pt)?.hit?.tip ?? "");
      return;
    }
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.set(e.pointerId, pt);
    if (d.pinch) {
      const [mid, span] = this.fingers();
      if (d.camera) this.zoom(d.camera, d.origin, mid, span / d.pinch);
      else {
        const to = this.route(this.plan.reveal);
        if (to) {
          d.token = this.plan.reveal;
          d.progress = clamp((1 - span / d.pinch) * 2);
          this.blend(this.plan, to, d.progress);
        }
      }
      return;
    }
    const dx = pt[0] - d.origin[0],
      dy = pt[1] - d.origin[1];
    d.samples.add(pt[0], pt[1], e.timeStamp);
    if (!d.moved && Math.hypot(dx, dy) < 8) return;
    clearTimeout(this.hold);
    d.moved = true;
    if (d.camera) {
      this.camera([d.camera[0] + dx, d.camera[1] + dy, d.camera[2]]);
      return;
    }
    const hit = d.view?.hit;
    if (!hit) return;
    if (hit.reorder && e.pointerType === "mouse" && Math.abs(dy) > Math.abs(dx)) d.sort = true;
    if (d.sort) {
      this.ghost(d, dx, dy);
      return;
    }
    d.dir ??= Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? "left" : "right") : dy < 0 ? "up" : "down";
    const vertical = d.dir === "up" || d.dir === "down";
    const delta = vertical ? dy : dx;
    if (hit.resize && vertical === d.view!.r[2] > d.view!.r[3]) {
      d.token = hit.resize + (delta < 0 ? "L" : "R");
    } else d.token = hit[d.dir];
    const to = d.token && this.route(d.token);
    if (to) {
      const sign = d.dir === "up" || d.dir === "left" ? -1 : 1;
      d.progress = clamp((hit.resize ? Math.abs(delta) : delta * sign) / Math.max(1, to.distance ?? 140));
      this.blend(this.plan, to, d.progress);
    } else if (vertical && d.view?.scroll) this.scroll(d.view.scroll, d.offset - dy);
  }
  private up(e: PointerEvent) {
    const d = this.drag;
    if (!d || !this.pointers.has(e.pointerId)) return;
    const pt = this.point(e),
      hit = d.view?.hit;
    const travel: Point = [pt[0] - d.origin[0], pt[1] - d.origin[1]];
    if (d.camera && d.moved && !d.pinch) this.glide(d.samples.velocity(e.timeStamp));
    if (d.sort && hit?.reorder) {
      const drop = this.pick(pt)?.hit?.reorder;
      if (drop && drop !== hit.reorder) return this.activate(hit.reorder, travel, 0, drop);
    } else if (!d.moved && hit?.tap) return this.activate(hit.tap);
    else if (d.token) {
      const to = this.route(d.token);
      if (
        to &&
        (d.pinch ? d.progress > 0.25 : d.progress * (to.distance ?? 140) >= (hit?.resize ? 1 : (to.threshold ?? 42)))
      ) {
        return this.activate(hit?.resize ?? d.token, travel, d.progress);
      }
    }
    this.rollback();
  }

  private wheelTimer = 0;
  private wheelUntil = 0;
  private burst?: { token: string; axis: number; sign: number; travel: Point; threshold: number };
  private wheel(e: WheelEvent) {
    e.preventDefault();
    e.stopPropagation();
    const p = this.plan;
    if (!p || this.frame || this.pending || this.drag || performance.now() < this.wheelUntil) return;
    this.stopCoast();
    this.tooltip("");
    const pt = this.point(e),
      hit = this.pick(pt);
    const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? this.stage.clientHeight : 1;
    const horizontal = e.shiftKey && !e.deltaX;
    const dx = (horizontal ? e.deltaY : e.deltaX) * unit,
      dy = horizontal ? 0 : e.deltaY * unit;
    const precise = unit === 1 && (dx !== 0 || Math.abs(dy) < 50 || !Number.isInteger(dy));
    if (p.camera) {
      if (e.ctrlKey || (!precise && !dx)) this.zoom(p.camera, pt, pt, Math.exp(-dy * 0.009));
      else this.camera([p.camera[0] - dx, p.camera[1] - dy, p.camera[2]]);
      return;
    }
    const axis = Math.abs(dx) > Math.abs(dy) ? 0 : 1;
    const dir = axis ? (dy > 0 ? "up" : "down") : dx > 0 ? "left" : "right";
    const t = e.ctrlKey && dy > 0 ? p.reveal : hit?.hit?.[dir];
    if (!this.burst) {
      if (!t) {
        if (hit?.scroll) this.scroll(hit.scroll, (this.offsets.get(hit.scroll) ?? 0) + dy);
        return;
      }
      const to = this.route(t);
      if (!precise || !to) {
        this.wheelUntil = performance.now() + 160;
        return this.activate(t, [-dx, -dy]);
      }
      this.burst = {
        token: t,
        axis,
        sign: -Math.sign(axis ? dy : dx),
        travel: [0, 0],
        threshold: e.ctrlKey ? 15 : (to.threshold ?? 42),
      };
    }
    const b = this.burst;
    b.travel[0] -= dx;
    b.travel[1] -= dy;
    const dist = b.sign * b.travel[b.axis],
      to = this.route(b.token)!;
    const progress = clamp(dist / Math.max(1, to.distance ?? 140));
    this.blend(p, to, progress);
    clearTimeout(this.wheelTimer);
    this.wheelTimer = window.setTimeout(() => {
      this.burst = undefined;
      if (dist >= b.threshold) {
        this.wheelUntil = performance.now() + 150;
        this.activate(b.token, b.travel, progress);
      } else this.animate(p, to, progress, 0, 200, () => this.idle());
    }, 90);
  }
}
