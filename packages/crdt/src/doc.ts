import { LamportClock, compareTs } from './clock';
import { Subject, type Observer } from './observer';
import type { Op, SerializedDoc, Shape, Timestamp } from './types';

interface Cell {
  value: unknown;
  ts: Timestamp;
}

export type DocMutationSource = 'local' | 'remote' | 'merge';

export interface DocChangeEvent {
  source: DocMutationSource;
  changedIds: ReadonlySet<string>;
  appliedOps: readonly Op[];
}

/**
 * The whiteboard document: a map CRDT of shapes, where every shape is an
 * LWW-map (one last-writer-wins register per field).
 *
 * Convergence argument: state is a function of the maximum-timestamp write
 * per (shape, field). Taking a max is commutative, associative, and
 * idempotent, so any two replicas that have seen the same set of ops — in any
 * order, with any duplication — materialize the same document. Deletes are
 * tombstones (an LWW `deleted` flag), so delete/edit races resolve by
 * timestamp like any other write.
 */
export class WhiteboardDoc {
  readonly clock: LamportClock;
  private shapes = new Map<string, Map<string, Cell>>();
  private readonly changes = new Subject<DocChangeEvent>();
  private cachedShapes: Shape[] | null = null;
  private cachedMaxZ: string | null | undefined = undefined;

  constructor(site: string) {
    this.clock = new LamportClock(site);
  }

  /** Observe document mutations (local edits, remote ops, or snapshot merges). */
  subscribe(observer: Observer<DocChangeEvent>): () => void {
    return this.changes.subscribe(observer);
  }

  /** Apply one op (local or remote). Returns true iff it won LWW. */
  apply(op: Op, notify = true): boolean {
    this.clock.observe(op.ts);
    let fields = this.shapes.get(op.id);
    if (!fields) {
      fields = new Map();
      this.shapes.set(op.id, fields);
    }
    const cur = fields.get(op.field);
    if (cur && compareTs(op.ts, cur.ts) <= 0) return false;
    fields.set(op.field, { value: op.value, ts: op.ts });
    this.cachedShapes = null;
    if (op.field === 'z') {
      this.cachedMaxZ = undefined;
    }
    if (notify) {
      this.changes.notify({
        source: 'remote',
        changedIds: new Set([op.id]),
        appliedOps: [op],
      });
    }
    return true;
  }

  /** Apply a batch of ops, emit one notification, and return ops that won LWW. */
  applyAllResult(ops: Op[], source: DocMutationSource = 'remote'): Op[] {
    const changedIds = new Set<string>();
    const appliedOps: Op[] = [];
    for (const op of ops) {
      if (this.apply(op, false)) {
        changedIds.add(op.id);
        appliedOps.push(op);
      }
    }
    if (appliedOps.length > 0) {
      this.changes.notify({ source, changedIds, appliedOps });
    }
    return appliedOps;
  }

  /** Apply a batch of ops and emit a single consolidated observer notification. */
  applyAll(ops: Op[], source: DocMutationSource = 'remote'): boolean {
    return this.applyAllResult(ops, source).length > 0;
  }

  /** Stamp and apply local field writes; returns the ops to broadcast. */
  set(id: string, fields: Record<string, unknown>): Op[] {
    const ops: Op[] = [];
    for (const [field, value] of Object.entries(fields)) {
      const op: Op = { id, field, value, ts: this.clock.tick() };
      this.apply(op, false);
      ops.push(op);
    }
    if (ops.length > 0) {
      this.changes.notify({
        source: 'local',
        changedIds: new Set([id]),
        appliedOps: ops,
      });
    }
    return ops;
  }

  getField(id: string, field: string): unknown {
    return this.shapes.get(id)?.get(field)?.value;
  }

  /** Materialize one shape; undefined if unknown or tombstoned. */
  getShape(id: string): Shape | undefined {
    const fields = this.shapes.get(id);
    if (!fields || !fields.has('type')) return undefined;
    if (fields.get('deleted')?.value === true) return undefined;
    const shape: Record<string, unknown> = { id };
    for (const [k, cell] of fields) shape[k] = cell.value;
    return shape as unknown as Shape;
  }

  /**
   * Live shapes sorted by fractional z-index, ties broken by id.
   * Cached across reads until a mutation invalidates the projection.
   */
  getShapes(): Shape[] {
    if (this.cachedShapes) return this.cachedShapes;
    const out: Shape[] = [];
    for (const id of this.shapes.keys()) {
      const s = this.getShape(id);
      if (s) out.push(s);
    }
    out.sort((a, b) => {
      const za = a.z ?? '';
      const zb = b.z ?? '';
      if (za === zb) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      return za < zb ? -1 : 1;
    });
    this.cachedShapes = out;
    return out;
  }

  /** Highest z key in the doc (including tombstoned shapes), or null. */
  maxZ(): string | null {
    if (this.cachedMaxZ !== undefined) return this.cachedMaxZ;
    let max: string | null = null;
    for (const fields of this.shapes.values()) {
      const z = fields.get('z')?.value;
      if (typeof z === 'string' && (max === null || z > max)) max = z;
    }
    this.cachedMaxZ = max;
    return max;
  }

  /**
   * Purge tombstoned shapes whose maximum Lamport counter across all fields
   * is `<= causalWatermark`. Only invoke once no concurrent offline replicas can
   * emit edits older than `causalWatermark`.
   */
  compactTombstones(causalWatermark: number): number {
    let removed = 0;
    for (const [id, fields] of this.shapes) {
      if (fields.get('deleted')?.value !== true) continue;
      let maxC = 0;
      for (const cell of fields.values()) {
        if (cell.ts.c > maxC) maxC = cell.ts.c;
      }
      if (maxC <= causalWatermark) {
        this.shapes.delete(id);
        removed++;
      }
    }
    if (removed > 0) {
      this.cachedShapes = null;
      this.cachedMaxZ = undefined;
    }
    return removed;
  }

  /** Total tracked shape entries including tombstones. */
  get totalEntries(): number {
    return this.shapes.size;
  }

  /** Count of live (non-tombstoned) shapes. */
  get liveShapeCount(): number {
    let count = 0;
    for (const id of this.shapes.keys()) {
      if (this.getShape(id)) count++;
    }
    return count;
  }

  serialize(): SerializedDoc {
    const out: SerializedDoc = {};
    for (const [id, fields] of this.shapes) {
      const f: Record<string, [unknown, number, string]> = {};
      for (const [k, cell] of fields) f[k] = [cell.value, cell.ts.c, cell.ts.site];
      out[id] = f;
    }
    return out;
  }

  /** Merge a serialized replica. Idempotent and commutative by construction. */
  merge(snapshot: SerializedDoc): boolean {
    const ops: Op[] = [];
    for (const [id, fields] of Object.entries(snapshot)) {
      for (const [field, [value, c, site]] of Object.entries(fields)) {
        ops.push({ id, field, value, ts: { c, site } });
      }
    }
    return this.applyAll(ops, 'merge');
  }
}
