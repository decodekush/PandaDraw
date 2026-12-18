# PandaDraw

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white)](https://nextjs.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Tests](https://img.shields.io/badge/Tests-52%2F52%20Passing-2EA043)](#verification--benchmarks)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**PandaDraw** is a distributed, real-time collaborative whiteboard engineered in **TypeScript, React, Node.js, WebSockets, and PostgreSQL**. It combines a custom field-granular **LWW-Map CRDT**, **Lamport clocks**, **base-62 fractional indexing**, **polymorphic OOP canvas entities**, the **Observer pattern**, a zero-dependency **binary delta protocol (`PD01`)**, and an **append-only PostgreSQL WAL + compacted snapshot store** to guarantee deterministic convergence across network partitions and server crashes.

---

## Core Architecture & Engineering Highlights

- **Custom LWW-Map CRDT (`@repo/crdt`)** — Field-level Last-Writer-Wins registers keyed by `(shapeId, field)` with monotonic Lamport timestamps `(c, siteId)`, deterministic tie-breaking, tombstone soft deletes, and causal-watermark tombstone garbage collection.
- **Observer Pattern & Polymorphic Canvas Entities** — Typed `Subject<T>` observables power `WhiteboardDoc` and `BoardStore` (`useSyncExternalStore`), paired with an extensible OOP `CanvasEntity` hierarchy (`RectEntity`, `EllipseEntity`, `PenEntity`, `NoteEntity`) encapsulating rendering, geometry hit-testing, and resize invariants.
- **Binary Wire Codec (`PD01`) & RDP Decimation** — Replaces verbose JSON with a 2-byte binary frame header, per-batch string interning, 1-byte field tags, ZigZag/53-bit varints, `RGB24` colors, packed `Float32` buffers, and Ramer-Douglas-Peucker stroke simplification.
- **Partition-Resilient Sync (`delta_sync` + LWW Outbox)** — Coalesces offline mutations in `localStorage` (`pendingMap` keyed by `${shapeId}::${field}`), verifies durable PostgreSQL writes via batch `ack` frames, and resumes via monotonic `lastSeq` WAL replay instead of full board resyncs.
- **Append-Only PostgreSQL WAL & Group Commit** — Batches room writes over a `5 ms` group-commit window into `BoardOp` SQL inserts, paired with non-blocking periodic `BoardSnapshot` checkpoints (`SNAPSHOT_INTERVAL_OPS = 250`) and bounded WAL pruning.
- **High-FPS Spatial Canvas Pipeline** — Coalesces pointer drags, pan/zoom gestures, and remote deltas via `requestAnimationFrame`, cached `getShapes()` projections, and a uniform `256 px` 2D `SpatialIndex` for frustum culling and $O(1)$ empty-cell hit-test misses.
- **Non-Blocking Auth Concurrency** — Password derivation and verification offload CPU-intensive `scrypt` hashing from the Express event loop to Node's `libuv` worker pool.

---

## Measured Performance & Scalability Results

Full empirical methodology and derivations are documented in **[`results.md`](./results.md)**.

| Metric | Before Optimization | After Optimization | Improvement |
| :--- | :---: | :---: | :--- |
| **Single move frame size** | 113 B (JSON) | **40 B** (`PD01` binary) | **-64.6%** |
| **120-pt pen stroke frame** | 1,508 B (JSON, 120 pts) | **271 B** (binary + RDP, 17 pts) | **-82.0%** |
| **Reconnect sync (1,000 shapes)** | 338,980 B (full JSON snapshot) | **44 B** (binary `delta_sync`, 1 op) | **-99.987% (7,704x smaller)** |
| **Offline outbox (200 drags)** | 400 ops / 29,928 B (JSON) | **2 ops / 51 B** (compacted binary) | **-99.83% (587x smaller)** |
| **PostgreSQL 1-field write ($N=500$)** | 41.63–45.56 ms (snapshot upsert) | **0.66–0.85 ms** (`BoardOp` WAL) | **~53x–63x faster DB write** |
| **Cached `getShapes()` ($N=2,500$)** | 0.4585 ms (re-sort) | **0.000037 ms** (cached ref) | **~12,390x faster** |
| **Hit-test miss ($N=2,500$)** | 0.1069–0.1177 ms (linear) | **0.00036–0.00041 ms** (`SpatialIndex`) | **~287x–297x faster** |
| **40 concurrent `/signin` requests** | 1,220.87 ms / 32.8 req/s | **330.13–354.61 ms / 112.8–121.2 req/s** | **3.4x–3.7x faster, 121x lower $p_{99}$ stall** |
| **32-peer room WebSocket storm** | — | **70,955–71,260 frames/s** | **32/32 peers converged** |
| **12-room × 4-peer WAL contention** | — | **9,288–9,460 ops/s** | **12/12 rooms converged** |

---

## System Architecture Diagrams

### 1. End-to-End Collaborative Sync & Persistence Architecture

```mermaid
flowchart LR
    subgraph Client["Browser Client (apps/web)"]
        direction TB
        UI["Canvas2D Renderer + rAF Loop"]
        SPATIAL["SpatialIndex (256px Grid + Frustum Cull)"]
        ENT["Polymorphic CanvasEntity Hierarchy"]
        STORE["BoardStore (Observer + 40ms Coalescing)"]
        DOC["WhiteboardDoc (LWW-Map CRDT + Cached Shapes)"]
        CONN["Connection (PD01 Codec + LWW Outbox + ACKs)"]
        LS[("localStorage (doc, outbox, seq)")]

        UI --> SPATIAL --> ENT --> STORE --> DOC
        STORE --> CONN <--> LS
    end

    subgraph Backend["Backend Services & Persistence"]
        direction TB
        HTTP["http-backend (Express 5 + libuv async scrypt + JWT)"]
        WS["ws-backend (Room Relay + Monotonic seq + Binary PD01)"]
        WAL["5ms Group-Commit WAL Flusher + Checkpoint Scheduler"]
        PG[("PostgreSQL (User, Room, BoardOp WAL, BoardSnapshot)")]

        WS --> WAL --> PG
        HTTP <-->|"Prisma ORM"| PG
    end

    subgraph Peer["Remote Collaborators"]
        PEER_WS["Binary Clients B..N (lastSeq Cursor)"]
    end

    CONN <-->|"Binary Frames: hello, ops, delta_sync, ack, presence"| WS
    WS -.->|"sub-1ms Winning-Op Fanout"| PEER_WS
```

### 2. Offline Partition Recovery & Eliminating Full Resyncs (`delta_sync`)

```mermaid
sequenceDiagram
    participant C1 as Client A (Online)
    participant S as ws-backend (Room seq = 100)
    participant PG as PostgreSQL (BoardOp WAL)
    participant C2 as Client B (Offline at seq = 100)

    Note over C2: Network drops while user drags shape 200 times
    C2->>C2: pendingMap compacts 400 drag ops into 2 ops (x, y = 51 B)

    C1->>S: PD01 Binary ops (batchId="a-1", move shape-3)
    S->>S: WhiteboardDoc.applyAllResult() accepts 1 winning op (seq=101)
    S->>PG: 5ms Group-Commit INSERT INTO BoardOp (seq=101)
    S-->>C1: Binary ack (batchId="a-1", seq=101)

    Note over C2: Connection restored
    C2->>S: Binary hello (lastSeq=100, binary=true)
    S->>PG: loadOpsSince(room, sinceSeq=100)
    S-->>C2: Binary delta_sync (seq=101, 44 B instead of 339 KB!)
    C2->>S: Binary ops (compacted outbox [x, y], 51 B)
    S->>PG: Group-Commit INSERT (seq=102..103)
    S-->>C1: Broadcast winning ops (seq=102..103)
    S-->>C2: Binary ack (seq=103)
```

### 3. Client Rendering & Spatial Culling Pipeline

```mermaid
flowchart LR
    PTR["Pointer Drag / Pen Move"] -->|"Stroke Complete"| RDP["RDP Simplify (120 to 17 pts)"]
    PTR -->|"Drag"| COAL["40ms Coalescing"]
    RDP --> CRDT["WhiteboardDoc LWW Merge"]
    COAL --> CRDT
    REMOTE["Remote delta_sync / ops"] --> CRDT
    CRDT -->|"Winning Op -> Invalidate Cache"| OBS["Typed Subject Observer"]
    CRDT -->|"Cached Reference Changed"| GRID["Rebuild 256px SpatialIndex"]
    OBS -->|"Set dirtyRef = true"| RAF["requestAnimationFrame Loop"]
    RAF -->|"queryViewport(camera)"| CULL["Visible Entities Only"]
    GRID --> CULL
    CULL --> DRAW["Polymorphic entity.draw(ctx)"]
```

---

## Documentation Index

| Document | Focus & Contents |
| :--- | :--- |
| **[`Engineering.md`](./Engineering.md)** | Systems architecture, CRDT join-semilattice proofs, Mermaid class/WAL diagrams, binary `PD01` wire spec, engineering trade-offs. |
| **[`results.md`](./results.md)** | Complete before/after numbers across wire size, PostgreSQL WAL, spatial culling, chaos recovery, and concurrent stress, with derivations of how each number was measured and reduced. |
| **[`tests.md`](./tests.md)** | Full coverage matrix (**52/52** automated tests across 10 files), chaos test verdicts, and diagnostic findings log. |

---

## Monorepo Structure

```text
PandaDraw/
├── packages/
│   ├── crdt/               # @repo/crdt: LWW-Map CRDT, Lamport clock, fracindex, Observer, PD01 codec, RDP
│   ├── db/                 # @repo/db: Prisma client, User/Room/BoardOp/BoardSnapshot schema & migrations
│   ├── common/             # @repo/common: Shared Zod request/slug validation schemas
│   ├── backend-common/     # @repo/backend-common: Shared port, WAL checkpoint & JWT configuration
│   ├── ui/                 # @repo/ui: Reusable React primitives (Button, Panel, Badge)
│   ├── eslint-config/      # Shared ESLint configurations
│   └── typescript-config/  # Shared TypeScript compiler configurations
├── apps/
│   ├── web/                # Next.js 16 collaborative whiteboard canvas & auth UI (port 3000)
│   ├── http-backend/       # Express 5 REST API: async libuv scrypt auth, rooms, board inspection (port 3001)
│   └── ws-backend/         # WebSocket CRDT relay, group-commit WAL & binary delta sync (port 8080)
├── scripts/
│   ├── demo-peer.ts        # Headless multiplayer binary peer simulator
│   ├── benchmark.ts        # Quantitative before/after systems benchmark harness
│   └── stress.ts           # Concurrent HTTP auth storm + 32-peer WS storm + 12-room WAL harness
├── Engineering.md          # Deep architecture & protocol design notes
├── results.md              # Empirical results, measurement setups, and derivations
└── tests.md                # Test coverage matrix & findings log
```

---

## Getting Started

### Prerequisites

- **Node.js** `>= 18`
- **pnpm** `>= 9`
- **PostgreSQL** (`DATABASE_URL` and `DIRECT_URL` configured in `packages/db/.env`)

### Install, Migrate & Build

```bash
pnpm install
pnpm --filter @repo/db exec prisma migrate deploy
pnpm build
```

### Run Development Servers

```bash
pnpm dev
```

| Service | Default Endpoint |
| :--- | :--- |
| **Whiteboard Web App** | `http://localhost:3000` |
| **HTTP Auth & Room API** | `http://localhost:3001` |
| **WebSocket CRDT Relay** | `ws://localhost:8080` |

### Simulate a Concurrent Collaborator

With `ws-backend` running, open a room (for example `http://localhost:3000/room/1`) and spawn a headless binary peer:

```bash
pnpm demo:peer 1
```

---

## Verification & Benchmarks

```bash
# Build all apps and workspace packages
pnpm build

# Strict TypeScript & Next.js route type checks
pnpm check-types

# ESLint with zero warnings allowed
pnpm lint

# Run all 52 unit, integration, and chaos tests across 10 test files
pnpm test

# Re-run deterministic wire, CRDT, spatial, and DB microbenchmarks
pnpm exec tsx scripts/benchmark.ts

# Run concurrent HTTP + 32-peer WebSocket + 12-room PostgreSQL stress suite
pnpm stress
```

---

## Tech Stack

- **Frontend:** Next.js 16, React 19, TypeScript, Tailwind CSS, HTML5 Canvas 2D
- **Backend:** Node.js, Express 5, `ws`, Zod, JWT, `crypto.scrypt` (`libuv` worker pool)
- **Database:** PostgreSQL, Prisma ORM (`User`, `Room`, `BoardOp` WAL, `BoardSnapshot`)
- **Tooling:** Turborepo, `pnpm` workspaces, Vitest, ESLint, Prettier

## License

MIT
