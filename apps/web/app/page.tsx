"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { Badge } from "@repo/ui/badge";
import { Button } from "@repo/ui/button";
import { Panel } from "@repo/ui/panel";
import { AUTH_TOKEN_KEY, HTTP_BACKEND } from "./config";

interface RoomItem {
  id: number;
  slug: string;
  createdAt?: string;
}

export default function Home() {
  const router = useRouter();
  const [roomSlug, setRoomSlug] = useState("");
  const [token, setToken] = useState("");
  const [rooms, setRooms] = useState<RoomItem[]>([]);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    setToken(window.localStorage.getItem(AUTH_TOKEN_KEY) ?? "");
    fetch(`${HTTP_BACKEND}/rooms`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : { rooms: [] }))
      .then((data: { rooms?: RoomItem[] }) => {
        if (Array.isArray(data.rooms)) setRooms(data.rooms);
      })
      .catch(() => {
        // HTTP backend may be offline when testing standalone canvas
      });
  }, []);

  const isSignedIn = token.length > 0;

  const createRoom = async () => {
    const slug = roomSlug.trim();
    if (!slug || !token) {
      setError("Sign in first, then enter a room slug to create.");
      return;
    }

    setError("");
    setSuccess("");

    try {
      const response = await fetch(`${HTTP_BACKEND}/room`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ name: slug }),
      });

      const data = (await response.json().catch(() => ({}))) as {
        roomId?: number;
        message?: string;
      };

      if (!response.ok || !data.roomId) {
        setError(data.message ?? "Could not create the room.");
        return;
      }

      setSuccess(`Room "${slug}" is ready.`);
      startTransition(() => {
        router.push(`/room/${data.roomId}`);
      });
    } catch {
      setError("Could not reach the HTTP backend on port 3001.");
    }
  };

  const openRoom = async () => {
    const slug = roomSlug.trim();
    if (!slug) {
      setError("Enter a room slug to open.");
      return;
    }

    setError("");
    setSuccess("");

    try {
      const response = await fetch(
        `${HTTP_BACKEND}/room/${encodeURIComponent(slug)}`,
        { cache: "no-store" }
      );
      const data = (await response.json().catch(() => ({}))) as {
        room?: RoomItem | null;
        message?: string;
      };

      if (!response.ok || !data.room) {
        setError(data.message ?? "No room was found with that slug.");
        return;
      }

      startTransition(() => {
        router.push(`/room/${data.room!.id}`);
      });
    } catch {
      setError("Could not reach the HTTP backend on port 3001.");
    }
  };

  const signOut = () => {
    window.localStorage.removeItem(AUTH_TOKEN_KEY);
    setToken("");
    setSuccess("");
    setError("");
  };

  return (
    <main className="page-shell">
      <div className="page-grid">
        <Panel className="hero-panel">
          <Badge tone="accent">🐼 PandaDraw Distributed Whiteboard</Badge>
          <h1 className="headline">
            Sketch together with{" "}
            <span className="headline-accent">conflict-free CRDT sync.</span>
          </h1>
          <p className="lead">
            Built from first principles on a hand-rolled LWW-Map CRDT with
            Lamport timestamps, base-62 fractional z-indexing, polymorphic OOP
            canvas entities, and an offline outbox that converges cleanly across
            network partitions.
          </p>

          <div className="surface-grid">
            <article className="surface-card">
              <h2 className="surface-title">Custom LWW-Map CRDT</h2>
              <p className="surface-copy">
                Field-granular Last-Writer-Wins registers with Lamport clocks and
                tombstone deletes guarantee deterministic convergence.
              </p>
            </article>
            <article className="surface-card">
              <h2 className="surface-title">Offline Outbox + Cache</h2>
              <p className="surface-copy">
                Keep drawing during network drops. Edits persist locally and
                flush idempotently over WebSockets on reconnect.
              </p>
            </article>
            <article className="surface-card">
              <h2 className="surface-title">PostgreSQL + WAL Sync</h2>
              <p className="surface-copy">
                Rooms, users, and board state persist to PostgreSQL via Prisma
                for durable cross-session recovery.
              </p>
            </article>
          </div>
        </Panel>

        <Panel className="control-panel">
          <p className="section-title">Open a whiteboard room</p>
          <p className="section-copy">
            Create a room backed by PostgreSQL or jump straight into the live
            demo room to test concurrent collaboration.
          </p>

          {isSignedIn ? (
            <Badge tone="success">Signed in</Badge>
          ) : (
            <Badge tone="warn">Sign in to create persistent rooms</Badge>
          )}

          <div className="field-group">
            <label className="field-label" htmlFor="roomSlug">
              Room slug
            </label>
            <input
              id="roomSlug"
              className="field"
              value={roomSlug}
              onChange={(event) => setRoomSlug(event.target.value)}
              placeholder="architecture-review"
            />
          </div>

          <div className="button-row">
            <Button
              variant="primary"
              onClick={createRoom}
              disabled={isPending}
            >
              {isPending ? "Opening..." : "Create room"}
            </Button>
            <Button
              variant="secondary"
              onClick={openRoom}
              disabled={isPending}
            >
              Open existing room
            </Button>
            <Link className="pd-btn pd-btn-ghost" href="/room/1">
              Launch demo room #1
            </Link>
          </div>

          {!isSignedIn ? (
            <div className="button-row">
              <Link className="pd-btn pd-btn-ghost" href="/signin">
                Sign in
              </Link>
              <Link className="pd-btn pd-btn-ghost" href="/signup">
                Create account
              </Link>
            </div>
          ) : (
            <div className="button-row">
              <Button variant="ghost" onClick={signOut}>
                Sign out
              </Button>
            </div>
          )}

          {error ? <p className="error-text">{error}</p> : null}
          {success ? <p className="success-text">{success}</p> : null}

          {rooms.length > 0 ? (
            <div className="room-list">
              <span className="field-label">Recent rooms</span>
              {rooms.slice(0, 5).map((r) => (
                <Link
                  key={r.id}
                  href={`/room/${r.id}`}
                  className="room-item"
                >
                  <span>#{r.slug}</span>
                  <span className="inline-link">Open →</span>
                </Link>
              ))}
            </div>
          ) : null}

          <p className="notice">
            Run <code>pnpm demo:peer 1</code> in a terminal while viewing Room
            #1 to watch a live remote peer collaborate over WebSockets.
          </p>
        </Panel>
      </div>
    </main>
  );
}
