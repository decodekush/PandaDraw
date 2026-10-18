# PandaDraw — Systems Engineering & Performance Architecture

**Author:** PandaDraw Engineering Notes  
**Engineering Cycle:** August 2026 – October 2026  
**Baseline Findings Source:** [`tests.md`](./tests.md)

This document details the first-principles systems analysis, distributed protocol design, storage architecture, rendering pipeline optimizations, trade-offs, and empirical before-vs-after benchmarks that transformed PandaDraw from its initial Phase 1 CRDT prototype into a low-bandwidth, crash-resilient, partition-tolerant collaborative whiteboard.

---

## 1. End-to-End System Architecture

PandaDraw eliminates centralized conflict arbitration by running an identical **LWW-Map CRDT (`@repo/crdt`)** on every browser client and inside the WebSocket relay (`apps/ws-backend`). The server orders persistence via a room-scoped monotonic sequence number (`seq`) into an **append-only PostgreSQL operation log (`BoardOp`)** paired with periodic **compacted snapshots (`BoardSnapshot`)**.

```mermaid
flowchart LR
    subgraph ClientA["Browser Client A (apps/web)"]
        UI_A["Board Canvas + SpatialIndex + rAF Loop"]
        ENT_A["Polymorphic CanvasEntity Hierarchy"]
        STORE_A["BoardStore (Observer Pattern + 40ms Coalescing)"]
        DOC_A["WhiteboardDoc CRDT + Cached Projection"]
        CONN_A["Connection (Binary PD01 + LWW Outbox + ACK Tracker)"]
        LS_A[("localStorage (doc, pending, seq)")]
    end

    subgraph Server["Backend Tier"]
        HTTP["http-backend (Express 5 + Salted scrypt Auth)"]
        WS["ws-backend (Room Relay + Group Commit WAL)"]
        PG[("PostgreSQL (User, Room, BoardOp WAL, BoardSnapshot)")]
    end

    subgraph ClientB["Browser Client B (apps/web)"]
        CONN_B["Connection (Binary PD01 + lastSeq Cursor)"]
        DOC_B["WhiteboardDoc CRDT"]
    end

    UI_A --> ENT_A
    ENT_A --> STORE_A
    STORE_A --> DOC_A
    STORE_A --> CONN_A
    CONN_A <--> LS_A
    CONN_A <-->|"Binary WebSocket Frames (ops, ack, delta_sync, presence)"| WS
    CONN_B <-->|"Binary WebSocket Frames"| WS
    WS -->|"Group-Committed Append + Periodic Checkpoints"| PG
    HTTP <-->|"Prisma ORM"| PG
    WS -.->|"Broadcasts Winning Ops Immediately"| CONN_B
    CONN_B --> DOC_B
```

---

## 2. Distributed CRDT Core & Convergence Guarantees

### 2.1 State-Based Join-Semilattice via LWW-Maps

Each whiteboard room is modeled as a two-level map CRDT (`WhiteboardDoc`):

$$\text{Doc} : \text{ShapeID} \rightarrow \text{FieldName} \rightarrow (\text{value}, \langle c, \text{site} \rangle)$$

Every field mutation emits an atomic operation:

$$\text{op} = (\text{id}, \text{field}, \text{value}, \text{ts}), \quad \text{ts} = (c, \text{site})$$

A strict total order over timestamps compares the Lamport counter first and breaks concurrent ties lexicographically by unique `siteId`:

$$(c_1, s_1) < (c_2, s_2) \iff (c_1 < c_2) \lor (c_1 = c_2 \land s_1 < s_2)$$

**Merge Rule:**

$$\text{merge}(cell_{\text{cur}}, cell_{\text{in}}) = \arg\max_{\text{ts}} \{ cell_{\text{cur}}, cell_{\text{in}} \}$$

Because $\max$ over a totally ordered set forms a **bounded join-semilattice**:
1. **Commutativity:** $\max(a, b) = \max(b, a)$ — out-of-order network delivery converges identically.
2. **Associativity:** $\max(\max(a, b), c) = \max(a, \max(b, c))$ — arbitrary batching and intermediate relays yield identical state.
3. **Idempotence:** $\max(a, a) = a$ — duplicate at-least-once retries from the offline outbox are safe no-ops.

### 2.2 Causal Ordering & Tombstone Deletes

- **Lamport Clock (`LamportClock`):** Local writes increment `c = ++counter`. Every remote op calls `observe(ts)` (`counter = max(counter, ts.c)`), guaranteeing causal monotonicity ($A \rightarrow B \implies c(A) < c(B)$).
- **Soft-Delete Tombstones:** Deleting a shape writes `{ field: "deleted", value: true }` rather than purging map entries. Consequently, a concurrent move `{ x: 500 }` racing a delete `{ deleted: true }` resolves identically across all replicas without resurrecting ghost shapes. Local `Ctrl+Z` undo revives cleanly by writing `{ deleted: false }` at a strictly larger Lamport counter.
- **Causal-Watermark Tombstone Compaction:** `WhiteboardDoc.compactTombstones(watermark)` safely reclaims tombstoned shapes whose maximum field Lamport counter is $\le \text{watermark}$, reducing long-lived snapshot bloat by **78.9%** (`143,414 B -> 30,251 B` at 80% dead ratio) once all active replicas have passed the causal watermark.

### 2.3 Base-62 Fractional Indexing for Z-Order

Stacking order uses variable-length strings in base-62 (`0-9A-Za-z`) representing fractions in $(0, 1)$ without trailing `'0'` characters (`packages/crdt/src/fracindex.ts`):
- `keyBetween(a, b)` finds a string strictly satisfying $a < k < b$ in $O(|a| + |b|)$ without renumbering any neighboring shapes.
- Even if two offline clients concurrently insert into the identical z-gap (producing equal `z` strings), `WhiteboardDoc.getShapes()` applies a deterministic tie-break on `shape.id`, ensuring identical stacking order on every replica.

---

## 3. Polymorphic OOP Canvas Entities & Observer Architecture

Phase 1 replaced procedural `switch/if` rendering blocks with a polymorphic `CanvasEntity` hierarchy coupled to typed `Subject<T>` observers (`packages/crdt/src/observer.ts`):

```mermaid
classDiagram
    class Subject~T~ {
        -observers: Set~Observer~T~~
        +subscribe(observer) () => void
        +notify(event: T) void
        +clear() void
    }

    class WhiteboardDoc {
        +clock: LamportClock
        -shapes: Map
        -cachedShapes: Shape[] | null
        +subscribe(observer) () => void
        +apply(op) boolean
        +applyAllResult(ops) Op[]
        +getShapes() Shape[]
        +compactTombstones(watermark) number
    }

    class BoardStore {
        +doc: WhiteboardDoc
        +conn: Connection
        -subject: Subject~void~
        +subscribe(fn) () => void
        +applyLocal(id, fields, opts) void
        +bringForward(id) void
        +sendBackward(id) void
        +undo() void
    }

    class CanvasEntity {
        <<abstract>>
        +id: string
        +x: number
        +y: number
        +w: number
        +h: number
        +color: string
        +z: string
        +draw(ctx, opts)* void
        +hitTest(px, py, tolerance)* boolean
        +canResize() boolean
        +inResizeHandle(px, py, r) boolean
        +computeMove(gx, gy, px, py) Partial~Shape~
        +computeResize(px, py) Partial~Shape~
    }

    class RectEntity {
        +draw(ctx, opts) void
        +hitTest(px, py) boolean
    }
    class EllipseEntity {
        +draw(ctx, opts) void
        +hitTest(px, py) boolean
    }
    class PenEntity {
        +points: number[]
        +canResize() boolean
        +draw(ctx, opts) void
        +hitTest(px, py) boolean
    }
    class NoteEntity {
        +text: string
        +draw(ctx, opts) void
        +hitTest(px, py) boolean
    }

    Subject --> WhiteboardDoc : emits DocChangeEvent
    Subject --> BoardStore : notifies React & Renderer
    WhiteboardDoc <-- BoardStore : observes remote merges
    CanvasEntity <|-- RectEntity
    CanvasEntity <|-- EllipseEntity
    CanvasEntity <|-- PenEntity
    CanvasEntity <|-- NoteEntity
```

Key design wins:
- **Encapsulated Hit Testing:** `EllipseEntity` tests normalized radial distance $(x-c_x)^2/r_x^2 + (y-c_y)^2/r_y^2 \le 1.15$; `PenEntity` computes exact squared distance to every polyline segment rather than false-positive bounding-box corners, and disables corner resize handles via `canResize() = false`.
- **Single-Pass Mutation Notification:** `WhiteboardDoc.applyAll()` batches remote/merge ops and emits one consolidated `DocChangeEvent` (`changedIds`, `appliedOps`) only when at least one op actually won LWW.

---

## 4. Binary Wire Protocol (`PD01`) & Bandwidth Reduction

### 4.1 First-Principles Diagnosis
In Phase 1 (`tests.md` Finding #2), JSON WebSocket frames repeated ASCII keys (`"t"`, `"ops"`, `"id"`, `"field"`, `"value"`, `"ts"`, `"c"`, `"site"`, `"roomId"`) on every operation:
- A single `x: 420` move op consumed **113 bytes**.
- A 120-point freehand stroke consumed **1,508 bytes**.

### 4.2 Compact Binary Frame Specification (`packages/crdt/src/binary.ts`)

Every binary WebSocket frame starts with magic byte `0x50` (`'P'`) and a 1-byte message tag (`0x01..0x04` client, `0x81..0x86` server):

| Component | Encoding Strategy | Bandwidth Saving |
| :--- | :--- | :--- |
| **Envelope & Tag** | 2 bytes (`0x50` + `MsgTag`) | Eliminates `"t":"ops"` JSON wrapper |
| **Shape IDs & Site IDs** | Per-batch interning string table + `varuint` index | A 7-op shape creation encodes `shapeId` & `siteId` **once**, not 7 times |
| **Field Names** | 1-byte dictionary (`0..9` for `type, x, y, w, h, color, z, text, points, deleted`; `0xFF` fallback) | Replaces `"deleted"`, `"points"`, etc. with 1 byte |
| **Numbers & Clocks** | 53-bit safe unsigned `varuint` for Lamport clocks/seqs; ZigZag `varint` for signed `int32` coords; IEEE-754 `Float64` fallback | Coordinate `420` encodes in **2 bytes** instead of ASCII `"420"` + key overhead |
| **Hex Colors** | `0x08` tag + 3 raw bytes (`RGB24`) | `"#8ab6f9"` (9 bytes JSON) -> **4 bytes** |
| **Pen Strokes** | `0x09` tag + `varuint len` + packed big-endian `Float32` buffer + RDP simplification | `1,508 B` (120 raw pts JSON) -> **`271 B`** (17 RDP pts binary, **-82.0%**) |

---

## 5. Eliminating Full Resyncs: Sequence-Based `delta_sync` & LWW Outbox

### 5.1 Protocol Flow Across Normal Operation & Partitions

In Phase 1 (`tests.md` Findings #1 and #4), every reconnect sent a full `t: "snapshot"` (`52 KB` at 200 shapes, `339 KB` at 1,000 shapes) and uncompacted outbox queues retained every intermediate drag tick (`400 ops / 29.9 KB` for 200 drags).

Phase 2 introduces a room-scoped monotonic server sequence (`seq`), an LWW-compacted outbox (`pendingMap`), batch `ack` frames, and `delta_sync` catch-up:

```mermaid
sequenceDiagram
    participant C1 as Client A (Online)
    participant S as ws-backend (Room Seq = 100)
    participant PG as Postgres (BoardOp WAL)
    participant C2 as Client B (Partitioned at Seq = 100)

    Note over C2: User toggles offline / Wi-Fi drops
    C2->>C2: Drags shape 200 times locally
    Note over C2: LWW-compacted outbox holds 2 ops (x, y) not 400!

    C1->>S: Binary ops (batchId="a-1", move shape-3)
    S->>S: WhiteboardDoc.applyAllResult() -> 1 winning op (seq=101)
    S->>PG: Group-commit INSERT BoardOp (seq=101)
    S-->>C1: Binary ack (batchId="a-1", seq=101)

    Note over C2: Network heals -> Reconnect
    C2->>S: Binary hello (lastSeq=100, binary=true)
    S->>PG: loadOpsSince(room, sinceSeq=100) -> [seq 101]
    S-->>C2: Binary delta_sync (baseSeq=100, seq=101, ops=[seq 101]) ~44 B!
    C2->>S: Binary ops (batchId="b-1", compacted outbox [x, y])
    S->>PG: Group-commit INSERT BoardOp (seq=102..103)
    S-->>C1: Binary ops (seq=103)
    S-->>C2: Binary ack (batchId="b-1", seq=103)
    Note over C1,C2: Both clients and Postgres converge with zero full resync!
```

### 5.2 Outbox Compaction & At-Least-Once Retry Invariants

1. **LWW-Aware Outbox Compaction:** Since LWW depends strictly on $\max_{\text{ts}}$ per `(shapeId, field)`, `Connection` maintains `pendingMap: Map<string, Op>` keyed by `${id}::${field}`. Two hundred offline pointer drags overwrite `(x, y)` in place, keeping outbox cardinality $O(\text{touched fields})$ instead of $O(\text{pointer events})$.
2. **In-Flight ACK Safety:** Sent batches move from `pendingMap` to `inFlight: Map<batchId, Op[]>` and are trimmed **only** upon receiving `{ t: "ack", batchId, seq }` after durable PostgreSQL commit. If the socket drops before `ack`, `inFlight` ops merge back into `pendingMap`.
3. **Graceful Snapshot Fallback:** If a client reconnects with `lastSeq === 0`, `lastSeq > room.latestSeq` (e.g., fresh database), or `lastSeq` predates the retained WAL window (`500` ops), the server automatically falls back to a compacted `snapshot` frame and resets the client's `lastServerSeq`.

---

## 6. PostgreSQL Append-Only WAL, Group Commit & Checkpoints

### 6.1 Eliminating Write Amplification & Crash-Loss Windows

Phase 1's `500 ms` debounced `BoardSnapshot` overwrite suffered two flaws (`tests.md` Finding #3):
- **Write Amplification:** A single 1-field coordinate edit rewrote the entire JSONB document (`143,828 B` taking **`41.63 ms`** avg at $N=500$).
- **Durability Gap:** An ungraceful crash within `500 ms` lost acknowledged/broadcast operations.

Phase 2 splits persistence into an **append-only Write-Ahead Log (`BoardOp`)** plus **periodic compacted checkpoints (`BoardSnapshot`)**:

```mermaid
flowchart TD
    IN["Incoming Binary Ops Batch"] --> APPLY["WhiteboardDoc.applyAllResult() (Deduplicate Stale/Replay Ops)"]
    APPLY -->|"0 winning ops"| DUPACK["Enqueue ACK at current latestSeq"]
    APPLY -->|"K winning ops"| SEQ["Assign monotonic room seq .. latestSeq"]
    SEQ --> BCAST["Broadcast ops immediately to peers (<1ms)"]
    SEQ --> WALBUF["Push into Room pendingWal + pendingAcks"]
    WALBUF -->|"4ms Group Commit Window"| INSERT["Single Batched INSERT INTO BoardOp"]
    INSERT --> ACKS["Send Binary ACK(batchId, seq) to senders"]
    ACKS --> CHECK{"opsSinceSnapshot >= 250?"}
    CHECK -->|"No"| DONE["Done"]
    CHECK -->|"Yes"| TX["Prisma $transaction: Upsert BoardSnapshot(versionSeq) + Prune BoardOp <= versionSeq - 500"]
```

### 6.2 Why Group Commit Matters (Measured Discovery)

During WAL integration testing, flushing every single incoming WebSocket batch synchronously with `queueMicrotask` forced 200 sequential PostgreSQL `INSERT` round-trips plus 28 eager checkpoint transactions (`3,416 ms` for 200 shapes). Introducing a **4 ms WAL group-commit timer** (`walGroupCommitMs: 5` default) and non-blocking post-ACK checkpointing at `SNAPSHOT_INTERVAL_OPS = 250` collapsed bursty writes into single multi-row SQL `createMany` inserts, cutting the 200-shape test runtime from **`3,416 ms` to `103 ms` (~33x faster)** while strictly preserving the invariant that **an `ack` is never emitted before durable PostgreSQL WAL commit**.

### 6.3 Cold Recovery Path

On server startup or cold room load, `PostgresBoardStorage.loadRoomState(roomKey)`:
1. Fetches the latest `BoardSnapshot` (`versionSeq`).
2. Fetches only `BoardOp` rows with `seq > versionSeq` ordered by `seq ASC`.
3. Merges the snapshot and replays the bounded WAL tail (`<= 250` rows in steady state) into `WhiteboardDoc`.

Crash recovery across **3 consecutive ungraceful server kills** (terminating sockets without `close()` or checkpoints) is verified in `apps/ws-backend/tests/chaos.test.ts` with zero lost shapes.

---

## 7. Canvas Rendering, Spatial Culling & Stroke Simplification

To eliminate synchronous React-commit redraw overhead and linear $O(N)$ rendering/hit-testing bottlenecks (`tests.md` Findings #5 & #6):

1. **Cached CRDT Shape Projection (`WhiteboardDoc.getShapes()`):** Caches the z-sorted `Shape[]` array and `maxZ()` string inside `WhiteboardDoc`, invalidating only when `apply()` accepts a winning op. Repeated reads between edits drop from `0.4585 ms` ($N=2500$ sort) to **`0.000037 ms`** (~12,390x faster).
2. **`requestAnimationFrame` Dirty-Flag Scheduler (`Board.tsx`):** Pointer drags, remote peer cursors, and wheel zoom events mark `dirtyRef = true` and coalesce into at most one `Canvas2D` repaint per display vsync (`60/120 Hz`).
3. **2D Uniform Spatial Hash Grid (`apps/web/entities/SpatialIndex.ts`, 256 px cells):**
   - Rebuilt only when the cached `doc.getShapes()` reference changes (not on mouse hover or pan/zoom!).
   - **Viewport Frustum Culling (`queryViewport`):** Paints only entities intersecting the visible world rectangle (`841 / 2,500` in our dense overlapping benchmark; $O(\text{visible})$ on sparse boards).
   - **O(cell) Hit Testing (`hitTest`):** Inspects only entities in cells overlapping the pointer coordinate, cutting miss latency at $N = 2,500$ from `0.1069 ms` to **`0.00036 ms`** (~297x faster).
4. **Infinite Pan/Zoom Camera + RDP Simplification:** Added cursor-centered wheel zoom (`0.2x–4.0x`), `Space+drag` / middle-click pan, and Ramer-Douglas-Peucker (`simplifyPolyline`, $\epsilon = 1.5\text{ px}$) decimation on pen stroke completion (`120 -> 17` points).

---

## 8. Before vs. After Empirical Benchmarks

Measured via `pnpm exec tsx scripts/benchmark.ts` on Apple Silicon macOS + PostgreSQL 18.3 + Node.js 22.13.1:

| Optimization Area | Phase 1 Baseline | Phase 2 Optimized | Measured Improvement |
| :--- | :---: | :---: | :---: |
| Single-field move op wire size | 113 B (JSON) | **40 B** (Binary PD01) | **-64.6%** |
| 120-pt pen stroke wire size | 1,508 B (JSON, 120 pts) | **271 B** (Binary + RDP, 17 pts) | **-82.0%** |
| Reconnect (1 missed op, 200 shapes) | 52,322 B (JSON `snapshot`) | **44 B** (Binary `delta_sync`) | **-99.92% (1,189x smaller)** |
| Reconnect (1 missed op, 1,000 shapes) | 338,980 B (JSON `snapshot`) | **44 B** (Binary `delta_sync`) | **-99.987% (7,704x smaller)** |
| Offline outbox (200 drags on 1 shape) | 400 ops / 29,928 B (JSON) | **2 ops / 51 B** (Compacted binary) | **-99.83% (587x smaller)** |
| `getShapes()` read latency ($N = 2,500$) | 0.4585 ms (re-sort) | **0.000037 ms** (cached) | **~12,390x faster** |
| Hit test miss latency ($N = 2,500$) | 0.1069 ms (linear scan) | **0.00036 ms** (`SpatialIndex`) | **~297x faster** |
| Tombstone compaction (500 / 80% dead) | 143,414 B | **30,251 B** | **-78.9%** |
| PostgreSQL 1-field write ($N = 500$ board) | 41.634 ms (143.8 KB upsert) | **0.661 ms** (`BoardOp` append) | **~63x faster DB write** |
| 200-shape WAL persistence integration test | 3,416 ms (sync microtask) | **103 ms** (4 ms group commit) | **~33x higher throughput** |

---

## 9. Concurrency Stress Testing & Event-Loop Unblocking

While unit and chaos suites verified CRDT correctness and fault recovery for single rooms, load testing concurrent multi-client bursts (`pnpm exec tsx scripts/stress.ts`) acts as an empirical check against CPU starvation, quadratic room fan-out, and database pool exhaustion.

### 9.1 Auth-Flood Diagnosis (`scryptSync` -> `libuv` Worker Pool)

Key derivation via `scrypt` is deliberately CPU-intensive. Calling synchronous `crypto.scryptSync` inside `apps/http-backend/src/password.ts` forced Express's single V8 main thread to serialize all concurrent logins, freezing timers, health checks, and sibling API routes across the entire process (`1,197.47 ms` max event-loop stall under 40 parallel `/signin` requests):

```mermaid
flowchart LR
    subgraph Before["Before: Synchronous scryptSync"]
        B1["40 Concurrent /signin"] -->|"Serialized on V8 Main Thread"| B2["Event Loop Frozen (1,197 ms p99)"]
        B2 -->|"Starves Timers & Sibling Routes"| B3["32.8 req/s (4 /health ticks fired)"]
    end
    subgraph After["After: Async crypto.scrypt"]
        A1["40 Concurrent /signin"] -->|"Dispatched to libuv Pool"| A2["4 Worker Threads Derive in Parallel"]
        A1 -->|"Main Event Loop Free"| A3["/health & /me Keep Running (9.86 ms p99 delay)"]
        A2 --> A4["112.8 req/s (+244% throughput)"]
    end
```

Refactoring `hashPassword` and `verifyPassword` to wrap callback-based `crypto.scrypt` in `Promise<Buffer>` (`scryptAsync`) preserves the exact `salt:hash` storage format while moving CPU work off the event loop.

### 9.2 Measured Stress Metrics (HTTP + 32-Peer Binary Storm + 12-Room WAL)

| Workload (`scripts/stress.ts`) | Baseline (`scryptSync`) | Post-Optimization | Key Gain |
| :--- | :---: | :---: | :--- |
| 40 concurrent `POST /signin` wall / RPS | 1,220.87 ms / 32.8 req/s | **354.61 ms / 112.8 req/s** | **3.44x speedup (+244% RPS)** |
| 40 concurrent `POST /signin` latency ($p_{50}$ / $p_{99}$) | 1,217.10 ms / 1,218.22 ms | **199.63 ms / 350.88 ms** | **6.1x faster median** |
| Event-loop delay during auth flood ($p_{95}$ / $p_{99}$ / max) | 43.02 / 1,197.47 / 1,197.47 ms | **6.27 / 9.86 / 18.30 ms** | **121x lower $p_{99}$ stall** |
| `/health` probes fired during burst ($p_{95}$ latency) | 4 probes (10.78 ms) | **49 probes (4.77 ms)** | **No event-loop starvation** |
| 100 concurrent `GET /me` + `GET /rooms` | 1,961.8 req/s ($p_{95}$ 45.98 ms) | **2,159.2 req/s ($p_{95}$ 41.57 ms)** | **Sub-42 ms tail at 100 concurrency** |
| 32-peer room binary storm (`42,368` frames) | 70,707 frames/s ($p_{50}$ fan-out 7 ms) | **70,955 frames/s ($p_{50}$ fan-out 7 ms)** | **32/32 canonical convergence** |
| 12-room × 4-peer PostgreSQL WAL burst (`1,776` ops) | 9,480 ops/s ($p_{95}$ ACK 35.24 ms) | **9,460 ops/s ($p_{95}$ ACK 40.91 ms)** | **12/12 rooms converged cleanly** |

---

## 10. Engineering Trade-offs & Future Evolution

| Choice Made | Rationale | Trade-off / Future Step |
| :--- | :--- | :--- |
| **Field-granular LWW vs. RGA Text CRDT** | Ideal for geometric fields (`x, y, w, h, color, z`) where keeping the latest value is exact and O(1) memory. | Concurrent character-level edits to the *same* sticky note replace the whole string; replacing `text` with an RGA/Fugue sequence CRDT is a drop-in field upgrade. |
| **Causal-Watermark Tombstone GC** | Safe when replicas have observed past the watermark without offline partitions; avoids permanent tombstone growth. | Full autonomous multi-peer GC without a coordinator requires exchanging per-site **Version Vectors** (Stability Frontier). |
| **Single-Writer Room Affinity (`ws-backend`)** | Room-scoped sequence assignment (`seq`) inside one relay gives zero-coordination monotonic WAL numbers and <1 ms group commit. | Multi-node horizontal scaling would partition rooms via consistent hashing (`roomKey` shard routing) or Redis Streams/PostgreSQL advisory locks. |
