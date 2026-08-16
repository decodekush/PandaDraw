import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  WhiteboardDoc,
  decodeServerMsg,
  encodeClientMsg,
  isBinaryFrame,
  keyBetween,
} from "@repo/crdt";
import type { ClientMsg, ServerMsg, UserInfo } from "@repo/crdt";
import { PrismaClient } from "@repo/db/client";
import { createWhiteboardWsServer, type WhiteboardWsServer } from "../src/server";
import { PostgresBoardStorage } from "../src/storage";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://kushagraagarwal@localhost:5432/pandadraw_test";

const testPrisma = new PrismaClient({
  datasources: { db: { url: TEST_DB_URL } },
});

interface TestClient {
  ws: WebSocket;
  messages: ServerMsg[];
  bytesReceived: number;
  send(msg: ClientMsg): number;
  waitFor(predicate: (m: ServerMsg) => boolean, timeoutMs?: number): Promise<ServerMsg>;
  close(): Promise<void>;
}

async function connectClient(
  port: number,
  token?: string
): Promise<TestClient> {
  const url = token
    ? `ws://127.0.0.1:${port}?token=${encodeURIComponent(token)}`
    : `ws://127.0.0.1:${port}`;
  const ws = new WebSocket(url);
  const messages: ServerMsg[] = [];
  const waiters: Array<{
    predicate: (m: ServerMsg) => boolean;
    resolve: (m: ServerMsg) => void;
    reject: (err: Error) => void;
  }> = [];

  const client: TestClient = {
    ws,
    messages,
    bytesReceived: 0,
    send(msg: ClientMsg) {
      const encoded = JSON.stringify(msg);
      ws.send(encoded);
      return Buffer.byteLength(encoded, "utf8");
    },
    waitFor(predicate, timeoutMs = 3000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<ServerMsg>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("Timed out waiting for WebSocket server message"));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };

  ws.on("message", (raw) => {
    const str = String(raw);
    client.bytesReceived += Buffer.byteLength(str, "utf8");
    const parsed = JSON.parse(str) as ServerMsg;
    messages.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (w.predicate(parsed)) {
        waiters.splice(i, 1);
        w.resolve(parsed);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
  });

  return client;
}

describe("ws-backend integration & Postgres persistence", () => {
  const runId = Date.now();
  const createdRooms: string[] = [];

  beforeAll(async () => {
    await testPrisma.$connect();
  });

  afterAll(async () => {
    if (createdRooms.length > 0) {
      await testPrisma.boardSnapshot.deleteMany({
        where: { roomKey: { in: createdRooms } },
      });
    }
    await testPrisma.$disconnect();
  });

  it("rejects invalid JWT tokens with close code 4001 and accepts valid JWTs", async () => {
    const server = createWhiteboardWsServer({
      port: 0,
      jwtSecret: "ws-secret",
      storage: new PostgresBoardStorage(testPrisma),
    });

    try {
      await expect(
        new Promise<number>((resolve) => {
          const badWs = new WebSocket(
            `ws://127.0.0.1:${server.getPort()}?token=not-valid`
          );
          badWs.on("close", (code) => resolve(code));
        })
      ).resolves.toBe(4001);

      const goodToken = jwt.sign({ userId: "user-42" }, "ws-secret");
      const client = await connectClient(server.getPort(), goodToken);
      const user: UserInfo = { id: "user-42", name: "Alice", color: "#8ab6f9" };
      client.send({ t: "hello", user, roomId: `auth-room-${runId}` });
      const snap = await client.waitFor((m) => m.t === "snapshot");
      expect(snap.t).toBe("snapshot");
      await client.close();
    } finally {
      await server.close();
    }
  });

  it("synchronizes concurrent multi-client edits, enforces room isolation, and broadcasts presence/leave", async () => {
    const roomA = `room-a-${runId}`;
    const roomB = `room-b-${runId}`;
    createdRooms.push(roomA, roomB);

    const server = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
      persistDebounceMs: 50,
    });

    try {
      const port = server.getPort();
      const c1 = await connectClient(port);
      const c2 = await connectClient(port);
      const c3 = await connectClient(port);

      const u1: UserInfo = { id: "u1", name: "Panda 1", color: "#8ab6f9" };
      const u2: UserInfo = { id: "u2", name: "Panda 2", color: "#34d399" };
      const u3: UserInfo = { id: "u3", name: "Otter 3", color: "#facc15" };

      c1.send({ t: "hello", user: u1, roomId: roomA });
      await c1.waitFor((m) => m.t === "snapshot");

      c2.send({ t: "hello", user: u2, roomId: roomA });
      const c2Snap = await c2.waitFor((m) => m.t === "snapshot");
      expect(c2Snap.t === "snapshot" && c2Snap.users).toHaveLength(1);

      c3.send({ t: "hello", user: u3, roomId: roomB });
      await c3.waitFor((m) => m.t === "snapshot");

      // Concurrent edits from c1 and c2 to different fields of shared shape
      const d1 = new WhiteboardDoc(u1.id);
      const d2 = new WhiteboardDoc(u2.id);

      const createOps = d1.set("rect-1", {
        type: "rect",
        x: 10,
        y: 20,
        w: 100,
        h: 80,
        color: "#8ab6f9",
        z: keyBetween(null, null),
      });
      c1.send({ t: "ops", ops: createOps, roomId: roomA });
      const c2ReceivedCreate = await c2.waitFor(
        (m) => m.t === "ops" && m.ops.some((o) => o.id === "rect-1")
      );
      if (c2ReceivedCreate.t === "ops") d2.applyAll(c2ReceivedCreate.ops);

      // Concurrent edit: c1 moves x/y while c2 recolors
      const moveOps = d1.set("rect-1", { x: 240, y: 180 });
      const colorOps = d2.set("rect-1", { color: "#e76f51" });
      c1.send({ t: "ops", ops: moveOps, roomId: roomA });
      c2.send({ t: "ops", ops: colorOps, roomId: roomA });

      const c1Color = await c1.waitFor(
        (m) => m.t === "ops" && m.ops.some((o) => o.field === "color" && o.value === "#e76f51")
      );
      const c2Move = await c2.waitFor(
        (m) => m.t === "ops" && m.ops.some((o) => o.field === "x" && o.value === 240)
      );
      if (c1Color.t === "ops") d1.applyAll(c1Color.ops);
      if (c2Move.t === "ops") d2.applyAll(c2Move.ops);

      expect(d1.getShape("rect-1")).toMatchObject({
        x: 240,
        y: 180,
        color: "#e76f51",
      });
      expect(d2.getShape("rect-1")).toMatchObject({
        x: 240,
        y: 180,
        color: "#e76f51",
      });

      // Presence broadcast & leave notification
      c1.send({ t: "presence", cursor: { x: 333, y: 444 }, roomId: roomA });
      const cursorMsg = await c2.waitFor(
        (m) => m.t === "presence" && m.user.id === "u1" && m.cursor?.x === 333
      );
      expect(cursorMsg.t).toBe("presence");

      // Room B client must remain completely isolated
      expect(c3.messages.filter((m) => m.t !== "snapshot")).toHaveLength(0);

      await c1.close();
      const leaveMsg = await c2.waitFor(
        (m) => m.t === "leave" && m.userId === "u1"
      );
      expect(leaveMsg.t).toBe("leave");

      await c2.close();
      await c3.close();
    } finally {
      await server.close();
    }
  });

  it("persists board state to PostgreSQL across full server restart", async () => {
    const roomKey = `persist-room-${runId}`;
    createdRooms.push(roomKey);

    // Server generation 1
    const server1: WhiteboardWsServer = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
      persistDebounceMs: 40,
    });
    const c1 = await connectClient(server1.getPort());
    c1.send({
      t: "hello",
      user: { id: "writer", name: "Writer", color: "#8ab6f9" },
      roomId: roomKey,
    });
    await c1.waitFor((m) => m.t === "snapshot");

    const doc = new WhiteboardDoc("writer");
    const ops = doc.set("note-persisted", {
      type: "note",
      x: 50,
      y: 60,
      w: 200,
      h: 120,
      color: "#facc15",
      text: "Survived server restart via PostgreSQL",
      z: keyBetween(null, null),
    });
    c1.send({ t: "ops", ops, roomId: roomKey });
    await new Promise((r) => setTimeout(r, 80));
    await c1.close();
    await server1.close();

    // Server generation 2 (brand new in-memory state, reading from Postgres)
    const server2 = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
    });
    try {
      const c2 = await connectClient(server2.getPort());
      c2.send({
        t: "hello",
        user: { id: "reader", name: "Reader", color: "#34d399" },
        roomId: roomKey,
      });
      const snap = await c2.waitFor((m) => m.t === "snapshot");
      expect(snap.t).toBe("snapshot");
      if (snap.t === "snapshot") {
        const restored = new WhiteboardDoc("reader");
        restored.merge(snap.doc);
        expect(restored.getShape("note-persisted")?.text).toBe(
          "Survived server restart via PostgreSQL"
        );
      }
      await c2.close();
    } finally {
      await server2.close();
    }
  });

  it("baseline probe: measures JSON op payload size and full-snapshot reconnect cost", async () => {
    const roomKey = `probe-room-${runId}`;
    createdRooms.push(roomKey);

    const server = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
      persistDebounceMs: 25,
    });

    try {
      const writer = await connectClient(server.getPort());
      writer.send({
        t: "hello",
        user: { id: "probe-w", name: "Probe", color: "#8ab6f9" },
        roomId: roomKey,
      });
      await writer.waitFor((m) => m.t === "snapshot");

      const doc = new WhiteboardDoc("probe-w");
      let lastZ: string | null = null;
      let totalSentBytes = 0;
      for (let i = 0; i < 200; i++) {
        lastZ = keyBetween(lastZ, null);
        const ops = doc.set(`shape-${i}`, {
          type: "rect",
          x: i * 5,
          y: i * 3,
          w: 80,
          h: 60,
          color: "#8ab6f9",
          z: lastZ,
        });
        totalSentBytes += writer.send({ t: "ops", ops, roomId: roomKey });
      }
      // Single-field move op JSON byte count
      const moveBytes = Buffer.byteLength(
        JSON.stringify({
          t: "ops",
          ops: doc.set("shape-0", { x: 999 }),
          roomId: roomKey,
        }),
        "utf8"
      );

      await new Promise((r) => setTimeout(r, 80));

      // Simulate reconnect after transient drop: current architecture ALWAYS resends full JSON snapshot
      const reconnecting = await connectClient(server.getPort());
      reconnecting.send({
        t: "hello",
        user: { id: "probe-w", name: "Probe", color: "#8ab6f9" },
        roomId: roomKey,
      });
      const snap = await reconnecting.waitFor((m) => m.t === "snapshot");
      const reconnectSnapshotBytes = Buffer.byteLength(
        JSON.stringify(snap),
        "utf8"
      );

      expect(totalSentBytes).toBeGreaterThan(100_000);
      expect(moveBytes).toBeGreaterThan(90);
      expect(reconnectSnapshotBytes).toBeGreaterThan(30_000);

      await writer.close();
      await reconnecting.close();
    } finally {
      await server.close();
    }
  });

  it("synchronizes rooms using compact binary frames and slashes wire bytes", async () => {
    const roomKey = `bin-room-${runId}`;
    createdRooms.push(roomKey);

    const server = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
    });

    try {
      const port = server.getPort();
      const wsA = new WebSocket(`ws://127.0.0.1:${port}`);
      const wsB = new WebSocket(`ws://127.0.0.1:${port}`);
      wsA.binaryType = "arraybuffer";
      wsB.binaryType = "arraybuffer";

      await Promise.all([
        new Promise<void>((r) => wsA.once("open", () => r())),
        new Promise<void>((r) => wsB.once("open", () => r())),
      ]);

      const receivedB: ServerMsg[] = [];
      let bytesB = 0;
      wsB.on("message", (raw, isBinary) => {
        expect(isBinary).toBe(true);
        const bytes = new Uint8Array(raw as ArrayBuffer);
        bytesB += bytes.byteLength;
        expect(isBinaryFrame(bytes)).toBe(true);
        receivedB.push(decodeServerMsg(bytes));
      });

      wsA.send(
        encodeClientMsg({
          t: "hello",
          user: { id: "bin-a", name: "Bin A", color: "#8ab6f9" },
          roomId: roomKey,
          binary: true,
        })
      );
      wsB.send(
        encodeClientMsg({
          t: "hello",
          user: { id: "bin-b", name: "Bin B", color: "#34d399" },
          roomId: roomKey,
          binary: true,
        })
      );

      await new Promise((r) => setTimeout(r, 40));

      const docA = new WhiteboardDoc("bin-a");
      const ops = docA.set("r-bin", {
        type: "rect",
        x: 150,
        y: 250,
        w: 120,
        h: 90,
        color: "#8ab6f9",
        z: keyBetween(null, null),
      });
      const binPayload = encodeClientMsg({ t: "ops", ops, roomId: roomKey });
      const jsonSize = Buffer.byteLength(
        JSON.stringify({ t: "ops", ops, roomId: roomKey }),
        "utf8"
      );
      expect(binPayload.byteLength).toBeLessThan(jsonSize * 0.55);

      wsA.send(binPayload);
      await new Promise((r) => setTimeout(r, 40));

      const opsMsg = receivedB.find((m) => m.t === "ops");
      expect(opsMsg?.t).toBe("ops");
      expect(bytesB).toBeGreaterThan(0);

      wsA.close();
      wsB.close();
    } finally {
      await server.close();
    }
  });
});
