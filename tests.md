# PandaDraw — Test Suite Report & Diagnostic Findings

**Baseline Evaluation Date:** July 19, 2026  
**Scope:** End-to-end verification of the consolidated PandaDraw collaborative whiteboard (`@repo/crdt`, `@repo/common`, `@repo/backend-common`, `@repo/db`, `@repo/ui`, `apps/http-backend`, `apps/ws-backend`, `apps/web`) against PostgreSQL 18.3 and Node.js 22.13.1.

---

## 1. Test Coverage Matrix

All automated unit and integration suites execute via `pnpm test` (`turbo run test` with `vitest run`):

| Package / App | Test File | Tests | Scope & Guarantees Verified |
| :--- | :--- | :---: | :--- |
| `@repo/crdt` | `packages/crdt/tests/crdt.test.ts` | 17 | Lamport clock monotonicity & fast-forward (`observe`), `Subject`/`Observer` subscription & deduplication, LWW register tie-breaking by site ID, idempotency, partial field arrival, tombstone delete/undo, 5-replica shuffled convergence, bidirectional offline divergence, delete-vs-edit race, concurrent same-gap fractional indexing, 1,000-op random fractional-index ordering, 100-step left-edge prepend bounds, tombstone retention measurement |
| `@repo/common` | `packages/common/tests/schemas.test.ts` | 3 | Zod input trimming, password/username bounds, room slug regex validation against path traversal / whitespace |
| `@repo/backend-common` | `packages/backend-common/tests/config.test.ts` | 1 | Port defaults (`3001`, `8080`), snapshot interval defaults, JWT secret fallback check |
| `@repo/db` | `packages/db/tests/db.test.ts` | 1 | Live PostgreSQL Prisma client connectivity and `BoardSnapshot` JSONB upsert/read round-trip |
| `http-backend` | `apps/http-backend/tests/http.test.ts` | 5 | Salted `scrypt` password hashing & `timingSafeEqual`, `/health`, `/signup` (201 + 400 + 409 + no plaintext in DB), `/signin` (200 + 403), `/me` JWT middleware (200 + 401), `/room`, `/rooms`, `/room/:slug`, `/boards/:roomKey` against PostgreSQL |
| `ws-backend` | `apps/ws-backend/tests/ws.test.ts` | 4 | JWT rejection (`4001`) vs authenticated join, multi-client concurrent CRDT convergence & room isolation, presence/leave broadcast, PostgreSQL durability across server restart, JSON wire & full-snapshot reconnect probe |
| `web` | `apps/web/tests/entities.test.ts` | 4 | Polymorphic OOP `CanvasEntity` factory (`RectEntity`, `EllipseEntity`, `PenEntity`, `NoteEntity`), shape-specific hit testing (ellipse radial boundary, pen segment distance), resize constraints, polymorphic canvas 2D dispatch |
| `web` | `apps/web/tests/store.test.ts` | 4 | `BoardStore` Observer notifications, 40ms `(shape, field)` gesture coalescing (50 drags -> 2 ops), offline outbox + `localStorage` persistence & reconnect flush, z-order restacking (`bringForward`/`sendBackward`), local undo, exponential reconnect backoff (`500ms -> 1000ms`) |
| `@repo/ui` | `package.json` | — | Typechecked (`tsc --noEmit`) & linted (`eslint --max-warnings 0`) |
| **Total** | **8 test files** | **39** | **100% pass rate** |

---

## 2. Verification Results (Observed Baseline)

Commands executed on the Phase 1 codebase:

- `pnpm build`: **7/7** tasks succeeded (`@repo/crdt`, `@repo/common`, `@repo/backend-common`, `@repo/db`, `http-backend`, `ws-backend`, `web`)
- `pnpm check-types`: **8/8** tasks succeeded
- `pnpm lint`: **2/2** tasks succeeded (`@repo/ui`, `web`, `--max-warnings 0`)
- `pnpm test`: **12/12** Turborepo tasks succeeded (**39/39** Vitest tests passed across all packages and apps)

---

## 3. Quantitative Baseline Probes (`scripts/benchmark.ts`)

Running `pnpm exec tsx scripts/benchmark.ts` against local PostgreSQL 18.3 yielded the following baseline measurements:

| Metric | Measured Baseline Value | Notes |
| :--- | :---: | :--- |
| Single-field move op (JSON frame) | **113 B** | Repeats `"t"`, `"ops"`, `"id"`, `"field"`, `"value"`, `"ts"`, `"c"`, `"site"`, `"roomId"` keys on every message |
| 120-point pen stroke (JSON frame) | **1,480 B** | Dense uncompressed float/int JSON array + repeated key wrapper |
| Reconnect resync (`snapshot`, 50 shapes) | **11,784 B** | Sent unconditionally even when 0 or 1 op was missed during a drop |
| Reconnect resync (`snapshot`, 200 shapes) | **51,904 B** | Scales linearly $O(N)$ with full document size |
| Reconnect resync (`snapshot`, 1,000 shapes) | **338,980 B (~331 KB)** | Severe reconnect storm bandwidth spike |
| Offline outbox for 200 drags on 1 shape | **400 ops / 29,928 B** | Redundant intermediate `(x, y)` ops retained instead of LWW-compacting |
| `WhiteboardDoc.getShapes()` (200 / 1,000 / 2,500 shapes) | **0.033 ms / 0.173 ms / 0.459 ms** | Re-allocates and re-sorts all live shapes on every frame |
| Linear `hitTestEntities()` miss (1,000 / 2,500 shapes) | **0.053 ms / 0.107 ms** | Scans every shape linearly from back to front |
| Tombstone bloat (500 created, 400 deleted) | **143,414 B (80% dead)** | Deleted shapes remain indefinitely in `BoardSnapshot` and wire snapshots |
| PostgreSQL `BoardSnapshot` upsert ($N = 500$) | **143,828 B/flush, 42.38 ms avg** | 1-field edit rewrites the entire 140 KB JSONB snapshot; 500 ms crash-loss window |

---

## 4. Key Architectural Findings & Identified Bottlenecks

Testing and profiling the Phase 1 system revealed **7 concrete engineering weaknesses** to address from first principles:

### Finding 1: Full-Document Resyncs on Every Reconnect
Every WebSocket `hello` currently triggers a full `t: "snapshot"` containing the entire `SerializedDoc` (`338,980 B` at 1,000 shapes), even if the client dropped for 200 ms and missed zero or two operations. Under mobile/Wi-Fi flapping or multi-peer reconnect storms, server egress scales as $O(C \cdot N)$ instead of $O(C \cdot \Delta)$.

### Finding 2: Verbose JSON Wire Framing on Hot Paths
Every op repeats JSON property names (`113 B` for a single `x: 420` update; `1,480 B` for a 120-point stroke). A compact binary framing codec (varints, opcode tags, field enum tags, typed `Float64` / `Float32` point buffers, site/shape string table) can substantially slash network bandwidth without altering CRDT semantics.

### Finding 3: Debounced Full-Snapshot Persistence Risk & Write Amplification
`ws-backend` currently buffers ops in memory for `500 ms` and then executes a full `BoardSnapshot` JSONB `upsert` (`143.8 KB` write for a single `8-byte` coordinate change, `42.38 ms` DB round-trip). An abrupt process crash within the 500 ms debounce window silently loses committed-to-peer ops, and multi-instance scaling cannot replay missed deltas. Replacing this with an **append-only operation log (`BoardOp`) + periodic compacted `BoardSnapshot` checkpoints** eliminates the durability window and write amplification.

### Finding 4: Uncompacted Offline Outbox & Missing Server ACKs
While disconnected (`toggleOffline()` or network partition), `Connection.pending` appends every coalesced flush sequentially (`200` drags queued `400` ops / `29.9 KB`). Because LWW registers depend solely on the maximum-timestamp write per `(shape, field)`, compacting the outbox in-place by `(id, field)` reduces `400` ops to `2` ops. Furthermore, adding server batch `ack` frames allows safe outbox trimming only once durable persistence is confirmed.

### Finding 5: Synchronous React-Coupled Canvas Rendering & Uncached Sorting
`Board.tsx` currently triggers a full canvas redraw on every React commit (`useEffect` without dependency throttling) — meaning even remote peer cursor movement or tool switches re-allocate `CanvasEntity` instances and call `doc.getShapes()` ($O(N \log N)$ sort on every frame). Decoupling rendering into a `requestAnimationFrame` dirty-flag scheduler, caching the sorted shape projection inside `WhiteboardDoc`, and adding viewport frustum culling + spatial grid acceleration eliminates wasted CPU cycles.

### Finding 6: Missing Viewport Pan/Zoom & Unsimplified Pen Polyline Payloads
The Phase 1 CRDT board locks the viewport to `(0, 0)` at `1.0x` scale and stores raw pointer samples for `pen` strokes (e.g., 120+ raw points for a quick curve). Adding camera pan/zoom transforms and Ramer-Douglas-Peucker (RDP) polyline simplification on stroke completion reduces point storage and wire bytes while enabling an infinite canvas.

### Finding 7: Lack of Adversarial Chaos & Crash-Recovery Verification
The Phase 1 tests validate happy-path multi-client sync and clean server shutdown (`flushAll()`), but do **not** test:
- Mid-session unplanned server crashes / restarts recovering from PostgreSQL WAL + snapshots
- Asymmetric network partitions with concurrent conflicting writes, deletes, and z-order restacks
- Random packet drops, reordering, and duplicate op delivery (at-least-once chaos)

These findings directly guide the Phase 2 systems engineering improvements and chaos test suite documented in `Engineering.md`.
