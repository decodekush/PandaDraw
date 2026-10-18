# PandaDraw — Test Suite Report & Diagnostic Findings

**Phase 1 Baseline Date:** July 19, 2026  
**Phase 2 Verification & Chaos Date:** October 14, 2026  
**Concurrency & Stress Suite Date:** October 18, 2026  
**Environment:** PostgreSQL 18.3, Node.js 22.13.1, Vitest 3.2.7, Next.js 16.2.0

---

## 1. Test Coverage Matrix (Final Suite)

All automated unit, integration, and chaos suites run via `pnpm test` (`turbo run test`):

| Package / App | Test File | Tests | Scope & Guarantees Verified |
| :--- | :--- | :---: | :--- |
| `@repo/crdt` | `packages/crdt/tests/crdt.test.ts` | 19 | Lamport clock monotonicity & `observe`, `Subject`/`Observer` notifications & no-op suppression, LWW tie-breaks & idempotence, partial arrival, tombstone delete/undo & causal-watermark compaction, 5-replica shuffled convergence, bidirectional offline divergence, delete-vs-edit race, same-gap fractional indexing, 1,000-op fractional-index ordering, 100-step prepend bounds, cached `getShapes()` identity/invalidation, RDP `simplifyPolyline` accuracy |
| `@repo/crdt` | `packages/crdt/tests/binary.test.ts` | 3 | Full `PD01` binary wire codec round-trip for all `ClientMsg` and `ServerMsg` variants (including `snapshot`, `delta_sync`, `ack`, `Float32` points, RGB24 colors, 53-bit varints), >55%–80% compression verification vs JSON |
| `@repo/common` | `packages/common/tests/schemas.test.ts` | 3 | Zod input trimming, password/username bounds, room slug regex enforcement |
| `@repo/backend-common` | `packages/backend-common/tests/config.test.ts` | 1 | Port defaults (`3001`, `8080`), `SNAPSHOT_INTERVAL_OPS`, JWT secret fallback |
| `@repo/db` | `packages/db/tests/db.test.ts` | 1 | Live PostgreSQL `BoardSnapshot` (`versionSeq`) + ordered `BoardOp` WAL tail queries |
| `http-backend` | `apps/http-backend/tests/http.test.ts` | 5 | Salted `scrypt` password hashing & `timingSafeEqual`, `/health`, `/signup` (201/400/409 + no plaintext), `/signin` (200/403), `/me` JWT auth (200/401), `/room`, `/rooms`, `/room/:slug`, `/boards/:roomKey` |
| `ws-backend` | `apps/ws-backend/tests/ws.test.ts` | 7 | JWT close `4001` & auth join, multi-client concurrent sync & room isolation, presence/leave, PostgreSQL restart durability, baseline JSON resync probe, binary WebSocket sync, `delta_sync` eliminating full resyncs (>98% smaller), uncheckpointed `BoardOp` WAL crash recovery |
| `ws-backend` | `apps/ws-backend/tests/chaos.test.ts` | 3 | 4-peer asymmetric random partitions across 6 rounds (zero full resyncs after join, 100% canonical & z-order convergence), adversarial packet drops/duplicates/reordering with at-least-once healing, **3 consecutive abrupt server kills** recovering 30 shapes from PostgreSQL WAL + snapshots |
| `web` | `apps/web/tests/entities.test.ts` | 5 | Polymorphic `CanvasEntity` factory (`RectEntity`, `EllipseEntity`, `PenEntity`, `NoteEntity`), geometry hit tests (ellipse radius, pen segment distance), resize constraints, polymorphic canvas 2D dispatch, `SpatialIndex` viewport frustum culling & cell-accelerated hit testing |
| `web` | `apps/web/tests/store.test.ts` | 5 | `BoardStore` Observer notifications, 40 ms coalescing (50 drags -> 2 ops), offline outbox + `localStorage` persistence & ACK-confirmed flush, LWW outbox compaction (200 drags -> 2 ops), un-ACKed in-flight requeue on drop, `lastSeq` `delta_sync` handling, z-order restacking, undo, exponential backoff |
| **Total** | **10 test files** | **52** | **52/52 passing (100%)** |

---

## 2. Final Verification Results

Executed after the final optimization pass:
- `pnpm build`: **7/7** packages built cleanly (`@repo/crdt`, `@repo/common`, `@repo/backend-common`, `@repo/db`, `http-backend`, `ws-backend`, `web`)
- `pnpm check-types`: **8/8** packages passed `tsc --noEmit` / `next typegen`
- `pnpm lint`: **2/2** packages passed `eslint --max-warnings 0`
- `pnpm test`: **12/12** Turborepo tasks passed (**52/52** Vitest tests)

---

## 3. Phase 1 Findings & Resolution Summary

During Phase 1 baseline testing (`scripts/benchmark.ts` on July 19, 2026), we uncovered 7 architectural bottlenecks and resolved each in Phase 2 (detailed with architecture diagrams in [`Engineering.md`](./Engineering.md)):

| # | Phase 1 Finding | Baseline Measurement | Phase 2 Resolution | Post-Optimization Measurement |
| :-: | :--- | :---: | :--- | :---: |
| 1 | Unconditional full `snapshot` resync on reconnect | 52,322 B (200 shapes) / 338,980 B (1,000 shapes) | Sequence-based `delta_sync` via `lastSeq` + WAL | **44 B** binary `delta_sync` for 1 missed op (**-99.99%**) |
| 2 | Verbose JSON wire framing on hot paths | 113 B/move, 1,508 B/120-pt stroke | `PD01` binary codec + string interning + RGB24 + `Float32` | **40 B/move (-64.6%)**, **271 B/stroke (-82.0%)** |
| 3 | Debounced full-snapshot Postgres rewrite & 500 ms crash window | 41.63 ms / 143.8 KB upsert; crash-loss window | Append-only `BoardOp` WAL + 4 ms Group Commit + `BoardSnapshot` checkpoints | **0.661 ms** WAL append (**63x faster**); 0 ops lost across 3x server kills |
| 4 | Uncompacted offline outbox & no ACKs | 400 ops / 29,928 B for 200 drags | LWW-compacted `pendingMap` + `inFlight` batch `ack` trimming | **2 ops / 51 B** (**-99.83%**) |
| 5 | Synchronous React-coupled full redraw & uncached `getShapes()` | 0.4585 ms `getShapes()` ($N=2,500$); 0.1069 ms hit miss | Cached `getShapes()`, `rAF` dirty loop, `SpatialIndex` (256 px grid) | **0.000037 ms** cached projection; **0.00036 ms** spatial hit test |
| 6 | Fixed `(0,0)` viewport & raw pen sample arrays | 120 raw pts/stroke; no pan/zoom | Cursor-centered zoom, `Space+drag` pan, RDP `simplifyPolyline` | **120 -> 17 pts** on smooth curve (`epsilon=1.5`) |
| 7 | No adversarial chaos or crash-recovery suite | Happy-path tests only | `apps/ws-backend/tests/chaos.test.ts` | **3/3 chaos scenarios pass** (partitions, packet drops/dups/reordering, 3x crash kills) |
| 8 | Synchronous `scryptSync` stalled Express event loop under concurrent logins | **1,197.47 ms** event-loop block (`32.8 req/s`) | Async `crypto.scrypt` via `libuv` pool (`apps/http-backend/src/password.ts`) | **112.8 req/s (+244%)**, `p99` event-loop delay **9.86 ms (-99.2%)** |

---

## 4. Concurrency & Stress Suite Findings (`scripts/stress.ts`)

Running a real concurrent stress harness (`pnpm stress`) against live Express (`http-backend`), WebSocket relay (`ws-backend`), and PostgreSQL 18.3 uncovered an event-loop stall that single-request integration tests missed:

### 4.1 HTTP Auth Storm & Event-Loop Unblocking (`scryptSync` -> `libuv` Pool)

Under **40 concurrent `POST /signin` requests** paired with `5 ms` `/health` probes and `perf_hooks.monitorEventLoopDelay`:
- **Baseline (`scryptSync`):** Blocked the Node.js main thread sequentially across all 40 requests, taking **`1,220.87 ms`** (`32.8 req/s`, `p50 = 1,217.10 ms`, `p99 = 1,218.22 ms`), freezing the event loop for **`1,197.47 ms` (`p99`/`max`)**, and starving `/health` timer probes down to **4 executions** (`p95 = 10.78 ms`).
- **Optimized (`async scrypt`):** Offloading scrypt key derivation to `libuv`'s thread pool (while keeping the `salt:hash` format unchanged) dropped total 40-login wall time to **`354.61 ms`** (**`112.8 req/s`**, **3.44x speedup**, `p50 = 199.63 ms`, `p99 = 350.88 ms`), let **49** `/health` probes complete unimpeded (`p95 = 4.77 ms`), and collapsed `eventLoopDelayMs` to **`p95 = 6.27 ms` / `p99 = 9.86 ms` / `max = 18.30 ms`**.
- **Authenticated Read Burst (`100` concurrent `GET /me` + `GET /rooms`):** Sustained **`2,159.2 req/s`** (`wallMs = 46.31 ms`, `p50 = 24.60 ms`, `p95 = 41.57 ms`, `p99 = 42.28 ms`).

### 4.2 High-Churn WebSocket & Multi-Room WAL Stress

- **Single-Room 32-Peer Binary Storm (`20` rounds @ `25 ms` + `30 Hz` presence):** Broadcast **`42,368` `PD01` binary frames (`3,311.6 KB`)** in **`597.1 ms`** (**`70,955` frames/sec**), `ackLatency` `p50 = 12.77 ms` / `p95 = 18.64 ms` / `p99 = 25.21 ms` (`672` ACKs), `peerFanoutLatency` `p50 = 7 ms` / `p95 = 10 ms` / `p99 = 16 ms` (`19,840` peer deliveries), `eventLoopDelayMs` `p95 = 9.51 ms` / `max = 12.66 ms`, **`32/32` canonical convergence**.
- **Multi-Room WAL Contention (`12` rooms × `4` peers = `48` sockets, `snapshotIntervalOps = 100`):** Flushed **`1,776` sequenced ops** to PostgreSQL in **`187.7 ms`** (**`9,460` WAL ops/sec**), durable `ackLatency` `p50 = 11.60 ms` / `p95 = 40.91 ms` / `p99 = 42.11 ms`, `eventLoopDelayMs` `max = 7.20 ms`, **`12/12` room convergence**.
