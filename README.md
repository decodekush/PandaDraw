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

## Documentation

- **[`Engineering.md`](./Engineering.md)** — Deep systems architecture, Mermaid sequence & class diagrams, binary frame layout, WAL group-commit derivations, engineering trade-offs, and verified before/after benchmarks.
- **[`tests.md`](./tests.md)** — Unit, integration, and chaos testing matrix (52 tests across 10 files) and diagnostic bottleneck resolution log.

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
│   └── benchmark.ts        # Quantitative before/after systems benchmark suite
├── Engineering.md          # Systems design, diagrams, and benchmark analysis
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

### Verify Build, Types, Lint & Tests
```bash
pnpm build
pnpm check-types
pnpm lint
pnpm test
```

## License
MIT
