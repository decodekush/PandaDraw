import type { Shape, ShapeType } from "@repo/crdt";
import { CanvasEntity, roundedRectPath } from "./CanvasEntity";

export class RectEntity extends CanvasEntity {
  readonly type: ShapeType = "rect";

  constructor(shape: Shape) {
    super(shape);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    roundedRectPath(ctx, this.x, this.y, this.w, this.h, 8);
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
    return (
      px >= this.x - tolerance &&
      py >= this.y - tolerance &&
      px <= this.x + this.w + tolerance &&
      py <= this.y + this.h + tolerance
    );
  }
}
