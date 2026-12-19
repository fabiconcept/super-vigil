import { useState } from "react";
import type { Identity } from "@ai/shared";
import { api, post } from "../api";
import { Btn, Card, ErrorNote, Field, inputClass } from "../components/ui";

export function Login({ onSignedIn }: { onSignedIn: (user: Identity) => void }) {
  const [token, setToken] = useState("");
  const [name, setName] = useState("Dev User");
  const [role, setRole] = useState<"operator" | "admin">("admin");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const exchange = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ user: Identity }>("/api/auth/exchange", { token });
      onSignedIn(r.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const devLogin = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ user: Identity }>("/api/auth/dev-login", { name, role });
      onSignedIn(r.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full items-center justify-center bg-zinc-950 p-6">
      <Card className="w-full max-w-md space-y-5 p-6">
        <div>
          <h1 className="text-lg font-semibold text-zinc-100">AI Ops Console</h1>
          <p className="text-sm text-zinc-500">
            Sign in with your platform session token.
          </p>
        </div>

        {error && <ErrorNote>{error}</ErrorNote>}

        <Field label="Platform token">
          <input
            className={inputClass}
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="paste bearer token from the platform"
            onKeyDown={(e) => e.key === "Enter" && token && void exchange()}
          />
        </Field>
        <Btn onClick={() => void exchange()} disabled={!token || busy} tone="blue" className="w-full">
          Sign in
        </Btn>

        {import.meta.env.DEV && (
          <div className="space-y-3 border-t border-zinc-800 pt-4">
            <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Local development
            </div>
            <Field label="Name">
              <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Role">
              <select
                className={inputClass}
                value={role}
                onChange={(e) => setRole(e.target.value as "operator" | "admin")}
              >
                <option value="admin">admin (sees Ops thread)</option>
                <option value="operator">operator</option>
              </select>
            </Field>
            <Btn onClick={() => void devLogin()} disabled={busy} className="w-full">
              Dev sign-in
            </Btn>
          </div>
        )}
      </Card>
    </div>
  );
}

export async function fetchMe(): Promise<Identity | null> {
  try {
    const r = await api<{ user: Identity }>("/api/auth/me");
    return r.user;
  } catch {
    return null;
  }
}
