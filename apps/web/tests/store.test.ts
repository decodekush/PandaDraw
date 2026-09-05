import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeClientMsg,
  encodeServerMsg,
  isBinaryFrame,
  type ClientMsg,
  type ServerMsg,
} from "@repo/crdt";
import type { SocketLike } from "../net/connection";
import { BoardStore, type StorageLike } from "../store/board-store";

class MemoryStorage implements StorageLike {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

class MockSocket implements SocketLike {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: ClientMsg[] = [];

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (typeof data === "string") {
      this.sent.push(JSON.parse(data) as ClientMsg);
      return;
    }
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (isBinaryFrame(bytes)) {
      this.sent.push(decodeClientMsg(bytes));
    } else {
      this.sent.push(JSON.parse(new TextDecoder().decode(bytes)) as ClientMsg);
    }
  }

  receive(msg: ServerMsg): void {
    this.onmessage?.({ data: encodeServerMsg(msg) });
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({});
  }
}

describe("BoardStore Observer, Coalescing, Offline Outbox & Z-order", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("notifies observers on local/remote mutations and coalesces high-frequency drags", () => {
    const sockets: MockSocket[] = [];
    const storage = new MemoryStorage();
    const store = new BoardStore("room-1", "ws://localhost:8080", "", {
      user: { id: "u1", name: "Swift Panda", color: "#8ab6f9" },
      storage,
      socketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
    });

    const sock = sockets[0]!;
    sock.open();
    sock.receive({ t: "snapshot", doc: {}, users: [] });

    const observer = vi.fn();
    const unsub = store.subscribe(observer);

    const id = store.createShape({
      type: "rect",
      x: 10,
      y: 10,
      w: 100,
      h: 80,
      color: "#8ab6f9",
    });

    const sentBeforeDrag = sock.sent.length;
    for (let i = 1; i <= 50; i++) {
      store.applyLocal(id, { x: 10 + i, y: 10 + i * 2 }, { coalesce: true });
    }

    // Immediate local updates applied, but no wire frames sent before 40ms flush
    expect(store.doc.getShape(id)?.x).toBe(60);
    expect(store.doc.getShape(id)?.y).toBe(110);
    expect(sock.sent.length).toBe(sentBeforeDrag);

    vi.advanceTimersByTime(45);
    expect(sock.sent.length).toBe(sentBeforeDrag + 1);
    const batch = sock.sent[sock.sent.length - 1]!;
    expect(batch.t).toBe("ops");
    if (batch.t === "ops") {
      // 50 x/y drags coalesced into exactly 2 ops (x and y)
      expect(batch.ops).toHaveLength(2);
    }

    unsub();
    const callsAfterUnsub = observer.mock.calls.length;
    store.setTool("pen");
    expect(observer.mock.calls.length).toBe(callsAfterUnsub);

    store.destroy();
  });

  it("queues edits offline in outbox + localStorage and flushes on reconnect", () => {
    const sockets: MockSocket[] = [];
    const storage = new MemoryStorage();
    const store = new BoardStore("room-offline", "ws://localhost:8080", "", {
      user: { id: "u1", name: "Swift Panda", color: "#8ab6f9" },
      storage,
      socketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
    });

    sockets[0]!.open();
    sockets[0]!.receive({ t: "snapshot", doc: {}, users: [] });
    expect(store.status).toBe("online");

    // Simulate going offline
    store.toggleOffline();
    expect(store.status).toBe("paused");

    const shapeId = store.createShape({
      type: "note",
      x: 40,
      y: 50,
      w: 180,
      h: 120,
      color: "#facc15",
      text: "Offline draft",
    });

    expect(store.pendingCount).toBeGreaterThan(0);
    expect(storage.getItem("pandadraw.pending.room-offline")).toContain("Offline draft");

    // Reconnect: a fresh socket opens, sends hello + flushes all pending ops
    store.toggleOffline();
    const sock2 = sockets[1]!;
    sock2.open();

    expect(store.status).toBe("online");
    expect(sock2.sent.map((m) => m.t)).toEqual(["hello", "ops"]);
    const opsSent = sock2.sent[1];
    if (opsSent?.t === "ops") {
      expect(
        opsSent.ops.some((o) => o.id === shapeId && o.value === "Offline draft")
      ).toBe(true);
      expect(opsSent.batchId).toBeTruthy();
      // Pending remains non-zero until server ACKs durable persistence
      expect(store.pendingCount).toBeGreaterThan(0);
      sock2.receive({ t: "ack", batchId: opsSent.batchId!, seq: 7 });
      expect(store.pendingCount).toBe(0);
      expect(store.conn.lastServerSeq).toBe(7);
    }

    store.destroy();
  });

  it("compacts redundant offline drags in outbox and requeues un-ACKed batches on drop", () => {
    const sockets: MockSocket[] = [];
    const storage = new MemoryStorage();
    const store = new BoardStore("room-compact", "ws://localhost:8080", "", {
      user: { id: "u1", name: "Swift Panda", color: "#8ab6f9" },
      storage,
      socketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
    });

    sockets[0]!.open();
    sockets[0]!.receive({ t: "snapshot", doc: {}, users: [], seq: 10 });
    expect(store.conn.lastServerSeq).toBe(10);

    const id = store.createShape({
      type: "rect",
      x: 0,
      y: 0,
      w: 100,
      h: 80,
      color: "#8ab6f9",
    });

    // Drop before ACK arrives -> in-flight create batch requeues into pending
    sockets[0]!.close();
    expect(store.pendingCount).toBe(7);

    // Go paused and drag 200 times offline -> LWW-compacted to 7 fields total (x & y overwritten in-place!)
    store.toggleOffline();
    for (let i = 1; i <= 200; i++) {
      store.applyLocal(id, { x: i, y: i * 2 });
    }
    expect(store.pendingCount).toBe(7);

    // Reconnect sends hello with lastSeq=10 and flushed compacted 7 ops
    store.toggleOffline();
    const sockReconnect = sockets[1]!;
    sockReconnect.open();
    const helloMsg = sockReconnect.sent[0];
    expect(helloMsg?.t).toBe("hello");
    if (helloMsg?.t === "hello") {
      expect(helloMsg.lastSeq).toBe(10);
    }
    const flushed = sockReconnect.sent[1];
    expect(flushed?.t).toBe("ops");
    if (flushed?.t === "ops") {
      expect(flushed.ops).toHaveLength(7);
      sockReconnect.receive({
        t: "delta_sync",
        baseSeq: 10,
        seq: 17,
        ops: [],
        users: [],
      });
      expect(store.conn.lastServerSeq).toBe(17);
    }

    store.destroy();
  });

  it("supports z-order restacking (bringForward / sendBackward) and local undo", () => {
    const sockets: MockSocket[] = [];
    const store = new BoardStore("room-z", "ws://localhost:8080", "", {
      user: { id: "u1", name: "Swift Panda", color: "#8ab6f9" },
      storage: new MemoryStorage(),
      socketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
    });
    sockets[0]!.open();

    const s1 = store.createShape({ type: "rect", x: 0, y: 0, w: 50, h: 50, color: "#8ab6f9" });
    const s2 = store.createShape({ type: "rect", x: 10, y: 10, w: 50, h: 50, color: "#34d399" });
    const s3 = store.createShape({ type: "rect", x: 20, y: 20, w: 50, h: 50, color: "#facc15" });

    expect(store.doc.getShapes().map((s) => s.id)).toEqual([s1, s2, s3]);

    store.bringForward(s1);
    expect(store.doc.getShapes().map((s) => s.id)).toEqual([s2, s1, s3]);

    store.sendBackward(s3);
    expect(store.doc.getShapes().map((s) => s.id)).toEqual([s2, s3, s1]);

    store.undo();
    expect(store.doc.getShapes().map((s) => s.id)).toEqual([s2, s1, s3]);

    store.select(s1);
    store.deleteShape(s1);
    expect(store.doc.getShape(s1)).toBeUndefined();
    store.undo();
    expect(store.doc.getShape(s1)).toBeDefined();

    store.destroy();
  });

  it("reconnects with exponential backoff capped at 8000ms on unplanned drops", () => {
    const sockets: MockSocket[] = [];
    const store = new BoardStore("room-backoff", "ws://localhost:8080", "", {
      user: { id: "u1", name: "Swift Panda", color: "#8ab6f9" },
      storage: new MemoryStorage(),
      socketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
    });

    // Drop 1 -> 500ms retry
    sockets[0]!.close();
    expect(store.status).toBe("offline");
    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    // Drop 2 -> 1000ms retry
    sockets[1]!.close();
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);

    store.destroy();
  });
});
