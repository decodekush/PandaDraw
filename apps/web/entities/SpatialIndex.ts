import type { Shape } from "@repo/crdt";
import type { CanvasEntity, EntityBounds } from "./CanvasEntity";
import { createEntity } from "./EntityFactory";

interface IndexedEntry {
  entity: CanvasEntity;
  bounds: EntityBounds;
  order: number;
}

/**
 * Uniform 2D spatial hash grid indexing polymorphic CanvasEntity instances.
 * Accelerates both viewport frustum culling (O(visible) rendering) and pointer
 * hit testing (O(cell) lookup) on large boards without scanning every shape.
 */
export class SpatialIndex {
  private readonly cells = new Map<string, IndexedEntry[]>();
  private entries: IndexedEntry[] = [];
  private version = 0;

  constructor(private readonly cellSize = 256) {}

  rebuild(shapes: readonly Shape[]): void {
    this.cells.clear();
    this.entries = new Array(shapes.length);
    this.version++;

    for (let i = 0; i < shapes.length; i++) {
      const entity = createEntity(shapes[i]!);
      const bounds = entity.getBounds();
      const entry: IndexedEntry = { entity, bounds, order: i };
      this.entries[i] = entry;

      const pad = entity.type === "pen" ? 8 : 2;
      const minCx = Math.floor((bounds.x - pad) / this.cellSize);
      const maxCx = Math.floor((bounds.x + bounds.w + pad) / this.cellSize);
      const minCy = Math.floor((bounds.y - pad) / this.cellSize);
      const maxCy = Math.floor((bounds.y + bounds.h + pad) / this.cellSize);

      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cy = minCy; cy <= maxCy; cy++) {
          const key = `${cx}:${cy}`;
          let bucket = this.cells.get(key);
          if (!bucket) {
            bucket = [];
            this.cells.set(key, bucket);
          }
          bucket.push(entry);
        }
      }
    }
  }

  get indexedCount(): number {
    return this.entries.length;
  }

  get cellCount(): number {
    return this.cells.size;
  }

  /** Return all entities intersecting `viewport`, sorted in exact z-order. */
  queryViewport(viewport: EntityBounds): CanvasEntity[] {
    if (this.entries.length === 0) return [];

    const minCx = Math.floor(viewport.x / this.cellSize);
    const maxCx = Math.floor((viewport.x + viewport.w) / this.cellSize);
    const minCy = Math.floor(viewport.y / this.cellSize);
    const maxCy = Math.floor((viewport.y + viewport.h) / this.cellSize);

    const seen = new Set<number>();
    const hits: IndexedEntry[] = [];

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.cells.get(`${cx}:${cy}`);
        if (!bucket) continue;
        for (const entry of bucket) {
          if (seen.has(entry.order)) continue;
          seen.add(entry.order);
          if (intersects(entry.bounds, viewport)) {
            hits.push(entry);
          }
        }
      }
    }

    hits.sort((a, b) => a.order - b.order);
    return hits.map((h) => h.entity);
  }

  /** Topmost entity hit at world coordinates `(px, py)`. */
  hitTest(px: number, py: number, tolerance = 8): CanvasEntity | null {
    const minCx = Math.floor((px - tolerance) / this.cellSize);
    const maxCx = Math.floor((px + tolerance) / this.cellSize);
    const minCy = Math.floor((py - tolerance) / this.cellSize);
    const maxCy = Math.floor((py + tolerance) / this.cellSize);

    const seen = new Set<number>();
    const candidates: IndexedEntry[] = [];

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.cells.get(`${cx}:${cy}`);
        if (!bucket) continue;
        for (const entry of bucket) {
          if (seen.has(entry.order)) continue;
          seen.add(entry.order);
          candidates.push(entry);
        }
      }
    }

    candidates.sort((a, b) => b.order - a.order);
    for (const c of candidates) {
      if (c.entity.hitTest(px, py)) {
        return c.entity;
      }
    }
    return null;
  }
}

function intersects(a: EntityBounds, b: EntityBounds): boolean {
  return !(
    a.x + a.w < b.x ||
    a.x > b.x + b.w ||
    a.y + a.h < b.y ||
    a.y > b.y + b.h
  );
}
