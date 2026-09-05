import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "../src/index";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://kushagraagarwal@localhost:5432/pandadraw_test";

const prisma = new PrismaClient({
  datasources: { db: { url: TEST_DB_URL } },
});

describe("@repo/db PostgreSQL schema integration", () => {
  const roomKey = `db-test-room-${Date.now()}`;

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.boardOp.deleteMany({ where: { roomKey } });
    await prisma.boardSnapshot.deleteMany({ where: { roomKey } });
    await prisma.$disconnect();
  });

  it("upserts BoardSnapshot with versionSeq and appends ordered BoardOp WAL rows", async () => {
    await prisma.boardSnapshot.upsert({
      where: { roomKey },
      create: {
        roomKey,
        versionSeq: 1,
        data: { s1: { type: ["rect", 1, "site-a"] } },
      },
      update: {
        versionSeq: 1,
        data: { s1: { type: ["rect", 1, "site-a"] } },
      },
    });

    await prisma.boardOp.createMany({
      data: [
        {
          roomKey,
          seq: 2,
          shapeId: "s1",
          field: "x",
          value: 150,
          lamportCounter: 2,
          siteId: "site-a",
        },
        {
          roomKey,
          seq: 3,
          shapeId: "s1",
          field: "y",
          value: 250,
          lamportCounter: 3,
          siteId: "site-a",
        },
      ],
    });

    const loadedSnap = await prisma.boardSnapshot.findUnique({
      where: { roomKey },
    });
    const tailOps = await prisma.boardOp.findMany({
      where: { roomKey, seq: { gt: loadedSnap?.versionSeq ?? 0 } },
      orderBy: { seq: "asc" },
    });

    expect(loadedSnap?.versionSeq).toBe(1);
    expect(tailOps).toHaveLength(2);
    expect(tailOps.map((o) => o.seq)).toEqual([2, 3]);
  });
});
