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
      await testPrisma.boardOp.deleteMany({
        where: { roomKey: { in: createdRooms } },
      });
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
        totalSentBytes += writer.send({
          t: "ops",
          ops,
          roomId: roomKey,
          batchId: `probe-${i}`,
        });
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

      await writer.waitFor(
        (m) => m.t === "ack" && m.batchId === "probe-199"
      );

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

  it("eliminates full resyncs via binary delta_sync and ACKs persisted op batches", async () => {
    const roomKey = `delta-sync-room-${runId}`;
    createdRooms.push(roomKey);

    const server = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
      snapshotIntervalOps: 500,
    });

    try {
      const port = server.getPort();
      const connectBinary = async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        ws.binaryType = "arraybuffer";
        const msgs: ServerMsg[] = [];
        let lastFrameBytes = 0;
        const waiters: Array<{
          pred: (m: ServerMsg) => boolean;
          resolve: (m: ServerMsg) => void;
        }> = [];
        ws.on("message", (raw) => {
          const bytes = new Uint8Array(raw as ArrayBuffer);
          lastFrameBytes = bytes.byteLength;
          const decoded = decodeServerMsg(bytes);
          msgs.push(decoded);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i]!.pred(decoded)) {
              const w = waiters.splice(i, 1)[0]!;
              w.resolve(decoded);
            }
          }
        });
        await new Promise<void>((r) => ws.once("open", () => r()));
        return {
          ws,
          msgs,
          getLastBytes: () => lastFrameBytes,
          waitFor: (pred: (m: ServerMsg) => boolean) => {
            const hit = msgs.find(pred);
            if (hit) return Promise.resolve(hit);
            return new Promise<ServerMsg>((resolve) => {
              waiters.push({ pred, resolve });
            });
          },
        };
      };

      const peerA = await connectBinary();
      peerA.ws.send(
        encodeClientMsg({
          t: "hello",
          user: { id: "da", name: "Delta A", color: "#8ab6f9" },
          roomId: roomKey,
          binary: true,
        })
      );
      await new Promise((r) => setTimeout(r, 30));

      const docA = new WhiteboardDoc("da");
      let lastZ: string | null = null;
      for (let i = 0; i < 150; i++) {
        lastZ = keyBetween(lastZ, null);
        const ops = docA.set(`shape-${i}`, {
          type: "rect",
          x: i * 10,
          y: i * 5,
          w: 80,
          h: 60,
          color: "#8ab6f9",
          z: lastZ,
        });
        peerA.ws.send(
          encodeClientMsg({
            t: "ops",
            ops,
            roomId: roomKey,
            batchId: `init-${i}`,
          })
        );
      }

      // Wait deterministically until final batch is durably ACKed
      await peerA.waitFor(
        (m) => m.t === "ack" && m.batchId === "init-149"
      );
      const seqAfterInit = server.getRoomSeq(roomKey);
      expect(seqAfterInit).toBe(150 * 7);

      // Peer B joins cold -> receives initial snapshot with seq
      const peerB = await connectBinary();
      peerB.ws.send(
        encodeClientMsg({
          t: "hello",
          user: { id: "db", name: "Delta B", color: "#34d399" },
          roomId: roomKey,
          lastSeq: 0,
          binary: true,
        })
      );
      const bSnap = await peerB.waitFor((m) => m.t === "snapshot");
      expect(bSnap.t).toBe("snapshot");
      const bSeqBeforeDrop = bSnap.t === "snapshot" ? (bSnap.seq ?? 0) : 0;
      const fullSnapBytes = peerB.getLastBytes();
      expect(bSeqBeforeDrop).toBe(seqAfterInit);

      // Peer B disconnects while Peer A makes 1 single move op (1 op missed!)
      peerB.ws.close();
      await new Promise((r) => setTimeout(r, 30));

      const moveOp = docA.set("shape-0", { x: 777 });
      peerA.ws.send(
        encodeClientMsg({
          t: "ops",
          ops: moveOp,
          roomId: roomKey,
          batchId: "move-1",
        })
      );
      await peerA.waitFor((m) => m.t === "ack" && m.batchId === "move-1");

      // Peer B reconnects with lastSeq = bSeqBeforeDrop -> receives tiny binary delta_sync, NOT snapshot!
      const peerB2 = await connectBinary();
      peerB2.ws.send(
        encodeClientMsg({
          t: "hello",
          user: { id: "db", name: "Delta B", color: "#34d399" },
          roomId: roomKey,
          lastSeq: bSeqBeforeDrop,
          binary: true,
        })
      );
      const deltaMsg = await peerB2.waitFor((m) => m.t === "delta_sync");
      expect(deltaMsg).toBeDefined();
      expect(peerB2.msgs.some((m) => m.t === "snapshot")).toBe(false);
      if (deltaMsg && deltaMsg.t === "delta_sync") {
        expect(deltaMsg.ops).toHaveLength(1);
        expect(deltaMsg.ops[0]?.value).toBe(777);
      }
      // Binary delta sync is >98% smaller than the full snapshot
      expect(peerB2.getLastBytes()).toBeLessThan(fullSnapBytes * 0.02);

      peerA.ws.close();
      peerB2.ws.close();
    } finally {
      await server.close();
    }
  });

  it("recovers uncheckpointed operations from PostgreSQL BoardOp WAL tail after sudden server loss", async () => {
    const roomKey = `wal-crash-room-${runId}`;
    createdRooms.push(roomKey);

    // Server 1 uses high snapshotIntervalOps so BoardSnapshot is NOT yet created
    const server1 = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
      snapshotIntervalOps: 10_000,
    });

    const port1 = server1.getPort();
    const ws1 = new WebSocket(`ws://127.0.0.1:${port1}`);
    ws1.binaryType = "arraybuffer";
    const msgs1: ServerMsg[] = [];
    ws1.on("message", (raw) =>
      msgs1.push(decodeServerMsg(new Uint8Array(raw as ArrayBuffer)))
    );
    await new Promise<void>((r) => ws1.once("open", () => r()));

    ws1.send(
      encodeClientMsg({
        t: "hello",
        user: { id: "wal-u", name: "WAL User", color: "#8ab6f9" },
        roomId: roomKey,
        binary: true,
      })
    );
    await new Promise((r) => setTimeout(r, 30));

    const doc = new WhiteboardDoc("wal-u");
    const ops = doc.set("crash-note", {
      type: "note",
      x: 10,
      y: 20,
      w: 160,
      h: 100,
      color: "#facc15",
      text: "Persisted in BoardOp WAL before checkpoint",
      z: keyBetween(null, null),
    });
    ws1.send(
      encodeClientMsg({
        t: "ops",
        ops,
        roomId: roomKey,
        batchId: "wal-batch-1",
      })
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(msgs1.some((m) => m.t === "ack")).toBe(true);

    // Simulate ungraceful crash: terminate sockets WITHOUT calling server1.close() / flushAll()!
    ws1.terminate();
    await new Promise<void>((r) => server1.wss.close(() => r()));

    // Verify BoardSnapshot does not exist yet, only BoardOp WAL rows
    const snapBefore = await testPrisma.boardSnapshot.findUnique({
      where: { roomKey },
    });
    expect(snapBefore).toBeNull();

    // Server 2 boots cold against PostgreSQL -> replays WAL tail cleanly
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
        expect(restored.getShape("crash-note")?.text).toBe(
          "Persisted in BoardOp WAL before checkpoint"
        );
      }
      await c2.close();
    } finally {
      await server2.close();
    }
  });
});
