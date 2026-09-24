"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { simplifyPolyline, type Shape } from "@repo/crdt";
import {
  SpatialIndex,
  createEntity,
  roundedRectPath,
  type EntityBounds,
} from "../entities";
import type { BoardStore, Peer, Tool } from "../store/board-store";

interface Viewport {
  offsetX: number;
  offsetY: number;
  scale: number;
}

type Drag =
  | { mode: "pan"; lastX: number; lastY: number }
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
  const spatialRef = useRef(new SpatialIndex(256));
  const lastIndexedShapesRef = useRef<readonly Shape[] | null>(null);
  const viewportRef = useRef<Viewport>({ offsetX: 0, offsetY: 0, scale: 1 });
  const [viewport, setViewport] = useState<Viewport>({
    offsetX: 0,
    offsetY: 0,
    scale: 1,
  });
  const [spacePressed, setSpacePressed] = useState(false);
  const spaceRef = useRef(false);
  const [editing, setEditing] = useState<string | null>(null);
  const editingRef = useRef<string | null>(null);
  editingRef.current = editing;

  const rafIdRef = useRef<number | null>(null);
  const dirtyRef = useRef(true);
  const [, bumpSize] = useState(0);

  const scheduleDraw = useCallback(() => {
    dirtyRef.current = true;
    if (rafIdRef.current !== null || typeof window === "undefined") return;
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      if (!dirtyRef.current) return;
      dirtyRef.current = false;

      const shapes = store.doc.getShapes();
      if (lastIndexedShapesRef.current !== shapes) {
        spatialRef.current.rebuild(shapes);
        lastIndexedShapesRef.current = shapes;
      }

      draw(
        canvasRef.current,
        store,
        spatialRef.current,
        viewportRef.current,
        editingRef.current
      );
    });
  }, [store]);

  const updateViewport = useCallback(
    (next: Viewport) => {
      viewportRef.current = next;
      setViewport(next);
      scheduleDraw();
    },
    [scheduleDraw]
  );

  useEffect(() => {
    const onResize = () => {
      bumpSize((n) => n + 1);
      scheduleDraw();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [scheduleDraw]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "TEXTAREA" || tag === "INPUT") return;

      if (e.code === "Space") {
        e.preventDefault();
        spaceRef.current = true;
        setSpacePressed(true);
        return;
      }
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
      if (e.key === "0" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        updateViewport({ offsetX: 0, offsetY: 0, scale: 1 });
        return;
      }
      const tool = KEY_TOOLS[e.key.toLowerCase()];
      if (tool) store.setTool(tool);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        spaceRef.current = false;
        setSpacePressed(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [store, updateViewport]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const vp = viewportRef.current;
      const wx = (sx - vp.offsetX) / vp.scale;
      const wy = (sy - vp.offsetY) / vp.scale;
      const nextScale = Math.min(
        4,
        Math.max(0.2, vp.scale * Math.exp(-e.deltaY * 0.0015))
      );
      updateViewport({
        scale: nextScale,
        offsetX: sx - wx * nextScale,
        offsetY: sy - wy * nextScale,
      });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [updateViewport]);

  useEffect(() => {
    scheduleDraw();
  });

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
      }
    };
  }, []);

  const toScreenLocal = (e: { clientX: number; clientY: number }) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const toWorld = (sx: number, sy: number) => {
    const vp = viewportRef.current;
    return {
      x: (sx - vp.offsetX) / vp.scale,
      y: (sy - vp.offsetY) / vp.scale,
    };
  };

  const ensureSpatialIndex = () => {
    const shapes = store.doc.getShapes();
    if (lastIndexedShapesRef.current !== shapes) {
      spatialRef.current.rebuild(shapes);
      lastIndexedShapesRef.current = shapes;
    }
    return spatialRef.current;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 && e.button !== 1) return;
    try {
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture
    }

    const screen = toScreenLocal(e);
    if (e.button === 1 || spaceRef.current) {
      dragRef.current = { mode: "pan", lastX: screen.x, lastY: screen.y };
      return;
    }

    const { x, y } = toWorld(screen.x, screen.y);
    const tool = store.tool;

    if (tool === "select") {
      const selShape = store.selection
        ? store.doc.getShape(store.selection)
        : undefined;
      if (selShape) {
        const selEntity = createEntity(selShape);
        if (
          selEntity.inResizeHandle(x, y, 10 / viewportRef.current.scale)
        ) {
          store.pushUndo(store.snapshotFields(selEntity.id, ["w", "h"]));
          dragRef.current = { mode: "resize", id: selEntity.id };
          return;
        }
      }

      const index = ensureSpatialIndex();
      const hit = index.hitTest(x, y);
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
    const screen = toScreenLocal(e);
    const { x, y } = toWorld(screen.x, screen.y);
    store.sendCursor({ x, y });

    const drag = dragRef.current;
    if (!drag) return;

    if (drag.mode === "pan") {
      const vp = viewportRef.current;
      updateViewport({
        ...vp,
        offsetX: vp.offsetX + (screen.x - drag.lastX),
        offsetY: vp.offsetY + (screen.y - drag.lastY),
      });
      drag.lastX = screen.x;
      drag.lastY = screen.y;
      return;
    }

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
      const { minX, minY, maxX, maxY, rel } = relativeStroke(drag.pts);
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
      } else if (drag.mode === "pen" && drag.pts.length >= 6) {
        const { minX, minY, maxX, maxY, rel } = relativeStroke(drag.pts);
        const simplified = simplifyPolyline(
          rel,
          1.5 / Math.max(0.5, viewportRef.current.scale)
        );
        store.applyLocal(drag.id, {
          x: minX,
          y: minY,
          w: maxX - minX,
          h: maxY - minY,
          points: simplified,
        });
      }
      store.flush();
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const screen = toScreenLocal(e);
    const { x, y } = toWorld(screen.x, screen.y);
    const hit = ensureSpatialIndex().hitTest(x, y);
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

  const zoomStep = (factor: number) => {
    const canvas = canvasRef.current;
    const cx = canvas ? canvas.clientWidth / 2 : 0;
    const cy = canvas ? canvas.clientHeight / 2 : 0;
    const vp = viewportRef.current;
    const wx = (cx - vp.offsetX) / vp.scale;
    const wy = (cy - vp.offsetY) / vp.scale;
    const nextScale = Math.min(4, Math.max(0.2, vp.scale * factor));
    updateViewport({
      scale: nextScale,
      offsetX: cx - wx * nextScale,
      offsetY: cy - wy * nextScale,
    });
  };

  const editShape = editing ? store.doc.getShape(editing) : undefined;
  const cursorClass = spacePressed
    ? "board pan-tool"
    : store.tool === "select"
      ? "board select-tool"
      : "board draw-tool";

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
            left: editShape.x * viewport.scale + viewport.offsetX + 10 * viewport.scale,
            top: editShape.y * viewport.scale + viewport.offsetY + 10 * viewport.scale,
            width: Math.max(80, (editShape.w - 20) * viewport.scale),
            height: Math.max(48, (editShape.h - 20) * viewport.scale),
            fontSize: `${14 * viewport.scale}px`,
            lineHeight: `${19 * viewport.scale}px`,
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
      <div className="zoom-hud">
        <button
          type="button"
          className="zoom-btn"
          title="Zoom out"
          onClick={() => zoomStep(0.85)}
        >
          −
        </button>
        <button
          type="button"
          className="zoom-btn zoom-pct"
          title="Reset zoom & pan (Ctrl+0)"
          onClick={() => updateViewport({ offsetX: 0, offsetY: 0, scale: 1 })}
        >
          {Math.round(viewport.scale * 100)}%
        </button>
        <button
          type="button"
          className="zoom-btn"
          title="Zoom in"
          onClick={() => zoomStep(1.18)}
        >
          +
        </button>
        <span className="zoom-hint">Space+drag pan · Wheel zoom</span>
      </div>
    </div>
  );
}

function relativeStroke(pts: number[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    const px = pts[i]!;
    const py = pts[i + 1]!;
    minX = Math.min(minX, px);
    maxX = Math.max(maxX, px);
    minY = Math.min(minY, py);
    maxY = Math.max(maxY, py);
  }
  const rel = pts.map((v, i) => (i % 2 === 0 ? v - minX : v - minY));
  return { minX, minY, maxX, maxY, rel };
}

function draw(
  canvas: HTMLCanvasElement | null,
  store: BoardStore,
  spatial: SpatialIndex,
  vp: Viewport,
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

  drawGrid(ctx, w, h, vp);

  ctx.save();
  ctx.translate(vp.offsetX, vp.offsetY);
  ctx.scale(vp.scale, vp.scale);

  // Viewport frustum culling: render only entities visible on screen
  const visibleBounds: EntityBounds = {
    x: -vp.offsetX / vp.scale - 32,
    y: -vp.offsetY / vp.scale - 32,
    w: w / vp.scale + 64,
    h: h / vp.scale + 64,
  };
  for (const entity of spatial.queryViewport(visibleBounds)) {
    entity.draw(ctx, { editingId });
  }

  const sel: Shape | undefined = store.selection
    ? store.doc.getShape(store.selection)
    : undefined;
  if (sel) {
    createEntity(sel).drawSelection(ctx);
  }

  for (const p of store.peers.values()) {
    if (p.cursor) drawCursor(ctx, p, vp.scale);
  }
  ctx.restore();
}

function drawGrid(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  vp: Viewport
) {
  const step = 24 * vp.scale;
  if (step < 8) return;
  const startX = ((vp.offsetX % step) + step) % step;
  const startY = ((vp.offsetY % step) + step) % step;

  ctx.fillStyle = "rgba(255,255,255,0.08)";
  for (let x = startX; x < w; x += step) {
    for (let y = startY; y < h; y += step) {
      ctx.fillRect(x, y, 1.5, 1.5);
    }
  }
}

function drawCursor(ctx: CanvasRenderingContext2D, p: Peer, scale: number) {
  const { x, y } = p.cursor!;
  const invScale = 1 / scale;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(invScale, invScale);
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
