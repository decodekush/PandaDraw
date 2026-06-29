import type { Shape, ShapeType } from "@repo/crdt";
import { CanvasEntity } from "./CanvasEntity";

export class PenEntity extends CanvasEntity {
  readonly type: ShapeType = "pen";
  readonly points: readonly number[];

  constructor(shape: Shape) {
    super(shape);
    this.points = shape.points ?? [];
  }

  override canResize(): boolean {
    return false;
  }

  draw(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    ctx.strokeStyle = this.color;
    ctx.fillStyle = this.color;
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (this.points.length >= 4) {
      ctx.beginPath();
      ctx.moveTo(this.x + this.points[0]!, this.y + this.points[1]!);
      for (let i = 2; i < this.points.length; i += 2) {
        ctx.lineTo(this.x + this.points[i]!, this.y + this.points[i + 1]!);
      }
      ctx.stroke();
    } else if (this.points.length === 2) {
      ctx.beginPath();
      ctx.arc(
        this.x + this.points[0]!,
        this.y + this.points[1]!,
        1.5,
        0,
        Math.PI * 2
      );
      ctx.fill();
    }
    ctx.restore();
  }

  hitTest(px: number, py: number, tolerance = 7): boolean {
    if (
      px < this.x - tolerance ||
      py < this.y - tolerance ||
      px > this.x + this.w + tolerance ||
      py > this.y + this.h + tolerance
    ) {
      return false;
    }

    if (this.points.length < 2) return false;
    const maxDistSq = tolerance * tolerance;

    if (this.points.length === 2) {
      const dx = px - (this.x + this.points[0]!);
      const dy = py - (this.y + this.points[1]!);
      return dx * dx + dy * dy <= maxDistSq;
    }

    for (let i = 0; i < this.points.length - 2; i += 2) {
      const ax = this.x + this.points[i]!;
      const ay = this.y + this.points[i + 1]!;
      const bx = this.x + this.points[i + 2]!;
      const by = this.y + this.points[i + 3]!;
      if (distToSegmentSq(px, py, ax, ay, bx, by) <= maxDistSq) {
        return true;
      }
    }
    return false;
  }
}

function distToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq === 0) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  const projX = ax + t * vx;
  const projY = ay + t * vy;
  const dx = px - projX;
  const dy = py - projY;
  return dx * dx + dy * dy;
}
