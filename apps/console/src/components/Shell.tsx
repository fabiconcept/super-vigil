import { useEffect, useState, type ReactNode } from "react";
import {
  Bell,
  MessageSquare,
  ShieldCheck,
  AlertTriangle,
  ListChecks,
  Plug,
  Wallet,
  ScrollText,
  Settings,
  LogOut,
  Brain,
  AlarmClock,
  UserPlus,
  GitBranch,
} from "lucide-react";
import type { Identity } from "@ai/shared";
import { api, post, timeAgo } from "../api";
import { Badge, Btn } from "./ui";

export type View =
  | "chat"
  | "memory"
  | "reminders"
  | "onboarding"
  | "code"
  | "approvals"
  | "incidents"
  | "jobs"
  | "registry"
  | "spend"
  | "audit"
  | "settings";

const NAV: Array<{ id: View; label: string; icon: typeof MessageSquare; adminOnly?: boolean }> = [
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "memory", label: "Memory", icon: Brain },
  { id: "reminders", label: "Reminders", icon: AlarmClock },
  { id: "onboarding", label: "Onboarding", icon: UserPlus },
  { id: "code", label: "Code", icon: GitBranch, adminOnly: true },
  { id: "approvals", label: "Approvals", icon: ShieldCheck },
  { id: "incidents", label: "Incidents", icon: AlertTriangle },
  { id: "jobs", label: "Jobs", icon: ListChecks, adminOnly: true },
  { id: "registry", label: "MCP Registry", icon: Plug, adminOnly: true },
  { id: "spend", label: "Spend", icon: Wallet },
  { id: "audit", label: "Audit", icon: ScrollText, adminOnly: true },
  { id: "settings", label: "Settings", icon: Settings },
];

interface NotificationRow {
  id: string;
  created_at: string;
  read_at: string | null;
  kind: string;
  title: string;
  body: string | null;
  severity: string;
}

export function Shell({
  user,
  view,
  setView,
  onLogout,
  children,
}: {
  user: Identity;
  view: View;
  setView: (v: View) => void;
  onLogout: () => void;
  children: ReactNode;
}) {
  const [notifications, setNotifications] = useState<NotificationRow[]>([]);
  const [bellOpen, setBellOpen] = useState(false);

  const loadNotifications = () => {
    api<{ notifications: NotificationRow[] }>("/api/notifications?limit=30")
      .then((r) => setNotifications(r.notifications))
      .catch(() => {});
  };

  useEffect(() => {
    loadNotifications();
    const timer = setInterval(loadNotifications, 30_000);
    return () => clearInterval(timer);
  }, []);

  const unread = notifications.filter((n) => !n.read_at).length;
  const markRead = async () => {
    await post("/api/notifications/read", {}).catch(() => {});
    loadNotifications();
  };

  return (
    <div className="flex h-full">
      <aside className="flex w-52 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950">
        <div className="border-b border-zinc-800 px-4 py-3">
          <div className="text-sm font-semibold text-zinc-100">AI Ops Console</div>
          <div className="text-[11px] text-zinc-500">always-on platform assistant</div>
        </div>
        <nav className="flex-1 space-y-0.5 p-2">
          {NAV.filter((item) => !item.adminOnly || user.platformRole === "admin").map((item) => {
            const Icon = item.icon;
            const active = view === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setView(item.id)}
                className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-sm transition ${
                  active ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                }`}
              >
                <Icon className="size-4" />
                {item.label}
                {item.id === "approvals" && unread > 0 && (
                  <span className="ml-auto rounded-full bg-red-600 px-1.5 text-[10px] font-bold text-white">
                    {unread}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
        <div className="border-t border-zinc-800 p-3">
          <div className="truncate text-sm text-zinc-300">{user.name}</div>
          <div className="text-[11px] text-zinc-500">
            {user.isOwner ? "owner" : user.platformRole}
            {user.level != null ? ` · level ${user.level}` : ""}
          </div>
          <button
            onClick={onLogout}
            className="mt-2 flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300"
          >
            <LogOut className="size-3.5" /> Sign out
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 items-center justify-between border-b border-zinc-800 px-4">
          <div className="text-sm font-medium text-zinc-400">
            {NAV.find((n) => n.id === view)?.label}
          </div>
          <div className="relative">
            <button
              onClick={() => setBellOpen((o) => !o)}
              className="relative rounded-md p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
            >
              <Bell className="size-4" />
              {unread > 0 && (
                <span className="absolute -right-0.5 -top-0.5 flex size-3.5 items-center justify-center rounded-full bg-red-600 text-[9px] font-bold text-white">
                  {unread > 9 ? "9" : unread}
                </span>
              )}
            </button>
            {bellOpen && (
              <div className="absolute right-0 top-8 z-50 w-96 rounded-lg border border-zinc-800 bg-zinc-900 shadow-2xl">
                <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
                    Notifications
                  </span>
                  <Btn onClick={markRead} className="!px-2 !py-0.5 !text-xs">
                    Mark read
                  </Btn>
                </div>
                <div className="max-h-80 overflow-y-auto">
                  {notifications.length === 0 && (
                    <div className="p-4 text-sm text-zinc-500">Nothing yet.</div>
                  )}
                  {notifications.map((n) => (
                    <div key={n.id} className={`border-b border-zinc-800/60 px-3 py-2 ${n.read_at ? "opacity-50" : ""}`}>
                      <div className="flex items-center gap-2">
                        <Badge tone={n.severity === "critical" ? "red" : n.severity === "warn" ? "amber" : "blue"}>
                          {n.kind}
                        </Badge>
                        <span className="text-[11px] text-zinc-500">{timeAgo(n.created_at)}</span>
                      </div>
                      <div className="mt-0.5 text-sm text-zinc-200">{n.title}</div>
                      {n.body && <div className="text-xs text-zinc-500">{n.body}</div>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </header>
        <main className="min-h-0 flex-1 overflow-hidden">{children}</main>
      </div>
    </div>
  );
}
