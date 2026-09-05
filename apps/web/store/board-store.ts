import { Subject, WhiteboardDoc, keyBetween } from "@repo/crdt";
import type { CursorPos, Op, Shape, UserInfo } from "@repo/crdt";
import {
  Connection,
  type ConnStatus,
  type SocketFactory,
} from "../net/connection";

export type Tool = "select" | "pen" | "rect" | "ellipse" | "note";

export interface Peer extends UserInfo {
  cursor: CursorPos | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface BoardStoreOptions {
  user?: UserInfo;
  storage?: StorageLike | null;
  socketFactory?: SocketFactory;
  autoConnect?: boolean;
}

export const COLOR_CHOICES = [
  "#8ab6f9",
  "#34d399",
  "#f4a261",
  "#e76f51",
  "#c084fc",
  "#f472b6",
  "#facc15",
  "#2dd4bf",
];

const ADJECTIVES = [
  "Swift",
  "Calm",
  "Bold",
  "Bright",
  "Quiet",
  "Lucky",
  "Clever",
  "Merry",
];
const ANIMALS = [
  "Panda",
  "Otter",
  "Heron",
  "Fox",
  "Lynx",
  "Crane",
  "Badger",
  "Osprey",
];

const KEY_USER = "pandadraw.user";

interface UndoEntry {
  id: string;
  field: string;
  value: unknown;
}

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function loadUser(storage: StorageLike | null): UserInfo {
  if (storage) {
    try {
      const raw = storage.getItem(KEY_USER);
      if (raw) return JSON.parse(raw) as UserInfo;
    } catch {
      // Fall through to generate a fresh identity
    }
  }
  const user: UserInfo = {
    id:
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID().slice(0, 8)
        : `user-${Math.random().toString(36).slice(2, 8)}`,
    name: `${ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)]} ${
      ANIMALS[Math.floor(Math.random() * ANIMALS.length)]
    }`,
    color: COLOR_CHOICES[Math.floor(Math.random() * COLOR_CHOICES.length)]!,
  };
  if (storage) {
    try {
      storage.setItem(KEY_USER, JSON.stringify(user));
    } catch {
      // Ignore quota / private browsing errors
    }
  }
  return user;
}

/**
 * Stateful collaborative board controller built around the Observer pattern.
 * Subscribes to CRDT document mutations and manages UI state, local undo,
 * operation coalescing, outbox persistence, and WebSocket synchronization.
 */
export class BoardStore {
  readonly roomId: string;
  readonly user: UserInfo;
  readonly doc: WhiteboardDoc;
  readonly conn: Connection;
  peers = new Map<string, Peer>();
  tool: Tool = "select";
  color = COLOR_CHOICES[0]!;
  selection: string | null = null;
  status: ConnStatus = "connecting";

  private version = 0;
  private readonly subject = new Subject<void>();
  private readonly storage: StorageLike | null;
  private readonly unsubscribeDoc: () => void;
  private undoStack: UndoEntry[][] = [];
  private coalesced = new Map<string, Op>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCursorSent = 0;

  constructor(
    roomId: string,
    wsUrl: string,
    token = "",
    options: BoardStoreOptions = {}
  ) {
    this.roomId = roomId;
    this.storage =
      options.storage !== undefined ? options.storage : defaultStorage();
    this.user = options.user ?? loadUser(this.storage);
    this.doc = new WhiteboardDoc(this.user.id);

    this.unsubscribeDoc = this.doc.subscribe((event) => {
      if (event.source !== "local") {
        this.scheduleSave();
        this.notify();
      }
    });

    const keyDoc = `pandadraw.doc.${roomId}`;
    const keyPending = `pandadraw.pending.${roomId}`;
    const keySeq = `pandadraw.seq.${roomId}`;

    if (this.storage) {
      try {
        const cached = this.storage.getItem(keyDoc);
        if (cached) this.doc.merge(JSON.parse(cached));
      } catch {
        // Ignore corrupt local cache
      }
    }

    let pending: Op[] = [];
    let lastSeq = 0;
    if (this.storage) {
      try {
        pending = JSON.parse(this.storage.getItem(keyPending) ?? "[]") as Op[];
      } catch {
        pending = [];
      }
      try {
        const rawSeq = Number(this.storage.getItem(keySeq) ?? "0");
        if (Number.isFinite(rawSeq) && rawSeq > 0) lastSeq = rawSeq;
      } catch {
        lastSeq = 0;
      }
    }

    this.conn = new Connection(
      wsUrl,
      roomId,
      this.user,
      token,
      pending,
      options.socketFactory,
      lastSeq
    );
    this.conn.onAck = () => {
      this.persistPending();
      this.persistSeq();
      this.notify();
    };
    this.conn.onStatus = (s) => {
      this.status = s;
      this.persistPending();
      this.notify();
    };
    this.conn.onMessage = (msg) => {
      switch (msg.t) {
        case "snapshot":
          this.doc.merge(msg.doc);
          for (const u of msg.users) {
            if (u.id !== this.user.id && !this.peers.has(u.id)) {
              this.peers.set(u.id, { ...u, cursor: null });
            }
          }
          this.persistSeq();
          this.scheduleSave();
          this.notify();
          break;
        case "delta_sync":
          this.doc.applyAll(msg.ops, "remote");
          for (const u of msg.users) {
            if (u.id !== this.user.id && !this.peers.has(u.id)) {
              this.peers.set(u.id, { ...u, cursor: null });
            }
          }
          this.persistSeq();
          this.scheduleSave();
          this.notify();
          break;
        case "ops":
          this.doc.applyAll(msg.ops, "remote");
          this.persistSeq();
          break;
        case "ack":
          break;
        case "presence":
          if (msg.user.id !== this.user.id) {
            this.peers.set(msg.user.id, { ...msg.user, cursor: msg.cursor });
            this.notify();
          }
          break;
        case "leave":
          this.peers.delete(msg.userId);
          this.notify();
          break;
      }
    };

    if (options.autoConnect !== false) {
      this.conn.connect();
    }
  }

  destroy(): void {
    this.flush();
    this.saveNow();
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.unsubscribeDoc();
    this.conn.destroy();
    this.subject.clear();
  }

  // --- Observer subscription ---

  subscribe = (fn: () => void): (() => void) => {
    return this.subject.subscribe(fn);
  };

  getVersion = (): number => this.version;

  private notify(): void {
    this.version++;
    this.subject.notify();
  }

  // --- Edits ---

  /**
   * Apply a local edit and broadcast it. `coalesce` batches high-frequency
   * gesture updates (drag/draw) so the network sees ~25 msg/s while the local
   * canvas updates every pointer event.
   */
  applyLocal(
    id: string,
    fields: Record<string, unknown>,
    opts: { coalesce?: boolean } = {}
  ): void {
    const ops = this.doc.set(id, fields);
    if (opts.coalesce) {
      for (const op of ops) this.coalesced.set(`${op.id}::${op.field}`, op);
      if (this.flushTimer === null) {
        this.flushTimer = setTimeout(() => this.flush(), 40);
      }
    } else {
      this.flush();
      this.conn.sendOps(ops);
      this.persistPending();
    }
    this.scheduleSave();
    this.notify();
  }

  flush(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.coalesced.size === 0) return;
    this.conn.sendOps([...this.coalesced.values()]);
    this.coalesced.clear();
    this.persistPending();
  }

  createShape(partial: Omit<Shape, "id" | "z">): string {
    const id =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID().slice(0, 12)
        : `shape-${Math.random().toString(36).slice(2, 10)}`;
    const z = keyBetween(this.doc.maxZ(), null);
    this.applyLocal(id, { ...partial, z });
    return id;
  }

  deleteShape(id: string): void {
    this.pushUndo([
      {
        id,
        field: "deleted",
        value: this.doc.getField(id, "deleted") ?? false,
      },
    ]);
    this.applyLocal(id, { deleted: true });
    if (this.selection === id) this.selection = null;
    this.notify();
  }

  // --- Z-order fractional indexing ---

  bringForward(id: string): void {
    const shapes = this.doc.getShapes();
    const idx = shapes.findIndex((s) => s.id === id);
    if (idx === -1 || idx === shapes.length - 1) return;
    const next = shapes[idx + 1]!;
    const afterNext = shapes[idx + 2] ?? null;
    const newZ = keyBetween(next.z, afterNext ? afterNext.z : null);
    this.pushUndo(this.snapshotFields(id, ["z"]));
    this.applyLocal(id, { z: newZ });
  }

  sendBackward(id: string): void {
    const shapes = this.doc.getShapes();
    const idx = shapes.findIndex((s) => s.id === id);
    if (idx <= 0) return;
    const prev = shapes[idx - 1]!;
    const beforePrev = shapes[idx - 2] ?? null;
    const newZ = keyBetween(beforePrev ? beforePrev.z : null, prev.z);
    this.pushUndo(this.snapshotFields(id, ["z"]));
    this.applyLocal(id, { z: newZ });
  }

  // --- Undo ---

  pushUndo(entries: UndoEntry[]): void {
    this.undoStack.push(entries);
    if (this.undoStack.length > 100) this.undoStack.shift();
  }

  snapshotFields(id: string, fields: string[]): UndoEntry[] {
    return fields.map((f) => ({
      id,
      field: f,
      value: this.doc.getField(id, f),
    }));
  }

  undo(): void {
    const entries = this.undoStack.pop();
    if (!entries) return;
    for (const e of entries) {
      this.applyLocal(e.id, { [e.field]: e.value });
    }
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  // --- UI state ---

  setTool(tool: Tool): void {
    this.tool = tool;
    if (tool !== "select") this.selection = null;
    this.notify();
  }

  setColor(color: string): void {
    this.color = color;
    if (this.selection) {
      this.pushUndo(this.snapshotFields(this.selection, ["color"]));
      this.applyLocal(this.selection, { color });
    }
    this.notify();
  }

  select(id: string | null): void {
    this.selection = id;
    this.notify();
  }

  sendCursor(pos: CursorPos | null): void {
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    if (pos !== null && now - this.lastCursorSent < 33) return;
    this.lastCursorSent = now;
    this.conn.sendPresence(pos);
  }

  toggleOffline(): void {
    if (!this.conn.paused) {
      this.flush();
    }
    this.conn.setPaused(!this.conn.paused);
    this.persistPending();
    this.notify();
  }

  get pendingCount(): number {
    return this.conn.pending.length + this.coalesced.size;
  }

  // --- Persistence ---

  private scheduleSave(): void {
    if (!this.storage || this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 300);
  }

  private saveNow(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(
        `pandadraw.doc.${this.roomId}`,
        JSON.stringify(this.doc.serialize())
      );
    } catch {
      // Storage unavailable
    }
    this.persistPending();
  }

  private persistPending(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(
        `pandadraw.pending.${this.roomId}`,
        JSON.stringify(this.conn.pending)
      );
    } catch {
      // Storage unavailable
    }
  }

  private persistSeq(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(
        `pandadraw.seq.${this.roomId}`,
        String(this.conn.lastServerSeq)
      );
    } catch {
      // Storage unavailable
    }
  }
}
