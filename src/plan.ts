// A motion stage's plan (SPEC §5.6): the msgpack body of `a=place` with
// `motion=1`, read and checked whole before anything of it is used.

import { Float, read } from "./msgpack.ts";

export type Point = [number, number];
/** x, y and the scale. */
export type Camera = [number, number, number];
/** Left, top, width and height, in CSS pixels. */
export type Rect = [number, number, number, number];

const ACTIONS = ["tap", "left", "right", "up", "down", "reorder", "resize", "tip"] as const;
/** What a gesture on a view asks for: each an action's name. */
export type Hit = Partial<Record<(typeof ACTIONS)[number], string>>;

export interface View {
  id: string;
  /** The source it shows; "" for none. */
  src: string;
  r: Rect;
  clip?: Rect;
  alpha: number;
  /** The cells surface it shows live, at rest. */
  cells?: string;
  world: boolean;
  scroll: string;
  hit?: Hit;
}

export interface Pose {
  views: View[];
  camera?: Camera;
}

export interface Route extends Pose {
  shift: Point;
  threshold: number;
  distance: number;
}

export interface Plan extends Pose {
  rev: number;
  ms: number;
  ack: string;
  reveal: string;
  shift: Point;
  routes: Map<string, Route>;
}

/** What a plan may name. */
export interface PlanNames {
  /** Whether `name` is a source of the stage's document as it is now. */
  source(name: string): boolean;
  /** Where the cells surface `name` is placed on the stage, null where it is
   * not placed inside it. */
  cells(name: string): Rect | null;
}

export class PlanError extends Error {}

export const ZOOM_MIN = 0.035;
export const ZOOM_MAX = 1.5;
/** The furthest a coordinate goes, in CSS pixels. */
export const FAR = 1_000_000;

const MAX_BYTES = 1 << 20;
const MAX_VIEWS = 512;
const MAX_ROUTES = 128;
const MAX_MS = 2000;
const MAX_REV = Number.MAX_SAFE_INTEGER;
const NAME = /^[A-Za-z0-9._-]{1,64}$/;

type Fields = Record<string, unknown>;

export function readPlan(bytes: Uint8Array, names: PlanNames): Plan {
  if (bytes.length > MAX_BYTES) throw new PlanError("the plan is over 1 MiB");
  let body: unknown;
  try {
    body = read(bytes);
  } catch (e) {
    throw new PlanError((e as Error).message);
  }
  const p = fields(body, "the plan");
  const rev = p.rev;
  if (typeof rev !== "number" || rev < 1 || rev > MAX_REV) throw new PlanError("rev is a positive whole number");
  const ms = p.ms ?? 300;
  if (typeof ms !== "number" || ms < 0 || ms > MAX_MS) throw new PlanError(`ms is a whole number from 0 to ${MAX_MS}`);
  const routes = new Map<string, Route>();
  const given = Object.entries(p.routes === undefined ? {} : fields(p.routes, "routes"));
  if (given.length > MAX_ROUTES) throw new PlanError(`more than ${MAX_ROUTES} routes`);
  for (const [name, value] of given) {
    if (!NAME.test(name)) throw new PlanError("a route's name is 1 to 64 of A-Z a-z 0-9 . _ -");
    const r = fields(value, `the route ${name}`);
    routes.set(name, {
      ...pose(r, names, true),
      shift: r.shift === undefined ? [0, 0] : point(r.shift, "shift"),
      distance: r.distance === undefined ? 140 : length(r.distance, "distance"),
      threshold: r.threshold === undefined ? 42 : length(r.threshold, "threshold"),
    });
  }
  return {
    ...pose(p, names, false),
    rev,
    ms,
    ack: word(p.ack, "ack"),
    reveal: word(p.reveal, "reveal"),
    shift: p.shift === undefined ? [0, 0] : point(p.shift, "shift"),
    routes,
  };
}

function pose(p: Fields, names: PlanNames, route: boolean): Pose {
  if (!Array.isArray(p.views) || p.views.length > MAX_VIEWS) throw new PlanError(`views is an array of at most ${MAX_VIEWS}`);
  let camera: Camera | undefined;
  if (p.camera !== undefined) {
    camera = numbers(p.camera, 3, "camera") as Camera;
    if (camera[2] < ZOOM_MIN || camera[2] > ZOOM_MAX) throw new PlanError(`a camera's scale is from ${ZOOM_MIN} to ${ZOOM_MAX}`);
  }
  const ids = new Set<string>();
  let live = false;
  const views = p.views.map((value) => {
    const v = view(fields(value, "a view"), names);
    if (ids.has(v.id)) throw new PlanError(`the view ${v.id} is given twice`);
    ids.add(v.id);
    if (v.world && !camera) throw new PlanError(`the view ${v.id} is in the world, and there is no camera`);
    if (v.cells !== undefined) {
      if (route) throw new PlanError("a route shows no cells");
      if (live) throw new PlanError("one view at most shows cells");
      live = true;
    }
    return v;
  });
  return { views, camera };
}

function view(v: Fields, names: PlanNames): View {
  const id = word(v.id, "a view's id");
  if (!id) throw new PlanError("a view has an id");
  const src = word(v.src, "src");
  if (src && !names.source(src)) throw new PlanError(`${src} is no source of the stage`);
  const alpha = v.alpha === undefined ? 1 : number(v.alpha, "alpha");
  if (alpha < 0 || alpha > 1) throw new PlanError("alpha is from 0 to 1");
  if (v.world !== undefined && typeof v.world !== "boolean") throw new PlanError("world is a bool");
  const out: View = {
    id,
    src,
    alpha,
    world: v.world ?? false,
    scroll: word(v.scroll, "scroll"),
    r: [0, 0, 0, 0],
    clip: v.clip === undefined ? undefined : rect(v.clip, "clip"),
    hit: v.hit === undefined ? undefined : hit(fields(v.hit, "hit")),
  };
  if (v.cells === undefined) {
    out.r = rect(v.r, "r");
    return out;
  }
  out.cells = word(v.cells, "cells");
  const at = out.cells ? names.cells(out.cells) : null;
  if (!at) throw new PlanError("cells names a cells surface placed on the stage");
  if (out.world || out.scroll || out.clip || alpha !== 1) throw new PlanError("a view of cells has no world, scroll, clip or alpha");
  if (v.r !== undefined && rect(v.r, "r").some((n, i) => Math.abs(n - at[i]!) > 0.5)) throw new PlanError("r is not where the cells are placed");
  out.r = at;
  return out;
}

function hit(h: Fields): Hit {
  const out: Hit = {};
  for (const k of ACTIONS) {
    const action = word(h[k], k);
    if (action) out[k] = action;
  }
  return out;
}

function fields(v: unknown, what: string): Fields {
  if (typeof v !== "object" || v === null || Object.getPrototypeOf(v) !== null) throw new PlanError(`${what} is a map`);
  return v as Fields;
}

/** A name, "" where it is left out. */
function word(v: unknown, what: string): string {
  if (v === undefined || v === "") return "";
  if (typeof v !== "string" || !NAME.test(v)) throw new PlanError(`${what} is at most 64 of A-Z a-z 0-9 . _ -`);
  return v;
}

/** An int or a float, no further from 0 than `FAR`. */
function number(v: unknown, what: string): number {
  const n = v instanceof Float ? v.value : v;
  if (typeof n !== "number" || !(Math.abs(n) <= FAR)) throw new PlanError(`${what} is a number within ${FAR} of 0`);
  return n;
}

function numbers(v: unknown, n: number, what: string): number[] {
  if (!Array.isArray(v) || v.length !== n) throw new PlanError(`${what} is ${n} numbers`);
  return v.map((x) => number(x, what));
}

function point(v: unknown, what: string): Point {
  return numbers(v, 2, what) as Point;
}

function length(v: unknown, what: string): number {
  const n = number(v, what);
  if (n < 0) throw new PlanError(`${what} is not negative`);
  return n;
}

function rect(v: unknown, what: string): Rect {
  const r = numbers(v, 4, what) as Rect;
  if (r[2] <= 0 || r[3] <= 0) throw new PlanError(`${what} has a width and a height`);
  return r;
}

/** More pieces than this of what is left uncovered are drawn as none. */
const MAX_PIECES = 1024;

/** `r` without what `covers` cover, as rectangles that don't overlap. */
export function uncovered(r: Rect, covers: readonly Rect[]): Rect[] {
  let left = [r];
  for (const [a, b, c, d] of covers) {
    if (left.length > MAX_PIECES) return [];
    left = left.flatMap(([x, y, w, h]): Rect[] => {
      const x0 = Math.max(x, a);
      const y0 = Math.max(y, b);
      const x1 = Math.min(x + w, a + c);
      const y1 = Math.min(y + h, b + d);
      if (x0 >= x1 || y0 >= y1) return [[x, y, w, h]];
      const parts: Rect[] = [
        [x, y, w, y0 - y],
        [x, y1, w, y + h - y1],
        [x, y0, x0 - x, y1 - y0],
        [x1, y0, x + w - x1, y1 - y0],
      ];
      return parts.filter((p) => p[2] > 0 && p[3] > 0);
    });
  }
  return left;
}

/** Where two rectangles overlap, or null. */
export function overlap([x, y, w, h]: Rect, [a, b, c, d]: Rect): Rect | null {
  const x0 = Math.max(x, a);
  const y0 = Math.max(y, b);
  const x1 = Math.min(x + w, a + c);
  const y1 = Math.min(y + h, b + d);
  return x0 < x1 && y0 < y1 ? [x0, y0, x1 - x0, y1 - y0] : null;
}
