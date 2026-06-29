"use client";

import Link from "next/link";
import { useSyncExternalStore, type ReactElement } from "react";
import {
  COLOR_CHOICES,
  type BoardStore,
  type Tool,
} from "../store/board-store";

const S = {
  width: 18,
  height: 18,
  viewBox: "0 0 20 20",
  fill: "none",
} as const;
const stroke = {
  stroke: "currentColor",
  strokeWidth: 1.7,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

const TOOLS: { id: Tool; label: string; key: string; icon: ReactElement }[] = [
  {
    id: "select",
    label: "Select",
    key: "V",
    icon: (
      <svg {...S}>
        <path
          d="M5 3l10 8-4.5.8L13 17l-2.4 1-2.4-5.2L5 15.5V3z"
          {...stroke}
        />
      </svg>
    ),
  },
  {
    id: "pen",
    label: "Pen",
    key: "P",
    icon: (
      <svg {...S}>
        <path d="M12.5 3.5l4 4L7 17H3v-4L12.5 3.5z" {...stroke} />
      </svg>
    ),
  },
  {
    id: "rect",
    label: "Rectangle",
    key: "R",
    icon: (
      <svg {...S}>
        <rect x="3" y="5" width="14" height="10" rx="2" {...stroke} />
      </svg>
    ),
  },
  {
    id: "ellipse",
    label: "Ellipse",
    key: "O",
    icon: (
      <svg {...S}>
        <ellipse cx="10" cy="10" rx="7" ry="5" {...stroke} />
      </svg>
    ),
  },
  {
    id: "note",
    label: "Sticky note",
    key: "N",
    icon: (
      <svg {...S}>
        <path d="M4 3h9l3 3v11H4V3z" {...stroke} />
        <path d="M13 3v3h3" {...stroke} />
      </svg>
    ),
  },
];

export function Toolbar({ store }: { store: BoardStore }) {
  useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);

  return (
    <div className="toolbar-floating">
      <Link href="/" className="tool-btn brand-btn" title="Exit to Home">
        🐼
      </Link>
      <div className="toolbar-divider" />
      {TOOLS.map((t) => (
        <button
          key={t.id}
          className={`tool-btn${store.tool === t.id ? " active" : ""}`}
          title={`${t.label} (${t.key})`}
          onClick={() => store.setTool(t.id)}
        >
          {t.icon}
        </button>
      ))}
      <div className="toolbar-divider" />
      {COLOR_CHOICES.map((c) => (
        <button
          key={c}
          className={`color-swatch${store.color === c ? " active" : ""}`}
          style={{ background: c }}
          title={c}
          onClick={() => store.setColor(c)}
        />
      ))}
      <div className="toolbar-divider" />
      <button
        className="tool-btn"
        title="Bring Forward (])"
        disabled={!store.selection}
        onClick={() => store.selection && store.bringForward(store.selection)}
      >
        <svg {...S}>
          <path d="M10 4v12M6 8l4-4 4 4" {...stroke} />
        </svg>
      </button>
      <button
        className="tool-btn"
        title="Send Backward ([)"
        disabled={!store.selection}
        onClick={() => store.selection && store.sendBackward(store.selection)}
      >
        <svg {...S}>
          <path d="M10 4v12M6 12l4 4 4-4" {...stroke} />
        </svg>
      </button>
      <button
        className="tool-btn"
        title="Undo (Ctrl+Z)"
        disabled={!store.canUndo}
        onClick={() => store.undo()}
      >
        <svg {...S}>
          <path d="M7 4L3 8l4 4" {...stroke} />
          <path d="M3 8h9a4.5 4.5 0 1 1 0 9H8" {...stroke} />
        </svg>
      </button>
      <button
        className="tool-btn"
        title="Delete selection (Del / Backspace)"
        disabled={!store.selection}
        onClick={() => store.selection && store.deleteShape(store.selection)}
      >
        <svg {...S}>
          <path d="M4 6h12M8 6V4h4v2M6 6l.8 11h6.4L14 6" {...stroke} />
        </svg>
      </button>
    </div>
  );
}
