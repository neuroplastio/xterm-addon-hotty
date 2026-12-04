// Where a release settles (`data-release`, SPEC §9.11): the policy, and
// where it puts the element, from where it was let go and how fast.

/** The event, and the `data-on` word, that says during a drag where its
 * release would settle. */
export const HEADING = "scrollsnapchanging";

/** How long a release's speed is carried on for: projected travel is
 * `translation` + `velocity` × this. */
export const PROJECT_MS = 150;

export type Axis = "x" | "y";

export type Release =
  | { kind: "stay" }
  | { kind: "return" }
  | { kind: "grid"; n: number }
  | { kind: "dismiss"; axis: Axis; d: Length }
  | { kind: "notches"; axis: Axis; prop: string; values: Notch[] };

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
 * `notches`, the property's value now. */
export interface Geometry {
  box: { left: number; top: number; width: number; height: number };
  surface: { width: number; height: number };
  /** The property's computed value. */
  value: string;
}

export interface Settled {
  translate: [number, number];
  /** The property `notches` writes. */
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

/** `notches(scale --p: …)`: where a gesture's end settles its scale. */
export interface Zoom {
  prop: string;
  values: Notch[];
}

const POLICY = /[a-z]+(?:\s*\([^()]*\))?/g;

/** The policies of a `data-release`, space-separated; none where it holds
 * anything else. */
function policies(text: string | null): string[] {
  return (text ?? "").replace(POLICY, "").trim() ? [] : (text?.match(POLICY) ?? []);
}

/** A drag's policy of a `data-release`; null where it has none, which is
 * `stay`. */
export function parseRelease(text: string | null): Release | null {
  for (const one of policies(text)) {
    const release = parseOne(one);
    if (release) return release;
  }
  return null;
}

/** A gesture's, if it has one. */
export function parseZoom(text: string | null): Zoom | null {
  for (const one of policies(text)) {
    const m = /^notches\s*\(\s*scale\s+(--[^\s:,]+)\s*:(.*)\)$/.exec(one);
    const values = m && notchList(m[2]!);
    if (values?.every((v) => v.n > 0)) return { prop: m![1]!, values };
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

/** The notch a scale of `scale` settles on, nearest by ratio, for an element
 * whose property is `value` now (1 when unset). */
export function settleZoom(zoom: Zoom, value: string, scale: number): { scale: number; to: string } {
  const p = number(value) || 1;
  const at = Math.log(p * scale);
  let best = zoom.values[0]!;
  for (const v of zoom.values) if (Math.abs(Math.log(v.n) - at) < Math.abs(Math.log(best.n) - at)) best = v;
  return { scale: best.n / p, to: best.text };
}

function parseOne(text: string): Release | null {
  const m = /^\s*([a-z]+)\s*(?:\(([^()]*)\))?\s*$/.exec(text ?? "");
  if (!m) return null;
  const [, name, args] = m;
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
    case "notches": {
      const head = /^\s*([xy])\s+(--[^\s:,]+)\s*:(.*)$/.exec(args);
      if (!head) return null;
      const values = notchList(head[3]!);
      return values ? { kind: "notches", axis: head[1] as Axis, prop: head[2]!, values } : null;
    }
    default:
      return null;
  }
}

const px = (l: Length, along: number) => (l.percent ? (l.n / 100) * along : l.n);

/** `n` on `grid`'s steps. */
export function onGrid(n: number, step: number): number {
  return Math.round(n / step) * step + 0;
}

/** Where a drag moved `translation` and let go at `velocity` settles. */
export function settle(r: Release, translation: [number, number], velocity: [number, number], g: Geometry): Settled {
  const [tx, ty] = translation;
  switch (r.kind) {
    case "stay":
      return { translate: [tx, ty] };
    case "return":
      return { translate: [0, 0] };
    case "grid":
      return { translate: [onGrid(tx, r.n), onGrid(ty, r.n)] };
    case "dismiss": {
      const i = r.axis === "x" ? 0 : 1;
      const travel = translation[i]! + velocity[i]! * PROJECT_MS;
      const side = r.axis === "x" ? g.box.width : g.box.height;
      if (Math.abs(travel) <= px(r.d, side)) return { translate: [0, 0], to: "start" };
      const { box, surface } = g;
      if (r.axis === "x") {
        return travel > 0 ? { translate: [surface.width - box.left, 0], to: "right" } : { translate: [-(box.left + box.width), 0], to: "left" };
      }
      return travel > 0 ? { translate: [0, surface.height - box.top], to: "down" } : { translate: [0, -(box.top + box.height)], to: "up" };
    }
    case "notches": {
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
