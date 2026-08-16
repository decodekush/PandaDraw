/** Lamport timestamp: totally ordered by (counter, siteId). */
export interface Timestamp {
  c: number;
  site: string;
}

/** A single CRDT operation: set one field of one shape to a value at a timestamp. */
export interface Op {
  id: string;
  field: string;
  value: unknown;
  ts: Timestamp;
}

export type ShapeType = 'rect' | 'ellipse' | 'pen' | 'note';

/** Materialized view of a shape (the winning value of every field). */
export interface Shape {
  id: string;
  type: ShapeType;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  /** Fractional index — z-order without renumbering other shapes. */
  z: string;
  text?: string;
  /** Pen only: flat [x0, y0, x1, y1, ...] relative to (x, y). */
  points?: number[];
  deleted?: boolean;
}

export interface UserInfo {
  id: string;
  name: string;
  color: string;
}

export interface CursorPos {
  x: number;
  y: number;
}

/** Wire format of a document: shapeId -> field -> [value, counter, siteId]. */
export type SerializedDoc = Record<string, Record<string, [unknown, number, string]>>;

export type ClientMsg =
  | { t: 'hello'; user: UserInfo; roomId?: string; lastSeq?: number; binary?: boolean }
  | { t: 'ops'; ops: Op[]; roomId?: string; batchId?: string }
  | { t: 'presence'; cursor: CursorPos | null; roomId?: string }
  | { t: 'leave_room'; roomId?: string };

export type ServerMsg =
  | { t: 'snapshot'; doc: SerializedDoc; users: UserInfo[]; roomId?: string; seq?: number }
  | { t: 'delta_sync'; baseSeq: number; seq: number; ops: Op[]; users: UserInfo[]; roomId?: string }
  | { t: 'ops'; ops: Op[]; roomId?: string; seq?: number }
  | { t: 'ack'; batchId: string; seq: number; roomId?: string }
  | { t: 'presence'; user: UserInfo; cursor: CursorPos | null; roomId?: string }
  | { t: 'leave'; userId: string; roomId?: string };
