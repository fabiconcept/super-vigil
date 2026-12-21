import { useEffect, useState, type ReactNode } from "react";
import type { Identity, SettingsDocs } from "@ai/shared";
import { api, patch, post } from "../api";
import { Badge, Btn, Card, ErrorNote, Field, Spinner, inputClass } from "../components/ui";

interface SettingsResponse {
  settings: Pick<SettingsDocs, "models" | "budget" | "approvals" | "auto_merge">;
  defaults: SettingsDocs;
  editable: boolean;
}

type SectionKey = "models" | "budget" | "approvals" | "auto_merge";

export function SettingsView({ user }: { user: Identity }) {
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [killOn, setKillOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [timezone, setTimezone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [email, setEmail] = useState("");

  const load = () => {
    api<SettingsResponse>("/api/settings")
      .then((r) => setData(r))
      .catch((err) => setError(String(err)));
    api<{ enabled: boolean }>("/api/kill-switch")
      .then((r) => setKillOn(r.enabled))
      .catch(() => {});
  };

  useEffect(load, []);

  const saveSection = async (key: SectionKey, raw: string) => {
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const value = JSON.parse(raw);
      await patch("/api/settings", { [key]: value });
      setSaved(key);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const flipKillSwitch = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ enabled: boolean }>("/api/kill-switch", {
        enabled: !killOn,
        reason: "console toggle",
      });
      setKillOn(r.enabled);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveProfile = async () => {
    setBusy(true);
    setError(null);
    try {
      await patch("/api/auth/profile", { timezone, email: email || undefined });
      setSaved("profile");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <div className="p-6"><Spinner /></div>;

  return (
    <div className="h-full space-y-4 overflow-y-auto p-6">
      {error && <ErrorNote>{error}</ErrorNote>}
      {saved && <div className="text-xs text-emerald-400">Saved: {saved}</div>}

      <Card className="space-y-3 p-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-zinc-100">Kill switch</h3>
            <p className="text-xs text-zinc-500">
              When ON, every tool is disabled — chat becomes read-only. Owner only; the AI can never
              flip it.
            </p>
          </div>
          <Btn tone={killOn ? "green" : "red"} disabled={busy || !user.isOwner} onClick={() => void flipKillSwitch()}>
            {killOn ? "ON — click to disable" : "OFF — click to enable"}
          </Btn>
        </div>
        <div>
          <Badge tone={killOn ? "green" : "zinc"}>status: {killOn ? "killed (read-only)" : "running"}</Badge>
        </div>
      </Card>

      <Section
        title="Profile"
        description="Timezone for scheduled reports; email for approval links."
        editable
        busy={busy}
        savedFlag={saved === "profile"}
        onSave={saveProfile}
        json={null}
      >
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Timezone">
            <input className={inputClass} value={timezone} onChange={(e) => setTimezone(e.target.value)} />
          </Field>
          <Field label="Email">
            <input
              className={inputClass}
              value={email}
              placeholder="you@company.com"
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
        </div>
      </Section>

      {(Object.keys(data.settings) as SectionKey[]).map((key) => (
        <JsonSection
          key={key}
          sectionKey={key}
          value={data.settings[key]}
          editable={data.editable}
          busy={busy}
          saved={saved === key}
          onSave={saveSection}
        />
      ))}
    </div>
  );
}

function Section({
  title,
  description,
  editable,
  busy,
  savedFlag,
  onSave,
  json,
  children,
}: {
  title: string;
  description: string;
  editable: boolean;
  busy: boolean;
  savedFlag: boolean;
  onSave?: (raw: string) => void | Promise<void>;
  json: string | null;
  children?: ReactNode;
}) {
  const [raw, setRaw] = useState(json ?? "");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (json !== null) setRaw(json);
  }, [json]);

  return (
    <Card className="p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-zinc-100">{title}</h3>
          <p className="text-xs text-zinc-500">{description}</p>
        </div>
        <div className="flex items-center gap-2">
          {savedFlag && <Badge tone="green">saved</Badge>}
          {json === null && editable && (
            <Btn tone="blue" className="!px-2 !py-1 !text-xs" disabled={busy} onClick={() => onSave?.("")}>
              Save
            </Btn>
          )}
          {json !== null && (
            <Btn className="!px-2 !py-1 !text-xs" onClick={() => setOpen((o) => !o)}>
              {open ? "Close" : "Edit JSON"}
            </Btn>
          )}
          {open && json !== null && editable && (
            <Btn
              tone="blue"
              className="!px-2 !py-1 !text-xs"
              disabled={busy}
              onClick={() => onSave?.(raw)}
            >
              Save
            </Btn>
          )}
        </div>
      </div>
      {children}
      {open && json !== null && (
        <textarea
          className={`${inputClass} mt-3 h-56 font-mono text-xs`}
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          spellCheck={false}
        />
      )}
    </Card>
  );
}

function JsonSection({
  sectionKey,
  value,
  editable,
  busy,
  saved,
  onSave,
}: {
  sectionKey: SectionKey;
  value: unknown;
  editable: boolean;
  busy: boolean;
  saved: boolean;
  onSave: (key: SectionKey, raw: string) => Promise<void>;
}) {
  const descriptions: Record<SectionKey, string> = {
    models: "Role → provider/model mapping with fallback (strong, mid, cheap).",
    budget: "Monthly limit, suggested category split, alert thresholds.",
    approvals: "Risk-level direction and who may approve tiers 2 and 3.",
    auto_merge:
      "Merge low-risk PRs automatically (owner toggle + freeze window; PRD §8 conditions all must hold).",
  };
  return (
    <Section
      title={sectionKey.replace("_", " ")}
      description={descriptions[sectionKey]}
      editable={editable}
      busy={busy}
      savedFlag={saved}
      json={JSON.stringify(value, null, 2)}
      onSave={(raw) => onSave(sectionKey, raw)}
    />
  );
}
