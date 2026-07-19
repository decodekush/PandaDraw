/**
 * Reproducible baseline diagnostic benchmark for PandaDraw (Phase 1).
 * Measures JSON wire sizes, reconnect full-resync bytes, offline outbox
 * redundancy, CRDT getShapes() projection cost, hit-testing cost, and
 * PostgreSQL full-snapshot upsert amplification.
 */
import { performance } from "node:perf_hooks";
import { WhiteboardDoc, keyBetween } from "@repo/crdt";
import type { Op, Shape } from "@repo/crdt";
import { PrismaClient } from "@repo/db/client";
import { hitTestEntities } from "../apps/web/entities";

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

  // 1. Wire payload sizes (JSON)
  const moveOp = doc200.set("shape-0", { x: 420 });
  const moveJsonBytes = Buffer.byteLength(
    JSON.stringify({ t: "ops", ops: moveOp, roomId: "bench" }),
    "utf8"
  );

  const penPts = Array.from({ length: 240 }, (_, i) =>
    i % 2 === 0 ? i * 2 : Math.round(Math.sin(i * 0.2) * 40 + 40)
  );
  const penOps = doc200.set("pen-1", {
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
    JSON.stringify({ t: "ops", ops: penOps, roomId: "bench" }),
    "utf8"
  );

  const snap50 = buildDoc(50).doc.serialize();
  const snap200 = doc200.serialize();
  const snap1000 = doc1000.serialize();
  const resync50Bytes = Buffer.byteLength(
    JSON.stringify({ t: "snapshot", doc: snap50, users: [], roomId: "bench" }),
    "utf8"
  );
  const resync200Bytes = Buffer.byteLength(
    JSON.stringify({ t: "snapshot", doc: snap200, users: [], roomId: "bench" }),
    "utf8"
  );
  const resync1000Bytes = Buffer.byteLength(
    JSON.stringify({ t: "snapshot", doc: snap1000, users: [], roomId: "bench" }),
    "utf8"
  );

  // 2. Offline outbox redundancy for 200 drag ticks
  const dragDoc = new WhiteboardDoc("drag-site");
  const uncompactedPending: Op[] = [];
  for (let i = 0; i < 200; i++) {
    uncompactedPending.push(...dragDoc.set("shape-0", { x: 100 + i, y: 200 + i }));
  }
  const uncompactedBytes = Buffer.byteLength(
    JSON.stringify({ t: "ops", ops: uncompactedPending, roomId: "bench" }),
    "utf8"
  );

  // 3. getShapes() projection & hitTest latency
  const measure = (fn: () => void, iters: number) => {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) fn();
    return (performance.now() - t0) / iters;
  };

  const getShapes200Ms = measure(() => doc200.getShapes(), 500);
  const getShapes1000Ms = measure(() => doc1000.getShapes(), 200);
  const getShapes2500Ms = measure(() => doc2500.getShapes(), 100);

  const hit1000Ms = measure(() => hitTestEntities(shapes1000, -100, -100), 200);
  const hit2500Ms = measure(() => hitTestEntities(shapes2500, -100, -100), 100);

  // 4. Tombstone retention bloat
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
  const tombBytes = Buffer.byteLength(JSON.stringify(tombDoc.serialize()), "utf8");

  // 5. PostgreSQL full-snapshot upsert write amplification (N=500)
  const prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  await prisma.$connect();
  const roomKey = `bench-pg-${Date.now()}`;
  const pgDoc500 = buildDoc(500).doc;
  const serialized500 = pgDoc500.serialize();
  const pgPayloadBytes = Buffer.byteLength(JSON.stringify(serialized500), "utf8");

  const tPg0 = performance.now();
  for (let i = 0; i < 10; i++) {
    pgDoc500.set("shape-0", { x: 100 + i });
    await prisma.boardSnapshot.upsert({
      where: { roomKey },
      create: { roomKey, data: pgDoc500.serialize() as object },
      update: { data: pgDoc500.serialize() as object },
    });
  }
  const pgAvgUpsertMs = (performance.now() - tPg0) / 10;
  await prisma.boardSnapshot.deleteMany({ where: { roomKey } });
  await prisma.$disconnect();

  console.log(
    JSON.stringify(
      {
        wireJson: {
          singleMoveOpBytes: moveJsonBytes,
          pen120PtsBytes: penJsonBytes,
          resyncSnapshot50Bytes: resync50Bytes,
          resyncSnapshot200Bytes: resync200Bytes,
          resyncSnapshot1000Bytes: resync1000Bytes,
        },
        outbox200Drags: {
          queuedOpsCount: uncompactedPending.length,
          queuedPayloadBytes: uncompactedBytes,
        },
        crdtProjectionMs: {
          getShapes200Ms: Number(getShapes200Ms.toFixed(4)),
          getShapes1000Ms: Number(getShapes1000Ms.toFixed(4)),
          getShapes2500Ms: Number(getShapes2500Ms.toFixed(4)),
          hitTest1000MissMs: Number(hit1000Ms.toFixed(4)),
          hitTest2500MissMs: Number(hit2500Ms.toFixed(4)),
        },
        tombstoneBloat: {
          totalEntries: tombDoc.totalEntries,
          liveShapeCount: tombDoc.liveShapeCount,
          deadRatioPct: 80,
          serializedBytes: tombBytes,
        },
        postgresSnapshot500: {
          singleFieldWriteAmplificationBytes: pgPayloadBytes,
          avgUpsertMs: Number(pgAvgUpsertMs.toFixed(3)),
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
