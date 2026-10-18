import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@repo/db/client";
import { createHttpApp } from "../src/app";
import { hashPassword, verifyPassword } from "../src/password";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://kushagraagarwal@localhost:5432/pandadraw_test";

const testPrisma = new PrismaClient({
  datasources: { db: { url: TEST_DB_URL } },
});

describe("password hashing", () => {
  it("generates unique salted scrypt hashes and verifies accurately", async () => {
    const h1 = await hashPassword("super-secret");
    const h2 = await hashPassword("super-secret");
    expect(h1).not.toBe(h2);
    expect(h1.includes("super-secret")).toBe(false);
    expect(await verifyPassword("super-secret", h1)).toBe(true);
    expect(await verifyPassword("wrong-pass", h1)).toBe(false);
    expect(await verifyPassword("super-secret", "malformed")).toBe(false);
  });
});

describe("http-backend REST API integration (PostgreSQL)", () => {
  let server: Server;
  let baseUrl = "";
  const runId = Date.now();
  const email = `user-${runId}@pandadraw.test`;
  const roomSlug = `room-${runId}`;
  let authToken = "";

  beforeAll(async () => {
    await testPrisma.$connect();
    const app = createHttpApp({
      prisma: testPrisma,
      jwtSecret: "test-jwt-secret",
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => {
      server.once("listening", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await testPrisma.room.deleteMany({ where: { slug: roomSlug } });
    await testPrisma.user.deleteMany({ where: { email } });
    await testPrisma.boardSnapshot.deleteMany({
      where: { roomKey: `http-board-${runId}` },
    });
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await testPrisma.$disconnect();
  });

  it("reports health status", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "http-backend" });
  });

  it("signs up user with hashed password, enforces uniqueness, and issues JWT", async () => {
    const badRes = await fetch(`${baseUrl}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "x", password: "123", name: "" }),
    });
    expect(badRes.status).toBe(400);

    const res = await fetch(`${baseUrl}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: email,
        password: "password123",
        name: "Test Panda",
      }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as {
      userId: string;
      token: string;
      user: { email: string; name: string };
    };
    expect(data.userId).toBeTruthy();
    expect(data.token).toBeTruthy();
    expect(data.user.email).toBe(email);

    // Verify PostgreSQL stored salted scrypt hash rather than plaintext
    const dbUser = await testPrisma.user.findUnique({ where: { email } });
    expect(dbUser?.password).not.toBe("password123");
    expect(dbUser?.password).toContain(":");

    // Duplicate signup returns 409
    const dupRes = await fetch(`${baseUrl}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: email,
        password: "password123",
        name: "Test Panda",
      }),
    });
    expect(dupRes.status).toBe(409);
  });

  it("authenticates via /signin and enforces /me JWT middleware", async () => {
    const badPass = await fetch(`${baseUrl}/signin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: email, password: "wrongpassword" }),
    });
    expect(badPass.status).toBe(403);

    const okRes = await fetch(`${baseUrl}/signin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: email, password: "password123" }),
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { token: string };
    authToken = body.token;
    expect(authToken).toBeTruthy();

    const noAuth = await fetch(`${baseUrl}/me`);
    expect(noAuth.status).toBe(401);

    const badToken = await fetch(`${baseUrl}/me`, {
      headers: { Authorization: "Bearer forged.jwt.token" },
    });
    expect(badToken.status).toBe(401);

    const meRes = await fetch(`${baseUrl}/me`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { user: { email: string; name: string } };
    expect(me.user.email).toBe(email);
  });

  it("creates, lists, and resolves rooms plus board snapshot metadata", async () => {
    const unauthRoom = await fetch(`${baseUrl}/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: roomSlug }),
    });
    expect(unauthRoom.status).toBe(401);

    const createRes = await fetch(`${baseUrl}/room`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ name: roomSlug }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      roomId: number;
      room: { slug: string };
    };
    expect(created.roomId).toBeGreaterThan(0);

    const dupRoom = await fetch(`${baseUrl}/room`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ name: roomSlug }),
    });
    expect(dupRoom.status).toBe(409);

    const listRes = await fetch(`${baseUrl}/rooms`);
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as {
      rooms: Array<{ slug: string }>;
    };
    expect(listData.rooms.some((r) => r.slug === roomSlug)).toBe(true);

    const lookupRes = await fetch(`${baseUrl}/room/${roomSlug}`);
    expect(lookupRes.status).toBe(200);

    const missingRes = await fetch(`${baseUrl}/room/does-not-exist-${runId}`);
    expect(missingRes.status).toBe(404);

    await testPrisma.boardSnapshot.create({
      data: {
        roomKey: `http-board-${runId}`,
        data: { s1: { type: ["rect", 1, "site-1"] } },
      },
    });
    const boardRes = await fetch(`${baseUrl}/boards/http-board-${runId}`);
    expect(boardRes.status).toBe(200);
    const boardData = (await boardRes.json()) as {
      exists: boolean;
      shapeCount: number;
    };
    expect(boardData.exists).toBe(true);
    expect(boardData.shapeCount).toBe(1);
  });
});
