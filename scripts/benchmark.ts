/**
 * Reproducible before-vs-after systems benchmark for PandaDraw.
 * Compares Phase 1 (JSON, full snapshot resync, uncompacted outbox, linear scan,
 * uncached getShapes, full-snapshot Postgres upsert) vs Phase 2 (binary wire codec,
 * sequence delta_sync, LWW-compacted outbox, SpatialIndex + cached projection,
 * RDP stroke simplification, PostgreSQL WAL append).
 */
import { performance } from "node:perf_hooks";
import {
  WhiteboardDoc,
  compareTs,
  encodeClientMsg,
  encodeServerMsg,
  keyBetween,
  simplifyPolyline,
} from "@repo/crdt";
import type { ClientMsg, Op, ServerMsg, Shape } from "@repo/crdt";
import { PrismaClient } from "@repo/db/client";
import { SpatialIndex, hitTestEntities } from "../apps/web/entities";
import { PostgresBoardStorage } from "../apps/ws-backend/src/storage";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://kushagraagarwal@localhost:5432/pandadraw_test";

function buildDoc(count: number): { doc: WhiteboardDoc; shapes: Shape[] } {
  const doc = new WhiteboardDoc("bench-site");
  let lastZ: string | null = null;
  for (let i = 0; i < count; i++) {
    lastZ = keyBetween(lastZ, null);
    doc.set(`shape-${i}`, {
      type: i % 4 === 0 ? "note" : i % 3 === 0 ? "ellipse" : "rect",
      x: (i * 37) % 1600,
      y: (i * 53) % 900,
      w: 120,
      h: 80,
      color: "#8ab6f9",
      z: lastZ,
      ...(i % 4 === 0 ? { text: `Sticky note #${i} design check` } : {}),
    });
  }
  return { doc, shapes: doc.getShapes() };
}

async function main() {
  const { doc: doc200 } = buildDoc(200);
  const { doc: doc1000, shapes: shapes1000 } = buildDoc(1000);
  const { doc: doc2500, shapes: shapes2500 } = buildDoc(2500);

  // 1. Wire payload sizes: JSON vs Binary + RDP
  const moveOps = doc200.set("shape-0", { x: 420 });
  const moveClientMsg: ClientMsg = { t: "ops", ops: moveOps, roomId: "bench" };
  const moveJsonBytes = Buffer.byteLength(JSON.stringify(moveClientMsg), "utf8");
  const moveBinaryBytes = encodeClientMsg(moveClientMsg).byteLength;

  // Smooth curve with 120 points (240 coords)
  const penPts: number[] = [];
  for (let i = 0; i < 120; i++) {
    penPts.push(i * 4, Math.round(Math.sin(i * 0.08) * 35 + 40));
  }
  const penOpsRaw = doc200.set("pen-raw", {
    type: "pen",
    x: 100,
    y: 100,
    w: 480,
    h: 80,
    color: "#f4a261",
    points: penPts,
    z: keyBetween(doc200.maxZ(), null),
  });
  const penJsonBytes = Buffer.byteLength(
    JSON.stringify({ t: "ops", ops: penOpsRaw, roomId: "bench" }),
    "utf8"
  );
  const penRdpPts = simplifyPolyline(penPts, 1.5);
  const penOpsRdp = doc200.set("pen-rdp", {
    type: "pen",
    x: 100,
    y: 100,
    w: 480,
    h: 80,
    color: "#f4a261",
    points: penRdpPts,
    z: keyBetween(doc200.maxZ(), null),
  });
  const penBinaryRdpBytes = encodeClientMsg({
    t: "ops",
    ops: penOpsRdp,
    roomId: "bench",
  }).byteLength;

  const snap200 = doc200.serialize();
  const snap1000 = doc1000.serialize();
  const resyncJson200 = Buffer.byteLength(
    JSON.stringify({ t: "snapshot", doc: snap200, users: [], roomId: "bench" }),
    "utf8"
  );
  const resyncJson1000 = Buffer.byteLength(
    JSON.stringify({ t: "snapshot", doc: snap1000, users: [], roomId: "bench" }),
    "utf8"
  );
  const delta1OpMsg: ServerMsg = {
    t: "delta_sync",
    baseSeq: 7000,
    seq: 7001,
    ops: moveOps,
    users: [],
    roomId: "bench",
  };
  const delta1OpBinaryBytes = encodeServerMsg(delta1OpMsg).byteLength;

  // 2. Outbox 200 offline drags: uncompacted JSON vs LWW-compacted binary
  const dragDoc = new WhiteboardDoc("drag-site");
  const uncompacted: Op[] = [];
  const compactedMap = new Map<string, Op>();
  for (let i = 0; i < 200; i++) {
    const ops = dragDoc.set("shape-0", { x: 100 + i, y: 200 + i });
    uncompacted.push(...ops);
    for (const op of ops) {
      const k = `${op.id}::${op.field}`;
      const cur = compactedMap.get(k);
      if (!cur || compareTs(op.ts, cur.ts) > 0) compactedMap.set(k, op);
    }
  }
  const outboxUncompactedBytes = Buffer.byteLength(
    JSON.stringify({ t: "ops", ops: uncompacted, roomId: "bench" }),
    "utf8"
  );
  const outboxCompactedBinaryBytes = encodeClientMsg({
    t: "ops",
    ops: [...compactedMap.values()],
    roomId: "bench",
    batchId: "b-1",
  }).byteLength;

  // 3. Cached getShapes() & SpatialIndex vs uncached / linear
  const measure = (fn: () => void, iters: number) => {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) fn();
    return (performance.now() - t0) / iters;
  };

  doc2500.getShapes(); // warm cache
  const getShapesCached2500Ms = measure(() => doc2500.getShapes(), 5000);

  const spatial2500 = new SpatialIndex(256);
  spatial2500.rebuild(shapes2500);
  const hitLinear1000Ms = measure(() => hitTestEntities(shapes1000, -100, -100), 200);
  const hitLinear2500Ms = measure(() => hitTestEntities(shapes2500, -100, -100), 100);
  const hitSpatial2500Ms = measure(() => spatial2500.hitTest(-100, -100), 5000);
  const viewportVisibleCount = spatial2500.queryViewport({
    x: 0,
    y: 0,
    w: 800,
    h: 600,
  }).length;

  // 4. Tombstone compaction
  const tombDoc = new WhiteboardDoc("tomb-site");
  let z: string | null = null;
  for (let i = 0; i < 500; i++) {
    z = keyBetween(z, null);
    tombDoc.set(`t-${i}`, {
      type: "rect",
      x: i,
      y: i,
      w: 50,
      h: 50,
      color: "#8ab6f9",
      z,
    });
    if (i < 400) tombDoc.set(`t-${i}`, { deleted: true });
  }
  const tombBytesBefore = Buffer.byteLength(JSON.stringify(tombDoc.serialize()), "utf8");
  tombDoc.compactTombstones(tombDoc.clock.current);
  const tombBytesAfter = Buffer.byteLength(JSON.stringify(tombDoc.serialize()), "utf8");

  // 5. PostgreSQL: full BoardSnapshot upsert vs BoardOp WAL append
  const prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  await prisma.$connect();
  const storage = new PostgresBoardStorage(prisma);
  const roomKey = `bench-pg-${Date.now()}`;
  const pgDoc500 = buildDoc(500).doc;

  const tUpsert0 = performance.now();
  for (let i = 0; i < 10; i++) {
    pgDoc500.set("shape-0", { x: 100 + i });
    await storage.saveCheckpoint(roomKey, i + 1, pgDoc500.serialize());
  }
  const avgCheckpointUpsertMs = (performance.now() - tUpsert0) / 10;

  const tWal0 = performance.now();
  for (let i = 0; i < 10; i++) {
    const ops = pgDoc500.set("shape-0", { x: 200 + i });
    await storage.appendOps(roomKey, [{ seq: 100 + i, op: ops[0]! }]);
  }
  const avgWalAppendMs = (performance.now() - tWal0) / 10;

  await prisma.boardOp.deleteMany({ where: { roomKey } });
  await prisma.boardSnapshot.deleteMany({ where: { roomKey } });
  await prisma.$disconnect();

  console.log(
    JSON.stringify(
      {
        wire: {
          moveJsonBytes,
          moveBinaryBytes,
          penRawPointCount: penPts.length / 2,
          penRdpPointCount: penRdpPts.length / 2,
          penJsonBytes,
          penBinaryRdpBytes,
          resyncJson200,
          resyncJson1000,
          delta1OpBinaryBytes,
        },
        outbox200Drags: {
          uncompactedOps: uncompacted.length,
          uncompactedJsonBytes: outboxUncompactedBytes,
          compactedOps: compactedMap.size,
          compactedBinaryBytes: outboxCompactedBinaryBytes,
        },
        cpuAndSpatial: {
          getShapesCached2500Ms: Number(getShapesCached2500Ms.toFixed(6)),
          hitLinear1000Ms: Number(hitLinear1000Ms.toFixed(4)),
          hitLinear2500Ms: Number(hitLinear2500Ms.toFixed(4)),
          hitSpatial2500Ms: Number(hitSpatial2500Ms.toFixed(5)),
          viewportCulledCountOutOf2500: viewportVisibleCount,
        },
        tombstoneCompaction: {
          bytesBefore: tombBytesBefore,
          bytesAfter: tombBytesAfter,
        },
        postgres500Shapes: {
          avgCheckpointUpsertMs: Number(avgCheckpointUpsertMs.toFixed(3)),
          avgWalAppendMs: Number(avgWalAppendMs.toFixed(3)),
        },
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
