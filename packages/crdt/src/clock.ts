import type { Timestamp } from './types';

/**
 * Total order over timestamps: compare Lamport counters, break ties by site id.
 * The site tiebreak is what makes concurrent writes resolve identically on
 * every replica — there is never a "draw".
 */
export function compareTs(a: Timestamp, b: Timestamp): number {
  if (a.c !== b.c) return a.c - b.c;
  return a.site < b.site ? -1 : a.site > b.site ? 1 : 0;
}

/**
 * Lamport clock. `tick()` stamps local operations; `observe()` folds in every
 * remote timestamp we see, so any write that happens-after an observed write
 * is guaranteed a larger counter.
 */
export class LamportClock {
  constructor(
    readonly site: string,
    private counter = 0,
  ) {}

  tick(): Timestamp {
    return { c: ++this.counter, site: this.site };
  }

  observe(ts: Timestamp): void {
    if (ts.c > this.counter) this.counter = ts.c;
  }

  get current(): number {
    return this.counter;
  }
}
