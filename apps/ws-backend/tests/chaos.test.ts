import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  WhiteboardDoc,
  compareTs,
  decodeServerMsg,
  encodeClientMsg,
  keyBetween,
  type ClientMsg,
  type Op,
  type ServerMsg,
  type UserInfo,
} from "@repo/crdt";
import { PrismaClient } from "@repo/db/client";
import { createWhiteboardWsServer } from "../src/server";
import { PostgresBoardStorage } from "../src/storage";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://kushagraagarwal@localhost:5432/pandadraw_test";

const testPrisma = new PrismaClient({
  datasources: { db: { url: TEST_DB_URL } },
});

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function canonical(doc: WhiteboardDoc): string {
  const snap = doc.serialize();
  const sorted: Record<string, Record<string, unknown>> = {};
  for (const id of Object.keys(snap).sort()) {
    sorted[id] = {};
    for (const field of Object.keys(snap[id]!).sort()) {
      sorted[id]![field] = snap[id]![field];
    }
  }
  return JSON.stringify(sorted);
}

class ChaosPeer {
  readonly doc: WhiteboardDoc;
  readonly user: UserInfo;
  readonly outbox = new Map<string, Op>();
  readonly inFlight = new Map<string, Op[]>();
  lastSeq = 0;
  snapshotCount = 0;
  deltaSyncCount = 0;
  offline = false;

  private ws: WebSocket | null = null;
  private batchSeq = 0;
  private port = 0;

  constructor(
    readonly id: string,
    private readonly roomId: string
  ) {
    this.user = { id, name: `Chaos-${id}`, color: "#8ab6f9" };
    this.doc = new WhiteboardDoc(id);
  }

  async connect(port: number): Promise<void> {
    this.port = port;
    this.offline = false;
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    const synced = new Promise<void>((resolve) => {
      ws.on("message", (raw) => {
        const msg = decodeServerMsg(new Uint8Array(raw as ArrayBuffer));
        switch (msg.t) {
          case "snapshot":
            this.snapshotCount++;
            this.doc.merge(msg.doc);
            this.lastSeq = msg.seq ?? 0;
            resolve();
            break;
          case "delta_sync":
            this.deltaSyncCount++;
            this.doc.applyAll(msg.ops, "remote");
            this.lastSeq = Math.max(this.lastSeq, msg.seq);
            resolve();
            break;
          case "ops":
            this.doc.applyAll(msg.ops, "remote");
            if (typeof msg.seq === "number") {
              this.lastSeq = Math.max(this.lastSeq, msg.seq);
            }
            break;
          case "ack":
            this.inFlight.delete(msg.batchId);
            this.lastSeq = Math.max(this.lastSeq, msg.seq);
            break;
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    this.sendRaw({
      t: "hello",
      user: this.user,
      roomId: this.roomId,
      lastSeq: this.lastSeq,
      binary: true,
    });
    await synced;
    this.flushOutbox();
  }

  partition(): void {
    this.offline = true;
    for (const batch of this.inFlight.values()) {
      this.enqueueOutbox(batch);
    }
    this.inFlight.clear();
    if (this.ws) {
      this.ws.terminate();
      this.ws = null;
    }
  }

  async heal(port = this.port): Promise<void> {
    await this.connect(port);
  }

  edit(shapeId: string, fields: Record<string, unknown>): void {
    const ops = this.doc.set(shapeId, fields);
    if (this.offline || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.enqueueOutbox(ops);
      return;
    }
    const batchId = `${this.id}-b-${++this.batchSeq}`;
    this.inFlight.set(batchId, ops);
    this.sendRaw({ t: "ops", ops, roomId: this.roomId, batchId });
  }

  flushOutbox(): void {
    if (
      this.outbox.size === 0 ||
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const ops = [...this.outbox.values()];
    this.outbox.clear();
    const batchId = `${this.id}-b-${++this.batchSeq}`;
    this.inFlight.set(batchId, ops);
    this.sendRaw({ t: "ops", ops, roomId: this.roomId, batchId });
  }

  async waitForInFlight(timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (this.inFlight.size > 0 || this.outbox.size > 0) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Peer ${this.id} timed out waiting for ACKs`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  private enqueueOutbox(ops: readonly Op[]): void {
    for (const op of ops) {
      const k = `${op.id}::${op.field}`;
      const cur = this.outbox.get(k);
      if (!cur || compareTs(op.ts, cur.ts) > 0) {
        this.outbox.set(k, op);
      }
    }
  }

  private sendRaw(msg: ClientMsg): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(encodeClientMsg(msg), { binary: true });
    }
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }
}

describe("Chaos testing: network partitions, packet faults, and Postgres crash recovery", () => {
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

  it("guarantees convergence across 4 peers under random partitions without full resyncs", async () => {
    const roomId = `chaos-partition-${runId}`;
    createdRooms.push(roomId);

    const server = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
      snapshotIntervalOps: 40,
      walRetentionOps: 600,
    });

    try {
      const port = server.getPort();
      const peers = ["p0", "p1", "p2", "p3"].map((id) => new ChaosPeer(id, roomId));
      await Promise.all(peers.map((p) => p.connect(port)));

      // Seed initial shared shapes
      for (let i = 0; i < 6; i++) {
        peers[0]!.edit(`shape-${i}`, {
          type: i % 2 === 0 ? "rect" : "note",
          x: i * 40,
          y: i * 25,
          w: 100,
          h: 80,
          color: "#8ab6f9",
          z: keyBetween(peers[0]!.doc.maxZ(), null),
          ...(i % 2 === 1 ? { text: `note-${i}` } : {}),
        });
      }
      await peers[0]!.waitForInFlight();
      await new Promise((r) => setTimeout(r, 40));

      const rand = lcg(20261014);
      const colors = ["#8ab6f9", "#34d399", "#f4a261", "#e76f51", "#c084fc"];

      // 6 chaos rounds: partition subsets (including rotating target), generate conflicting edits, heal
      for (let round = 0; round < 6; round++) {
        peers[round % peers.length]!.partition();
        for (const p of peers) {
          if (rand() < 0.45 && !p.offline) {
            p.partition();
          }
        }

        for (let step = 0; step < 30; step++) {
          const p = peers[Math.floor(rand() * peers.length)]!;
          const sid = `shape-${Math.floor(rand() * 8)}`;
          if (!p.doc.getField(sid, "type")) {
            p.edit(sid, {
              type: "rect",
              x: Math.floor(rand() * 500),
              y: Math.floor(rand() * 500),
              w: 90,
              h: 70,
              color: colors[Math.floor(rand() * colors.length)]!,
              z: keyBetween(p.doc.maxZ(), null),
            });
          } else {
            const action = rand();
            if (action < 0.4) {
              p.edit(sid, {
                x: Math.floor(rand() * 800),
                y: Math.floor(rand() * 600),
              });
            } else if (action < 0.65) {
              p.edit(sid, { color: colors[Math.floor(rand() * colors.length)]! });
            } else if (action < 0.85) {
              p.edit(sid, { z: keyBetween(p.doc.maxZ(), null) });
            } else {
              p.edit(sid, { deleted: rand() > 0.4 });
            }
          }
        }

        // Heal all partitioned peers in shuffled order
        const partitioned = peers.filter((p) => p.offline);
        for (const p of partitioned) {
          await p.heal(port);
        }
        await Promise.all(peers.map((p) => p.waitForInFlight()));
        await new Promise((r) => setTimeout(r, 40));
      }

      // Verify zero full resyncs happened after initial join
      for (const p of peers) {
        expect(p.snapshotCount).toBe(1);
        expect(p.deltaSyncCount).toBeGreaterThan(0);
      }

      // Every replica and the server must converge identically
      const serverDoc = server.getRoomDoc(roomId)!;
      const expected = canonical(serverDoc);
      const expectedZOrder = serverDoc.getShapes().map((s) => s.id);
      for (const p of peers) {
        expect(canonical(p.doc)).toBe(expected);
        expect(p.doc.getShapes().map((s) => s.id)).toEqual(expectedZOrder);
        p.close();
      }
    } finally {
      await server.close();
    }
  });

  it("converges under adversarial frame drops, duplicates, and out-of-order delivery", async () => {
    const roomId = `chaos-packet-${runId}`;
    createdRooms.push(roomId);

    const server = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
    });

    try {
      const port = server.getPort();
      const rand = lcg(998877);

      // Build two peers + inject out-of-order & duplicate delivery of ops
      const pA = new ChaosPeer("fault-a", roomId);
      const pB = new ChaosPeer("fault-b", roomId);
      await Promise.all([pA.connect(port), pB.connect(port)]);

      const recordedOps: Op[] = [];
      for (let i = 0; i < 40; i++) {
        const id = `fault-shape-${i % 6}`;
        const opsA = pA.doc.set(id, {
          type: "rect",
          x: i * 10,
          y: i * 5,
          w: 60,
          h: 60,
          color: "#8ab6f9",
          z: keyBetween(pA.doc.maxZ(), null),
        });
        const opsB = pB.doc.set(id, {
          type: "rect",
          color: i % 2 === 0 ? "#34d399" : "#f472b6",
          deleted: i % 7 === 0,
        });
        recordedOps.push(...opsA, ...opsB);
      }

      // Send ops with random duplication (30%) and random drops (20%) via un-ACKed raw socket, then heal via full replay
      const faultWs = new WebSocket(`ws://127.0.0.1:${port}`);
      faultWs.binaryType = "arraybuffer";
      await new Promise<void>((r) => faultWs.once("open", () => r()));
      faultWs.send(
        encodeClientMsg({
          t: "hello",
          user: { id: "injector", name: "Injector", color: "#fff" },
          roomId,
          binary: true,
        })
      );
      await new Promise((r) => setTimeout(r, 20));

      const shuffledOps = [...recordedOps].sort(() => rand() - 0.5);
      for (const op of shuffledOps) {
        if (rand() < 0.2) continue; // drop
        const frame = encodeClientMsg({ t: "ops", ops: [op], roomId });
        faultWs.send(frame, { binary: true });
        if (rand() < 0.3) {
          faultWs.send(frame, { binary: true }); // duplicate
        }
      }
      // Redeliver all dropped ops (at-least-once healing)
      faultWs.send(
        encodeClientMsg({
          t: "ops",
          ops: recordedOps,
          roomId,
          batchId: "heal-all",
        }),
        { binary: true }
      );
      await new Promise((r) => setTimeout(r, 80));

      // Re-sync pA and pB via delta_sync after network heal
      pA.partition();
      pB.partition();
      await Promise.all([pA.heal(port), pB.heal(port)]);

      const serverDoc = server.getRoomDoc(roomId)!;
      expect(canonical(pA.doc)).toBe(canonical(serverDoc));
      expect(canonical(pB.doc)).toBe(canonical(serverDoc));

      faultWs.close();
      pA.close();
      pB.close();
    } finally {
      await server.close();
    }
  });

  it("survives 3 consecutive abrupt server crashes mid-session using PostgreSQL WAL + snapshots", async () => {
    const roomId = `chaos-crash-${runId}`;
    createdRooms.push(roomId);

    const p1 = new ChaosPeer("crash-1", roomId);
    const p2 = new ChaosPeer("crash-2", roomId);

    for (let generation = 1; generation <= 3; generation++) {
      const server = createWhiteboardWsServer({
        port: 0,
        storage: new PostgresBoardStorage(testPrisma),
        snapshotIntervalOps: 15,
        walRetentionOps: 100,
      });
      const port = server.getPort();
      await Promise.all([p1.connect(port), p2.connect(port)]);

      for (let k = 0; k < 5; k++) {
        p1.edit(`gen-${generation}-shape-${k}`, {
          type: "rect",
          x: generation * 100 + k * 20,
          y: k * 30,
          w: 70,
          h: 50,
          color: "#8ab6f9",
          z: keyBetween(p1.doc.maxZ(), null),
        });
        p2.edit(`gen-${generation}-note-${k}`, {
          type: "note",
          x: k * 50,
          y: 250,
          w: 150,
          h: 90,
          color: "#facc15",
          text: `gen-${generation}-${k}`,
          z: keyBetween(p2.doc.maxZ(), null),
        });
      }

      await Promise.all([p1.waitForInFlight(), p2.waitForInFlight()]);
      await new Promise((r) => setTimeout(r, 30));

      // Ungraceful server kill (no server.close() / flushAll()!)
      p1.partition();
      p2.partition();
      await new Promise<void>((r) => server.wss.close(() => r()));
    }

    // Boot Generation 4 cold from PostgreSQL and verify all 30 shapes from generations 1..3 exist
    const verifyServer = createWhiteboardWsServer({
      port: 0,
      storage: new PostgresBoardStorage(testPrisma),
    });
    try {
      const coldJoiner = new ChaosPeer("cold-verifier", roomId);
      await coldJoiner.connect(verifyServer.getPort());
      expect(coldJoiner.doc.liveShapeCount).toBe(30);

      await Promise.all([
        p1.heal(verifyServer.getPort()),
        p2.heal(verifyServer.getPort()),
      ]);
      expect(canonical(p1.doc)).toBe(canonical(coldJoiner.doc));
      expect(canonical(p2.doc)).toBe(canonical(coldJoiner.doc));

      coldJoiner.close();
      p1.close();
      p2.close();
    } finally {
      await verifyServer.close();
    }
  });
});
