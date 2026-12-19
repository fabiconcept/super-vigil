import { useCallback, useEffect, useState } from "react";
import type { Identity } from "@ai/shared";
import { api, post, patch, timeAgo } from "../api";
import { Badge, Btn, Card, Empty, ErrorNote, Spinner, inputClass } from "../components/ui";

interface MemoryRow {
  id: string;
  kind: string;
  content: string;
  pinned: boolean;
  created_at: string;
  updated_at: string;
  forgotten_at: string | null;
}

interface KnowledgeRow {
  id: string;
  kind: string;
  title: string;
  content: string;
  tags: string[];
  source: string | null;
  created_at: string;
  updated_at: string;
}

const MEMORY_KINDS = ["note", "preference", "fact", "recurring", "onboarding"] as const;
const KNOWLEDGE_KINDS = ["doc", "runbook", "incident", "decision"] as const;

/**
 * Memory layers 3 + 4 (PRD §7): the person's own forgettable notes and the
 * shared platform knowledge. The privacy notice is required by T2.5.
 */
export function Memory({ user }: { user: Identity }) {
  const [tab, setTab] = useState<"mine" | "knowledge">("mine");
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="mb-3 flex items-center gap-2">
        <Btn
          className={tab === "mine" ? "" : "!bg-transparent !text-zinc-400"}
          onClick={() => setTab("mine")}
        >
          My memory
        </Btn>
        <Btn
          className={tab === "knowledge" ? "" : "!bg-transparent !text-zinc-400"}
          onClick={() => setTab("knowledge")}
        >
          Platform knowledge
        </Btn>
      </div>
      {error && <div className="mb-3"><ErrorNote>{error}</ErrorNote></div>}
      {tab === "mine" ? (
        <MyMemory onError={setError} />
      ) : (
        <Knowledge user={user} onError={setError} />
      )}
    </div>
  );
}

function MyMemory({ onError }: { onError: (e: string | null) => void }) {
  const [rows, setRows] = useState<MemoryRow[] | null>(null);
  const [notice, setNotice] = useState<string>("");
  const [kind, setKind] = useState<(typeof MEMORY_KINDS)[number]>("note");
  const [content, setContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState("");

  const load = useCallback(() => {
    api<{ memory: MemoryRow[]; privacy_notice: string }>("/api/memory")
      .then((r) => {
        setRows(r.memory);
        setNotice(r.privacy_notice);
        onError(null);
      })
      .catch((err) => onError(String(err)));
  }, [onError]);

  useEffect(() => {
    load();
  }, [load]);

  const add = async () => {
    if (!content.trim() || saving) return;
    setSaving(true);
    try {
      await post("/api/memory", { kind, content: content.trim() });
      setContent("");
      load();
    } catch (err) {
      onError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const saveEdit = async (row: MemoryRow) => {
    try {
      await patch(`/api/memory/${row.id}`, { content: editText.trim() });
      setEditing(null);
      load();
    } catch (err) {
      onError(String(err));
    }
  };

  const togglePin = async (row: MemoryRow) => {
    try {
      await patch(`/api/memory/${row.id}`, { pinned: !row.pinned });
      load();
    } catch (err) {
      onError(String(err));
    }
  };

  const forget = async (row: MemoryRow) => {
    try {
      await post(`/api/memory/${row.id}/forget`, {});
      load();
    } catch (err) {
      onError(String(err));
    }
  };

  if (!rows) return <Spinner />;

  return (
    <div className="max-w-3xl space-y-3">
      <div className="rounded-md border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400">
        <span className="font-semibold text-zinc-300">Privacy: </span>
        {notice || "Summaries of your thread are visible to the owner. Memory notes are only yours — edit or forget them any time."}
      </div>

      <Card className="space-y-2 p-3">
        <div className="flex gap-2">
          <select
            className={`${inputClass} w-36`}
            value={kind}
            onChange={(e) => setKind(e.target.value as (typeof MEMORY_KINDS)[number])}
          >
            {MEMORY_KINDS.map((k) => (
              <option key={k} value={k}>{k}</option>
            ))}
          </select>
          <input
            className={`${inputClass} flex-1`}
            placeholder="Add a memory — a preference, a recurring task, a fact…"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void add()}
          />
          <Btn onClick={() => void add()} disabled={saving || !content.trim()}>
            Add
          </Btn>
        </div>
      </Card>

      {rows.length === 0 && <Empty>Nothing remembered yet. Add your first note above.</Empty>}

      <div className="space-y-2">
        {rows.map((row) => (
          <Card key={row.id} className="flex items-start gap-2 px-3 py-2">
            <button
              className={`mt-0.5 text-[10px] uppercase ${row.pinned ? "text-amber-400" : "text-zinc-600 hover:text-zinc-400"}`}
              onClick={() => void togglePin(row)}
            >
              {row.pinned ? "pinned" : "pin"}
            </button>
            <div className="min-w-0 flex-1">
              <div className="mb-0.5 flex items-center gap-2">
                <Badge>{row.kind}</Badge>
                <span className="text-[11px] text-zinc-600">{timeAgo(row.updated_at)}</span>
              </div>
              {editing === row.id ? (
                <div className="flex gap-2">
                  <input
                    className={`${inputClass} flex-1`}
                    value={editText}
                    onChange={(e) => setEditText(e.target.value)}
                  />
                  <Btn className="!px-2 !py-1 !text-xs" onClick={() => void saveEdit(row)}>
                    Save
                  </Btn>
                  <Btn
                    className="!bg-transparent !px-2 !py-1 !text-xs !text-zinc-400"
                    onClick={() => setEditing(null)}
                  >
                    Cancel
                  </Btn>
                </div>
              ) : (
                <div
                  className="cursor-text text-sm text-zinc-200"
                  onClick={() => {
                    setEditing(row.id);
                    setEditText(row.content);
                  }}
                >
                  {row.content}
                </div>
              )}
            </div>
            <Btn
              className="!bg-transparent !px-2 !py-1 !text-xs !text-zinc-500 hover:!text-red-400"
              onClick={() => void forget(row)}
            >
              forget
            </Btn>
          </Card>
        ))}
      </div>
    </div>
  );
}

function Knowledge({
  user,
  onError,
}: {
  user: Identity;
  onError: (e: string | null) => void;
}) {
  const [rows, setRows] = useState<KnowledgeRow[] | null>(null);
  const [q, setQ] = useState("");
  const isAdmin = user.platformRole === "admin";
  const [kind, setKind] = useState<(typeof KNOWLEDGE_KINDS)[number]>("doc");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);

  const load = useCallback(
    (query?: string) => {
      api<{ knowledge: KnowledgeRow[] }>(
        `/api/knowledge${query ? `?q=${encodeURIComponent(query)}` : ""}`,
      )
        .then((r) => {
          setRows(r.knowledge);
          onError(null);
        })
        .catch((err) => onError(String(err)));
    },
    [onError],
  );

  useEffect(() => {
    load();
  }, [load]);

  const add = async () => {
    if (!title.trim() || !body.trim() || saving) return;
    setSaving(true);
    try {
      await post("/api/knowledge", { kind, title: title.trim(), content: body.trim() });
      setTitle("");
      setBody("");
      load(q);
    } catch (err) {
      onError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (row: KnowledgeRow) => {
    try {
      await api(`/api/knowledge/${row.id}`, { method: "DELETE" });
      load(q);
    } catch (err) {
      onError(String(err));
    }
  };

  if (!rows) return <Spinner />;

  return (
    <div className="max-w-3xl space-y-3">
      <div className="flex gap-2">
        <input
          className={`${inputClass} flex-1`}
          placeholder="search runbooks, decisions, incidents…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && load(q)}
        />
        <Btn className="!px-3" onClick={() => load(q)}>Search</Btn>
      </div>

      {isAdmin && (
        <Card className="space-y-2 p-3">
          <div className="flex gap-2">
            <select
              className={`${inputClass} w-32`}
              value={kind}
              onChange={(e) => setKind(e.target.value as (typeof KNOWLEDGE_KINDS)[number])}
            >
              {KNOWLEDGE_KINDS.map((k) => (
                <option key={k} value={k}>{k}</option>
              ))}
            </select>
            <input
              className={`${inputClass} flex-1`}
              placeholder="title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <textarea
            className={`${inputClass} h-20 resize-y`}
            placeholder="how it works, the runbook, the decision…"
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          <Btn onClick={() => void add()} disabled={saving || !title.trim() || !body.trim()}>
            Add knowledge
          </Btn>
        </Card>
      )}

      {rows.length === 0 && <Empty>No platform knowledge yet.</Empty>}

      <div className="space-y-2">
        {rows.map((row) => (
          <Card key={row.id} className="px-3 py-2">
            <div className="mb-1 flex items-center gap-2">
              <Badge tone="blue">{row.kind}</Badge>
              <span className="font-medium text-zinc-200">{row.title}</span>
              <span className="text-[11px] text-zinc-600">{timeAgo(row.updated_at)}</span>
              {isAdmin && (
                <button
                  className="ml-auto text-[11px] text-zinc-600 hover:text-red-400"
                  onClick={() => void remove(row)}
                >
                  delete
                </button>
              )}
            </div>
            <div className="whitespace-pre-wrap text-sm text-zinc-400">{row.content}</div>
          </Card>
        ))}
      </div>
    </div>
  );
}
