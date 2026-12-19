import { useCallback, useEffect, useState } from "react";
import { api, patch, post } from "../api";
import { Badge, Btn, Card, Empty, ErrorNote, Field, Spinner, inputClass } from "../components/ui";

interface Reminder {
  id: string;
  text: string;
  due_at: string;
  timezone: string;
  status: string;
  snooze_until: string | null;
  nudge_count: number;
  max_nudges: number;
  delivered_at: string | null;
  acknowledged_at: string | null;
  escalated_at: string | null;
}

interface Profile {
  timezone: string;
  email: string | null;
  quiet_hours_start: number | null;
  quiet_hours_end: number | null;
}

const OPEN_STATUSES = new Set(["pending", "snoozed", "delivered", "escalated"]);

const TONE: Record<string, "green" | "red" | "amber" | "blue" | "zinc"> = {
  pending: "blue",
  snoozed: "amber",
  delivered: "amber",
  acknowledged: "green",
  escalated: "red",
  cancelled: "zinc",
};

function localIso(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:00` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export function Reminders() {
  const [reminders, setReminders] = useState<Reminder[] | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [due, setDue] = useState("");

  const load = useCallback(() => {
    api<{ reminders: Reminder[] }>("/api/reminders")
      .then((r) => setReminders(r.reminders))
      .catch((err) => setError(String(err)));
    api<{ profile: Profile }>("/api/auth/profile")
      .then((r) => r.profile && setProfile(r.profile))
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      load();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const addReminder = () =>
    act(async () => {
      if (!text.trim() || !due) throw new Error("text and time required");
      await post("/api/reminders", { text, due_at: localIso(new Date(due)) });
      setText("");
      setDue("");
      setSaved("Reminder created.");
      setTimeout(() => setSaved(null), 3000);
    });

  const saveProfile = () =>
    act(async () => {
      if (!profile) return;
      await patch("/api/auth/profile", {
        timezone: profile.timezone || undefined,
        email: profile.email || undefined,
        quiet_hours_start: profile.quiet_hours_start,
        quiet_hours_end: profile.quiet_hours_end,
      });
      setSaved("Delivery settings saved.");
      setTimeout(() => setSaved(null), 3000);
    });

  if (!reminders) return <div className="p-6"><Spinner /></div>;

  const open = reminders.filter((r) => OPEN_STATUSES.has(r.status));
  const done = reminders.filter((r) => !OPEN_STATUSES.has(r.status));

  return (
    <div className="h-full overflow-y-auto p-6">
      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}
      {saved && <div className="mb-4 text-sm text-emerald-600">{saved}</div>}

      <Card className="mb-6 p-4">
        <h2 className="mb-3 text-sm font-semibold">New reminder</h2>
        <div className="flex flex-col gap-3 sm:flex-row">
          <input
            className={`${inputClass} flex-1`}
            placeholder="Remind me to …"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <input
            type="datetime-local"
            className={inputClass}
            value={due}
            onChange={(e) => setDue(e.target.value)}
          />
          <Btn onClick={addReminder} disabled={busy}>
            Add
          </Btn>
        </div>
      </Card>

      <h2 className="mb-2 text-sm font-semibold">Active</h2>
      {open.length === 0 ? (
        <Empty>No active reminders.</Empty>
      ) : (
        <div className="space-y-2">
          {open.map((r) => (
            <Card key={r.id} className="flex items-center gap-3 px-4 py-3">
              <Badge tone={TONE[r.status] ?? "zinc"}>{r.status}</Badge>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">{r.text}</div>
                <div className="text-xs text-zinc-500">
                  due {new Date(r.due_at).toLocaleString()}
                  {r.status === "snoozed" && r.snooze_until
                    ? ` · snoozed until ${new Date(r.snooze_until).toLocaleTimeString()}`
                    : ""}
                  {r.nudge_count > 0 ? ` · nudged ${r.nudge_count}/${r.max_nudges}` : ""}
                </div>
              </div>
              <div className="flex gap-2">
                <Btn tone="zinc" disabled={busy} onClick={() => act(() => post(`/api/reminders/${r.id}/ack`, {}))}>
                  Done
                </Btn>
                <Btn tone="zinc" disabled={busy} onClick={() => act(() => post(`/api/reminders/${r.id}/snooze`, { minutes: 10 }))}>
                  +10m
                </Btn>
                <Btn tone="zinc" disabled={busy} onClick={() => act(() => post(`/api/reminders/${r.id}/snooze`, { minutes: 60 }))}>
                  +1h
                </Btn>
                <Btn tone="zinc" disabled={busy} onClick={() => act(() => api(`/api/reminders/${r.id}`, { method: "DELETE" }))}>
                  Cancel
                </Btn>
              </div>
            </Card>
          ))}
        </div>
      )}

      {done.length > 0 && (
        <>
          <h2 className="mt-6 mb-2 text-sm font-semibold">History</h2>
          <div className="space-y-2">
            {done.slice(0, 20).map((r) => (
              <Card key={r.id} className="flex items-center gap-3 px-4 py-3 opacity-80">
                <Badge tone={TONE[r.status] ?? "zinc"}>{r.status}</Badge>
                <div className="min-w-0 flex-1 truncate text-sm">{r.text}</div>
                <div className="text-xs text-zinc-500">{new Date(r.due_at).toLocaleString()}</div>
              </Card>
            ))}
          </div>
        </>
      )}

      <h2 className="mt-8 mb-2 text-sm font-semibold">Delivery settings</h2>
      <Card className="p-4">
        <p className="mb-3 text-xs text-zinc-500">
          Reminders arrive in-app and by email. Inside quiet hours they wait until the window ends.
        </p>
        {profile && (
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Timezone">
              <input
                className={inputClass}
                value={profile.timezone}
                onChange={(e) => setProfile({ ...profile, timezone: e.target.value })}
              />
            </Field>
            <Field label="Email">
              <input
                className={inputClass}
                value={profile.email ?? ""}
                onChange={(e) => setProfile({ ...profile, email: e.target.value })}
              />
            </Field>
            <Field label="Quiet from (local hour)">
              <input
                type="number"
                min={0}
                max={23}
                className={inputClass}
                value={profile.quiet_hours_start ?? ""}
                placeholder="off"
                onChange={(e) =>
                  setProfile({
                    ...profile,
                    quiet_hours_start: e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </Field>
            <Field label="Quiet until (local hour)">
              <input
                type="number"
                min={0}
                max={23}
                className={inputClass}
                value={profile.quiet_hours_end ?? ""}
                placeholder="off"
                onChange={(e) =>
                  setProfile({
                    ...profile,
                    quiet_hours_end: e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </Field>
          </div>
        )}
        <Btn className="mt-3" onClick={saveProfile} disabled={busy || !profile}>
          Save settings
        </Btn>
      </Card>
    </div>
  );
}
