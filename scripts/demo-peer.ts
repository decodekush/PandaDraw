/**
 * Headless demo peer for PandaDraw.
 *
 * Connects to ws://localhost:8080 as "Demo Panda", joins the room,
 * drops a sticky note and a rectangle on the board, and glides its cursor
 * in a lissajous loop for ~45 seconds so you can see live collaboration.
 *
 * Run with:  pnpm demo:peer [roomId]
 */
import WebSocket from "ws";
import { WhiteboardDoc, keyBetween } from "@repo/crdt";
import type { ClientMsg, ServerMsg, UserInfo } from "@repo/crdt";

const roomId = process.argv[2] || "1";
const user: UserInfo = { id: "demo-panda", name: "Demo Panda 🐼", color: "#c084fc" };
const doc = new WhiteboardDoc(user.id);
const url = process.env.WS_URL ?? "ws://localhost:8080";
const durationMs = Number(process.env.DURATION_MS ?? 45_000);

const ws = new WebSocket(url);
const send = (msg: ClientMsg) => ws.send(JSON.stringify(msg));

ws.on("open", () => {
  console.log(`Connected to ${url} as ${user.name} in room ${roomId}`);
  send({ t: "hello", user, roomId });
});

ws.on("message", (raw: WebSocket.RawData) => {
  let msg: ServerMsg;
  try {
    msg = JSON.parse(String(raw)) as ServerMsg;
  } catch {
    return;
  }

  if (msg.t !== "snapshot") return;

  // Merge current board state
  doc.merge(msg.doc);

  const zNote = keyBetween(doc.maxZ(), null);
  const noteOps = doc.set(`demo-note-${Date.now()}`, {
    type: "note",
    x: 140,
    y: 380,
    w: 220,
    h: 120,
    color: "#facc15",
    text: "🐼 Hello from Demo Panda! Real-time CRDT sync is working seamlessly.",
    z: zNote,
  });

  const rectOps = doc.set(`demo-rect-${Date.now()}`, {
    type: "rect",
    x: 400,
    y: 360,
    w: 180,
    h: 130,
    color: "#8ab6f9",
    z: keyBetween(zNote, null),
  });

  send({ t: "ops", ops: [...noteOps, ...rectOps], roomId });
  console.log("Placed note and rectangle in room", roomId);

  const start = Date.now();
  const timer = setInterval(() => {
    const t = (Date.now() - start) / 1000;
    send({
      t: "presence",
      cursor: {
        x: 480 + 200 * Math.sin(t * 1.2),
        y: 320 + 120 * Math.sin(t * 1.8 + 1),
      },
      roomId,
    });

    if (Date.now() - start > durationMs) {
      clearInterval(timer);
      ws.close();
      console.log("Demo peer finished.");
    }
  }, 50);
});

ws.on("error", (err: Error) => {
  console.error("Demo peer error (is ws-backend running?):", err.message);
  process.exit(1);
});
