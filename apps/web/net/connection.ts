import type { ClientMsg, CursorPos, Op, ServerMsg, UserInfo } from "@repo/crdt";

export type ConnStatus = "connecting" | "online" | "offline" | "paused";

export interface SocketLike {
  readonly readyState: number;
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
 * Persistent WebSocket client with an offline outbox, exponential backoff
 * reconnect, and room-scoped multiplexing.
 */
export class Connection {
  pending: Op[];
  paused = false;
  status: ConnStatus = "connecting";
  onMessage: (msg: ServerMsg) => void = () => {};
  onStatus: (s: ConnStatus) => void = () => {};

  private ws: SocketLike | null = null;
  private retryDelay = 500;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private isDestroyed = false;

  constructor(
    private readonly wsUrl: string,
    private readonly roomId: string,
    private readonly user: UserInfo,
    private readonly token: string = "",
    pending: Op[] = [],
    private readonly socketFactory: SocketFactory = (url) =>
      new WebSocket(url) as unknown as SocketLike
  ) {
    this.pending = pending;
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
      this.ws = ws;

      ws.onopen = () => {
        if (this.isDestroyed) {
          ws.close();
          return;
        }
        this.retryDelay = 500;
        this.send({ t: "hello", user: this.user, roomId: this.roomId });

        if (this.pending.length > 0) {
          this.send({ t: "ops", ops: this.pending, roomId: this.roomId });
          this.pending = [];
        }
        this.setStatus("online");
      };

      ws.onmessage = (ev) => {
        try {
          const raw =
            typeof ev.data === "string"
              ? ev.data
              : new TextDecoder().decode(ev.data as ArrayBuffer);
          const parsed = JSON.parse(raw) as ServerMsg;
          this.onMessage(parsed);
        } catch {
          // Ignore malformed frames
        }
      };

      ws.onclose = () => {
        this.ws = null;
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

  sendOps(ops: Op[]): void {
    if (ops.length === 0) return;
    if (!this.paused && this.ws?.readyState === WS_OPEN) {
      this.send({ t: "ops", ops, roomId: this.roomId });
    } else {
      this.pending.push(...ops);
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
          this.ws.send(
            JSON.stringify({ type: "leave_room", roomId: this.roomId })
          );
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
      this.ws.send(JSON.stringify(msg));
    }
  }

  private setStatus(s: ConnStatus): void {
    if (s === this.status) return;
    this.status = s;
    this.onStatus(s);
  }
}
