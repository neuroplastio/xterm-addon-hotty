// How far and how fast a pointer or a finger has moved (SPEC §9.1: a
// `dragend`'s `translation` and `velocity`). Positions are in the surface's
// CSS pixels, times the platform's `timeStamp`s, in ms.

/** The moves a velocity is taken over, back from the release. */
export const VELOCITY_MS = 100;

export interface Sample {
  x: number;
  y: number;
  t: number;
}

export class Motion {
  private readonly start: Sample;
  private samples: Sample[];

  constructor(x: number, y: number, t: number) {
    this.start = { x, y, t };
    this.samples = [this.start];
  }

  add(x: number, y: number, t: number) {
    const last = this.samples[this.samples.length - 1]!;
    // A release where the pointer already was is no move.
    if (x === last.x && y === last.y) return;
    this.samples.push({ x, y, t: Math.max(t, last.t) });
    // All a velocity needs: the window, and the one sample before it.
    while (this.samples.length > 2 && this.samples[1]!.t <= t - VELOCITY_MS) this.samples.shift();
  }

  /** From where the drag began to the last position. */
  translation(): [number, number] {
    const last = this.samples[this.samples.length - 1]!;
    return [last.x - this.start.x, last.y - this.start.y];
  }

  /** In pixels per ms at time `now`, from the last sample at or before
   * `now` − VELOCITY_MS, or the first: [0, 0] once held still that long. */
  velocity(now: number): [number, number] {
    const last = this.samples[this.samples.length - 1]!;
    let from = this.samples[0]!;
    for (const s of this.samples) {
      if (s.t > now - VELOCITY_MS) break;
      from = s;
    }
    const dt = Math.max(now - from.t, 1);
    return [(last.x - from.x) / dt, (last.y - from.y) / dt];
  }
}
