import type { Op, SerializedDoc } from "@repo/crdt";
import { Prisma, prismaClient, type PrismaClient } from "@repo/db/client";

export interface SequencedOp {
  seq: number;
  op: Op;
}

export interface LoadedRoomState {
  snapshot: SerializedDoc | null;
  snapshotSeq: number;
  tailOps: SequencedOp[];
  latestSeq: number;
}

export interface DeltaQueryResult {
  complete: boolean;
  ops: SequencedOp[];
}

export interface BoardStorage {
  loadRoomState(roomKey: string): Promise<LoadedRoomState>;
  appendOps(roomKey: string, entries: SequencedOp[]): Promise<void>;
  loadOpsSince(roomKey: string, sinceSeq: number): Promise<DeltaQueryResult>;
  saveCheckpoint(
    roomKey: string,
    versionSeq: number,
    doc: SerializedDoc,
    retentionWindow?: number
  ): Promise<void>;
}

const DEFAULT_WAL_RETENTION = 500;

function toJsonValue(value: unknown): Prisma.InputJsonValue {
  if (value === undefined || value === null) {
    return Prisma.JsonNull as unknown as Prisma.InputJsonValue;
  }
  return value as Prisma.InputJsonValue;
}

function fromJsonValue(value: unknown): unknown {
  return value === null ? null : value;
}

/**
 * PostgreSQL-backed append-only WAL (`BoardOp`) + compacted checkpoint
 * (`BoardSnapshot`) storage via Prisma ORM.
 */
export class PostgresBoardStorage implements BoardStorage {
  constructor(private readonly prisma: PrismaClient = prismaClient) {}

  async loadRoomState(roomKey: string): Promise<LoadedRoomState> {
    const snap = await this.prisma.boardSnapshot.findUnique({
      where: { roomKey },
    });
    const snapshotSeq = snap?.versionSeq ?? 0;
    const snapshot =
      snap && snap.data && typeof snap.data === "object"
        ? (snap.data as unknown as SerializedDoc)
        : null;

    const tailRows = await this.prisma.boardOp.findMany({
      where: { roomKey, seq: { gt: snapshotSeq } },
      orderBy: { seq: "asc" },
    });

    const tailOps: SequencedOp[] = tailRows.map((row) => ({
      seq: row.seq,
      op: {
        id: row.shapeId,
        field: row.field,
        value: fromJsonValue(row.value),
        ts: { c: row.lamportCounter, site: row.siteId },
      },
    }));

    const latestSeq =
      tailOps.length > 0 ? tailOps[tailOps.length - 1]!.seq : snapshotSeq;

    return { snapshot, snapshotSeq, tailOps, latestSeq };
  }

  async appendOps(roomKey: string, entries: SequencedOp[]): Promise<void> {
    if (entries.length === 0) return;
    await this.prisma.boardOp.createMany({
      data: entries.map(({ seq, op }) => ({
        roomKey,
        seq,
        shapeId: op.id,
        field: op.field,
        value: toJsonValue(op.value),
        lamportCounter: op.ts.c,
        siteId: op.ts.site,
      })),
      skipDuplicates: true,
    });
  }

  async loadOpsSince(
    roomKey: string,
    sinceSeq: number
  ): Promise<DeltaQueryResult> {
    const earliest = await this.prisma.boardOp.findFirst({
      where: { roomKey },
      orderBy: { seq: "asc" },
      select: { seq: true },
    });

    // History is complete if no uncompacted gap exists between sinceSeq and earliest WAL entry
    if (earliest && sinceSeq + 1 < earliest.seq) {
      return { complete: false, ops: [] };
    }
    if (!earliest && sinceSeq > 0) {
      const snap = await this.prisma.boardSnapshot.findUnique({
        where: { roomKey },
        select: { versionSeq: true },
      });
      if ((snap?.versionSeq ?? 0) > sinceSeq) {
        return { complete: false, ops: [] };
      }
    }

    const rows = await this.prisma.boardOp.findMany({
      where: { roomKey, seq: { gt: sinceSeq } },
      orderBy: { seq: "asc" },
    });

    return {
      complete: true,
      ops: rows.map((row) => ({
        seq: row.seq,
        op: {
          id: row.shapeId,
          field: row.field,
          value: fromJsonValue(row.value),
          ts: { c: row.lamportCounter, site: row.siteId },
        },
      })),
    };
  }

  async saveCheckpoint(
    roomKey: string,
    versionSeq: number,
    doc: SerializedDoc,
    retentionWindow = DEFAULT_WAL_RETENTION
  ): Promise<void> {
    const payload = doc as unknown as Prisma.InputJsonValue;
    const pruneBeforeSeq = versionSeq - retentionWindow;

    await this.prisma.$transaction([
      this.prisma.boardSnapshot.upsert({
        where: { roomKey },
        create: { roomKey, data: payload, versionSeq },
        update: { data: payload, versionSeq },
      }),
      ...(pruneBeforeSeq > 0
        ? [
            this.prisma.boardOp.deleteMany({
              where: { roomKey, seq: { lte: pruneBeforeSeq } },
            }),
          ]
        : []),
    ]);
  }
}

/**
 * In-memory WAL + checkpoint storage for isolated unit tests.
 */
export class InMemoryBoardStorage implements BoardStorage {
  private readonly snapshots = new Map<
    string,
    { doc: SerializedDoc; versionSeq: number }
  >();
  private readonly wal = new Map<string, SequencedOp[]>();

  async loadRoomState(roomKey: string): Promise<LoadedRoomState> {
    const snap = this.snapshots.get(roomKey);
    const snapshotSeq = snap?.versionSeq ?? 0;
    const allOps = this.wal.get(roomKey) ?? [];
    const tailOps = allOps
      .filter((e) => e.seq > snapshotSeq)
      .map((e) => ({ seq: e.seq, op: structuredClone(e.op) }));
    const latestSeq =
      tailOps.length > 0 ? tailOps[tailOps.length - 1]!.seq : snapshotSeq;

    return {
      snapshot: snap ? structuredClone(snap.doc) : null,
      snapshotSeq,
      tailOps,
      latestSeq,
    };
  }

  async appendOps(roomKey: string, entries: SequencedOp[]): Promise<void> {
    if (entries.length === 0) return;
    let list = this.wal.get(roomKey);
    if (!list) {
      list = [];
      this.wal.set(roomKey, list);
    }
    const existingSeqs = new Set(list.map((e) => e.seq));
    for (const entry of entries) {
      if (!existingSeqs.has(entry.seq)) {
        list.push({ seq: entry.seq, op: structuredClone(entry.op) });
      }
    }
  }

  async loadOpsSince(
    roomKey: string,
    sinceSeq: number
  ): Promise<DeltaQueryResult> {
    const list = this.wal.get(roomKey) ?? [];
    const earliestSeq = list.length > 0 ? list[0]!.seq : null;
    if (earliestSeq !== null && sinceSeq + 1 < earliestSeq) {
      return { complete: false, ops: [] };
    }
    if (earliestSeq === null && sinceSeq > 0) {
      const snap = this.snapshots.get(roomKey);
      if ((snap?.versionSeq ?? 0) > sinceSeq) {
        return { complete: false, ops: [] };
      }
    }
    return {
      complete: true,
      ops: list
        .filter((e) => e.seq > sinceSeq)
        .map((e) => ({ seq: e.seq, op: structuredClone(e.op) })),
    };
  }

  async saveCheckpoint(
    roomKey: string,
    versionSeq: number,
    doc: SerializedDoc,
    retentionWindow = DEFAULT_WAL_RETENTION
  ): Promise<void> {
    this.snapshots.set(roomKey, {
      doc: structuredClone(doc),
      versionSeq,
    });
    const pruneBeforeSeq = versionSeq - retentionWindow;
    if (pruneBeforeSeq > 0) {
      const list = this.wal.get(roomKey);
      if (list) {
        this.wal.set(
          roomKey,
          list.filter((e) => e.seq > pruneBeforeSeq)
        );
      }
    }
  }
}
