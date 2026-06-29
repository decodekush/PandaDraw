import type { Shape, ShapeType } from "@repo/crdt";
import type { CanvasEntity } from "./CanvasEntity";
import { EllipseEntity } from "./EllipseEntity";
import { NoteEntity } from "./NoteEntity";
import { PenEntity } from "./PenEntity";
import { RectEntity } from "./RectEntity";

type EntityConstructor = new (shape: Shape) => CanvasEntity;

const ENTITY_REGISTRY: Record<ShapeType, EntityConstructor> = {
  rect: RectEntity,
  ellipse: EllipseEntity,
  pen: PenEntity,
  note: NoteEntity,
};

/**
 * Instantiate the polymorphic CanvasEntity subclass matching `shape.type`.
 */
export function createEntity(shape: Shape): CanvasEntity {
  const Ctor = ENTITY_REGISTRY[shape.type];
  if (!Ctor) {
    throw new Error(`Unsupported shape type: ${String(shape.type)}`);
  }
  return new Ctor(shape);
}

export function hitTestEntities(
  shapes: readonly Shape[],
  px: number,
  py: number
): CanvasEntity | null {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const entity = createEntity(shapes[i]!);
    if (entity.hitTest(px, py)) {
      return entity;
    }
  }
  return null;
}
