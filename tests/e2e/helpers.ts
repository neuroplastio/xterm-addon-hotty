// Drives the demo page as a program would: hotty commands written to the
// terminal, replies and events read back from what it sends to the program.

import type { FrameLocator, Page } from "@playwright/test";
import { Control, decodeAll, encode } from "../../src/wire.ts";
import { Writer, type Float } from "../../src/msgpack.ts";
import type { CellSwipe, HottyAddon } from "../../src/addon.ts";
import { CAPS, DETAIL, ERROR, mistyped, show, unpack, type Type } from "../msgpack.ts";

type Hotty = {
  write(data: string): Promise<void>;
  sent: string[];
  swipes: CellSwipe[];
  term: { focus(): void; cols: number; rows: number; buffer: { active: { cursorX: number; cursorY: number } } };
  addon: HottyAddon;
};
declare global {
  interface Window {
    hotty: Hotty;
  }
}

/** The demo page without a pty: the test is the program. */
export async function open(page: Page, query = "?pty=0") {
  await page.goto("/" + query);
  await page.waitForFunction(() => window.hotty !== undefined);
}

export function cmd(pairs: Record<string, string>, payload: string | Uint8Array = ""): string {
  return encode(new Control(Object.entries(pairs)), payload);
}

export async function write(page: Page, data: string) {
  await page.evaluate((d) => window.hotty.write(d), data);
}

export async function send(page: Page, pairs: Record<string, string>, payload: string | Uint8Array = "") {
  await write(page, cmd(pairs, payload));
}

/** One op of a delta (SPEC §6.1). */
export type Op = { op: string; t?: string; k?: string; v?: string };

/** A delta command (SPEC §6.1): the ops are one msgpack map, `{"ops": […]}`. */
export function deltaCmd(pairs: Record<string, string>, ...ops: Op[]): string {
  return cmd({ a: "delta", ...pairs }, new Writer().body({ ops }));
}

export async function delta(page: Page, pairs: Record<string, string>, ...ops: Op[]) {
  await write(page, deltaCmd(pairs, ...ops));
}

export interface Msg {
  get(k: string): string | undefined;
  /** The body, decoded (`unpack`: a float is a `Float`); null when the
   * message has none. */
  body: unknown;
}

/**
 * Everything the terminal sent to the program, decoded; `sent` is cleared.
 * Each body must decode as an SDK reads it (SDK.md §3.9) and be one
 * msgpack map with each field of its type (SPEC §3.3), and the test fails
 * where one is not.
 */
export async function take(page: Page): Promise<{ msgs: Msg[]; raw: string }> {
  return read(await page.evaluate(() => window.hotty.sent.splice(0).join("")));
}

/** What `take` gives, of text the terminal sent that a test took from the
 * page itself: one that needs to know when each thing was sent. */
export async function read(raw: string): Promise<{ msgs: Msg[]; raw: string }> {
  // A host never compresses what it sends (SPEC §3.3).
  for (const [, ctl] of raw.matchAll(/\x1b\]7279;([^;\x07\x1b]*)/g)) {
    if (Control.parse(ctl!).get("o") !== undefined) throw new Error(`the host compressed: ${ctl}`);
  }
  const msgs = (await decodeAll(raw)).map((c) => {
    const get = (k: string) => c.control.get(k);
    const body = c.payload.length ? unpack(c.payload) : null;
    const type: Type | undefined = get("a") === "ev" ? DETAIL[get("e") ?? ""] : get("a") === "err" ? ERROR : get("re") === "q" ? CAPS : get("re") === "hit" ? { t: "str", tx: "int", ty: "int" } : undefined;
    const where = `${c.control.encode()} ${show(body)}`;
    if (body !== null && type === undefined) throw new Error(`a body where SPEC gives none: ${where}`);
    const bad = body === null ? null : mistyped(body, type!);
    if (bad) throw new Error(`${bad}: ${where}`);
    return { get, body };
  });
  return { msgs, raw: raw.replace(/\x1b\]7279;[^\x1b]*\x1b\\/g, "") };
}

export function surface(page: Page, name: string): FrameLocator {
  return page.frameLocator(`.hotty-surface[data-surface="${name}"] iframe`);
}

export async function cell(page: Page): Promise<{ w: number; h: number }> {
  await send(page, { a: "q", n: "0", v: "0.11,0.12,0.13" });
  const { msgs } = await take(page);
  const caps = msgs.find((m) => m.get("re") === "q")!.body as { cellcss: { w: Float; h: Float } };
  return { w: caps.cellcss.w.value, h: caps.cellcss.h.value };
}

/**
 * An event's detail without the `area` of a click or a press (SPEC §9),
 * for tests of other things, which leave where elements are to
 * `area.spec.ts`. The area is still checked to be whole cells, and a detail
 * with nothing else is none.
 */
export function sansArea(detail: unknown): unknown {
  if (detail === null || typeof detail !== "object" || !("area" in detail)) return detail;
  const { area, ...rest } = detail as { area: Record<string, unknown> };
  for (const k of ["c", "r", "w", "h"]) {
    if (!Number.isInteger(area[k])) throw new Error(`area.${k} is not a whole number: ${JSON.stringify(area)}`);
  }
  return Object.keys(rest).length ? rest : null;
}

/**
 * An event's detail without a `dragend`'s `translation` and `velocity`
 * (SPEC §9.1), for tests of other things, which leave them to the
 * conformance vectors and `feedback.spec.ts`. Both are still checked to be
 * two floats.
 */
export function sansMotion(detail: unknown): unknown {
  if (detail === null || typeof detail !== "object" || !("translation" in detail)) return detail;
  // A gestureend's, which no speed comes with.
  if ("origin" in detail) {
    const { translation: _, origin: __, ...rest } = detail as { translation: unknown; origin: unknown };
    return rest;
  }
  const { translation, velocity, ...rest } = detail as { translation: unknown; velocity: unknown };
  for (const [k, v] of Object.entries({ translation, velocity })) {
    if (!Array.isArray(v) || v.length !== 2) throw new Error(`${k} is not two floats: ${JSON.stringify(v)}`);
  }
  return Object.keys(rest).length ? rest : null;
}

/** The centre of the screen's cell `[c, r]`, from 0 at its top left, in the
 * page: where a touch step without `s` touches (SPEC §9.6). */
export async function screenPoint(page: Page, at: [number, number]): Promise<[number, number]> {
  return page.evaluate((at) => {
    const r = document.querySelector(".xterm-screen")!.getBoundingClientRect();
    const t = window.hotty.term;
    const [w, h] = [r.width / t.cols, r.height / t.rows];
    return [r.left + (at[0] + 0.5) * w, r.top + (at[1] + 0.5) * h];
  }, at);
}

/** The screen's cell in CSS pixels, as the addon measures it. */
export async function screenCell(page: Page): Promise<[number, number]> {
  return page.evaluate(() => {
    const r = document.querySelector(".xterm-screen")!.getBoundingClientRect();
    const t = window.hotty.term;
    return [r.width / t.cols, r.height / t.rows] as [number, number];
  });
}

/** A report of the mouse's primary button, on a cell of the screen from 0
 * (SPEC §9.6, conformance/README.md). */
export type Report = [kind: "down" | "move" | "up", c: number, r: number];

/**
 * What the terminal reported of the mouse's primary button (SPEC §9.6), in
 * what the program read: SGR reports (`CSI < b ; x ; y M`, `m` a release)
 * whose button is the first, with a held button's motion (32) or not,
 * whatever modifiers (4, 8, 16) they carry. A wheel's (64) and another
 * button's are not. Cells count from 0 here, from 1 in a report.
 */
export function mouseReports(raw: string): Report[] {
  const out: Report[] = [];
  for (const [, b, x, y, f] of raw.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
    const button = Number(b);
    if ((button & ~(4 | 8 | 16 | 32)) !== 0) continue;
    out.push([f === "m" ? "up" : button & 32 ? "move" : "down", Number(x) - 1, Number(y) - 1]);
  }
  return out;
}

/** Reports as the vectors compare them (conformance/README.md): of each run
 * of moves, the last. */
export function collapseMoves(reports: Report[]): Report[] {
  return reports.filter((r, i) => r[0] !== "move" || reports[i + 1]?.[0] !== "move");
}

/** The driver can't make the steps of a gesture left going within the 150 ms
 * a wheel rests after, so the page's timers of that length wait for
 * `letRest`. */
export async function holdRests(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { letRest?: () => void };
    if (w.letRest) return;
    const [set, clear] = [window.setTimeout, window.clearTimeout];
    const held = new Map<number, () => void>();
    let id = -1;
    window.setTimeout = ((f: () => void, ms?: number) => {
      if (ms !== 150) return set(f, ms);
      held.set(--id, f);
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((i: number) => (held.delete(i) ? undefined : clear(i))) as typeof window.clearTimeout;
    w.letRest = () => {
      [window.setTimeout, window.clearTimeout] = [set, clear];
      for (const f of held.values()) set(f, 150);
      delete w.letRest;
    };
  });
}

export async function letRest(page: Page) {
  await page.evaluate(() => (window as unknown as { letRest?: () => void }).letRest?.());
}
