import type { Shape, ShapeType } from "@repo/crdt";
import {
  CanvasEntity,
  roundedRectPath,
  type EntityDrawOptions,
} from "./CanvasEntity";

export class NoteEntity extends CanvasEntity {
  readonly type: ShapeType = "note";
  readonly text: string;

  constructor(shape: Shape) {
    super(shape);
    this.text = shape.text ?? "";
  }

  draw(ctx: CanvasRenderingContext2D, opts: EntityDrawOptions): void {
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.4)";
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 4;
    roundedRectPath(ctx, this.x, this.y, this.w, this.h, 10);
    ctx.fillStyle = this.color;
    ctx.fill();
    ctx.shadowColor = "transparent";

    if (this.id !== opts.editingId && this.text) {
      ctx.fillStyle = "#1b1e27";
      ctx.font = "500 14px system-ui, sans-serif";
      ctx.textBaseline = "top";
      wrapText(
        ctx,
        this.text,
        this.x + 10,
        this.y + 10,
        this.w - 20,
        19,
        this.y + this.h - 12
      );
    }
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

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number,
  maxY: number
): void {
  let cursorY = y;
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(candidate).width > maxWidth) {
        ctx.fillText(line, x, cursorY);
        cursorY += lineHeight;
        if (cursorY > maxY) return;
        line = word;
      } else {
        line = candidate;
      }
    }
    ctx.fillText(line, x, cursorY);
    cursorY += lineHeight;
    if (cursorY > maxY) return;
  }
}
