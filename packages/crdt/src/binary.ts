import type { ClientMsg, CursorPos, Op, SerializedDoc, ServerMsg, UserInfo } from './types';

/**
 * Compact binary wire codec ("PD\x01" protocol) for PandaDraw CRDT messages.
 *
 * Optimizations over JSON:
 * 1. Binary message type tags instead of ASCII envelope keys.
 * 2. Local string interning tables for `shapeId` and `siteId` within batches/snapshots.
 * 3. 1-byte field enum dictionary for known shape properties (`x, y, w, h, color, ...`).
 * 4. Unsigned varints (53-bit safe) for Lamport clocks/sequences & zigzag varints for ints.
 * 5. 3-byte RGB24 packing for hex colors and packed Float32 buffers for pen strokes.
 */
const MAGIC_BYTE = 0x50; // 'P'

const enum MsgTag {
  ClientHello = 0x01,
  ClientOps = 0x02,
  ClientPresence = 0x03,
  ClientLeaveRoom = 0x04,

  ServerSnapshot = 0x81,
  ServerDeltaSync = 0x82,
  ServerOps = 0x83,
  ServerAck = 0x84,
  ServerPresence = 0x85,
  ServerLeave = 0x86,
}

const KNOWN_FIELDS = [
  'type',
  'x',
  'y',
  'w',
  'h',
  'color',
  'z',
  'text',
  'points',
  'deleted',
] as const;

const FIELD_TO_CODE = new Map<string, number>(KNOWN_FIELDS.map((f, idx) => [f, idx]));

const SHAPE_TYPES = ['rect', 'ellipse', 'pen', 'note'] as const;
const SHAPE_TYPE_TO_CODE = new Map<string, number>(SHAPE_TYPES.map((s, idx) => [s, idx]));

const enum ValTag {
  Undefined = 0x00,
  Null = 0x01,
  False = 0x02,
  True = 0x03,
  ZigZagInt = 0x04,
  Float64 = 0x05,
  String = 0x06,
  ShapeType = 0x07,
  Rgb24 = 0x08,
  PointsF32 = 0x09,
  Json = 0x0a,
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const required = this.pos + extra;
    if (required <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < required) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  varuint(n: number): void {
    let val = Math.floor(n);
    if (val < 0 || !Number.isFinite(val)) val = 0;
    while (val >= 0x80) {
      this.u8((val % 128) | 0x80);
      val = Math.floor(val / 128);
    }
    this.u8(val);
  }

  zigzag32(n: number): void {
    const encoded = ((n << 1) ^ (n >> 31)) >>> 0;
    this.varuint(encoded);
  }

  f32(n: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, n, false);
    this.pos += 4;
  }

  f64(n: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, n, false);
    this.pos += 8;
  }

  bytes(data: Uint8Array): void {
    this.ensure(data.length);
    this.buf.set(data, this.pos);
    this.pos += data.length;
  }

  str(s: string): void {
    const encoded = textEncoder.encode(s);
    this.varuint(encoded.length);
    this.bytes(encoded);
  }

  optStr(s: string | undefined): void {
    if (s === undefined) {
      this.u8(0);
    } else {
      this.u8(1);
      this.str(s);
    }
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

class ByteReader {
  private readonly view: DataView;
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  u8(): number {
    if (this.pos >= this.buf.length) throw new Error('Binary frame truncated (u8)');
    return this.buf[this.pos++]!;
  }

  varuint(): number {
    let result = 0;
    let multiplier = 1;
    while (true) {
      const b = this.u8();
      result += (b & 0x7f) * multiplier;
      if ((b & 0x80) === 0) return result;
      multiplier *= 128;
    }
  }

  zigzag32(): number {
    const u = this.varuint();
    return (u >>> 1) ^ -(u & 1);
  }

  f32(): number {
    if (this.pos + 4 > this.buf.length) throw new Error('Binary frame truncated (f32)');
    const v = this.view.getFloat32(this.pos, false);
    this.pos += 4;
    return v;
  }

  f64(): number {
    if (this.pos + 8 > this.buf.length) throw new Error('Binary frame truncated (f64)');
    const v = this.view.getFloat64(this.pos, false);
    this.pos += 8;
    return v;
  }

  str(): string {
    const len = this.varuint();
    if (this.pos + len > this.buf.length) throw new Error('Binary frame truncated (str)');
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return textDecoder.decode(slice);
  }

  optStr(): string | undefined {
    return this.u8() === 1 ? this.str() : undefined;
  }
}

function writeField(w: ByteWriter, field: string): void {
  const code = FIELD_TO_CODE.get(field);
  if (code !== undefined) {
    w.u8(code);
  } else {
    w.u8(0xff);
    w.str(field);
  }
}

function readField(r: ByteReader): string {
  const code = r.u8();
  if (code === 0xff) return r.str();
  const known = KNOWN_FIELDS[code];
  if (!known) throw new Error(`Unknown binary field tag: ${code}`);
  return known;
}

function writeValue(w: ByteWriter, field: string, value: unknown): void {
  if (value === undefined) {
    w.u8(ValTag.Undefined);
    return;
  }
  if (value === null) {
    w.u8(ValTag.Null);
    return;
  }
  if (value === false) {
    w.u8(ValTag.False);
    return;
  }
  if (value === true) {
    w.u8(ValTag.True);
    return;
  }
  if (typeof value === 'number') {
    if (
      Number.isInteger(value) &&
      !Object.is(value, -0) &&
      value >= -2147483648 &&
      value <= 2147483647
    ) {
      w.u8(ValTag.ZigZagInt);
      w.zigzag32(value);
    } else {
      w.u8(ValTag.Float64);
      w.f64(value);
    }
    return;
  }
  if (typeof value === 'string') {
    if (field === 'type') {
      const code = SHAPE_TYPE_TO_CODE.get(value);
      if (code !== undefined) {
        w.u8(ValTag.ShapeType);
        w.u8(code);
        return;
      }
    }
    if (field === 'color' && /^#[0-9a-f]{6}$/.test(value)) {
      w.u8(ValTag.Rgb24);
      w.u8(parseInt(value.slice(1, 3), 16));
      w.u8(parseInt(value.slice(3, 5), 16));
      w.u8(parseInt(value.slice(5, 7), 16));
      return;
    }
    w.u8(ValTag.String);
    w.str(value);
    return;
  }
  if (
    field === 'points' &&
    Array.isArray(value) &&
    value.every((n) => typeof n === 'number')
  ) {
    w.u8(ValTag.PointsF32);
    w.varuint(value.length);
    for (const n of value) w.f32(n);
    return;
  }
  w.u8(ValTag.Json);
  w.str(JSON.stringify(value));
}

function readValue(r: ByteReader): unknown {
  const tag = r.u8();
  switch (tag) {
    case ValTag.Undefined:
      return undefined;
    case ValTag.Null:
      return null;
    case ValTag.False:
      return false;
    case ValTag.True:
      return true;
    case ValTag.ZigZagInt:
      return r.zigzag32();
    case ValTag.Float64:
      return r.f64();
    case ValTag.String:
      return r.str();
    case ValTag.ShapeType: {
      const code = r.u8();
      return SHAPE_TYPES[code] ?? 'rect';
    }
    case ValTag.Rgb24: {
      const rr = r.u8().toString(16).padStart(2, '0');
      const gg = r.u8().toString(16).padStart(2, '0');
      const bb = r.u8().toString(16).padStart(2, '0');
      return `#${rr}${gg}${bb}`;
    }
    case ValTag.PointsF32: {
      const len = r.varuint();
      const pts: number[] = new Array(len);
      for (let i = 0; i < len; i++) pts[i] = r.f32();
      return pts;
    }
    case ValTag.Json:
      return JSON.parse(r.str()) as unknown;
    default:
      throw new Error(`Unknown binary value tag: ${tag}`);
  }
}

function writeOps(w: ByteWriter, ops: readonly Op[]): void {
  const idIndex = new Map<string, number>();
  const ids: string[] = [];
  const siteIndex = new Map<string, number>();
  const sites: string[] = [];

  for (const op of ops) {
    if (!idIndex.has(op.id)) {
      idIndex.set(op.id, ids.length);
      ids.push(op.id);
    }
    if (!siteIndex.has(op.ts.site)) {
      siteIndex.set(op.ts.site, sites.length);
      sites.push(op.ts.site);
    }
  }

  w.varuint(ids.length);
  for (const id of ids) w.str(id);

  w.varuint(sites.length);
  for (const site of sites) w.str(site);

  w.varuint(ops.length);
  for (const op of ops) {
    w.varuint(idIndex.get(op.id)!);
    writeField(w, op.field);
    w.varuint(op.ts.c);
    w.varuint(siteIndex.get(op.ts.site)!);
    writeValue(w, op.field, op.value);
  }
}

function readOps(r: ByteReader): Op[] {
  const idCount = r.varuint();
  const ids: string[] = new Array(idCount);
  for (let i = 0; i < idCount; i++) ids[i] = r.str();

  const siteCount = r.varuint();
  const sites: string[] = new Array(siteCount);
  for (let i = 0; i < siteCount; i++) sites[i] = r.str();

  const opCount = r.varuint();
  const ops: Op[] = new Array(opCount);
  for (let i = 0; i < opCount; i++) {
    const id = ids[r.varuint()]!;
    const field = readField(r);
    const c = r.varuint();
    const site = sites[r.varuint()]!;
    const value = readValue(r);
    ops[i] = { id, field, value, ts: { c, site } };
  }
  return ops;
}

function writeUser(w: ByteWriter, u: UserInfo): void {
  w.str(u.id);
  w.str(u.name);
  w.str(u.color);
}

function readUser(r: ByteReader): UserInfo {
  return { id: r.str(), name: r.str(), color: r.str() };
}

function writeCursor(w: ByteWriter, c: CursorPos | null): void {
  if (!c) {
    w.u8(0);
  } else {
    w.u8(1);
    w.f32(c.x);
    w.f32(c.y);
  }
}

function readCursor(r: ByteReader): CursorPos | null {
  return r.u8() === 1 ? { x: r.f32(), y: r.f32() } : null;
}

function writeSerializedDoc(w: ByteWriter, doc: SerializedDoc): void {
  const siteIndex = new Map<string, number>();
  const sites: string[] = [];
  const entries = Object.entries(doc);

  for (const [, fields] of entries) {
    for (const [, [, , site]] of Object.entries(fields)) {
      if (!siteIndex.has(site)) {
        siteIndex.set(site, sites.length);
        sites.push(site);
      }
    }
  }

  w.varuint(sites.length);
  for (const s of sites) w.str(s);

  w.varuint(entries.length);
  for (const [shapeId, fields] of entries) {
    w.str(shapeId);
    const fieldEntries = Object.entries(fields);
    w.varuint(fieldEntries.length);
    for (const [field, [value, c, site]] of fieldEntries) {
      writeField(w, field);
      w.varuint(c);
      w.varuint(siteIndex.get(site)!);
      writeValue(w, field, value);
    }
  }
}

function readSerializedDoc(r: ByteReader): SerializedDoc {
  const siteCount = r.varuint();
  const sites: string[] = new Array(siteCount);
  for (let i = 0; i < siteCount; i++) sites[i] = r.str();

  const shapeCount = r.varuint();
  const doc: SerializedDoc = {};
  for (let i = 0; i < shapeCount; i++) {
    const id = r.str();
    const fieldCount = r.varuint();
    const fields: Record<string, [unknown, number, string]> = {};
    for (let j = 0; j < fieldCount; j++) {
      const field = readField(r);
      const c = r.varuint();
      const site = sites[r.varuint()]!;
      const value = readValue(r);
      fields[field] = [value, c, site];
    }
    doc[id] = fields;
  }
  return doc;
}

export function isBinaryFrame(data: Uint8Array): boolean {
  return data.length >= 2 && data[0] === MAGIC_BYTE;
}

export function encodeClientMsg(msg: ClientMsg): Uint8Array {
  const w = new ByteWriter();
  w.u8(MAGIC_BYTE);
  switch (msg.t) {
    case 'hello':
      w.u8(MsgTag.ClientHello);
      writeUser(w, msg.user);
      w.optStr(msg.roomId);
      w.varuint(msg.lastSeq ?? 0);
      w.u8(msg.binary ? 1 : 0);
      break;
    case 'ops':
      w.u8(MsgTag.ClientOps);
      w.optStr(msg.roomId);
      w.optStr(msg.batchId);
      writeOps(w, msg.ops);
      break;
    case 'presence':
      w.u8(MsgTag.ClientPresence);
      w.optStr(msg.roomId);
      writeCursor(w, msg.cursor);
      break;
    case 'leave_room':
      w.u8(MsgTag.ClientLeaveRoom);
      w.optStr(msg.roomId);
      break;
  }
  return w.finish();
}

export function decodeClientMsg(frame: Uint8Array): ClientMsg {
  const r = new ByteReader(frame);
  const magic = r.u8();
  if (magic !== MAGIC_BYTE) throw new Error('Invalid PandaDraw binary magic byte');
  const tag = r.u8();
  switch (tag) {
    case MsgTag.ClientHello: {
      const user = readUser(r);
      const roomId = r.optStr();
      const lastSeq = r.varuint();
      const binary = r.u8() === 1;
      return { t: 'hello', user, roomId, lastSeq, binary };
    }
    case MsgTag.ClientOps: {
      const roomId = r.optStr();
      const batchId = r.optStr();
      const ops = readOps(r);
      return { t: 'ops', ops, roomId, batchId };
    }
    case MsgTag.ClientPresence: {
      const roomId = r.optStr();
      const cursor = readCursor(r);
      return { t: 'presence', cursor, roomId };
    }
    case MsgTag.ClientLeaveRoom: {
      const roomId = r.optStr();
      return { t: 'leave_room', roomId };
    }
    default:
      throw new Error(`Unknown client message tag: ${tag}`);
  }
}

export function encodeServerMsg(msg: ServerMsg): Uint8Array {
  const w = new ByteWriter();
  w.u8(MAGIC_BYTE);
  switch (msg.t) {
    case 'snapshot':
      w.u8(MsgTag.ServerSnapshot);
      w.optStr(msg.roomId);
      w.varuint(msg.seq ?? 0);
      w.varuint(msg.users.length);
      for (const u of msg.users) writeUser(w, u);
      writeSerializedDoc(w, msg.doc);
      break;
    case 'delta_sync':
      w.u8(MsgTag.ServerDeltaSync);
      w.optStr(msg.roomId);
      w.varuint(msg.baseSeq);
      w.varuint(msg.seq);
      w.varuint(msg.users.length);
      for (const u of msg.users) writeUser(w, u);
      writeOps(w, msg.ops);
      break;
    case 'ops':
      w.u8(MsgTag.ServerOps);
      w.optStr(msg.roomId);
      w.varuint(msg.seq ?? 0);
      writeOps(w, msg.ops);
      break;
    case 'ack':
      w.u8(MsgTag.ServerAck);
      w.optStr(msg.roomId);
      w.str(msg.batchId);
      w.varuint(msg.seq);
      break;
    case 'presence':
      w.u8(MsgTag.ServerPresence);
      w.optStr(msg.roomId);
      writeUser(w, msg.user);
      writeCursor(w, msg.cursor);
      break;
    case 'leave':
      w.u8(MsgTag.ServerLeave);
      w.optStr(msg.roomId);
      w.str(msg.userId);
      break;
  }
  return w.finish();
}

export function decodeServerMsg(frame: Uint8Array): ServerMsg {
  const r = new ByteReader(frame);
  const magic = r.u8();
  if (magic !== MAGIC_BYTE) throw new Error('Invalid PandaDraw binary magic byte');
  const tag = r.u8();
  switch (tag) {
    case MsgTag.ServerSnapshot: {
      const roomId = r.optStr();
      const seq = r.varuint();
      const userCount = r.varuint();
      const users: UserInfo[] = new Array(userCount);
      for (let i = 0; i < userCount; i++) users[i] = readUser(r);
      const doc = readSerializedDoc(r);
      return { t: 'snapshot', doc, users, roomId, seq };
    }
    case MsgTag.ServerDeltaSync: {
      const roomId = r.optStr();
      const baseSeq = r.varuint();
      const seq = r.varuint();
      const userCount = r.varuint();
      const users: UserInfo[] = new Array(userCount);
      for (let i = 0; i < userCount; i++) users[i] = readUser(r);
      const ops = readOps(r);
      return { t: 'delta_sync', baseSeq, seq, ops, users, roomId };
    }
    case MsgTag.ServerOps: {
      const roomId = r.optStr();
      const seq = r.varuint();
      const ops = readOps(r);
      return { t: 'ops', ops, roomId, seq };
    }
    case MsgTag.ServerAck: {
      const roomId = r.optStr();
      const batchId = r.str();
      const seq = r.varuint();
      return { t: 'ack', batchId, seq, roomId };
    }
    case MsgTag.ServerPresence: {
      const roomId = r.optStr();
      const user = readUser(r);
      const cursor = readCursor(r);
      return { t: 'presence', user, cursor, roomId };
    }
    case MsgTag.ServerLeave: {
      const roomId = r.optStr();
      const userId = r.str();
      return { t: 'leave', userId, roomId };
    }
    default:
      throw new Error(`Unknown server message tag: ${tag}`);
  }
}
