import { useCallback, useEffect, useState } from "react";
import type { Identity } from "@ai/shared";
import { post } from "./api";
import { Shell, type View } from "./components/Shell";
import { Spinner } from "./components/ui";
import { Login, fetchMe } from "./views/Login";
import { Chat } from "./views/Chat";
import { Approvals } from "./views/Approvals";
import { Incidents } from "./views/Incidents";
import { Jobs } from "./views/Jobs";
import { Registry } from "./views/Registry";
import { Spend } from "./views/Spend";
import { Audit } from "./views/Audit";
import { SettingsView } from "./views/SettingsView";
import { Memory } from "./views/Memory";
import { Reminders } from "./views/Reminders";
import { Onboarding } from "./views/Onboarding";
import { Code } from "./views/Code";

const VALID_VIEWS: View[] = [
  "chat",
  "memory",
  "reminders",
  "onboarding",
  "code",
  "approvals",
  "incidents",
  "jobs",
  "registry",
  "spend",
  "audit",
  "settings",
];

function parseHash(): { view: View; param: string | null } {
  const parts = window.location.hash.replace(/^#\/?/, "").split("/");
  const view = (VALID_VIEWS.includes(parts[0] as View) ? parts[0] : "chat") as View;
  return { view, param: parts[1] ?? null };
}

export default function App() {
  const [user, setUser] = useState<Identity | null>(null);
  const [checking, setChecking] = useState(true);
  const [route, setRoute] = useState(parseHash);

  useEffect(() => {
    // Email approval links arrive at /approvals?token=…&id=… — fold them
    // into the hash route and stash the token for the Approvals view.
    if (window.location.pathname.startsWith("/approvals")) {
      const q = new URLSearchParams(window.location.search);
      const token = q.get("token");
      const id = q.get("id");
      if (token) sessionStorage.setItem("approval_token", JSON.stringify({ id: id ?? "", token }));
      window.history.replaceState({}, "", "/");
      window.location.hash = id ? `/approvals/${id}` : "/approvals";
    }
    // One-time invite links arrive at /invite?token=… (FR-28).
    if (window.location.pathname.startsWith("/invite")) {
      const token = new URLSearchParams(window.location.search).get("token");
      window.history.replaceState({}, "", "/");
      if (token) sessionStorage.setItem("invite_token", token);
    }
    void fetchMe()
      .then(async (u) => {
        if (!u) {
          const inviteToken = sessionStorage.getItem("invite_token");
          if (inviteToken) {
            try {
              const r = await post<{ user: Identity }>("/api/auth/invite/accept", {
                token: inviteToken,
              });
              sessionStorage.removeItem("invite_token");
              setUser(r.user);
              setChecking(false);
              return;
            } catch {
              sessionStorage.removeItem("invite_token");
            }
          }
        }
        setUser(u);
        setChecking(false);
      })
      .catch(() => setChecking(false));
    const onHash = () => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const navigate = useCallback((view: View, param?: string) => {
    window.location.hash = param ? `/${view}/${param}` : `/${view}`;
  }, []);

  const signOut = useCallback(async () => {
    await post("/api/auth/logout", {}).catch(() => {});
    setUser(null);
  }, []);

  if (checking) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }

  if (!user) {
    return <Login onSignedIn={setUser} />;
  }

  const view = route.view;
  return (
    <Shell user={user} view={view} setView={(v) => navigate(v)} onLogout={() => void signOut()}>
      {view === "chat" && <Chat user={user} />}
      {view === "memory" && <Memory user={user} />}
      {view === "reminders" && <Reminders />}
      {view === "onboarding" && <Onboarding user={user} />}
      {view === "code" && <Code />}
      {view === "approvals" && <Approvals focusId={route.param} onNavigate={(id) => navigate("approvals", id)} />}
      {view === "incidents" && <Incidents />}
      {view === "jobs" && <Jobs user={user} />}
      {view === "registry" && <Registry user={user} />}
      {view === "spend" && <Spend />}
      {view === "audit" && <Audit />}
      {view === "settings" && <SettingsView user={user} />}
    </Shell>
  );
}
