import {
  compareTs,
  decodeServerMsg,
  encodeClientMsg,
  isBinaryFrame,
  type ClientMsg,
  type CursorPos,
  type Op,
  type ServerMsg,
  type UserInfo,
} from "@repo/crdt";

export type ConnStatus = "connecting" | "online" | "offline" | "paused";

export interface SocketLike {
  readonly readyState: number;
  binaryType?: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(): void;
}

export type SocketFactory = (url: string) => SocketLike;

const WS_OPEN = 1;

/**
 * LWW-aware outbox compaction: keeps only the highest-timestamp op per `(id, field)`.
 */
function mergeOpsIntoMap(map: Map<string, Op>, ops: readonly Op[]): void {
  for (const op of ops) {
    const key = `${op.id}::${op.field}`;
    const existing = map.get(key);
    if (!existing || compareTs(op.ts, existing.ts) > 0) {
      map.set(key, op);
    }
  }
}

/**
 * Persistent WebSocket client with:
 * - Binary wire framing
 * - LWW-compacted offline outbox (`pendingMap`)
 * - In-flight batch ACK tracking & safe retry on drop
 * - Server sequence (`lastServerSeq`) cursor for delta-only reconnect sync
 */
export class Connection {
  paused = false;
  status: ConnStatus = "connecting";
  lastServerSeq: number;
  onMessage: (msg: ServerMsg) => void = () => {};
  onStatus: (s: ConnStatus) => void = () => {};
  onAck: (seq: number) => void = () => {};

  private readonly pendingMap = new Map<string, Op>();
  private readonly inFlight = new Map<string, Op[]>();
  private batchCounter = 0;
  private ws: SocketLike | null = null;
  private retryDelay = 500;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private isDestroyed = false;

  constructor(
    private readonly wsUrl: string,
    private readonly roomId: string,
    private readonly user: UserInfo,
    private readonly token: string = "",
    initialPending: Op[] = [],
    private readonly socketFactory: SocketFactory = (url) =>
      new WebSocket(url) as unknown as SocketLike,
    initialLastSeq = 0
  ) {
    mergeOpsIntoMap(this.pendingMap, initialPending);
    this.lastServerSeq = initialLastSeq;
  }

  /** Un-ACKed + offline-queued ops (LWW-compacted). */
  get pending(): Op[] {
    const merged = new Map<string, Op>(this.pendingMap);
    for (const batch of this.inFlight.values()) {
      mergeOpsIntoMap(merged, batch);
    }
    return [...merged.values()];
  }

  connect(): void {
    if (this.paused || this.isDestroyed) return;

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const tokenQuery = this.token
      ? `?token=${encodeURIComponent(this.token)}`
      : "";
    const url = `${this.wsUrl}${tokenQuery}`;

    try {
      const ws = this.socketFactory(url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      ws.onopen = () => {
        if (this.isDestroyed) {
          ws.close();
          return;
        }
        this.retryDelay = 500;
        this.send({
          t: "hello",
          user: this.user,
          roomId: this.roomId,
          lastSeq: this.lastServerSeq,
          binary: true,
        });

        this.flushOutbox();
        this.setStatus("online");
      };

      ws.onmessage = (ev) => {
        try {
          let parsed: ServerMsg;
          if (typeof ev.data === "string") {
            parsed = JSON.parse(ev.data) as ServerMsg;
          } else {
            const bytes =
              ev.data instanceof Uint8Array
                ? ev.data
                : new Uint8Array(ev.data as ArrayBuffer);
            parsed = isBinaryFrame(bytes)
              ? decodeServerMsg(bytes)
              : (JSON.parse(new TextDecoder().decode(bytes)) as ServerMsg);
          }

          if (parsed.t === "ack") {
            this.inFlight.delete(parsed.batchId);
            this.lastServerSeq = Math.max(this.lastServerSeq, parsed.seq);
            this.onAck(this.lastServerSeq);
          } else if (parsed.t === "snapshot") {
            if (typeof parsed.seq === "number") {
              this.lastServerSeq = parsed.seq;
            }
          } else if (parsed.t === "delta_sync") {
            this.lastServerSeq = Math.max(this.lastServerSeq, parsed.seq);
          } else if (parsed.t === "ops" && typeof parsed.seq === "number") {
            this.lastServerSeq = Math.max(this.lastServerSeq, parsed.seq);
          }

          this.onMessage(parsed);
        } catch {
          // Ignore malformed frames
        }
      };

      ws.onclose = () => {
        this.ws = null;
        // Requeue any un-ACKed in-flight batches into compacted outbox
        for (const batch of this.inFlight.values()) {
          mergeOpsIntoMap(this.pendingMap, batch);
        }
        this.inFlight.clear();

        if (this.isDestroyed) return;

        if (this.paused) {
          this.setStatus("paused");
          return;
        }

        this.setStatus("offline");
        this.reconnectTimer = setTimeout(() => {
          this.connect();
        }, this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, 8000);
      };

      ws.onerror = () => {
        ws.close();
      };
    } catch {
      this.setStatus("offline");
    }
  }

  private flushOutbox(): void {
    if (this.pendingMap.size === 0 || this.ws?.readyState !== WS_OPEN) return;
    const ops = [...this.pendingMap.values()];
    this.pendingMap.clear();
    const batchId = `b-${++this.batchCounter}`;
    this.inFlight.set(batchId, ops);
    this.send({ t: "ops", ops, roomId: this.roomId, batchId });
  }

  sendOps(ops: Op[]): void {
    if (ops.length === 0) return;
    if (!this.paused && this.ws?.readyState === WS_OPEN) {
      const batchId = `b-${++this.batchCounter}`;
      this.inFlight.set(batchId, ops);
      this.send({ t: "ops", ops, roomId: this.roomId, batchId });
    } else {
      mergeOpsIntoMap(this.pendingMap, ops);
    }
  }

  sendPresence(cursor: CursorPos | null): void {
    if (!this.paused && this.ws?.readyState === WS_OPEN) {
      this.send({ t: "presence", cursor, roomId: this.roomId });
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      if (this.reconnectTimer !== null) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.ws) {
        this.ws.close();
      } else {
        this.setStatus("paused");
      }
    } else {
      this.retryDelay = 500;
      this.setStatus("connecting");
      this.connect();
    }
  }

  destroy(): void {
    this.isDestroyed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      if (this.ws.readyState === WS_OPEN) {
        try {
          this.send({ t: "leave_room", roomId: this.roomId });
        } catch {
          // Ignore send errors during teardown
        }
      }
      this.ws.close();
      this.ws = null;
    }
  }

  private send(msg: ClientMsg): void {
    if (this.ws?.readyState === WS_OPEN) {
      this.ws.send(encodeClientMsg(msg));
    }
  }

  private setStatus(s: ConnStatus): void {
    if (s === this.status) return;
    this.status = s;
    this.onStatus(s);
  }
}
