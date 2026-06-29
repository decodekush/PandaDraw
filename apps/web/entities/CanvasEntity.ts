import type { Shape, ShapeType } from "@repo/crdt";

export interface EntityBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface EntityDrawOptions {
  editingId: string | null;
}

export const RESIZE_HANDLE_RADIUS = 10;

/**
 * Abstract Object-Oriented canvas entity encapsulating polymorphic rendering,
 * geometric bounds, hit testing, and interaction transforms for a CRDT Shape.
 */
export abstract class CanvasEntity {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly color: string;
  readonly z: string;

  abstract readonly type: ShapeType;

  constructor(shape: Shape) {
    this.id = shape.id;
    this.x = shape.x;
    this.y = shape.y;
    this.w = shape.w;
    this.h = shape.h;
    this.color = shape.color;
    this.z = shape.z;
  }

  abstract draw(ctx: CanvasRenderingContext2D, opts: EntityDrawOptions): void;
  abstract hitTest(px: number, py: number, tolerance?: number): boolean;

  canResize(): boolean {
    return true;
  }

  getBounds(): EntityBounds {
    return { x: this.x, y: this.y, w: this.w, h: this.h };
  }

  getResizeHandle(): { x: number; y: number } | null {
    if (!this.canResize()) return null;
    return { x: this.x + this.w, y: this.y + this.h };
  }

  inResizeHandle(
    px: number,
    py: number,
    radius = RESIZE_HANDLE_RADIUS
  ): boolean {
    const handle = this.getResizeHandle();
    if (!handle) return false;
    return (
      Math.abs(px - handle.x) <= radius && Math.abs(py - handle.y) <= radius
    );
  }

  computeMove(
    grabX: number,
    grabY: number,
    pointerX: number,
    pointerY: number
  ): Partial<Shape> {
    return { x: pointerX - grabX, y: pointerY - grabY };
  }

  computeResize(pointerX: number, pointerY: number): Partial<Shape> {
    return {
      w: Math.max(16, pointerX - this.x),
      h: Math.max(16, pointerY - this.y),
    };
  }

  drawSelection(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    ctx.strokeStyle = "#60a5fa";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(this.x - 4, this.y - 4, this.w + 8, this.h + 8);
    ctx.setLineDash([]);
    const handle = this.getResizeHandle();
    if (handle) {
      ctx.fillStyle = "#60a5fa";
      ctx.fillRect(handle.x - 4, handle.y - 4, 8, 8);
    }
    ctx.restore();
  }
}

export function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rr = Math.min(r, Math.max(0, w / 2), Math.max(0, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
