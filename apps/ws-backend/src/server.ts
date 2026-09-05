import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { WebSocket, WebSocketServer } from "ws";
import {
  JWT_SECRET,
  SNAPSHOT_INTERVAL_OPS,
} from "@repo/backend-common/config";
import {
  WhiteboardDoc,
  decodeClientMsg,
  encodeServerMsg,
  isBinaryFrame,
} from "@repo/crdt";
import type { ClientMsg, CursorPos, Op, ServerMsg, UserInfo } from "@repo/crdt";
import {
  InMemoryBoardStorage,
  type BoardStorage,
  type SequencedOp,
} from "./storage";

export interface WsServerOptions {
  port?: number;
  storage?: BoardStorage;
  jwtSecret?: string;
  snapshotIntervalOps?: number;
  walRetentionOps?: number;
  walGroupCommitMs?: number;
}

export interface WhiteboardWsServer {
  wss: WebSocketServer;
  getPort(): number;
  getRoomDoc(roomId: string): WhiteboardDoc | undefined;
  getRoomSeq(roomId: string): number;
  checkpointRoom(roomId: string): Promise<void>;
  flushAll(): Promise<void>;
  close(): Promise<void>;
}

interface ClientSession {
  ws: WebSocket;
  user: UserInfo | null;
  rooms: Set<string>;
  tokenUserId: string | null;
  prefersBinary: boolean;
  queue: Promise<void>;
}

interface PendingAck {
  ws: WebSocket;
  batchId: string;
  seq: number;
}

interface RoomRuntime {
  doc: WhiteboardDoc;
  latestSeq: number;
  snapshotSeq: number;
  opsSinceSnapshot: number;
  pendingWal: SequencedOp[];
  pendingAcks: PendingAck[];
  walFlushTimer: ReturnType<typeof setTimeout> | null;
  checkpointInFlight: boolean;
  persistQueue: Promise<void>;
}

function verifyToken(token: string, jwtSecret: string): string | null {
  try {
    const decoded = jwt.verify(token, jwtSecret);
    if (typeof decoded === "string" || !decoded.userId) return null;
    return String(decoded.userId);
  } catch {
    return null;
  }
}

function isValidOp(raw: unknown): raw is Op {
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Partial<Op>;
  return (
    typeof o.id === "string" &&
    typeof o.field === "string" &&
    o.ts !== undefined &&
    typeof o.ts === "object" &&
    o.ts !== null &&
    typeof o.ts.c === "number" &&
    Number.isFinite(o.ts.c) &&
    typeof o.ts.site === "string"
  );
}

export function createWhiteboardWsServer(
  options: WsServerOptions = {}
): WhiteboardWsServer {
  const port = options.port ?? 8080;
  const storage = options.storage ?? new InMemoryBoardStorage();
  const jwtSecret = options.jwtSecret ?? JWT_SECRET;
  const snapshotIntervalOps =
    options.snapshotIntervalOps ?? SNAPSHOT_INTERVAL_OPS;
  const walRetentionOps = options.walRetentionOps ?? 500;
  const walGroupCommitMs = options.walGroupCommitMs ?? 5;

  const wss = new WebSocketServer({ port });

  const sessions = new Map<WebSocket, ClientSession>();
  const rooms = new Map<string, RoomRuntime>();
  const loadingRooms = new Map<string, Promise<RoomRuntime>>();
  const roomUsers = new Map<string, Map<WebSocket, UserInfo>>();

  async function getOrCreateRoom(roomId: string): Promise<RoomRuntime> {
    const existing = rooms.get(roomId);
    if (existing) return existing;

    const inflight = loadingRooms.get(roomId);
    if (inflight) return inflight;

    const loader = (async () => {
      const doc = new WhiteboardDoc(`server-${roomId}`);
      let latestSeq = 0;
      let snapshotSeq = 0;
      try {
        const state = await storage.loadRoomState(roomId);
        if (state.snapshot) {
          doc.merge(state.snapshot);
        }
        if (state.tailOps.length > 0) {
          doc.applyAll(
            state.tailOps.map((e) => e.op),
            "merge"
          );
        }
        snapshotSeq = state.snapshotSeq;
        latestSeq = state.latestSeq;
      } catch (err) {
        console.error(`[ws] Failed to load room ${roomId} WAL state:`, err);
      }

      const runtime: RoomRuntime = {
        doc,
        latestSeq,
        snapshotSeq,
        opsSinceSnapshot: Math.max(0, latestSeq - snapshotSeq),
        pendingWal: [],
        pendingAcks: [],
        walFlushTimer: null,
        checkpointInFlight: false,
        persistQueue: Promise.resolve(),
      };
      rooms.set(roomId, runtime);
      loadingRooms.delete(roomId);
      return runtime;
    })();

    loadingRooms.set(roomId, loader);
    return loader;
  }

  function enqueuePersist(roomId: string, fn: () => Promise<void>): Promise<void> {
    const runtime = rooms.get(roomId);
    if (!runtime) return Promise.resolve();
    runtime.persistQueue = runtime.persistQueue
      .then(fn)
      .catch((err) => {
        console.error(`[ws] WAL persistence error in room ${roomId}:`, err);
      });
    return runtime.persistQueue;
  }

  async function drainWal(roomId: string): Promise<void> {
    const runtime = rooms.get(roomId);
    if (!runtime) return;
    if (runtime.walFlushTimer !== null) {
      clearTimeout(runtime.walFlushTimer);
      runtime.walFlushTimer = null;
    }
    if (runtime.pendingWal.length === 0 && runtime.pendingAcks.length === 0) {
      return;
    }

    const batch = runtime.pendingWal.splice(0);
    const acks = runtime.pendingAcks.splice(0);
    await enqueuePersist(roomId, async () => {
      if (batch.length > 0) {
        await storage.appendOps(roomId, batch);
      }
      for (const item of acks) {
        send(item.ws, {
          t: "ack",
          batchId: item.batchId,
          seq: item.seq,
          roomId,
        });
      }
    });

    if (
      runtime.opsSinceSnapshot >= snapshotIntervalOps &&
      !runtime.checkpointInFlight
    ) {
      void checkpointRoom(roomId);
    }
  }

  function scheduleWalFlush(roomId: string): void {
    const runtime = rooms.get(roomId);
    if (!runtime || runtime.walFlushTimer !== null) return;
    runtime.walFlushTimer = setTimeout(() => {
      runtime.walFlushTimer = null;
      void drainWal(roomId);
    }, walGroupCommitMs);
  }

  async function checkpointRoom(roomId: string): Promise<void> {
    const runtime = rooms.get(roomId);
    if (!runtime || runtime.checkpointInFlight) return;
    runtime.checkpointInFlight = true;
    try {
      await drainWal(roomId);
      if (runtime.opsSinceSnapshot === 0) return;
      const seqToCheckpoint = runtime.latestSeq;
      const snapshot = runtime.doc.serialize();
      await enqueuePersist(roomId, async () => {
        await storage.saveCheckpoint(
          roomId,
          seqToCheckpoint,
          snapshot,
          walRetentionOps
        );
        runtime.snapshotSeq = Math.max(runtime.snapshotSeq, seqToCheckpoint);
        runtime.opsSinceSnapshot = Math.max(
          0,
          runtime.latestSeq - runtime.snapshotSeq
        );
      });
    } finally {
      runtime.checkpointInFlight = false;
    }
  }

  function send(ws: WebSocket, msg: ServerMsg) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const session = sessions.get(ws);
    if (session?.prefersBinary) {
      ws.send(encodeServerMsg(msg), { binary: true });
    } else {
      ws.send(JSON.stringify(msg));
    }
  }

  function broadcastToRoom(
    roomId: string,
    from: WebSocket | null,
    msg: ServerMsg
  ) {
    const usersInRoom = roomUsers.get(roomId);
    if (!usersInRoom) return;

    let jsonData: string | null = null;
    let binData: Uint8Array | null = null;
    for (const client of usersInRoom.keys()) {
      if (client !== from && client.readyState === WebSocket.OPEN) {
        const session = sessions.get(client);
        if (session?.prefersBinary) {
          binData ??= encodeServerMsg(msg);
          client.send(binData, { binary: true });
        } else {
          jsonData ??= JSON.stringify(msg);
          client.send(jsonData);
        }
      }
    }
  }

  function removeUserFromRoom(ws: WebSocket, roomId: string) {
    const usersInRoom = roomUsers.get(roomId);
    if (!usersInRoom) return;

    const user = usersInRoom.get(ws);
    usersInRoom.delete(ws);

    if (user) {
      broadcastToRoom(roomId, null, {
        t: "leave",
        userId: user.id,
        roomId,
      });
    }

    if (usersInRoom.size === 0) {
      roomUsers.delete(roomId);
      void checkpointRoom(roomId);
    }
  }

  wss.on("connection", (ws, request) => {
    const url = request.url ?? "";
    const queryString = url.includes("?") ? (url.split("?")[1] ?? "") : "";
    const queryParams = new URLSearchParams(queryString);
    const token = queryParams.get("token") ?? "";
    let tokenUserId: string | null = null;

    if (token) {
      tokenUserId = verifyToken(token, jwtSecret);
      if (!tokenUserId) {
        ws.close(4001, "Invalid authentication token");
        return;
      }
    }

    const session: ClientSession = {
      ws,
      user: null,
      rooms: new Set<string>(),
      tokenUserId,
      prefersBinary: false,
      queue: Promise.resolve(),
    };
    sessions.set(ws, session);

    ws.on("message", (raw, isBinary) => {
      session.queue = session.queue.then(async () => {
        let msg: ClientMsg | null = null;
        let legacyType: string | null = null;
        let legacyRaw: Record<string, unknown> | null = null;

        try {
          if (isBinary) {
            const bytes =
              raw instanceof Uint8Array
                ? raw
                : Array.isArray(raw)
                  ? Buffer.concat(raw)
                  : new Uint8Array(raw as ArrayBuffer);
            if (isBinaryFrame(bytes)) {
              session.prefersBinary = true;
              msg = decodeClientMsg(bytes);
            }
          } else {
            const rawObj = JSON.parse(String(raw)) as Record<string, unknown>;
            legacyRaw = rawObj;
            legacyType = String(rawObj.t ?? rawObj.type ?? "");
            if (rawObj.binary === true) session.prefersBinary = true;
          }
        } catch {
          return;
        }

        const t = msg ? msg.t : legacyType;

        if (t === "hello" || t === "join_room") {
          const helloMsg = msg?.t === "hello" ? msg : null;
          const roomId = String(
            helloMsg?.roomId ?? legacyRaw?.roomId ?? "default"
          );
          const rawUser =
            helloMsg?.user ?? (legacyRaw?.user as Partial<UserInfo> | undefined);
          if (helloMsg?.binary) session.prefersBinary = true;
          const lastSeq = Number(
            helloMsg?.lastSeq ?? legacyRaw?.lastSeq ?? 0
          );

          const user: UserInfo = {
            id:
              rawUser?.id ||
              session.tokenUserId ||
              `user-${Math.random().toString(36).slice(2, 9)}`,
            name:
              rawUser?.name ||
              (session.tokenUserId
                ? `User ${session.tokenUserId.slice(0, 5)}`
                : "Collaborator"),
            color: rawUser?.color || "#8ab6f9",
          };

          session.user = user;
          session.rooms.add(roomId);

          let usersInRoom = roomUsers.get(roomId);
          if (!usersInRoom) {
            usersInRoom = new Map<WebSocket, UserInfo>();
            roomUsers.set(roomId, usersInRoom);
          }
          usersInRoom.set(ws, user);

          const runtime = await getOrCreateRoom(roomId);
          await drainWal(roomId);
          await runtime.persistQueue;
          if (ws.readyState !== WebSocket.OPEN) return;

          const otherUsers = [...usersInRoom.values()].filter(
            (u) => u.id !== user.id
          );

          // Sequence-based delta catch-up: eliminate full snapshot resyncs on reconnect
          let sentDelta = false;
          if (lastSeq > 0 && lastSeq <= runtime.latestSeq) {
            if (lastSeq === runtime.latestSeq) {
              send(ws, {
                t: "delta_sync",
                baseSeq: lastSeq,
                seq: runtime.latestSeq,
                ops: [],
                users: otherUsers,
                roomId,
              });
              sentDelta = true;
            } else {
              const delta = await storage.loadOpsSince(roomId, lastSeq);
              if (delta.complete && ws.readyState === WebSocket.OPEN) {
                send(ws, {
                  t: "delta_sync",
                  baseSeq: lastSeq,
                  seq: runtime.latestSeq,
                  ops: delta.ops.map((e) => e.op),
                  users: otherUsers,
                  roomId,
                });
                sentDelta = true;
              }
            }
          }

          if (!sentDelta && ws.readyState === WebSocket.OPEN) {
            send(ws, {
              t: "snapshot",
              doc: runtime.doc.serialize(),
              users: otherUsers,
              roomId,
              seq: runtime.latestSeq,
            });
          }

          broadcastToRoom(roomId, ws, {
            t: "presence",
            user,
            cursor: null,
            roomId,
          });
          return;
        }

        if (t === "ops") {
          const opsMsg = msg?.t === "ops" ? msg : null;
          const roomId = String(
            opsMsg?.roomId ??
              legacyRaw?.roomId ??
              [...session.rooms][0] ??
              "default"
          );
          const batchId =
            opsMsg?.batchId ??
            (typeof legacyRaw?.batchId === "string"
              ? legacyRaw.batchId
              : undefined);
          const rawOps = opsMsg ? opsMsg.ops : legacyRaw?.ops;
          if (!Array.isArray(rawOps) || rawOps.length === 0) return;

          const ops = rawOps.filter(isValidOp);
          if (ops.length === 0) return;

          const runtime = await getOrCreateRoom(roomId);
          const appliedOps = runtime.doc.applyAllResult(ops, "remote");

          if (appliedOps.length === 0) {
            if (batchId) {
              runtime.pendingAcks.push({
                ws,
                batchId,
                seq: runtime.latestSeq,
              });
              scheduleWalFlush(roomId);
            }
            return;
          }

          const sequenced: SequencedOp[] = appliedOps.map((op) => ({
            seq: ++runtime.latestSeq,
            op,
          }));
          const endSeq = runtime.latestSeq;
          runtime.opsSinceSnapshot += appliedOps.length;

          // Broadcast immediately to peers for low-latency collaboration
          broadcastToRoom(roomId, ws, {
            t: "ops",
            ops: appliedOps,
            roomId,
            seq: endSeq,
          });

          // Group-commit ops to PostgreSQL WAL and emit ACK after durable write
          runtime.pendingWal.push(...sequenced);
          if (batchId) {
            runtime.pendingAcks.push({ ws, batchId, seq: endSeq });
          }
          scheduleWalFlush(roomId);
          return;
        }

        if (t === "presence") {
          const pMsg = msg?.t === "presence" ? msg : null;
          const roomId = String(
            pMsg?.roomId ??
              legacyRaw?.roomId ??
              [...session.rooms][0] ??
              "default"
          );
          if (session.user) {
            broadcastToRoom(roomId, ws, {
              t: "presence",
              user: session.user,
              cursor: pMsg
                ? pMsg.cursor
                : ((legacyRaw?.cursor as CursorPos | null) ?? null),
              roomId,
            });
          }
          return;
        }

        if (t === "leave_room") {
          const lMsg = msg?.t === "leave_room" ? msg : null;
          const roomId = String(lMsg?.roomId ?? legacyRaw?.roomId ?? "");
          if (roomId) {
            session.rooms.delete(roomId);
            removeUserFromRoom(ws, roomId);
          }
        }
      });
    });

    ws.on("close", () => {
      sessions.delete(ws);
      for (const roomId of session.rooms) {
        removeUserFromRoom(ws, roomId);
      }
    });
  });

  async function flushAll(): Promise<void> {
    const roomIds = [...rooms.keys()];
    await Promise.all(roomIds.map((r) => checkpointRoom(r)));
  }

  async function close(): Promise<void> {
    await flushAll();
    for (const client of wss.clients) {
      client.close();
    }
    await new Promise<void>((resolve, reject) => {
      wss.close((err) => (err ? reject(err) : resolve()));
    });
  }

  function getPort(): number {
    const addr = wss.address();
    if (!addr || typeof addr === "string") return port;
    return (addr as AddressInfo).port;
  }

  return {
    wss,
    getPort,
    getRoomDoc: (roomId: string) => rooms.get(roomId)?.doc,
    getRoomSeq: (roomId: string) => rooms.get(roomId)?.latestSeq ?? 0,
    checkpointRoom,
    flushAll,
    close,
  };
}
