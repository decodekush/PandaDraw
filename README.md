# PandaDraw

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A real-time collaborative whiteboard built on a **hand-rolled Conflict-Free Replicated Data Type (CRDT)** using **LWW-Maps**, **Lamport Clocks**, **Fractional Indexing**, **Observer-driven state management**, and **polymorphic OOP canvas entities**.

---

## Overview

PandaDraw synchronizes spatial canvas objects (freehand pen paths, rectangles, ellipses, sticky notes) concurrently across distributed clients without a central conflict arbiter:

- **Custom LWW-Map CRDT (`@repo/crdt`)**: Per-field Last-Writer-Wins registers with Lamport timestamps, deterministic site-ID tie-breaking, and soft-delete tombstones.
- **Observer Pattern**: Typed `Subject` / `Observer` notifications inside `WhiteboardDoc` and `BoardStore` (`useSyncExternalStore`).
- **Polymorphic Canvas Entities**: `CanvasEntity` abstract hierarchy (`RectEntity`, `EllipseEntity`, `PenEntity`, `NoteEntity`) encapsulating rendering, hit testing, and transform bounds.
- **Base-62 Fractional Indexing**: Deterministic z-ordering (`[`, `]`, bring forward / send backward) without renumbering neighboring shapes.
- **Offline-First Resilience**: Local `localStorage` document cache, persistent offline outbox, 40ms `(shape, field)` op coalescing, and exponential backoff reconnect.
- **PostgreSQL Persistence**: Users, rooms, and CRDT board snapshots persisted via Prisma ORM (`@repo/db`).

---

## Monorepo Architecture

```text
PandaDraw/
├── packages/
│   ├── crdt/               # @repo/crdt: Custom CRDT engine, Lamport clock, fractional index, Subject/Observer
│   ├── db/                 # @repo/db: Prisma client, schema & PostgreSQL migrations
│   ├── common/             # @repo/common: Shared Zod validation schemas
│   ├── backend-common/     # @repo/backend-common: Shared port & JWT configuration
│   ├── ui/                 # @repo/ui: Shared UI primitives (Button, Panel, Badge)
│   ├── eslint-config/      # Shared ESLint configurations
│   └── typescript-config/  # Shared TypeScript configurations
├── apps/
│   ├── web/                # Next.js 16 collaborative canvas & auth web app (port 3000)
│   ├── http-backend/       # Express 5 REST API (salted scrypt auth, rooms, board metadata; port 3001)
│   └── ws-backend/         # WebSocket CRDT relay + PostgreSQL persistence (port 8080)
└── scripts/
    └── demo-peer.ts        # Headless multiplayer peer simulator
```

---

## Getting Started

### Prerequisites
- Node.js >= 18
- pnpm >= 9
- PostgreSQL (configured via `DATABASE_URL` / `DIRECT_URL` in `packages/db/.env`)

### Installation & Build
```bash
pnpm install
pnpm --filter @repo/db exec prisma migrate deploy
pnpm build
```

### Development
```bash
pnpm dev
```
- **Web App**: `http://localhost:3000`
- **HTTP API**: `http://localhost:3001`
- **WebSocket Relay**: `ws://localhost:8080`

### Simulate a Multiplayer Peer
With `ws-backend` running, launch a headless peer in another terminal:
```bash
pnpm demo:peer 1
```

### Checks & Tests
```bash
pnpm check-types
pnpm lint
pnpm test
```

## License
MIT
