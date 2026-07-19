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
    await prisma.boardSnapshot.deleteMany({ where: { roomKey } });
    await prisma.$disconnect();
  });

  it("upserts and reads BoardSnapshot rows in PostgreSQL", async () => {
    await prisma.boardSnapshot.upsert({
      where: { roomKey },
      create: { roomKey, data: { s1: { type: ["rect", 1, "site-a"] } } },
      update: { data: { s1: { type: ["rect", 1, "site-a"] } } },
    });

    const loaded = await prisma.boardSnapshot.findUnique({ where: { roomKey } });
    expect(loaded).not.toBeNull();
    expect(loaded?.data).toEqual({ s1: { type: ["rect", 1, "site-a"] } });
  });
});
