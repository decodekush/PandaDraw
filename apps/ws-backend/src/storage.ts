import type { SerializedDoc } from "@repo/crdt";
import { Prisma, prismaClient, type PrismaClient } from "@repo/db/client";

export interface BoardStorage {
  loadSnapshot(roomKey: string): Promise<SerializedDoc | null>;
  saveSnapshot(roomKey: string, doc: SerializedDoc): Promise<void>;
}

/**
 * PostgreSQL-backed room snapshot repository via Prisma ORM.
 */
export class PostgresBoardStorage implements BoardStorage {
  constructor(private readonly prisma: PrismaClient = prismaClient) {}

  async loadSnapshot(roomKey: string): Promise<SerializedDoc | null> {
    const row = await this.prisma.boardSnapshot.findUnique({
      where: { roomKey },
    });
    if (!row || !row.data || typeof row.data !== "object") {
      return null;
    }
    return row.data as unknown as SerializedDoc;
  }

  async saveSnapshot(roomKey: string, doc: SerializedDoc): Promise<void> {
    const payload = doc as unknown as Prisma.InputJsonValue;
    await this.prisma.boardSnapshot.upsert({
      where: { roomKey },
      create: { roomKey, data: payload },
      update: { data: payload },
    });
  }
}

/**
 * In-memory snapshot repository for isolated unit tests without a DB server.
 */
export class InMemoryBoardStorage implements BoardStorage {
  private readonly store = new Map<string, SerializedDoc>();

  async loadSnapshot(roomKey: string): Promise<SerializedDoc | null> {
    const found = this.store.get(roomKey);
    return found ? (JSON.parse(JSON.stringify(found)) as SerializedDoc) : null;
  }

  async saveSnapshot(roomKey: string, doc: SerializedDoc): Promise<void> {
    this.store.set(roomKey, JSON.parse(JSON.stringify(doc)) as SerializedDoc);
  }
}
