import { describe, expect, it } from 'vitest';
import { compareTs } from '../src/clock';
import { WhiteboardDoc } from '../src/doc';
import { keyBetween } from '../src/fracindex';
import type { Op } from '../src/types';

/** Deterministic PRNG so shuffle-based convergence tests are reproducible. */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/**
 * Order-independent serialization for equality checks: replica state is a set
 * of (shape, field, value, ts) facts, but Map iteration order reflects op
 * arrival order, so plain JSON.stringify would flag equal states as different.
 */
function canonical(doc: WhiteboardDoc): string {
  const snap = doc.serialize();
  const sorted: Record<string, Record<string, unknown>> = {};
  for (const id of Object.keys(snap).sort()) {
    sorted[id] = {};
    for (const field of Object.keys(snap[id]!).sort()) {
      sorted[id]![field] = snap[id]![field];
    }
  }
  return JSON.stringify(sorted);
}

function shuffled<T>(arr: T[], rand: () => number): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const temp = out[i]!;
    out[i] = out[j]!;
    out[j] = temp;
  }
  return out;
}

describe('timestamps', () => {
  it('orders by counter, then site id', () => {
    expect(compareTs({ c: 1, site: 'b' }, { c: 2, site: 'a' })).toBeLessThan(0);
    expect(compareTs({ c: 2, site: 'a' }, { c: 2, site: 'b' })).toBeLessThan(0);
    expect(compareTs({ c: 2, site: 'b' }, { c: 2, site: 'b' })).toBe(0);
  });
});

describe('LWW register semantics', () => {
  it('later timestamp wins regardless of arrival order', () => {
    const early: Op = { id: 's1', field: 'x', value: 10, ts: { c: 1, site: 'a' } };
    const late: Op = { id: 's1', field: 'x', value: 99, ts: { c: 5, site: 'b' } };

    const d1 = new WhiteboardDoc('t1');
    d1.apply(early);
    d1.apply(late);
    const d2 = new WhiteboardDoc('t2');
    d2.apply(late);
    d2.apply(early);

    expect(d1.getField('s1', 'x')).toBe(99);
    expect(d2.getField('s1', 'x')).toBe(99);
  });

  it('concurrent writes (same counter) tie-break deterministically by site', () => {
    const fromA: Op = { id: 's1', field: 'color', value: 'red', ts: { c: 3, site: 'aaa' } };
    const fromB: Op = { id: 's1', field: 'color', value: 'blue', ts: { c: 3, site: 'zzz' } };

    const d1 = new WhiteboardDoc('t1');
    d1.applyAll([fromA, fromB]);
    const d2 = new WhiteboardDoc('t2');
    d2.applyAll([fromB, fromA]);

    // 'zzz' > 'aaa', so blue wins on both replicas no matter the order.
    expect(d1.getField('s1', 'color')).toBe('blue');
    expect(d2.getField('s1', 'color')).toBe('blue');
  });

  it('apply is idempotent', () => {
    const doc = new WhiteboardDoc('t');
    const op: Op = { id: 's1', field: 'x', value: 42, ts: { c: 1, site: 'a' } };
    expect(doc.apply(op)).toBe(true);
    expect(doc.apply(op)).toBe(false);
    expect(doc.apply({ ...op })).toBe(false);
    expect(doc.getField('s1', 'x')).toBe(42);
  });
});

describe('replica convergence', () => {
  it('replicas converge under arbitrary interleavings of the same op set', () => {
    // Three replicas generate ops concurrently (no sync in between).
    const sites = ['alpha', 'beta', 'gamma'].map((s) => new WhiteboardDoc(s));
    const rand = lcg(42);
    const allOps: Op[] = [];
    for (let i = 0; i < 60; i++) {
      const site = sites[Math.floor(rand() * sites.length)]!;
      const shapeId = `shape-${Math.floor(rand() * 8)}`;
      const field = ['x', 'y', 'w', 'h', 'color', 'deleted'][Math.floor(rand() * 6)]!;
      const value = field === 'color' ? `#${i}` : field === 'deleted' ? rand() > 0.8 : i;
      allOps.push(...site.set(shapeId, { [field]: value }));
    }

    const replicas = [1, 2, 3, 4, 5].map((seed) => {
      const doc = new WhiteboardDoc(`replica-${seed}`);
      doc.applyAll(shuffled(allOps, lcg(seed)));
      return doc;
    });

    const reference = canonical(replicas[0]!);
    for (const r of replicas.slice(1)) {
      expect(canonical(r)).toBe(reference);
    }
  });

  it('offline divergence merges to the same state in both directions', () => {
    // A and B start synced on one rectangle.
    const a = new WhiteboardDoc('site-a');
    const create = a.set('r1', { type: 'rect', x: 0, y: 0, w: 100, h: 80, color: 'red', z: 'V' });
    const b = new WhiteboardDoc('site-b');
    b.applyAll(create);

    // Both go offline: A moves the shape and adds a note; B recolors it.
    const aOps = [...a.set('r1', { x: 250, y: 300 }), ...a.set('n1', { type: 'note', x: 5, y: 5, w: 50, h: 50, color: 'yellow', text: 'hi', z: 'l' })];
    const bOps = b.set('r1', { color: 'green' });

    // Reconnect: exchange op sets in opposite orders.
    a.applyAll(bOps);
    b.applyAll(aOps);

    expect(canonical(a)).toBe(canonical(b));
    // Non-conflicting fields both survive the merge.
    expect(a.getShape('r1')).toMatchObject({ x: 250, y: 300, color: 'green' });
    expect(a.getShape('n1')?.text).toBe('hi');
  });

  it('delete racing a concurrent edit resolves identically on every replica', () => {
    const a = new WhiteboardDoc('site-a');
    const create = a.set('r1', { type: 'rect', x: 0, y: 0, w: 10, h: 10, color: 'red', z: 'V' });
    const b = new WhiteboardDoc('site-b');
    b.applyAll(create);

    const move = b.set('r1', { x: 500 }); // concurrent with the delete below
    const del = a.set('r1', { deleted: true });

    a.applyAll(move);
    b.applyAll(del);

    // Tombstone hides the shape on both; the move still merged underneath it.
    expect(a.getShape('r1')).toBeUndefined();
    expect(b.getShape('r1')).toBeUndefined();
    expect(canonical(a)).toBe(canonical(b));
    expect(a.getField('r1', 'x')).toBe(500);
  });

  it('merging serialized snapshots is idempotent and commutative', () => {
    const a = new WhiteboardDoc('site-a');
    a.set('s1', { type: 'rect', x: 1, y: 2, w: 3, h: 4, color: 'red', z: 'V' });
    const b = new WhiteboardDoc('site-b');
    b.set('s2', { type: 'note', x: 9, y: 9, w: 5, h: 5, color: 'blue', text: 'yo', z: 'l' });

    const snapA = a.serialize();
    const snapB = b.serialize();

    a.merge(snapB);
    a.merge(snapB); // duplicate merge must be a no-op
    b.merge(snapA);

    expect(canonical(a)).toBe(canonical(b));
    expect(a.merge(snapB)).toBe(false);
  });
});

describe('fractional indexing', () => {
  it('keyBetween always produces a key strictly inside the gap', () => {
    const rand = lcg(7);
    let keys = [keyBetween(null, null)];
    for (let i = 0; i < 1000; i++) {
      const pick = rand();
      if (pick < 0.25) {
        keys = [keyBetween(null, keys[0]!), ...keys];
      } else if (pick < 0.5) {
        keys = [...keys, keyBetween(keys[keys.length - 1]!, null)];
      } else {
        const at = 1 + Math.floor(rand() * (keys.length - 1));
        keys.splice(at, 0, keyBetween(keys[at - 1]!, keys[at]!));
      }
    }
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i - 1]! < keys[i]!).toBe(true);
    }
    for (const k of keys) {
      expect(k.endsWith('0')).toBe(false);
      expect(k.length).toBeGreaterThan(0);
    }
  });

  it('rejects inverted bounds', () => {
    expect(() => keyBetween('b', 'a')).toThrow();
    expect(() => keyBetween('a', 'a')).toThrow();
  });
});
