import type { Shape, ShapeType } from "@repo/crdt";
import { CanvasEntity } from "./CanvasEntity";

export class EllipseEntity extends CanvasEntity {
  readonly type: ShapeType = "ellipse";

  constructor(shape: Shape) {
    super(shape);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(
      this.x + this.w / 2,
      this.y + this.h / 2,
      Math.max(1, this.w / 2),
      Math.max(1, this.h / 2),
      0,
      0,
      Math.PI * 2
    );
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = this.color;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = this.color;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  hitTest(px: number, py: number, tolerance = 0): boolean {
    const rx = this.w / 2 + tolerance;
    const ry = this.h / 2 + tolerance;
    if (rx <= 0 || ry <= 0) return false;
    const cx = this.x + this.w / 2;
    const cy = this.y + this.h / 2;
    const nx = (px - cx) / rx;
    const ny = (py - cy) / ry;
    return nx * nx + ny * ny <= 1.15;
  }
}
