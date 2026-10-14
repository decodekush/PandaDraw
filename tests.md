# PandaDraw — Test Suite Report & Diagnostic Findings

**Phase 1 Baseline Date:** July 19, 2026  
**Phase 2 Verification & Chaos Date:** October 14, 2026  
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
