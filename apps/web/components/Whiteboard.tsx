"use client";

import { useEffect, useState } from "react";
import { AUTH_TOKEN_KEY, WS_URL } from "../app/config";
import { BoardStore } from "../store/board-store";
import { Board } from "./Board";
import { StatusBar } from "./StatusBar";
import { Toolbar } from "./Toolbar";

export function Whiteboard({ roomId }: { roomId: string }) {
  const [store, setStore] = useState<BoardStore | null>(null);

  useEffect(() => {
    const token =
      typeof window !== "undefined"
        ? (window.localStorage.getItem(AUTH_TOKEN_KEY) ?? "")
        : "";
    const newStore = new BoardStore(roomId, WS_URL, token);
    setStore(newStore);

    return () => {
      newStore.destroy();
      setStore(null);
    };
  }, [roomId]);

  if (!store) {
    return (
      <div className="canvas-empty">
        <div className="pd-panel auth-card" style={{ textAlign: "center" }}>
          <span className="pd-badge pd-badge-accent">PandaDraw</span>
          <h2 style={{ marginTop: "1rem" }}>Initializing whiteboard...</h2>
        </div>
      </div>
    );
  }

  return (
    <div className="whiteboard-root">
      <Board store={store} />
      <Toolbar store={store} />
      <StatusBar store={store} />
    </div>
  );
}
