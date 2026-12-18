# PandaDraw

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A distributed, real-time collaborative whiteboard engineered in TypeScript, React, Node.js, WebSockets, and PostgreSQL — powered by a **hand-rolled LWW-Map CRDT**, **Lamport timestamps**, **base-62 fractional indexing**, **polymorphic OOP canvas entities**, the **Observer pattern**, **compact binary delta sync (`PD01`)**, and an **append-only PostgreSQL operation log + compacted checkpoints**.

---

## Key Capabilities

- **Custom LWW-Map CRDT (`@repo/crdt`)**: Field-granular Last-Writer-Wins registers with Lamport clocks, deterministic site-ID tie-breaking, tombstone soft deletes, and causal-watermark tombstone compaction.
- **Observer Pattern & Polymorphic OOP Entities**: Typed `Subject<T>` observers across `WhiteboardDoc` and `BoardStore` (`useSyncExternalStore`), paired with an extensible `CanvasEntity` hierarchy (`RectEntity`, `EllipseEntity`, `PenEntity`, `NoteEntity`) encapsulating rendering, geometry hit testing, and resize constraints.
- **Compact Binary Delta Protocol (`PD01`)**: Zero-dependency binary wire codec with string interning, 1-byte field tags, 53-bit safe varints, RGB24 colors, and `Float32` point buffers — slashing single-op frames by **64.6%** and pen strokes (with Ramer-Douglas-Peucker simplification) by **82.0%**.
- **Eliminated Full Resyncs & Offline Outbox**: LWW-compacted `localStorage` outbox with batch ACK trimming and room-scoped sequence cursors (`lastSeq` -> `delta_sync`), cutting reconnect bandwidth on a 1,000-shape board from **338.9 KB** to **44 B**.
- **PostgreSQL WAL + Snapshots**: Group-committed append-only `BoardOp` log paired with periodic compacted `BoardSnapshot` checkpoints via Prisma ORM, surviving ungraceful server restarts with zero op loss.
- **High-FPS Infinite Canvas**: `requestAnimationFrame` dirty-flag render scheduling, cached z-sorted shape projections, uniform 2D `SpatialIndex` frustum culling and hit testing, cursor-centered wheel zoom, and `Space+drag` panning.

---

## Architecture Diagrams

### End-to-End Collaborative Sync & Storage Architecture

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
        HTTP["http-backend (Express 5 + async libuv scrypt + JWT)"]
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

### Offline Partition Recovery & Eliminating Full Resyncs (`delta_sync`)

```mermaid
sequenceDiagram
    participant C1 as Client A (Online)
    participant S as ws-backend (Room seq = 100)
    participant PG as PostgreSQL (BoardOp WAL)
    participant C2 as Client B (Offline / Partitioned at seq = 100)

    Note over C2: Network drops; user drags shape 200 times
    C2->>C2: pendingMap compacts 400 drag ops -> 2 ops (x, y = 51 B)

    C1->>S: PD01 Binary ops (batchId="a-1", move shape-3)
    S->>S: WhiteboardDoc.applyAllResult() -> 1 winning op (seq=101)
    S->>PG: 5ms Group-Commit INSERT INTO BoardOp (seq=101)
    S-->>C1: Binary ack (batchId="a-1", seq=101)

    Note over C2: Connection restored
    C2->>S: Binary hello (lastSeq=100, binary=true)
    S->>PG: loadOpsSince(room, sinceSeq=100)
    S-->>C2: Binary delta_sync (ops=[seq 101], 44 B instead of 339 KB!)
    C2->>S: Binary ops (compacted outbox [x, y], 51 B)
    S->>PG: Group-Commit INSERT (seq=102..103)
    S-->>C1: Broadcast winning ops (seq=102..103)
    S-->>C2: Binary ack (seq=103)
```

### High-FPS Client Render & Interaction Pipeline

```mermaid
flowchart LR
    PTR["Pointer Drag / Pen Move"] -->|"Pen Stroke Complete"| RDP["RDP Simplify (120 -> 17 pts)"]
    PTR -->|"Drag"| COAL["40ms Coalescing"]
    RDP --> CRDT["WhiteboardDoc LWW Merge"]
    COAL --> CRDT
    REMOTE["Remote delta_sync / ops"] --> CRDT
    CRDT -->|"Winning Op -> Invalidate Cache"| OBS["Typed Subject Observer"]
    CRDT -->|"Cached Reference Changed"| GRID["Rebuild 256px SpatialIndex"]
    OBS -->|"Mark dirtyRef = true"| RAF["requestAnimationFrame Loop"]
    RAF -->|"queryViewport(camera)"| CULL["Visible Entities Only"]
    GRID --> CULL
    CULL --> DRAW["Polymorphic entity.draw(ctx)"]
```

---

## Documentation

- **[`results.md`](./results.md)** — Complete empirical metrics, test methodologies, and first-principles explanations of every optimization (bandwidth, DB WAL, spatial index, chaos & concurrent stress).
- **[`Engineering.md`](./Engineering.md)** — Deep systems architecture, Mermaid sequence & class diagrams, binary frame layout, WAL group-commit derivations, and engineering trade-offs.
- **[`tests.md`](./tests.md)** — Unit, integration, chaos, and concurrent stress test report (**52/52** Vitest tests across 10 files).

---

## Monorepo Structure

```text
PandaDraw/
├── packages/
│   ├── crdt/               # @repo/crdt: CRDT engine, Lamport clock, fracindex, Observer, binary codec, RDP
│   ├── db/                 # @repo/db: Prisma client, User/Room/BoardOp/BoardSnapshot schema & migrations
│   ├── common/             # @repo/common: Shared Zod validation schemas
│   ├── backend-common/     # @repo/backend-common: Shared port, WAL checkpoint & JWT configuration
│   ├── ui/                 # @repo/ui: Shared UI primitives (Button, Panel, Badge)
│   ├── eslint-config/      # Shared ESLint configurations
│   └── typescript-config/  # Shared TypeScript configurations
├── apps/
│   ├── web/                # Next.js 16 collaborative whiteboard & auth app (port 3000)
│   ├── http-backend/       # Express 5 REST API (salted scrypt auth, rooms, board inspection; port 3001)
│   └── ws-backend/         # WebSocket CRDT relay, group-commit WAL & binary delta sync (port 8080)
├── scripts/
│   ├── demo-peer.ts        # Headless multiplayer binary peer simulator
│   ├── benchmark.ts        # Quantitative before/after systems benchmark suite
│   └── stress.ts           # Concurrent HTTP auth flood + 32-peer WS storm + multi-room WAL stress
├── Engineering.md          # Systems design, diagrams, and architecture notes
├── results.md              # Full empirical metrics & derivations for every optimization
└── tests.md                # Comprehensive test report & findings
```

---

## Getting Started

### Prerequisites
- Node.js >= 18
- pnpm >= 9
- PostgreSQL (configured via `DATABASE_URL` and `DIRECT_URL` in `packages/db/.env`)

### Setup & Database Migration
```bash
pnpm install
pnpm --filter @repo/db exec prisma migrate deploy
pnpm build
```

### Run Locally
```bash
pnpm dev
```
- **Whiteboard Web App:** `http://localhost:3000`
- **HTTP Backend API:** `http://localhost:3001`
- **WebSocket CRDT Relay:** `ws://localhost:8080`

### Simulate a Concurrent Collaborator
With `ws-backend` running, open `http://localhost:3000/room/1` and run:
```bash
pnpm demo:peer 1
```

### Verify Build, Types, Lint, Tests & Benchmarks
```bash
pnpm build
pnpm check-types
pnpm lint
pnpm test
pnpm exec tsx scripts/benchmark.ts
pnpm stress
```

## License
MIT
