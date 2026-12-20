// Where a release settles (`data-release`, SPEC §9.11): the policy, and
// where it puts the element, from where it was let go and how fast.

/** The event, and the `data-on` word, that says during a drag where its
 * release would settle. */
export const AIM = "aim";

/** How long a release's speed is carried on for: projected travel is
 * `translation` + `velocity` × this. */
export const PROJECT_MS = 150;

export type Axis = "x" | "y";

export type Release =
  | { kind: "stay" }
  | { kind: "coast"; fast: boolean }
  | { kind: "return" }
  | { kind: "grid"; n: number }
  | { kind: "dismiss"; axis: Axis; d: Length }
  | { kind: "snap"; axis: Axis; prop: string; values: Notch[] };

/** CSS pixels, or a percentage of the element's border box. */
export interface Length {
  n: number;
  percent: boolean;
}

export interface Notch {
  n: number;
  /** As written: what the host writes into the property, and `to`. */
  text: string;
}

/** What the policy needs to know of the element, all in the surface's CSS
 * pixels: its border box where the drag began, the surface's size, and, for
 * `snap`, the property's value now. */
export interface Geometry {
  box: { left: number; top: number; width: number; height: number };
  surface: { width: number; height: number };
  /** The root's scale: a grid's steps are the properties', which leave it
   * out. */
  root: [number, number];
  /** The property's computed value. */
  value: string;
}

export interface Settled {
  translate: [number, number];
  /** The property `snap` writes. */
  prop?: [string, string];
  /** `dragend`'s `to`. */
  to?: string;
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/** A unitless number, in CSS pixels; null for anything else. */
function number(s: string): number | null {
  const t = s.trim();
  return NUMBER.test(t) ? Number(t) : null;
}

/** What `data-zoom="--p minimum-scale=m maximum-scale=n bounce snap(v, …)"`
 * says of an element's zoom: `--p` holds the scale the program shows. */
export interface Zoom {
  prop: string;
  min: number;
  max: number;
  bounce: boolean;
  /** Where a pinch settles; empty for nowhere. */
  snaps: Notch[];
}

/** Null where `data-zoom` is absent or holds anything else. Its parts go
 * separated by spaces or commas. */
export function parseZoom(text: string | null): Zoom | null {
  if (text === null) return null;
  let snaps: Notch[] = [];
  const rest = text.replace(/(?<![^\s,])snap\s*\(([^()]*)\)/, (_, list: string) => {
    snaps = notchList(list)?.filter((v) => v.n > 0) ?? [];
    return " ";
  });
  const [prop, ...words] = rest.split(/[\s,]+/).filter(Boolean);
  if (!prop?.startsWith("--")) return null;
  const zoom: Zoom = { prop, min: 0, max: Infinity, bounce: false, snaps };
  for (const word of words) {
    if (word === "bounce") {
      zoom.bounce = true;
      continue;
    }
    const m = /^(minimum|maximum)-scale=(.+)$/.exec(word);
    const n = Number(m?.[2]);
    if (!m || !(n > 0)) return null;
    if (m[1] === "minimum") zoom.min = n;
    else zoom.max = n;
  }
  return zoom.max >= zoom.min ? zoom : null;
}

/** What `data-wheel` says the wheel does to an element: `move` moves it
 * round by round, `hold` (`"move hold"`) holds the plain wheel's moves until
 * the answer to `wheelend`'s round; null for anything else. */
export function parseWheel(text: string | null): "move" | "hold" | null {
  const words = (text ?? "").split(/\s+/).filter(Boolean);
  if (words[0] !== "move" || words.length > 2) return null;
  if (words.length === 1) return "move";
  return words[1] === "hold" ? "hold" : null;
}

/** How far `data-pan-gain` says a touchpad's pan of an element goes, times
 * what the touchpad gives (SPEC §9.11): a plain decimal from 0.1 to 10, and
 * 1 for anything else. */
export function panGain(text: string | null): number {
  const t = text?.trim() ?? "";
  const n = /^(\d+(\.\d*)?|\.\d+)$/.test(t) ? Number(t) : 1;
  return n >= 0.1 && n <= 10 ? n : 1;
}

const POLICY = /[a-z]+(?:\s*\([^()]*\))?/g;

/** The policies of a `data-release`, space-separated; none where it holds
 * anything else. */
function policies(text: string | null): string[] {
  return (text ?? "").replace(POLICY, "").trim() ? [] : (text?.match(POLICY) ?? []);
}

/** The policy of a `data-release`; null where it has none, which is
 * `stay`. The first one stands. */
export function parseRelease(text: string | null): Release | null {
  for (const one of policies(text)) {
    const release = parseOne(one);
    if (release) return release;
  }
  return null;
}

function notchList(text: string): Notch[] | null {
  const values = text.split(",").map((v) => {
    const n = number(v);
    return n === null ? null : { n, text: v.trim() };
  });
  return values.every((v) => v !== null) ? values : null;
}

/** The snap a scale of `scale` settles on, nearest by ratio, for an element
 * whose property is `value` now (1 when unset). */
export function settleZoom(zoom: Zoom, value: string, scale: number): { scale: number; to: string } {
  const p = number(value) || 1;
  const at = Math.log(p * scale);
  let best = zoom.snaps[0]!;
  for (const v of zoom.snaps) if (Math.abs(Math.log(v.n) - at) < Math.abs(Math.log(best.n) - at)) best = v;
  return { scale: best.n / p, to: best.text };
}

function parseOne(text: string): Release | null {
  const m = /^\s*([a-z]+)\s*(?:\(([^()]*)\))?\s*$/.exec(text ?? "");
  if (!m) return null;
  const [, name, args] = m;
  if (name === "coast") return args === undefined || args.trim() === "fast" ? { kind: "coast", fast: args !== undefined } : null;
  if (args === undefined) return name === "stay" || name === "return" ? { kind: name } : null;
  switch (name) {
    case "grid": {
      const n = number(args);
      return n !== null && n > 0 ? { kind: "grid", n } : null;
    }
    case "dismiss": {
      const [axis, d, more] = args.trim().split(/\s+/);
      const percent = d?.endsWith("%") ?? false;
      const n = d === undefined ? null : number(percent ? d.slice(0, -1) : d);
      return (axis === "x" || axis === "y") && n !== null && n >= 0 && more === undefined ? { kind: "dismiss", axis, d: { n, percent } } : null;
    }
    case "snap": {
      const head = /^\s*([xy])\s+(--[^\s:,]+)\s*:(.*)$/.exec(args);
      if (!head) return null;
      const values = notchList(head[3]!);
      return values ? { kind: "snap", axis: head[1] as Axis, prop: head[2]!, values } : null;
    }
    default:
      return null;
  }
}

const px = (l: Length, along: number) => (l.percent ? (l.n / 100) * along : l.n);

/** The root element's scale across and down, for an element inside it: what
 * the properties, `origin` and `offset` leave out (SPEC §9.11). 1 for the root itself,
 * which its own `translate` moves unscaled. */
export function rootScale(el: Element): [number, number] {
  const root = el.ownerDocument.documentElement;
  const view = el.ownerDocument.defaultView;
  if (el === root || !view) return [1, 1];
  const { transform, scale } = view.getComputedStyle(root);
  const [sx = 1, sy = sx] = !scale || scale === "none" ? [] : scale.split(" ").map(Number);
  const m = new DOMMatrixReadOnly(transform === "none" ? "" : transform);
  return [Math.hypot(sx * m.a, sy * m.b) || 1, Math.hypot(sx * m.c, sy * m.d) || 1];
}

/** `n` on `grid`'s steps. */
export function onGrid(n: number, step: number): number {
  return Math.round(n / step) * step + 0;
}

/** Where a drag moved `translation` and let go at `velocity` settles. */
export function settle(r: Release, translation: [number, number], velocity: [number, number], g: Geometry): Settled {
  const [tx, ty] = translation;
  switch (r.kind) {
    case "stay":
    case "coast":
      return { translate: [tx, ty] };
    case "return":
      return { translate: [0, 0] };
    case "grid":
      return { translate: [onGrid(tx, r.n * g.root[0]), onGrid(ty, r.n * g.root[1])] };
    case "dismiss": {
      const i = r.axis === "x" ? 0 : 1;
      const travel = translation[i]! + velocity[i]! * PROJECT_MS;
      const side = r.axis === "x" ? g.box.width : g.box.height;
      if (Math.abs(travel) <= px(r.d, side)) return { translate: [0, 0], to: "back" };
      const { box, surface } = g;
      if (r.axis === "x") {
        return travel > 0 ? { translate: [surface.width - box.left, 0], to: "right" } : { translate: [-(box.left + box.width), 0], to: "left" };
      }
      return travel > 0 ? { translate: [0, surface.height - box.top], to: "down" } : { translate: [0, -(box.top + box.height)], to: "up" };
    }
    case "snap": {
      const i = r.axis === "x" ? 0 : 1;
      const at = (number(g.value) ?? 0) + translation[i]! + velocity[i]! * PROJECT_MS;
      let best = r.values[0]!;
      for (const v of r.values) if (Math.abs(v.n - at) < Math.abs(best.n - at)) best = v;
      const translate: [number, number] = [tx, ty];
      translate[i] = 0;
      return { translate, prop: [r.prop, best.text], to: best.text };
    }
  }
}
