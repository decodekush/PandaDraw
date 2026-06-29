"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import type { FormEvent } from "react";
import { useState } from "react";
import { Badge } from "@repo/ui/badge";
import { Button } from "@repo/ui/button";
import { Panel } from "@repo/ui/panel";
import { AUTH_TOKEN_KEY, HTTP_BACKEND } from "../app/config";

type AuthResponse = {
  token?: string;
  message?: string;
};

export function AuthPage({ isSignin }: { isSignin: boolean }) {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function requestJson(
    path: string,
    body: Record<string, string>
  ): Promise<{ ok: boolean; data: AuthResponse }> {
    const response = await fetch(`${HTTP_BACKEND}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const data = (await response.json().catch(() => ({}))) as AuthResponse;
    return { ok: response.ok, data };
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    setError("");

    try {
      if (!isSignin) {
        const signupResult = await requestJson("/signup", {
          username,
          password,
          name,
        });

        if (!signupResult.ok) {
          setError(
            signupResult.data.message ?? "Could not create the account."
          );
          setLoading(false);
          return;
        }
      }

      const signinResult = await requestJson("/signin", {
        username,
        password,
      });

      if (!signinResult.ok || !signinResult.data.token) {
        setError(signinResult.data.message ?? "Could not sign in.");
        setLoading(false);
        return;
      }

      window.localStorage.setItem(AUTH_TOKEN_KEY, signinResult.data.token);
      router.replace("/");
    } catch {
      setError("Could not reach the authentication server.");
      setLoading(false);
    }
  };

  return (
    <main className="auth-shell">
      <Panel className="auth-card">
        <Badge tone="accent">
          {isSignin ? "Welcome back" : "Create your PandaDraw account"}
        </Badge>
        <h1 className="auth-title">{isSignin ? "Sign in" : "Sign up"}</h1>
        <p className="auth-copy">
          {isSignin
            ? "Sign in with your email/username to create and manage collaborative rooms."
            : "Create an account backed by salted scrypt password hashing in PostgreSQL."}
        </p>

        <form onSubmit={handleSubmit}>
          <div className="field-group">
            <label className="field-label" htmlFor="username">
              Email / username
            </label>
            <input
              id="username"
              className="field"
              type="text"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              required
              minLength={3}
            />
          </div>

          {!isSignin ? (
            <div className="field-group">
              <label className="field-label" htmlFor="name">
                Display name
              </label>
              <input
                id="name"
                className="field"
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
                minLength={1}
              />
            </div>
          ) : null}

          <div className="field-group">
            <label className="field-label" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              className="field"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              minLength={6}
            />
          </div>

          <div className="button-row">
            <Button type="submit" variant="primary" disabled={loading}>
              {loading
                ? "Working..."
                : isSignin
                  ? "Sign in"
                  : "Create account"}
            </Button>
            <Link className="pd-btn pd-btn-ghost" href="/">
              Back home
            </Link>
          </div>
        </form>

        {error ? <p className="error-text">{error}</p> : null}

        <p className="auth-footer">
          {isSignin ? "Need an account?" : "Already have an account?"}{" "}
          <Link
            className="inline-link"
            href={isSignin ? "/signup" : "/signin"}
          >
            {isSignin ? "Create one here" : "Sign in instead"}
          </Link>
        </p>
      </Panel>
    </main>
  );
}
