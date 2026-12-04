// A provisional stroke under a drag of an element with `data-ink` (SPEC
// §9.11, ink): a canvas over the surface's frame, so the program's document
// has nothing of it.

export class Ink {
  private el: Element;
  private readonly frame: HTMLIFrameElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly width: number;
  private readonly color: string;
  /** The points not yet trimmed, from the element's border box. */
  private points: [number, number][] = [];
  /** How many were trimmed off the front. */
  private trimmed = 0;
  private raf = 0;

  constructor(el: Element, frame: HTMLIFrameElement) {
    this.el = el;
    this.frame = frame;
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
    return this.trimmed + this.points.length;
  }

  /** A point of the surface's document, in its viewport's pixels. */
  add(x: number, y: number) {
    const box = this.el.getBoundingClientRect();
    const last = this.points[this.points.length - 1];
    const p: [number, number] = [x - box.left, y - box.top];
    if (last && last[0] === p[0] && last[1] === p[1]) return;
    this.points.push(p);
    this.schedule();
  }

  /** The program has the first `n` points: all but the last of them go. */
  trim(n: number) {
    const drop = Math.min(n - 1 - this.trimmed, this.points.length);
    if (drop <= 0) return;
    this.points.splice(0, drop);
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
    const [first, ...rest] = this.points;
    if (!first) return;
    g.setTransform(scale, 0, 0, scale, 0, 0);
    g.strokeStyle = this.color;
    g.lineWidth = this.width;
    g.lineCap = "round";
    g.lineJoin = "round";
    g.beginPath();
    g.moveTo(...first);
    // A lone point is a dot.
    if (!rest.length) g.lineTo(...first);
    for (const p of rest) g.lineTo(...p);
    g.stroke();
  }

  remove() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.canvas.remove();
  }
}

/** The width and colour of `--hotty-ink: <length> <color>`, as the browser
 * computes them for the element; 2px and its `color` without it. */
function pen(el: Element): [number, string] {
  const doc = el.ownerDocument;
  const style = doc.defaultView!.getComputedStyle(el);
  const [length, color] = splitFirst(style.getPropertyValue("--hotty-ink").trim());
  const probe = doc.createElement("div");
  probe.style.cssText = "position:absolute;visibility:hidden;width:2px;color:inherit";
  probe.style.width = length || "2px";
  probe.style.color = color || style.color;
  (el instanceof doc.defaultView!.HTMLElement ? el : doc.body).append(probe);
  const computed = doc.defaultView!.getComputedStyle(probe);
  const out: [number, string] = [parseFloat(computed.width) || 2, computed.color];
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
