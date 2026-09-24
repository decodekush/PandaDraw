import { describe, expect, it, vi } from "vitest";
import type { Shape } from "@repo/crdt";
import {
  CanvasEntity,
  EllipseEntity,
  NoteEntity,
  PenEntity,
  RectEntity,
  SpatialIndex,
  createEntity,
  hitTestEntities,
} from "../entities";

function makeMockCtx() {
  return {
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arcTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    setLineDash: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
    globalAlpha: 1,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    shadowColor: "",
    shadowBlur: 0,
    shadowOffsetY: 0,
    font: "",
    textBaseline: "alphabetic",
  } as unknown as CanvasRenderingContext2D;
}

describe("polymorphic OOP CanvasEntity hierarchy", () => {
  const rect: Shape = {
    id: "r1",
    type: "rect",
    x: 100,
    y: 100,
    w: 120,
    h: 80,
    color: "#8ab6f9",
    z: "V",
  };

  const ellipse: Shape = {
    id: "e1",
    type: "ellipse",
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    color: "#34d399",
    z: "l",
  };

  const pen: Shape = {
    id: "p1",
    type: "pen",
    x: 10,
    y: 10,
    w: 100,
    h: 100,
    color: "#f4a261",
    z: "w",
    points: [0, 0, 100, 100],
  };

  const note: Shape = {
    id: "n1",
    type: "note",
    x: 300,
    y: 200,
    w: 180,
    h: 120,
    color: "#facc15",
    z: "z",
    text: "Distributed CRDT design review",
  };

  it("instantiates distinct subclasses via EntityFactory", () => {
    expect(createEntity(rect)).toBeInstanceOf(RectEntity);
    expect(createEntity(ellipse)).toBeInstanceOf(EllipseEntity);
    expect(createEntity(pen)).toBeInstanceOf(PenEntity);
    expect(createEntity(note)).toBeInstanceOf(NoteEntity);
    expect(createEntity(rect)).toBeInstanceOf(CanvasEntity);
  });

  it("performs accurate shape-specific hit testing", () => {
    const r = createEntity(rect);
    expect(r.hitTest(150, 140)).toBe(true);
    expect(r.hitTest(50, 50)).toBe(false);

    // Ellipse center hits, outer bounding-box corner misses
    const e = createEntity(ellipse);
    expect(e.hitTest(50, 50)).toBe(true);
    expect(e.hitTest(2, 2)).toBe(false);

    // Pen diagonal stroke hits along diagonal (60, 60) and misses off-diagonal corner (15, 100)
    const p = createEntity(pen);
    expect(p.hitTest(60, 60)).toBe(true);
    expect(p.hitTest(15, 100)).toBe(false);

    // Z-order hit test returns topmost overlapping entity
    const topRect: Shape = { ...rect, id: "top", x: 20, y: 20, z: "zz" };
    const hit = hitTestEntities([ellipse, topRect], 50, 50);
    expect(hit?.id).toBe("top");
  });

  it("enforces polymorphic resize constraints and minimum dimensions", () => {
    const p = createEntity(pen);
    expect(p.canResize()).toBe(false);
    expect(p.getResizeHandle()).toBeNull();
    expect(p.inResizeHandle(110, 110)).toBe(false);

    const r = createEntity(rect);
    expect(r.canResize()).toBe(true);
    expect(r.getResizeHandle()).toEqual({ x: 220, y: 180 });
    expect(r.inResizeHandle(218, 182)).toBe(true);
    expect(r.computeResize(105, 105)).toEqual({ w: 16, h: 16 });
    expect(r.computeResize(300, 260)).toEqual({ w: 200, h: 160 });
  });

  it("polymorphically dispatches draw() across entity subclasses and skips note text while editing", () => {
    const ctx = makeMockCtx();
    createEntity(rect).draw(ctx, { editingId: null });
    expect(ctx.arcTo).toHaveBeenCalled();

    createEntity(ellipse).draw(ctx, { editingId: null });
    expect(ctx.ellipse).toHaveBeenCalled();

    createEntity(pen).draw(ctx, { editingId: null });
    expect(ctx.lineTo).toHaveBeenCalled();

    const noteCtx = makeMockCtx();
    createEntity(note).draw(noteCtx, { editingId: null });
    expect(noteCtx.fillText).toHaveBeenCalled();

    const editingCtx = makeMockCtx();
    createEntity(note).draw(editingCtx, { editingId: note.id });
    expect(editingCtx.fillText).not.toHaveBeenCalled();
  });

  it("culls off-screen shapes and accelerates hit testing with SpatialIndex", () => {
    const shapes: Shape[] = [];
    for (let i = 0; i < 1000; i++) {
      shapes.push({
        id: `s-${i}`,
        type: "rect",
        x: (i % 50) * 300,
        y: Math.floor(i / 50) * 300,
        w: 100,
        h: 80,
        color: "#8ab6f9",
        z: String(i).padStart(4, "1"),
      });
    }

    const index = new SpatialIndex(256);
    index.rebuild(shapes);
    expect(index.indexedCount).toBe(1000);

    // Query only the top-left 650x650 viewport -> should return at most 9 shapes, not 1000
    const visible = index.queryViewport({ x: 0, y: 0, w: 650, h: 650 });
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThan(15);

    // Exact hit test matches overlapping topmost entity
    const topHit = index.hitTest(320, 320);
    expect(topHit?.id).toBe("s-51");
    expect(index.hitTest(-999, -999)).toBeNull();
  });
});
