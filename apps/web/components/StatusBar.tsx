"use client";

import { useSyncExternalStore } from "react";
import type { BoardStore } from "../store/board-store";

const STATUS_LABEL: Record<string, string> = {
  online: "Live",
  connecting: "Connecting…",
  offline: "Reconnecting…",
  paused: "Offline (simulated)",
};

export function StatusBar({ store }: { store: BoardStore }) {
  useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  const peers = [...store.peers.values()];
  const status = store.status;
  const pending = store.pendingCount;

  return (
    <div className="statusbar-floating">
      <div className="room-badge" title={`Room ${store.roomId}`}>
        Room: <strong>{store.roomId}</strong>
      </div>
      <div className="avatar-group">
        <span
          className="peer-avatar user-self"
          style={{ background: store.user.color }}
          title={`${store.user.name} (you)`}
        >
          {store.user.name[0]}
        </span>
        {peers.map((p) => (
          <span
            key={p.id}
            className="peer-avatar"
            style={{ background: p.color }}
            title={p.name}
          >
            {p.name[0]}
          </span>
        ))}
      </div>
      <span className={`status-dot ${status}`} />
      <span className="status-label">{STATUS_LABEL[status] ?? status}</span>
      {pending > 0 && status !== "online" && (
        <span className="pending-badge">{pending} queued</span>
      )}
      <button
        className="offline-toggle-btn"
        onClick={() => store.toggleOffline()}
      >
        {store.conn.paused ? "Reconnect" : "Go offline"}
      </button>
    </div>
  );
}
