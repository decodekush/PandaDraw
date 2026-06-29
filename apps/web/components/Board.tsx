"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Shape } from "@repo/crdt";
import {
  createEntity,
  hitTestEntities,
  roundedRectPath,
} from "../entities";
import type { BoardStore, Peer, Tool } from "../store/board-store";

type Drag =
  | { mode: "move"; id: string; grabX: number; grabY: number }
  | { mode: "resize"; id: string }
  | { mode: "create"; id: string; startX: number; startY: number }
  | { mode: "pen"; id: string; pts: number[] };

const KEY_TOOLS: Record<string, Tool> = {
  v: "select",
  p: "pen",
  r: "rect",
  o: "ellipse",
  n: "note",
};

export function Board({ store }: { store: BoardStore }) {
  useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [, bumpSize] = useState(0);

  useEffect(() => {
    const onResize = () => bumpSize((n) => n + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "TEXTAREA" || tag === "INPUT") return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        store.undo();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        if (store.selection) store.deleteShape(store.selection);
        return;
      }
      if (e.key === "]" && store.selection) {
        store.bringForward(store.selection);
        return;
      }
      if (e.key === "[" && store.selection) {
        store.sendBackward(store.selection);
        return;
      }
      const tool = KEY_TOOLS[e.key.toLowerCase()];
      if (tool) store.setTool(tool);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store]);

  useEffect(() => {
    draw(canvasRef.current, store, editing);
  });

  const toLocal = (e: React.PointerEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    try {
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture
    }
    const { x, y } = toLocal(e);
    const tool = store.tool;

    if (tool === "select") {
      const selShape = store.selection
        ? store.doc.getShape(store.selection)
        : undefined;
      if (selShape) {
        const selEntity = createEntity(selShape);
        if (selEntity.inResizeHandle(x, y)) {
          store.pushUndo(store.snapshotFields(selEntity.id, ["w", "h"]));
          dragRef.current = { mode: "resize", id: selEntity.id };
          return;
        }
      }

      const hit = hitTestEntities(store.doc.getShapes(), x, y);
      if (hit) {
        store.select(hit.id);
        store.pushUndo(store.snapshotFields(hit.id, ["x", "y"]));
        dragRef.current = {
          mode: "move",
          id: hit.id,
          grabX: x - hit.x,
          grabY: y - hit.y,
        };
      } else {
        store.select(null);
      }
    } else if (tool === "pen") {
      const id = store.createShape({
        type: "pen",
        x,
        y,
        w: 0,
        h: 0,
        color: store.color,
        points: [0, 0],
      });
      store.pushUndo([{ id, field: "deleted", value: true }]);
      dragRef.current = { mode: "pen", id, pts: [x, y] };
    } else if (tool === "note") {
      const id = store.createShape({
        type: "note",
        x: x - 90,
        y: y - 60,
        w: 180,
        h: 120,
        color: store.color,
        text: "",
      });
      store.pushUndo([{ id, field: "deleted", value: true }]);
      store.setTool("select");
      store.select(id);
      setEditing(id);
    } else {
      const id = store.createShape({
        type: tool,
        x,
        y,
        w: 1,
        h: 1,
        color: store.color,
      });
      store.pushUndo([{ id, field: "deleted", value: true }]);
      dragRef.current = { mode: "create", id, startX: x, startY: y };
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const { x, y } = toLocal(e);
    store.sendCursor({ x, y });
    const drag = dragRef.current;
    if (!drag) return;

    if (drag.mode === "move") {
      const s = store.doc.getShape(drag.id);
      if (!s) return;
      const entity = createEntity(s);
      store.applyLocal(
        drag.id,
        entity.computeMove(drag.grabX, drag.grabY, x, y),
        { coalesce: true }
      );
    } else if (drag.mode === "resize") {
      const s = store.doc.getShape(drag.id);
      if (!s) return;
      const entity = createEntity(s);
      store.applyLocal(drag.id, entity.computeResize(x, y), { coalesce: true });
    } else if (drag.mode === "create") {
      store.applyLocal(
        drag.id,
        {
          x: Math.min(x, drag.startX),
          y: Math.min(y, drag.startY),
          w: Math.abs(x - drag.startX),
          h: Math.abs(y - drag.startY),
        },
        { coalesce: true }
      );
    } else {
      drag.pts.push(x, y);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < drag.pts.length; i += 2) {
        const px = drag.pts[i]!;
        const py = drag.pts[i + 1]!;
        minX = Math.min(minX, px);
        maxX = Math.max(maxX, px);
        minY = Math.min(minY, py);
        maxY = Math.max(maxY, py);
      }
      const rel = drag.pts.map((v, i) => (i % 2 === 0 ? v - minX : v - minY));
      store.applyLocal(
        drag.id,
        { x: minX, y: minY, w: maxX - minX, h: maxY - minY, points: rel },
        { coalesce: true }
      );
    }
  };

  const onPointerUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag) {
      if (drag.mode === "create") {
        const s = store.doc.getShape(drag.id);
        if (s && (s.w < 8 || s.h < 8)) {
          store.applyLocal(drag.id, {
            x: s.x - 60,
            y: s.y - 40,
            w: 120,
            h: 80,
          });
        }
        store.setTool("select");
        store.select(drag.id);
      }
      store.flush();
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const hit = hitTestEntities(
      store.doc.getShapes(),
      e.clientX - rect.left,
      e.clientY - rect.top
    );
    if (hit?.type === "note") {
      store.select(hit.id);
      setEditing(hit.id);
    }
  };

  const commitText = (id: string, text: string) => {
    store.pushUndo(store.snapshotFields(id, ["text"]));
    store.applyLocal(id, { text });
    setEditing(null);
  };

  const editShape = editing ? store.doc.getShape(editing) : undefined;
  const cursorClass =
    store.tool === "select" ? "board select-tool" : "board draw-tool";

  return (
    <div className={cursorClass}>
      <canvas
        ref={canvasRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => store.sendCursor(null)}
        onDoubleClick={onDoubleClick}
      />
      {editShape && (
        <textarea
          key={editShape.id}
          className="note-editor"
          style={{
            left: editShape.x + 10,
            top: editShape.y + 10,
            width: Math.max(100, editShape.w - 20),
            height: Math.max(60, editShape.h - 20),
          }}
          autoFocus
          defaultValue={editShape.text ?? ""}
          placeholder="Type a note…"
          onBlur={(e) => commitText(editShape.id, e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.currentTarget.blur();
            }
          }}
        />
      )}
    </div>
  );
}

let gridPattern: CanvasPattern | null = null;

function draw(
  canvas: HTMLCanvasElement | null,
  store: BoardStore,
  editingId: string | null
) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (
    canvas.width !== Math.round(w * dpr) ||
    canvas.height !== Math.round(h * dpr)
  ) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  drawGrid(ctx, w, h);
  for (const s of store.doc.getShapes()) {
    createEntity(s).draw(ctx, { editingId });
  }
  const sel: Shape | undefined = store.selection
    ? store.doc.getShape(store.selection)
    : undefined;
  if (sel) {
    createEntity(sel).drawSelection(ctx);
  }
  for (const p of store.peers.values()) {
    if (p.cursor) drawCursor(ctx, p);
  }
}

function drawGrid(ctx: CanvasRenderingContext2D, w: number, h: number) {
  if (!gridPattern) {
    const tile = document.createElement("canvas");
    tile.width = tile.height = 24;
    const tc = tile.getContext("2d")!;
    tc.fillStyle = "rgba(255,255,255,0.07)";
    tc.beginPath();
    tc.arc(1.5, 1.5, 1.2, 0, Math.PI * 2);
    tc.fill();
    gridPattern = ctx.createPattern(tile, "repeat");
  }
  if (gridPattern) {
    ctx.fillStyle = gridPattern;
    ctx.fillRect(0, 0, w, h);
  }
}

function drawCursor(ctx: CanvasRenderingContext2D, p: Peer) {
  const { x, y } = p.cursor!;
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 16);
  ctx.lineTo(4.5, 12.5);
  ctx.lineTo(11, 12);
  ctx.closePath();
  ctx.fillStyle = p.color;
  ctx.fill();
  ctx.strokeStyle = "rgba(0,0,0,0.55)";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.font = "600 11px system-ui, sans-serif";
  const w = ctx.measureText(p.name).width;
  roundedRectPath(ctx, 12, 18, w + 12, 18, 9);
  ctx.fillStyle = p.color;
  ctx.fill();
  ctx.fillStyle = "#0d0f14";
  ctx.textBaseline = "middle";
  ctx.fillText(p.name, 18, 27.5);
  ctx.restore();
}
