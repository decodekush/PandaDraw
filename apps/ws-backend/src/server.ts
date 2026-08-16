import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { WebSocket, WebSocketServer } from "ws";
import { JWT_SECRET } from "@repo/backend-common/config";
import {
  WhiteboardDoc,
  decodeClientMsg,
  encodeServerMsg,
  isBinaryFrame,
} from "@repo/crdt";
import type { ClientMsg, CursorPos, Op, ServerMsg, UserInfo } from "@repo/crdt";
import { InMemoryBoardStorage, type BoardStorage } from "./storage";

export interface WsServerOptions {
  port?: number;
  storage?: BoardStorage;
  jwtSecret?: string;
  persistDebounceMs?: number;
}

export interface WhiteboardWsServer {
  wss: WebSocketServer;
  getPort(): number;
  getRoomDoc(roomId: string): WhiteboardDoc | undefined;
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
  const persistDebounceMs = options.persistDebounceMs ?? 500;

  const wss = new WebSocketServer({ port });

  const sessions = new Map<WebSocket, ClientSession>();
  const roomDocs = new Map<string, WhiteboardDoc>();
  const loadingDocs = new Map<string, Promise<WhiteboardDoc>>();
  const roomUsers = new Map<string, Map<WebSocket, UserInfo>>();
  const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const dirtyRooms = new Set<string>();

  async function getOrCreateRoomDoc(roomId: string): Promise<WhiteboardDoc> {
    const existing = roomDocs.get(roomId);
    if (existing) return existing;

    const inflight = loadingDocs.get(roomId);
    if (inflight) return inflight;

    const loader = (async () => {
      const doc = new WhiteboardDoc(`server-${roomId}`);
      try {
        const snapshot = await storage.loadSnapshot(roomId);
        if (snapshot) {
          doc.merge(snapshot);
        }
      } catch (err) {
        console.error(`[ws] Failed to load snapshot for room ${roomId}:`, err);
      }
      roomDocs.set(roomId, doc);
      loadingDocs.delete(roomId);
      return doc;
    })();

    loadingDocs.set(roomId, loader);
    return loader;
  }

  async function flushRoom(roomId: string): Promise<void> {
    const timer = persistTimers.get(roomId);
    if (timer) {
      clearTimeout(timer);
      persistTimers.delete(roomId);
    }
    if (!dirtyRooms.has(roomId)) return;
    const doc = roomDocs.get(roomId);
    if (!doc) return;
    dirtyRooms.delete(roomId);
    try {
      await storage.saveSnapshot(roomId, doc.serialize());
    } catch (err) {
      dirtyRooms.add(roomId);
      console.error(`[ws] Failed to persist room ${roomId}:`, err);
    }
  }

  function scheduleRoomPersist(roomId: string) {
    dirtyRooms.add(roomId);
    if (persistTimers.has(roomId)) return;
    const timer = setTimeout(() => {
      persistTimers.delete(roomId);
      void flushRoom(roomId);
    }, persistDebounceMs);
    persistTimers.set(roomId, timer);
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
      void flushRoom(roomId);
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
          const roomId = String(helloMsg?.roomId ?? legacyRaw?.roomId ?? "default");
          const rawUser =
            helloMsg?.user ?? (legacyRaw?.user as Partial<UserInfo> | undefined);
          if (helloMsg?.binary) session.prefersBinary = true;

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

          const doc = await getOrCreateRoomDoc(roomId);
          if (ws.readyState !== WebSocket.OPEN) return;

          const otherUsers = [...usersInRoom.values()].filter(
            (u) => u.id !== user.id
          );

          send(ws, {
            t: "snapshot",
            doc: doc.serialize(),
            users: otherUsers,
            roomId,
          });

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
            opsMsg?.roomId ?? legacyRaw?.roomId ?? [...session.rooms][0] ?? "default"
          );
          const rawOps = opsMsg ? opsMsg.ops : legacyRaw?.ops;
          if (!Array.isArray(rawOps) || rawOps.length === 0) return;

          const ops = rawOps.filter(isValidOp);
          if (ops.length === 0) return;

          const doc = await getOrCreateRoomDoc(roomId);
          doc.applyAll(ops, "remote");

          broadcastToRoom(roomId, ws, {
            t: "ops",
            ops,
            roomId,
          });

          scheduleRoomPersist(roomId);
          return;
        }

        if (t === "presence") {
          const pMsg = msg?.t === "presence" ? msg : null;
          const roomId = String(
            pMsg?.roomId ?? legacyRaw?.roomId ?? [...session.rooms][0] ?? "default"
          );
          if (session.user) {
            broadcastToRoom(roomId, ws, {
              t: "presence",
              user: session.user,
              cursor: pMsg ? pMsg.cursor : ((legacyRaw?.cursor as CursorPos | null) ?? null),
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
    const rooms = [...new Set([...dirtyRooms, ...persistTimers.keys()])];
    await Promise.all(rooms.map((r) => flushRoom(r)));
  }

  async function close(): Promise<void> {
    for (const timer of persistTimers.values()) {
      clearTimeout(timer);
    }
    persistTimers.clear();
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
    getRoomDoc: (roomId: string) => roomDocs.get(roomId),
    flushAll,
    close,
  };
}
