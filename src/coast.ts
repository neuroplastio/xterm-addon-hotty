// The coast (SPEC §9.11, `data-coast`): after a moving release, what the
// host shows carries on along the release's velocity and slows at a fixed
// rate. Time sets where it is, not frames.

/** What of its speed the coast keeps each ms, by `data-coast`'s value. */
const RATES: Record<string, number> = { "": 0.998, normal: 0.998, fast: 0.99 };

/** It ends once less than this is left to go, in CSS pixels. */
const LEFT_PX = 0.5;

export type Vector = [number, number];

export interface Coast {
  /** Where the release left the element, and its velocity in px per ms. */
  from: Vector;
  velocity: Vector;
  rate: number;
  /** When it was let go, on the document's clock. */
  t0: number;
}

/** The coast a release at `velocity` starts, where `data-coast` asks for one
 * and it is fast enough to move. */
export function coastFor(value: string | null, from: Vector, velocity: Vector, t0: number): Coast | null {
  const rate = value === null ? undefined : RATES[value.trim()];
  if (rate === undefined) return null;
  const coast = { from, velocity, rate, t0 };
  return done(coast, t0) ? null : coast;
}

/** Where it comes to rest. */
export function rest({ from, velocity, rate }: Coast): Vector {
  const k = -Math.log(rate);
  return [from[0] + velocity[0] / k, from[1] + velocity[1] / k];
}

/** Whether it has ended by `t`. */
export function done({ velocity, rate, t0 }: Coast, t: number): boolean {
  const scale = rate ** Math.max(t - t0, 0) / -Math.log(rate);
  return velocity.every((v) => Math.abs(v * scale) < LEFT_PX);
}

/** Where it is at `t`: the rest point exactly once it has ended. */
export function at(coast: Coast, t: number): Vector {
  if (done(coast, t)) return rest(coast);
  const { from, velocity, rate, t0 } = coast;
  const travelled = (1 - rate ** Math.max(t - t0, 0)) / -Math.log(rate);
  return [from[0] + velocity[0] * travelled, from[1] + velocity[1] * travelled];
}
