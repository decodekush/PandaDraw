/**
 * Full-stack concurrent load & stress test harness for PandaDraw.
 *
 * Exercises http-backend, ws-backend (binary PD01 + WAL group commit), and
 * PostgreSQL 18.3 under real concurrent contention while measuring event-loop
 * delay (monitorEventLoopDelay), throughput, and p50/p95/p99 tail latencies.
 *
 * Run with: pnpm exec tsx scripts/stress.ts
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import WebSocket from "ws";
import {
  WhiteboardDoc,
  decodeServerMsg,
  encodeClientMsg,
  keyBetween,
  type ServerMsg,
  type UserInfo,
} from "@repo/crdt";
import { PrismaClient } from "@repo/db/client";
import { createHttpApp } from "../apps/http-backend/src/app";
import { createWhiteboardWsServer } from "../apps/ws-backend/src/server";
import { PostgresBoardStorage } from "../apps/ws-backend/src/storage";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://kushagraagarwal@localhost:5432/pandadraw_test";

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return Number(sorted[idx]!.toFixed(2));
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50Ms: pct(sorted, 50),
    p95Ms: pct(sorted, 95),
    p99Ms: pct(sorted, 99),
    maxMs: sorted.length ? Number(sorted[sorted.length - 1]!.toFixed(2)) : 0,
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

async function runHttpStress(prisma: PrismaClient, runId: number) {
  const app = createHttpApp({ prisma, jwtSecret: "stress-secret" });
  const server: Server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", () => r()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const email = `stress-${runId}@pandadraw.test`;
  const password = "stress-password-123";

  const elLoop = monitorEventLoopDelay({ resolution: 5 });
  elLoop.enable();

  try {
    const signupRes = await fetch(`${baseUrl}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: email, password, name: "Stress User" }),
    });
    const { token } = (await signupRes.json()) as { token: string };

    // Probe /health every 5ms in background while firing 40 concurrent /signin requests
    const healthLatencies: number[] = [];
    let probing = true;
    const probeLoop = (async () => {
      while (probing) {
        const t0 = performance.now();
        await fetch(`${baseUrl}/health`);
        healthLatencies.push(performance.now() - t0);
        await new Promise((r) => setTimeout(r, 5));
      }
    })();

    const signinStart = performance.now();
    const signinLatencies = await Promise.all(
      Array.from({ length: 40 }, async () => {
        const t0 = performance.now();
        const res = await fetch(`${baseUrl}/signin`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: email, password }),
        });
        if (res.status !== 200) throw new Error(`Unexpected signin ${res.status}`);
        return performance.now() - t0;
      })
    );
    const signinWallMs = performance.now() - signinStart;
    probing = false;
    await probeLoop;

    // 100 concurrent authenticated /me + /rooms requests
    const readStart = performance.now();
    const readLatencies = await Promise.all(
      Array.from({ length: 100 }, async (_, idx) => {
        const t0 = performance.now();
        const endpoint = idx % 2 === 0 ? "/me" : "/rooms";
        const res = await fetch(`${baseUrl}${endpoint}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.status !== 200) throw new Error(`Unexpected ${endpoint} ${res.status}`);
        return performance.now() - t0;
      })
    );
    const readWallMs = performance.now() - readStart;

    return {
      concurrentSignins40: {
        wallMs: Number(signinWallMs.toFixed(2)),
        rps: Number(((40 / signinWallMs) * 1000).toFixed(1)),
        latency: summarize(signinLatencies),
        healthDuringSignin: summarize(healthLatencies),
      },
      concurrentReads100: {
        wallMs: Number(readWallMs.toFixed(2)),
        rps: Number(((100 / readWallMs) * 1000).toFixed(1)),
        latency: summarize(readLatencies),
      },
      eventLoopDelayMs: {
        p50: Number((elLoop.percentile(50) / 1e6).toFixed(2)),
        p95: Number((elLoop.percentile(95) / 1e6).toFixed(2)),
        p99: Number((elLoop.percentile(99) / 1e6).toFixed(2)),
        max: Number((elLoop.max / 1e6).toFixed(2)),
      },
    };
  } finally {
    elLoop.disable();
    await new Promise<void>((r, rej) =>
      server.close((e) => (e ? rej(e) : r()))
    );
    await prisma.user.deleteMany({ where: { email } });
  }
}

interface StressClient {
  id: string;
  roomId: string;
  doc: WhiteboardDoc;
  ws: WebSocket;
  ackTimes: number[];
  fanoutTimes: number[];
  rxBytes: number;
  rxFrames: number;
  pendingBatches: Map<string, number>;
  sendOps(shapeId: string, fields: Record<string, unknown>, batchId: string): void;
  sendCursor(x: number, y: number): void;
  waitAcks(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

async function connectStressClient(
  port: number,
  id: string,
  roomId: string
): Promise<StressClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  ws.binaryType = "arraybuffer";
  const doc = new WhiteboardDoc(id);
  const user: UserInfo = { id, name: `Stress-${id}`, color: "#8ab6f9" };
  const ackTimes: number[] = [];
  const fanoutTimes: number[] = [];
  const pendingBatches = new Map<string, number>();

  const client: StressClient = {
    id,
    roomId,
    doc,
    ws,
    ackTimes,
    fanoutTimes,
    rxBytes: 0,
    rxFrames: 0,
    pendingBatches,
    sendOps(shapeId, fields, batchId) {
      const ops = doc.set(shapeId, fields);
      pendingBatches.set(batchId, performance.now());
      ws.send(
        encodeClientMsg({ t: "ops", ops, roomId, batchId }),
        { binary: true }
      );
    },
    sendCursor(x, y) {
      ws.send(
        encodeClientMsg({ t: "presence", cursor: { x, y }, roomId }),
        { binary: true }
      );
    },
    async waitAcks(timeoutMs = 10_000) {
      const start = Date.now();
      while (pendingBatches.size > 0) {
        if (Date.now() - start > timeoutMs) {
          throw new Error(`Client ${id} timed out waiting for ${pendingBatches.size} ACKs`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((r) => {
        ws.once("close", () => r());
        ws.close();
      });
    },
  };

  const joined = new Promise<void>((resolve) => {
    ws.on("message", (raw) => {
      const bytes = new Uint8Array(raw as ArrayBuffer);
      client.rxBytes += bytes.byteLength;
      client.rxFrames++;
      const msg: ServerMsg = decodeServerMsg(bytes);
      if (msg.t === "snapshot") {
        doc.merge(msg.doc);
        resolve();
      } else if (msg.t === "delta_sync") {
        doc.applyAll(msg.ops, "remote");
        resolve();
      } else if (msg.t === "ops") {
        doc.applyAll(msg.ops, "remote");
        for (const op of msg.ops) {
          if (op.field === "sentAtMs" && typeof op.value === "number") {
            const delta = Date.now() - op.value;
            if (delta >= 0) fanoutTimes.push(delta);
          }
        }
      } else if (msg.t === "ack") {
        const t0 = pendingBatches.get(msg.batchId);
        if (t0 !== undefined) {
          pendingBatches.delete(msg.batchId);
          ackTimes.push(performance.now() - t0);
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  ws.send(
    encodeClientMsg({ t: "hello", user, roomId, binary: true }),
    { binary: true }
  );
  await joined;
  return client;
}

async function runSingleRoomStorm(prisma: PrismaClient, runId: number) {
  const roomId = `stress-storm-${runId}`;
  const server = createWhiteboardWsServer({
    port: 0,
    storage: new PostgresBoardStorage(prisma),
    snapshotIntervalOps: 250,
  });

  const elLoop = monitorEventLoopDelay({ resolution: 5 });
  elLoop.enable();
  const memBefore = process.memoryUsage().rss;

  try {
    const port = server.getPort();
    const peerCount = 32;
    const peers = await Promise.all(
      Array.from({ length: peerCount }, (_, i) =>
        connectStressClient(port, `storm-${i}`, roomId)
      )
    );

    // Seed one shape per peer
    for (let i = 0; i < peerCount; i++) {
      peers[i]!.sendOps(
        `shape-${i}`,
        {
          type: "rect",
          x: i * 25,
          y: 100,
          w: 60,
          h: 60,
          color: "#8ab6f9",
          z: keyBetween(peers[i]!.doc.maxZ(), null),
        },
        `seed-${i}`
      );
    }
    await Promise.all(peers.map((p) => p.waitAcks()));

    // Burst 20 rounds (~40ms apart) of concurrent moves + presence cursors across 32 peers
    const tStart = performance.now();
    const rounds = 20;
    for (let r = 0; r < rounds; r++) {
      for (let i = 0; i < peerCount; i++) {
        peers[i]!.sendOps(
          `shape-${i}`,
          { x: 100 + r * 5, y: 100 + r * 3, sentAtMs: Date.now() },
          `r-${r}-p-${i}`
        );
        peers[i]!.sendCursor(100 + r * 5, 100 + r * 3);
      }
      await new Promise((res) => setTimeout(res, 25));
    }

    await Promise.all(peers.map((p) => p.waitAcks()));
    // Allow broadcast queue to settle
    await new Promise((res) => setTimeout(res, 80));
    const wallMs = performance.now() - tStart;

    const allAcks = peers.flatMap((p) => p.ackTimes);
    const allFanout = peers.flatMap((p) => p.fanoutTimes);
    const totalRxFrames = peers.reduce((s, p) => s + p.rxFrames, 0);
    const totalRxBytes = peers.reduce((s, p) => s + p.rxBytes, 0);

    // Verify 100% CRDT convergence across all 32 replicas + server
    const serverDoc = server.getRoomDoc(roomId)!;
    const expected = canonical(serverDoc);
    let converged = 0;
    for (const p of peers) {
      if (canonical(p.doc) === expected) converged++;
    }

    await Promise.all(peers.map((p) => p.close()));

    return {
      peers: peerCount,
      rounds,
      wallMs: Number(wallMs.toFixed(1)),
      totalRxFrames,
      totalRxKB: Number((totalRxBytes / 1024).toFixed(1)),
      broadcastFramesPerSec: Number(((totalRxFrames / wallMs) * 1000).toFixed(0)),
      convergedPeers: `${converged}/${peerCount}`,
      ackLatency: summarize(allAcks),
      peerFanoutLatency: summarize(allFanout),
      eventLoopDelayMs: {
        p50: Number((elLoop.percentile(50) / 1e6).toFixed(2)),
        p95: Number((elLoop.percentile(95) / 1e6).toFixed(2)),
        p99: Number((elLoop.percentile(99) / 1e6).toFixed(2)),
        max: Number((elLoop.max / 1e6).toFixed(2)),
      },
      rssDeltaMB: Number(((process.memoryUsage().rss - memBefore) / (1024 * 1024)).toFixed(2)),
    };
  } finally {
    elLoop.disable();
    await server.close();
    await prisma.boardOp.deleteMany({ where: { roomKey: roomId } });
    await prisma.boardSnapshot.deleteMany({ where: { roomKey: roomId } });
  }
}

async function runMultiRoomWalStress(prisma: PrismaClient, runId: number) {
  const roomCount = 12;
  const peersPerRoom = 4;
  const roomIds = Array.from({ length: roomCount }, (_, r) => `stress-mr-${runId}-${r}`);

  const server = createWhiteboardWsServer({
    port: 0,
    storage: new PostgresBoardStorage(prisma),
    snapshotIntervalOps: 100,
  });

  const elLoop = monitorEventLoopDelay({ resolution: 5 });
  elLoop.enable();

  try {
    const port = server.getPort();
    const peers: StressClient[] = [];
    for (let r = 0; r < roomCount; r++) {
      for (let p = 0; p < peersPerRoom; p++) {
        peers.push(await connectStressClient(port, `mr-${r}-${p}`, roomIds[r]!));
      }
    }

    const tStart = performance.now();
    // Each of 48 peers creates 3 shapes and drags them 8 times -> 48 * (21 + 16) = 1,776 ops
    for (let pIdx = 0; pIdx < peers.length; pIdx++) {
      const peer = peers[pIdx]!;
      for (let s = 0; s < 3; s++) {
        peer.sendOps(
          `s-${pIdx}-${s}`,
          {
            type: "rect",
            x: s * 50,
            y: pIdx * 10,
            w: 80,
            h: 60,
            color: "#34d399",
            z: keyBetween(peer.doc.maxZ(), null),
          },
          `c-${pIdx}-${s}`
        );
      }
    }
    for (let step = 0; step < 8; step++) {
      for (let pIdx = 0; pIdx < peers.length; pIdx++) {
        const peer = peers[pIdx]!;
        peer.sendOps(
          `s-${pIdx}-0`,
          { x: 100 + step * 10, y: 200 + step * 5 },
          `m-${pIdx}-${step}`
        );
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    await Promise.all(peers.map((p) => p.waitAcks()));
    await new Promise((r) => setTimeout(r, 60));
    const wallMs = performance.now() - tStart;

    let totalWalOps = 0;
    let convergedRooms = 0;
    for (let r = 0; r < roomCount; r++) {
      const rid = roomIds[r]!;
      totalWalOps += server.getRoomSeq(rid);
      const expected = canonical(server.getRoomDoc(rid)!);
      const roomPeers = peers.filter((p) => p.roomId === rid);
      if (roomPeers.every((p) => canonical(p.doc) === expected)) {
        convergedRooms++;
      }
    }

    const allAcks = peers.flatMap((p) => p.ackTimes);
    await Promise.all(peers.map((p) => p.close()));

    return {
      rooms: roomCount,
      totalPeers: peers.length,
      totalSequencedOps: totalWalOps,
      wallMs: Number(wallMs.toFixed(1)),
      opsPerSec: Number(((totalWalOps / wallMs) * 1000).toFixed(0)),
      convergedRooms: `${convergedRooms}/${roomCount}`,
      ackLatency: summarize(allAcks),
      eventLoopDelayMs: {
        p95: Number((elLoop.percentile(95) / 1e6).toFixed(2)),
        max: Number((elLoop.max / 1e6).toFixed(2)),
      },
    };
  } finally {
    elLoop.disable();
    await server.close();
    await prisma.boardOp.deleteMany({ where: { roomKey: { in: roomIds } } });
    await prisma.boardSnapshot.deleteMany({ where: { roomKey: { in: roomIds } } });
  }
}

async function main() {
  const prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  await prisma.$connect();
  const runId = Date.now();

  try {
    const http = await runHttpStress(prisma, runId);
    const storm = await runSingleRoomStorm(prisma, runId);
    const multiRoom = await runMultiRoomWalStress(prisma, runId);

    console.log(
      JSON.stringify(
        {
          httpAuthAndApiStress: http,
          wsSingleRoom32PeerStorm: storm,
          wsMultiRoom12x4WalStress: multiRoom,
        },
        null,
        2
      )
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
