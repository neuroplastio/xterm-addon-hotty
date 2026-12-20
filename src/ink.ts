// A provisional stroke under a drag of an element with `data-ink` (SPEC
// §9.11, ink): a canvas over the surface's frame, so the program's document
// has nothing of it.

type Point = [number, number];

/** A point of the stroke, and how wide it is there, as a part of the
 * stroke's width. */
interface Dot {
  at: Point;
  wide: number;
}

/** How wide variable ink is at a sample (SPEC §9.11), as a part of its
 * width: a pen's pressure where it has one, else by its speed, in CSS
 * pixels a millisecond. */
export function inkWidth(pressure: number | null, speed: number): number {
  const p = pressure === null ? 1 / (1 + speed) : Math.min(Math.max(pressure, 0), 1);
  return 0.25 + 0.75 * p;
}

export class Ink {
  private el: Element;
  private readonly frame: HTMLIFrameElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly width: number;
  private readonly color: string;
  /** `data-ink="variable"`: each point has a width of its own. */
  private readonly variable: boolean;
  /** The points not yet trimmed, from the element's border box. */
  private dots: Dot[] = [];
  /** The point trimmed last, which the line's curve at the front needs. */
  private before: Point | undefined;
  /** The last sample, in the surface's viewport: a speed is from it. */
  private last: { x: number; y: number; t: number } | null = null;
  /** How many were trimmed off the front. */
  private trimmed = 0;
  private raf = 0;

  constructor(el: Element, frame: HTMLIFrameElement, variable = false) {
    this.el = el;
    this.frame = frame;
    this.variable = variable;
    [this.width, this.color] = pen(el);
    this.canvas = frame.ownerDocument.createElement("canvas");
    this.canvas.className = "hotty-ink";
    Object.assign(this.canvas.style, { position: "absolute", pointerEvents: "none" });
    frame.after(this.canvas);
  }

  /** The element of the stroke's id is another now. */
  moveTo(el: Element) {
    this.el = el;
    this.schedule();
  }

  /** Every point the stroke has had. */
  get length(): number {
    return this.trimmed + this.dots.length;
  }

  /** The widths of the points not yet trimmed, in CSS pixels. */
  get widths(): number[] {
    return this.dots.map((d) => d.wide * this.width);
  }

  /** A point of the surface's document, in its viewport's pixels, at `t`
   * on the document's clock, with a pen's pressure. */
  add(x: number, y: number, t: number, pressure: number | null) {
    const from = this.last;
    this.last = { x, y, t };
    const box = this.el.getBoundingClientRect();
    const end = this.dots[this.dots.length - 1]?.at;
    const at: Point = [x - box.left, y - box.top];
    if (end && end[0] === at[0] && end[1] === at[1]) return;
    const dt = from ? t - from.t : 0;
    const speed = from && dt > 0 ? Math.hypot(x - from.x, y - from.y) / dt : 0;
    this.dots.push({ at, wide: this.variable ? inkWidth(pressure, speed) : 1 });
    this.schedule();
  }

  /** The program has the first `n` points: all but the last of them go. */
  trim(n: number) {
    const drop = Math.min(n - 1 - this.trimmed, this.dots.length);
    if (drop <= 0) return;
    this.before = this.dots.splice(0, drop).pop()!.at;
    this.trimmed += drop;
    this.schedule();
  }

  private schedule() {
    this.raf ||= requestAnimationFrame(() => this.draw());
  }

  draw() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    const box = this.el.getBoundingClientRect();
    const scale = devicePixelRatio || 1;
    const w = Math.round(box.width * scale);
    const h = Math.round(box.height * scale);
    const style = this.canvas.style;
    style.left = `${this.frame.offsetLeft + box.left}px`;
    style.top = `${this.frame.offsetTop + box.top}px`;
    style.width = `${box.width}px`;
    style.height = `${box.height}px`;
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    const g = this.canvas.getContext("2d");
    if (!g) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, w, h);
    const first = this.dots[0];
    if (!first || !this.width) return;
    g.setTransform(scale, 0, 0, scale, 0, 0);
    const points = this.dots.map((d) => d.at);
    const pieces = curve(points, this.before);
    if (this.variable) {
      g.fillStyle = this.color;
      g.beginPath();
      brush(g, first.at, pieces, this.widths);
      g.fill();
      return;
    }
    g.strokeStyle = this.color;
    g.lineWidth = this.width;
    g.lineCap = "round";
    g.lineJoin = "round";
    g.beginPath();
    g.moveTo(...first.at);
    // A lone point is a dot.
    if (points.length === 1) g.lineTo(...first.at);
    for (const [a, b, p] of pieces) g.bezierCurveTo(...a, ...b, ...p);
    g.stroke();
  }

  remove() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.canvas.remove();
  }
}

/** The outline of a stroke from `from` along `pieces`, `widths[i]` wide at
 * its point `i`: discs, and the four-sided pieces between them, all turning
 * the same way, so that one fill covers what they cover once and a
 * transparent colour has no seams. */
export function brush(path: Pick<CanvasPath, "moveTo" | "lineTo" | "closePath" | "arc">, from: Point, pieces: [Point, Point, Point][], widths: number[]) {
  const disc = ([x, y]: Point, r: number) => {
    path.moveTo(x + r, y);
    path.arc(x, y, r, 0, 2 * Math.PI);
    path.closePath();
  };
  let p = from;
  let r = widths[0]! / 2;
  disc(p, r);
  pieces.forEach(([a, b, to], i) => {
    const start = p;
    const [w0, w1] = [widths[i]! / 2, widths[i + 1]! / 2];
    const steps = Math.min(Math.max(Math.ceil(Math.hypot(to[0] - start[0], to[1] - start[1]) / BRUSH_STEP), 1), BRUSH_STEPS);
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const q = along(start, a, b, to, t);
      const s = w0 + (w1 - w0) * t;
      const [dx, dy] = [q[0] - p[0], q[1] - p[1]];
      const d = Math.hypot(dx, dy);
      if (d > 0) {
        const [nx, ny] = [-dy / d, dx / d];
        path.moveTo(p[0] - nx * r, p[1] - ny * r);
        path.lineTo(q[0] - nx * s, q[1] - ny * s);
        path.lineTo(q[0] + nx * s, q[1] + ny * s);
        path.lineTo(p[0] + nx * r, p[1] + ny * r);
        path.closePath();
      }
      disc(q, s);
      [p, r] = [q, s];
    }
  });
}

/** How far apart a brush's discs are, in CSS pixels, and the most of them
 * between two points. */
const BRUSH_STEP = 3;
const BRUSH_STEPS = 32;

/** A cubic Bézier at `t`. */
function along(p: Point, a: Point, b: Point, q: Point, t: number): Point {
  const u = 1 - t;
  const [i, j, k, l] = [u ** 3, 3 * u * u * t, 3 * u * t * t, t ** 3];
  return [i * p[0] + j * a[0] + k * b[0] + l * q[0], i * p[1] + j * a[1] + k * b[1] + l * q[1]];
}

/** The line through `points` as Béziers, each with its handles and its end:
 * a centripetal Catmull-Rom curve, which goes through every point and makes
 * no loop however unevenly they are spaced. `before` is the point that came
 * before the first. No point is the same as the one after it. */
export function curve(points: Point[], before?: Point): [Point, Point, Point][] {
  return points.slice(1).map((to, i) => {
    const from = points[i]!;
    return [handle(from, to, points[i - 1] ?? before), handle(to, from, points[i + 2]), to];
  });
}

/** The handle at `p` of the curve's piece between `p` and `to`, with
 * `beyond` the point on `p`'s other side. */
function handle(p: Point, to: Point, beyond: Point | undefined): Point {
  const a = [to[0] - p[0], to[1] - p[1]] as const;
  if (!beyond) return [p[0] + a[0] / 3, p[1] + a[1] / 3];
  const b = [beyond[0] - p[0], beyond[1] - p[1]] as const;
  const la = Math.hypot(...a);
  const lb = Math.hypot(...b);
  const k = 3 * Math.sqrt(lb) * (Math.sqrt(lb) + Math.sqrt(la));
  return [p[0] + (a[0] * lb - b[0] * la) / k, p[1] + (a[1] * lb - b[1] * la) / k];
}

/** The width and colour of `--hotty-ink: <length> <color>`, as the browser
 * computes them for the element, the width as the transforms around it
 * scale it; 2px and its `color` without it. */
function pen(el: Element): [number, string] {
  const doc = el.ownerDocument;
  const style = doc.defaultView!.getComputedStyle(el);
  const [length, color] = splitFirst(style.getPropertyValue("--hotty-ink").trim());
  const probe = doc.createElement("div");
  probe.style.cssText = "position:absolute;visibility:hidden;box-sizing:content-box;min-width:0;max-width:none;width:2px;height:0;min-height:0;padding:0;border:0;transform:none;translate:none;rotate:none;scale:none;color:inherit";
  probe.style.width = length || "2px";
  probe.style.color = color || style.color;
  (el instanceof doc.defaultView!.HTMLElement ? el : doc.body).append(probe);
  // A line's box spans it, turned or not.
  const drawn = probe.getBoundingClientRect();
  const out: [number, string] = [Math.hypot(drawn.width, drawn.height), doc.defaultView!.getComputedStyle(probe).color];
  probe.remove();
  return out;
}

/** `text` at its first space outside parentheses. */
function splitFirst(text: string): [string, string] {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (!depth && /\s/.test(c!)) return [text.slice(0, i), text.slice(i).trim()];
  }
  return [text, ""];
}
