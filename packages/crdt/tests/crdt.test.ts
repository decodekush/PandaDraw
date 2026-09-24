import { describe, expect, it, vi } from 'vitest';
import { LamportClock, compareTs } from '../src/clock';
import { WhiteboardDoc, type DocChangeEvent } from '../src/doc';
import { keyBetween } from '../src/fracindex';
import { simplifyPolyline } from '../src/geometry';
import { Subject } from '../src/observer';
import type { Op } from '../src/types';

/** Deterministic PRNG so shuffle-based convergence tests are reproducible. */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** Order-independent serialization for equality checks. */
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

describe('timestamps & Lamport clock', () => {
  it('orders by counter, then site id', () => {
    expect(compareTs({ c: 1, site: 'b' }, { c: 2, site: 'a' })).toBeLessThan(0);
    expect(compareTs({ c: 2, site: 'a' }, { c: 2, site: 'b' })).toBeLessThan(0);
    expect(compareTs({ c: 2, site: 'b' }, { c: 2, site: 'b' })).toBe(0);
  });

  it('fast-forwards on larger remote clocks and never regresses on stale clocks', () => {
    const clock = new LamportClock('site-1');
    expect(clock.tick()).toEqual({ c: 1, site: 'site-1' });
    clock.observe({ c: 50, site: 'site-2' });
    expect(clock.current).toBe(50);
    expect(clock.tick()).toEqual({ c: 51, site: 'site-1' });
    clock.observe({ c: 12, site: 'site-3' });
    expect(clock.current).toBe(51);
  });
});

describe('Observer Subject & WhiteboardDoc notifications', () => {
  it('notifies active subscribers and supports idempotent unsubscribe', () => {
    const subject = new Subject<number>();
    const spyA = vi.fn();
    const spyB = vi.fn();
    const unsubA = subject.subscribe(spyA);
    subject.subscribe(spyB);

    subject.notify(1);
    unsubA();
    unsubA();
    subject.notify(2);

    expect(spyA).toHaveBeenCalledTimes(1);
    expect(spyA).toHaveBeenCalledWith(1);
    expect(spyB).toHaveBeenCalledTimes(2);
    expect(subject.listenerCount).toBe(1);
  });

  it('emits consolidated change events only when ops actually win LWW', () => {
    const doc = new WhiteboardDoc('site-a');
    const events: DocChangeEvent[] = [];
    doc.subscribe((ev) => events.push(ev));

    const ops = doc.set('s1', { type: 'rect', x: 10, y: 20, w: 50, h: 50, color: '#8ab6f9', z: 'V' });
    expect(events).toHaveLength(1);
    expect(events[0]?.source).toBe('local');
    expect(events[0]?.changedIds.has('s1')).toBe(true);
    expect(events[0]?.appliedOps).toHaveLength(7);

    // Replaying identical ops must not emit spurious observer notifications.
    expect(doc.applyAll(ops, 'remote')).toBe(false);
    expect(events).toHaveLength(1);
  });
});

describe('LWW register semantics & tombstones', () => {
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

  it('handles partial field arrival until type is materialized and supports delete undo', () => {
    const doc = new WhiteboardDoc('t');
    doc.apply({ id: 's1', field: 'x', value: 120, ts: { c: 1, site: 'a' } });
    expect(doc.getShape('s1')).toBeUndefined();

    doc.apply({ id: 's1', field: 'type', value: 'rect', ts: { c: 2, site: 'a' } });
    doc.apply({ id: 's1', field: 'z', value: 'V', ts: { c: 3, site: 'a' } });
    expect(doc.getShape('s1')?.x).toBe(120);

    doc.set('s1', { deleted: true });
    expect(doc.getShape('s1')).toBeUndefined();
    expect(doc.totalEntries).toBe(1);
    expect(doc.liveShapeCount).toBe(0);

    // Undo sets deleted=false at a newer Lamport clock, reviving cleanly.
    doc.set('s1', { deleted: false });
    expect(doc.getShape('s1')?.x).toBe(120);
    expect(doc.liveShapeCount).toBe(1);
  });
});

describe('replica convergence', () => {
  it('replicas converge under arbitrary interleavings of the same op set', () => {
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
    const a = new WhiteboardDoc('site-a');
    const create = a.set('r1', { type: 'rect', x: 0, y: 0, w: 100, h: 80, color: 'red', z: 'V' });
    const b = new WhiteboardDoc('site-b');
    b.applyAll(create);

    const aOps = [
      ...a.set('r1', { x: 250, y: 300 }),
      ...a.set('n1', { type: 'note', x: 5, y: 5, w: 50, h: 50, color: 'yellow', text: 'hi', z: 'l' }),
    ];
    const bOps = b.set('r1', { color: 'green' });

    a.applyAll(bOps);
    b.applyAll(aOps);

    expect(canonical(a)).toBe(canonical(b));
    expect(a.getShape('r1')).toMatchObject({ x: 250, y: 300, color: 'green' });
    expect(a.getShape('n1')?.text).toBe('hi');
  });

  it('delete racing a concurrent edit resolves identically on every replica', () => {
    const a = new WhiteboardDoc('site-a');
    const create = a.set('r1', { type: 'rect', x: 0, y: 0, w: 10, h: 10, color: 'red', z: 'V' });
    const b = new WhiteboardDoc('site-b');
    b.applyAll(create);

    const move = b.set('r1', { x: 500 });
    const del = a.set('r1', { deleted: true });

    a.applyAll(move);
    b.applyAll(del);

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
    a.merge(snapB);
    b.merge(snapA);

    expect(canonical(a)).toBe(canonical(b));
    expect(a.merge(snapB)).toBe(false);
  });

  it('concurrent same-gap fractional index insertions still order identically across replicas', () => {
    const a = new WhiteboardDoc('site-a');
    const b = new WhiteboardDoc('site-b');
    const shared = a.set('base', { type: 'rect', x: 0, y: 0, w: 10, h: 10, color: '#fff', z: 'V' });
    b.applyAll(shared);

    // Both clients independently call keyBetween('V', null) -> identical key 'l'
    const zA = keyBetween(a.maxZ(), null);
    const zB = keyBetween(b.maxZ(), null);
    expect(zA).toBe(zB);

    const opsA = a.set('shape-z', { type: 'rect', x: 1, y: 1, w: 10, h: 10, color: '#f00', z: zA });
    const opsB = b.set('shape-a', { type: 'rect', x: 2, y: 2, w: 10, h: 10, color: '#0f0', z: zB });

    a.applyAll(opsB);
    b.applyAll(opsA);

    expect(a.getShapes().map((s) => s.id)).toEqual(['base', 'shape-a', 'shape-z']);
    expect(b.getShapes().map((s) => s.id)).toEqual(['base', 'shape-a', 'shape-z']);
  });
});

describe('fractional indexing & baseline scale diagnostics', () => {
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

  it('rejects inverted bounds and trailing zeros', () => {
    expect(() => keyBetween('b', 'a')).toThrow();
    expect(() => keyBetween('a', 'a')).toThrow();
    expect(() => keyBetween('10', null)).toThrow();
  });

  it('handles 100 left-edge prepends with bounded monotonic growth', () => {
    let head = keyBetween(null, null);
    for (let i = 0; i < 100; i++) {
      const prev = keyBetween(null, head);
      expect(prev < head).toBe(true);
      expect(prev.endsWith('0')).toBe(false);
      head = prev;
    }
    expect(head.length).toBeLessThanOrEqual(25);
  });

  it('records baseline tombstone retention and supports causal-watermark compaction', () => {
    const doc = new WhiteboardDoc('bench-site');
    for (let i = 0; i < 500; i++) {
      const id = `s-${i}`;
      doc.set(id, {
        type: 'rect',
        x: i,
        y: i,
        w: 40,
        h: 40,
        color: '#8ab6f9',
        z: keyBetween(doc.maxZ(), null),
      });
      if (i < 400) {
        doc.set(id, { deleted: true });
      }
    }
    expect(doc.liveShapeCount).toBe(100);
    expect(doc.totalEntries).toBe(500);
    const snapshotBefore = Buffer.byteLength(JSON.stringify(doc.serialize()), 'utf8');
    expect(snapshotBefore).toBeGreaterThan(50_000);

    // Compact tombstones older than current Lamport clock
    const purged = doc.compactTombstones(doc.clock.current);
    expect(purged).toBe(400);
    expect(doc.totalEntries).toBe(100);
    const snapshotAfter = Buffer.byteLength(JSON.stringify(doc.serialize()), 'utf8');
    expect(snapshotAfter).toBeLessThan(snapshotBefore * 0.3);
  });

  it('caches getShapes() projection across reads until a winning op mutates the doc', () => {
    const doc = new WhiteboardDoc('cache-site');
    const ops = doc.set('r1', {
      type: 'rect',
      x: 10,
      y: 20,
      w: 50,
      h: 50,
      color: '#8ab6f9',
      z: keyBetween(null, null),
    });

    const first = doc.getShapes();
    const second = doc.getShapes();
    expect(first).toBe(second);

    // Duplicate/stale op must not invalidate cache
    expect(doc.applyAll(ops, 'remote')).toBe(false);
    expect(doc.getShapes()).toBe(first);

    // Winning op invalidates cache cleanly
    doc.set('r1', { x: 99 });
    const third = doc.getShapes();
    expect(third).not.toBe(first);
    expect(third[0]?.x).toBe(99);
  });

  it('simplifies dense polylines via Ramer-Douglas-Peucker while preserving endpoints and features', () => {
    // Collinear horizontal stroke with 100 sample points reduces to just start & end
    const collinear: number[] = [];
    for (let i = 0; i < 100; i++) {
      collinear.push(i * 4, 50 + (i % 2) * 0.3);
    }
    const simplifiedCollinear = simplifyPolyline(collinear, 1.5);
    expect(simplifiedCollinear).toEqual([0, 50, 396, 50.3]);

    // Stroke with a sharp corner keeps the corner vertex
    const corner = [0, 0, 25, 0, 50, 0, 50, 50, 50, 100];
    const simplifiedCorner = simplifyPolyline(corner, 1.0);
    expect(simplifiedCorner).toEqual([0, 0, 50, 0, 50, 100]);
  });
});
