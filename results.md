# PandaDraw — Empirical Results, Methodology & Engineering Derivations

**Measurement Date:** December 18, 2026  
**Environment:** Apple Silicon macOS, Node.js 22.13.1, PostgreSQL 18.3, Vitest 3.2.7, Next.js 16.2.0  
**Reproducible Suites:**
- `pnpm test` (`pnpm exec turbo run test --force`) — 52 unit, integration, and chaos tests across 10 files
- `pnpm exec tsx scripts/benchmark.ts` — deterministic microbenchmarks (wire framing, RDP, outbox, cache, spatial grid, tombstone GC, PostgreSQL WAL vs. snapshot)
- `pnpm stress` (`pnpm exec tsx scripts/stress.ts`) — live full-stack concurrent stress harness (Express auth bursts, 32-peer binary WebSocket room storm, 12-room parallel PostgreSQL WAL contention)

---

## Executive Summary of Measured Gains

| Domain | Before (Phase 1 Prototype) | After (Phase 2 + Concurrency Fix) | Reduction / Speedup | Source Script / Suite |
| :--- | :---: | :---: | :---: | :--- |
| **Single-field move frame** | 113 B (JSON) | **40 B** (`PD01` binary) | **-64.6%** | `scripts/benchmark.ts` |
| **120-pt pen stroke (`epsilon=1.5`)** | 1,508 B (JSON, 120 pts) | **271 B** (binary + RDP, 17 pts) | **-82.0% bytes / -85.8% vertices** | `scripts/benchmark.ts` |
| **Reconnect sync (200-shape board)** | 52,322 B (full JSON snapshot) | **44 B** (binary `delta_sync`, 1 op) | **-99.92% (1,189x smaller)** | `scripts/benchmark.ts` |
| **Reconnect sync (1,000-shape board)** | 338,980 B (full JSON snapshot) | **44 B** (binary `delta_sync`, 1 op) | **-99.987% (7,704x smaller)** | `scripts/benchmark.ts` |
| **Offline outbox (200 drags on 1 shape)** | 400 ops / 29,928 B (JSON) | **2 ops / 51 B** (compacted binary) | **-99.5% ops / -99.83% bytes** | `scripts/benchmark.ts` |
| **`WhiteboardDoc.getShapes()` ($N=2,500$)** | 0.4585 ms (re-sort) | **0.000037 ms** (cached) | **~12,390x faster** | `scripts/benchmark.ts` |
| **Hit-test miss latency ($N=2,500$)** | 0.1069–0.1177 ms (linear scan) | **0.00036–0.00041 ms** (`SpatialIndex`) | **~287x–297x faster** | `scripts/benchmark.ts` |
| **Viewport cull ($800\times600$ dense grid)** | 2,500 shapes drawn | **841 shapes** inspected | **-66.4% draws** | `scripts/benchmark.ts` |
| **Tombstone GC (500 shapes, 80% dead)** | 143,414 B | **30,251 B** | **-78.9% snapshot size** | `scripts/benchmark.ts` |
| **PostgreSQL 1-field write ($N=500$)** | 41.634–45.558 ms (143.8 KB upsert) | **0.661–0.853 ms** (`BoardOp` append) | **~53x–63x faster DB write** | `scripts/benchmark.ts` |
| **200-shape WAL persistence test** | 3,416 ms (sync microtask writes) | **103 ms** (5 ms WAL group commit) | **~33x higher throughput** | `ws-backend` integration |
| **40 concurrent `POST /signin` requests** | 1,220.87 ms / 32.8 req/s | **330.13–354.61 ms / 112.8–121.2 req/s** | **3.44x–3.70x faster (+244–270% RPS)** | `scripts/stress.ts` |
| **Event-loop stall during auth burst ($p_{99}$)** | 1,197.47 ms (`scryptSync`) | **9.69–9.86 ms** (async `scrypt`) | **~121x–124x lower stall** | `scripts/stress.ts` |
| **32-peer single-room binary storm** | — | **70,955–71,260 frames/sec** ($p_{50}$ fan-out **7 ms**, **32/32 converged**) | High-fanout headroom | `scripts/stress.ts` |
| **12-room × 4-peer PostgreSQL WAL burst** | — | **9,288–9,460 ops/sec** (`1,776` ops in ~190 ms, **12/12 converged**) | Concurrent DB durability | `scripts/stress.ts` |

*(Where two numbers appear, e.g. `41.634–45.558 ms` or `112.8–121.2 req/s`, they reflect the Phase 2 baseline doc measurement vs. our latest verification re-run on December 18, 2026.)*

---

## 1. Network Wire Protocol & Polyline Compression

### 1.1 Single-Field Coordinate Update: `113 B -> 40 B` (-64.6%)
- **How the number came:** `scripts/benchmark.ts` updates `shape-0` with `{ x: 420 }`, wraps it in `{ t: "ops", ops: moveOps, roomId: "bench" }`, and compares `Buffer.byteLength(JSON.stringify(msg), "utf8")` (**113 bytes**) against `encodeClientMsg(msg).byteLength` (**40 bytes**).
- **What we engineered:** Designed a zero-dependency binary wire protocol (`PD01` in `packages/crdt/src/binary.ts`) starting with magic byte `0x50` (`'P'`) and a 1-byte `MsgTag` (`0x01..0x04` client, `0x81..0x86` server).
- **Why it reduced size:** JSON pays heavy per-message key tax (`"t"`, `"ops"`, `"id"`, `"field"`, `"value"`, `"ts"`, `"c"`, `"site"`, `"roomId"`) and ASCII digits (`"420"` = 3–5 bytes with quotes/colons). `PD01` replaces `"field": "x"` with a **1-byte dictionary index** (`x -> 1`), encodes numbers via **ZigZag varints** and **53-bit unsigned varints** (so `420` takes 2 bytes instead of ASCII + JSON punctuation), and interns strings (`shapeId`, `siteId`) in a **per-frame string table** referenced by 1-byte varint indices.

### 1.2 120-Point Pen Stroke: `1,508 B -> 271 B` (-82.0%)
- **How the number came:** Generated a smooth 120-point curve (`x = i * 4`, `y = round(sin(i * 0.08) * 35 + 40)`) and created two CRDT pen shapes: raw JSON (**1,508 bytes** across 120 vertices / 240 scalars) vs. RDP-simplified + binary `PD01` (**271 bytes** across 17 vertices).
- **What we engineered:**
  1. Applied **Ramer-Douglas-Peucker (`simplifyPolyline` in `packages/crdt/src/rdp.ts`, $\epsilon = 1.5\text{ px}$)** on pointer-up when committing a freehand stroke, reducing **120 points to 17 points (-85.8% vertices)** while staying within 1.5 px of the original curve.
  2. Packed coordinates as contiguous **big-endian `Float32` values** (`0x09` tag + `varuint len` + 4 bytes/coord) instead of JSON ASCII numbers + commas.
  3. Encoded 6-digit hex colors (`"#f4a261"`, 9 JSON bytes) as a `0x08` tag + **3 raw RGB bytes** (4 bytes total).
  4. Stored `shapeId` and `siteId` once inside the batch string table across all 8 fields (`type, x, y, w, h, color, points, z`) instead of repeating them 8 times.

---

## 2. Reconnect Delta Sync & LWW Offline Outbox

### 2.1 Eliminating Full Snapshot Resyncs: `52,322 B / 338,980 B -> 44 B` (-99.92% to -99.987%)
- **How the number came:** Serialized full board JSON snapshots for 200 shapes (**52,322 bytes**) and 1,000 shapes (**338,980 bytes**), and compared both against a binary `delta_sync` server frame carrying 1 missed coordinate op (**44 bytes**, encoding `baseSeq = 7000`, `seq = 7001`, empty users list, and 1 op).
- **What we engineered:**
  - Added a room-scoped monotonic integer sequence counter (`seq`) inside `apps/ws-backend/src/server.ts`.
  - Tracked `lastSeq` on every client `Connection` (`apps/web/ws/Connection.ts`, persisted to `localStorage`) and sent it in the binary `hello` handshake.
  - Added `PostgresBoardStorage.loadOpsSince(room, lastSeq)` to stream only unseeing WAL tail rows inside a `delta_sync` frame.
- **Why it reduced bandwidth:** A client briefly disconnected during a session no longer re-downloads the entire board in $O(N_{\text{shapes}})$; reconnect payload scales as $O(N_{\text{missed ops}})$, cutting a single-op reconnect on a 1,000-shape board by **7,704x** (verified end-to-end >98% smaller over real WebSockets in `apps/ws-backend/tests/ws.test.ts`). Only `lastSeq === 0`, unknown DB epochs (`lastSeq > latestSeq`), or gaps older than the retained 500-op WAL window fall back to a full `snapshot`.

### 2.2 Offline Outbox Coalescing: `400 ops / 29,928 B -> 2 ops / 51 B` (-99.83%)
- **How the number came:** Simulated 200 pointer drag ticks (`for i = 0..199: set("shape-0", { x: 100+i, y: 200+i })`) while offline. Uncompacted logging queued all `200 * 2 = 400` ops (**29,928 JSON bytes**). With LWW compaction + `PD01`, the flush frame shrank to **2 ops / 51 bytes** (including `batchId: "b-1"` and `roomId: "bench"`).
- **What we engineered & logic:** Because PandaDraw's CRDT resolves every `(shapeId, field)` register purely by $\max_{\text{ts}}$, intermediate values overwritten by a newer local Lamport timestamp never affect final state. `Connection` stores offline/queued mutations in `pendingMap` keyed by `${op.id}::${op.field}`, overwriting stale local drags in O(1) memory and moving flushed batches into `inFlight` until a durable server `ack(batchId, seq)` confirms PostgreSQL commit.

---

## 3. PostgreSQL WAL, Group Commit & Tombstone Compaction

### 3.1 Single-Field DB Write Latency: `41.634–45.558 ms -> 0.661–0.853 ms` (~53x–63x Faster)
- **How the number came:** `scripts/benchmark.ts` created a 500-shape board (`~143.8 KB` serialized snapshot), ran 10 sequential single-field moves calling `storage.saveCheckpoint(...)` vs. 10 calls to `storage.appendOps(...)` against PostgreSQL 18.3, and divided elapsed wall time by 10 (`41.634 ms` vs. `0.661 ms` in the Phase 2 log; `45.558 ms` vs. `0.853 ms` on December 18 re-run).
- **What we engineered & logic:** Phase 1's 500 ms debounced full-snapshot upsert suffered both **$O(N)$ JSONB write amplification** (rewriting all 500 untouched shapes to move 1 shape) and a **500 ms crash-loss window**. Splitting storage into an append-only `BoardOp(roomKey, seq, op)` WAL plus periodic `BoardSnapshot(roomKey, versionSeq, snapshot)` checkpoints turns every edit into an $O(1)$ single-tuple WAL append. Checkpointing runs non-blockingly every `SNAPSHOT_INTERVAL_OPS = 250` ops inside a `$transaction` that upserts the snapshot and prunes WAL rows `<= versionSeq - 500`.

### 3.2 Group Commit Batch Throughput: `3,416 ms -> 103 ms` (~33x Faster)
- **How the number came:** During the 200-shape persistence test in `ws-backend`, flushing each incoming message immediately via `queueMicrotask` issued 200 separate Prisma/PostgreSQL round-trips plus eager checkpoint transactions (**3,416 ms** total). Switching to a timer-batched WAL queue cut the same test to **103 ms**.
- **What we engineered & logic:** `apps/ws-backend/src/server.ts` accumulates winning ops per room for `walGroupCommitMs = 5` ms (`pendingWal` + `pendingAcks`), broadcasts them immediately to connected peers (<1 ms peer visibility), commits the entire window in a single multi-row PostgreSQL `createMany` `INSERT`, and emits `ack` frames *only* after SQL commit resolves.

### 3.3 Causal-Watermark Tombstone Compaction: `143,414 B -> 30,251 B` (-78.9%)
- **How the number came:** Created 500 shapes in `WhiteboardDoc`, soft-deleted the first 400 (`80%` dead ratio), measured `Buffer.byteLength(JSON.stringify(doc.serialize()))` (**143,414 B**), invoked `doc.compactTombstones(doc.clock.current)`, and re-measured (**30,251 B**).
- **Logic:** Soft deletes (`{ deleted: true }`) prevent deleted shapes from resurrecting when racing concurrent edits, but accumulate forever without garbage collection. Once replicas advance past a safe causal watermark, pruning deleted entries whose max Lamport timestamp $\le \text{watermark}$ reclaims storage linearly with deleted count.

---

## 4. Client Rendering Pipeline & Spatial Acceleration

### 4.1 Cached Projection (`getShapes()`): `0.4585 ms -> 0.000037 ms` (~12,390x Faster)
- **How the number came:** Averaged 5,000 `doc.getShapes()` calls on a 2,500-shape document (`scripts/benchmark.ts` measured cached read at **`0.000037 ms`** vs. uncached materialization + z-order sort baseline **`0.4585 ms`**).
- **What we engineered & logic:** `WhiteboardDoc` caches `cachedShapes` (`Shape[]`) and `maxZ()`, invalidating the reference *only* when `apply()` accepts a winning CRDT operation. Hovering, cursor presence, React re-renders, or camera pan/zoom reuse the identical array reference in $O(1)$.

### 4.2 Uniform 2D `SpatialIndex` Hit Testing: `0.1069–0.1177 ms -> 0.00036–0.00041 ms` (~287x–297x Faster) & Culling (`2,500 -> 841`)
- **How the number came:** Averaged linear `hitTestEntities(shapes2500, -100, -100)` across 100 misses (**0.1177 ms**; **0.0900 ms** at $N=1,000$; **0.1069 ms** in Phase 2 baseline) against 5,000 `spatial2500.hitTest(-100, -100)` calls (**0.00041 ms**; **0.00036 ms** earlier). `spatial2500.queryViewport({ x: 0, y: 0, w: 800, h: 600 })` returned **841** out of 2,500 overlapping shapes.
- **What we engineered & logic:** Built a uniform **256 px cell grid** (`apps/web/entities/SpatialIndex.ts`) rebuilt only when `doc.getShapes()` changes reference. Hit tests hash `(px, py)` directly into 1 cell bucket ($O(1)$ on misses instead of $O(N)$), and `requestAnimationFrame` dirty-flag rendering (`Board.tsx`) calls `queryViewport()` so off-screen geometry never touches Canvas 2D.

---

## 5. Concurrent Load & Stress Testing (`scripts/stress.ts`)

Functional and single-client integration tests miss CPU-bound event-loop blocking and multi-room contention. Running a concurrent stress harness (`pnpm stress`) exposed and verified a major HTTP concurrency bottleneck alongside high-churn WebSocket headroom:

### 5.1 Unblocking the Express Event Loop (`scryptSync` -> `libuv` Worker Pool)
- **How the numbers came:** `runHttpStress` creates a live Express server (`createHttpApp`) + PostgreSQL user, fires a background `/health` latency probe every `5 ms` (`setInterval`-equivalent loop), launches **40 concurrent `POST /signin` requests** via `Promise.all`, followed by **100 concurrent authenticated `GET /me` + `GET /rooms` requests**, while sampling `perf_hooks.monitorEventLoopDelay({ resolution: 5 })`.
- **Root cause found in baseline:** `apps/http-backend/src/password.ts` called synchronous `crypto.scryptSync`. Because `scrypt` is deliberately CPU-heavy (~30 ms per call), 40 concurrent logins blocked Express's single V8 thread sequentially from start to finish:
  - Total 40-signin wall time: **`1,220.87 ms`** (**`32.8 req/s`**), `p50` **`1,217.10 ms`**, `p99` **`1,218.22 ms`** (all 40 requests stalled waiting for CPU serialization).
  - Event loop `p99` / `max` delay: **`1,197.47 ms`** (a full 1.2-second freeze).
  - `/health` probes only managed to fire **4 times** across the entire 1.22s window (`p95 = 10.78 ms`).
- **What we engineered & logic:** Replaced `scryptSync` with callback-based `crypto.scrypt` wrapped in `scryptAsync` (`Promise<Buffer>`). This dispatches scrypt key derivation off the V8 thread onto **Node's `libuv` worker pool** (4 threads by default) while keeping the exact `salt:hash` storage format and `timingSafeEqual` comparison:
  - **40 concurrent `POST /signin`:** dropped to **`354.61 ms` (`112.8 req/s`, `p50 = 199.63 ms`, `p99 = 350.88 ms`)** immediately post-fix and **`330.13 ms` (`121.2 req/s`, `p50 = 175.53 ms`, `p99 = 327.27 ms`)** on final post-doc verification (**3.44x–3.70x speedup**, **+244% to +270% throughput**).
  - **Event-loop delay during burst:** `p95` fell `43.02 ms -> 6.27–6.68 ms`, **`p99` fell `1,197.47 ms -> 9.69–9.86 ms` (~121x–124x reduction)**, `max` fell `1,197.47 ms -> 16.47–18.30 ms`.
  - **`/health` probes during auth storm:** jumped from **4 to 47–49 completed probes** (`p50 = 1.19–1.33 ms`, `p95 = 3.24–4.77 ms`).
  - **100 concurrent `GET /me` + `GET /rooms`:** sustained **`2,159.2–2,186.1 req/s`** (`wallMs = 45.74–46.31 ms`, `p95 = 40.85–41.57 ms`, `p99 = 41.79–42.28 ms`).

### 5.2 Single-Room 32-Peer Binary WebSocket Storm & Multi-Room WAL Contention
- **Single-Room 32-Peer Storm:** 32 live binary `PD01` clients joined 1 room, seeded 32 shapes, and sent 20 concurrent rounds (`25 ms` cadence) of `{ x, y, sentAtMs }` updates plus `30 Hz` cursor presence frames (`672` tracked ACK batches total, `19,840` sender->peer deliveries):
  - **Broadcast throughput:** **`70,955–71,260` frames/sec** (**42,368** `PD01` binary frames totaling **3,311.6 KB** delivered across 32 peers in **`594.6–597.1 ms`**).
  - **Peer fan-out latency:** `p50 = 7 ms`, `p95 = 10–11 ms`, `p99 = 16–19 ms` (`19,840` cross-peer deliveries).
  - **Durable ACK latency:** `p50 = 12.77–15.55 ms`, `p95 = 18.64–21.36 ms`, `p99 = 23.98–25.21 ms` (reflecting the 5 ms WAL group-commit window + SQL `INSERT` + socket wakeup).
  - **Server headroom:** `eventLoopDelayMs` `p50 = 5.65–5.66 ms`, `p95 = 9.51–9.99 ms`, `max = 12.52–12.66 ms`; `rssDeltaMB = 32.48–33.7 MB`; **`32/32` peers** converged to byte-identical canonical JSON.
  - *Why it held under N² fan-out:* `broadcastToRoom` serializes each binary `PD01` frame **once** per broadcast wave rather than $O(\text{peers})$ times, and `ws-backend` passes CRDT deltas without blocking the event loop on snapshots.
- **Multi-Room 12×4 Parallel WAL Stress:** **48 peers across 12 independent rooms** concurrently created `3` shapes each and dragged `8` rounds (`1,776` sequenced ops total, `snapshotIntervalOps = 100` triggering live WAL+checkpoint transactions across rooms):
  - **WAL persistence rate:** **`9,288–9,460` sequenced ops/sec** (`1,776` durable ops in **`187.7–191.2 ms`**).
  - **Durable ACK latency (`528` batches):** `p50 = 10.58–11.60 ms`, `p95 = 36.66–40.91 ms`, `p99 = 37.55–42.11 ms`.
  - **Event-loop delay:** `p95 = 6.32–6.47 ms`, `max = 7.16–7.20 ms`; **`12/12` rooms converged cleanly**.

---

## 6. Chaos & Fault-Recovery Guarantees (`apps/ws-backend/tests/chaos.test.ts`)

1. **4-Peer Asymmetric Partitions (6 rounds):** Offline buffers compacted in place and healed strictly via `delta_sync` -> **0 full resyncs** after join, **100% canonical + z-order convergence**.
2. **Adversarial Network Faults:** Packet drops, duplicate deliveries, and out-of-order replays -> healed cleanly to **100% identical state** due to at-least-once `inFlight` retries paired with associative/commutative/idempotent LWW register merges.
3. **3 Consecutive Ungraceful Server Kills:** Terminated WebSocket server connections mid-session without `close()` or manual checkpoints -> **30/30 shapes** recovered intact from PostgreSQL `BoardOp` WAL + checkpoints.
