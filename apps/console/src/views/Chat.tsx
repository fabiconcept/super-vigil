import { useCallback, useEffect, useRef, useState } from "react";
import type { Identity, SseEvent, ThreadDto } from "@ai/shared";
import { api, streamChat, timeAgo } from "../api";
import { Badge, Card, Empty, ErrorNote, Spinner, inputClass } from "../components/ui";

interface MessageRow {
  id: string;
  seq: number;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  tool_name: string | null;
  model: string | null;
  created_at: string;
}

interface LiveTool {
  server: string;
  tool: string;
  state: "running" | "done" | "blocked";
  result?: string;
}

interface LiveApproval {
  approval_id: string;
  title: string;
  body: string;
  risk_label: string;
  tier: number;
}

interface LiveState {
  text: string;
  tools: LiveTool[];
  approvals: LiveApproval[];
  blocked?: string;
  usage?: { model: string; cost_usd: number };
}

interface SearchHit {
  id: string;
  thread_id: string;
  thread_kind: string;
  thread_title: string | null;
  role: string;
  snippet: string;
  created_at: string;
}

export function Chat({ user }: { user: Identity }) {
  const [threads, setThreads] = useState<ThreadDto[]>([]);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [input, setInput] = useState("");
  const [searchQ, setSearchQ] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [live, setLive] = useState<LiveState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [killed, setKilled] = useState(false);
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const loadThreads = useCallback(async () => {
    try {
      const r = await api<{ threads: ThreadDto[]; personal_thread_id: string }>("/api/threads");
      setThreads(r.threads);
      setThreadId((current) => current ?? r.personal_thread_id);
    } catch (err) {
      setError(String(err));
    }
  }, []);

  const loadMessages = useCallback(async (id: string) => {
    try {
      const r = await api<{ messages: MessageRow[] }>(`/api/threads/${id}`);
      setMessages(r.messages);
    } catch (err) {
      setError(String(err));
    }
  }, []);

  useEffect(() => {
    void loadThreads();
    api<{ enabled: boolean }>("/api/kill-switch")
      .then((r) => setKilled(r.enabled))
      .catch(() => {});
  }, [loadThreads]);

  useEffect(() => {
    if (threadId) void loadMessages(threadId);
  }, [threadId, loadMessages]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, live]);

  const send = async () => {
    const text = input.trim();
    if (!text || !threadId || sending) return;
    setInput("");
    setError(null);
    setSending(true);
    setMessages((m) => [
      ...m,
      {
        id: `local-${Date.now()}`,
        seq: m.length,
        role: "user",
        content: text,
        tool_name: null,
        model: null,
        created_at: new Date().toISOString(),
      },
    ]);
    setLive({ text: "", tools: [], approvals: [] });

    try {
      for await (const event of streamChat(threadId, text)) {
        setLive((state) => reduceEvent(state, event));
        if (event.type === "done" || event.type === "error") break;
      }
      await loadMessages(threadId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLive(null);
      setSending(false);
      api<{ enabled: boolean }>("/api/kill-switch")
        .then((r) => setKilled(r.enabled))
        .catch(() => {});
    }
  };

  return (
    <div className="flex h-full">
      <aside className="flex w-60 shrink-0 flex-col border-r border-zinc-800">
        <div className="border-b border-zinc-800 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
          Threads
        </div>
        <div className="border-b border-zinc-800 p-2">
          <input
            className={`${inputClass} !py-1.5 !text-xs`}
            placeholder="search your messages…"
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || !searchQ.trim()) return;
              api<{ results: SearchHit[] }>(
                `/api/search?q=${encodeURIComponent(searchQ.trim())}&limit=20`,
              )
                .then((r) => setHits(r.results))
                .catch(() => setHits([]));
            }}
          />
        </div>
        <div className="flex-1 overflow-y-auto p-2">
          {hits !== null && (
            <div className="mb-2">
              <div className="mb-1 flex items-center justify-between px-1 text-[10px] uppercase text-zinc-600">
                <span>{hits.length} search hit{hits.length === 1 ? "" : "s"}</span>
                <button className="hover:text-zinc-400" onClick={() => setHits(null)}>
                  clear
                </button>
              </div>
              {hits.map((h) => (
                <button
                  key={h.id}
                  onClick={() => {
                    setThreadId(h.thread_id);
                    setHits(null);
                    setSearchQ("");
                  }}
                  className="mb-1 w-full rounded-md border border-zinc-800 px-2 py-1.5 text-left hover:bg-zinc-900"
                >
                  <div className="text-[11px] text-zinc-500">
                    {h.thread_kind === "personal" ? h.thread_title ?? "My thread" : h.thread_kind}
                    {" · "}{h.role}
                  </div>
                  <div className="line-clamp-2 text-xs text-zinc-300">{h.snippet}</div>
                </button>
              ))}
              {hits.length === 0 && (
                <div className="px-1 text-[11px] text-zinc-600">No matches in your threads.</div>
              )}
            </div>
          )}
          {threads.map((t) => (
            <button
              key={t.id}
              onClick={() => setThreadId(t.id)}
              className={`mb-1 w-full rounded-md px-2.5 py-2 text-left text-sm transition ${
                threadId === t.id ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:bg-zinc-900"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate">
                  {t.kind === "personal" ? t.title ?? "My thread" : t.kind === "ops" ? "Ops" : "Overseer"}
                </span>
                <span className="shrink-0 text-[10px] text-zinc-600">{t.message_count ?? 0}</span>
              </div>
              <div className="text-[11px] text-zinc-600">{timeAgo(t.updated_at)}</div>
            </button>
          ))}
        </div>
        <div className="border-t border-zinc-800 p-2">
          <button
            onClick={() => void loadThreads()}
            className="w-full rounded-md px-2 py-1 text-xs text-zinc-500 hover:bg-zinc-900 hover:text-zinc-300"
          >
            Refresh threads
          </button>
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col">
        {killed && (
          <div className="border-b border-amber-900 bg-amber-950/40 px-4 py-1.5 text-xs text-amber-300">
            Kill switch is ON — the assistant is read-only until the owner turns it off.
          </div>
        )}

        <div className="flex-1 space-y-3 overflow-y-auto px-6 py-4">
          {error && <ErrorNote>{error}</ErrorNote>}
          {messages.length === 0 && !live && (
            <Empty>Ask anything — it can read your environment, prepare changes, and request approvals.</Empty>
          )}
          {messages.map((m) => (
            <Message key={m.id} message={m} />
          ))}

          {live && (
            <div className="space-y-2">
              {live.tools.map((tool, i) => (
                <div
                  key={`${tool.server}-${tool.tool}-${i}`}
                  className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-xs"
                >
                  <Badge tone={tool.state === "blocked" ? "red" : tool.state === "done" ? "green" : "blue"}>
                    {tool.state}
                  </Badge>
                  <span className="font-mono text-zinc-300">
                    {tool.server}.{tool.tool}
                  </span>
                  {tool.result && <span className="truncate text-zinc-500">{tool.result}</span>}
                </div>
              ))}
              {live.approvals.map((a) => (
                <Card key={a.approval_id} className="flex items-center gap-3 px-3 py-2">
                  <Badge tone="amber">{a.risk_label} · tier {a.tier}</Badge>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-zinc-200">{a.title}</div>
                    <div className="truncate text-xs text-zinc-500">{a.body}</div>
                  </div>
                  <a
                    href={`#/approvals/${a.approval_id}`}
                    className="rounded-md border border-sky-800 bg-sky-950 px-2 py-1 text-xs text-sky-300"
                  >
                    Review
                  </a>
                </Card>
              ))}
              {live.blocked && (
                <div className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-xs text-red-300">
                  Blocked: {live.blocked}
                </div>
              )}
              <div className="whitespace-pre-wrap text-sm leading-6 text-zinc-200">{live.text}</div>
              {live.usage && (
                <div className="text-[11px] text-zinc-600">
                  {live.usage.model} · ${live.usage.cost_usd.toFixed(4)}
                </div>
              )}
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        <div className="border-t border-zinc-800 p-3">
          <div className="flex items-end gap-2">
            <textarea
              className={`${inputClass} max-h-40 min-h-10 resize-none`}
              rows={2}
              value={input}
              placeholder="Message the assistant…"
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <button
              onClick={() => void send()}
              disabled={sending || !input.trim()}
              className="rounded-md bg-sky-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-sky-500 disabled:opacity-40"
            >
              {sending ? "…" : "Send"}
            </button>
          </div>
          <div className="mt-1 flex justify-between text-[11px] text-zinc-600">
            <span>{user.name} · Enter to send, Shift+Enter for newline</span>
            {sending && <Spinner label="streaming" />}
          </div>
        </div>
      </section>
    </div>
  );
}

function reduceEvent(state: LiveState | null, event: SseEvent): LiveState {
  const base: LiveState = state ?? { text: "", tools: [], approvals: [] };
  switch (event.type) {
    case "delta":
      return { ...base, text: base.text + event.text };
    case "tool_call": {
      const tools = [...base.tools];
      const existing = tools.findIndex(
        (t) => t.server === event.server && t.tool === event.tool && t.state === "running",
      );
      const entry: LiveTool = { server: event.server, tool: event.tool, state: "running" };
      if (existing >= 0) tools[existing] = entry;
      else tools.push(entry);
      return { ...base, tools };
    }
    case "tool_result": {
      const tools = [...base.tools];
      const existing = tools.findIndex(
        (t) => t.server === event.server && t.tool === event.tool && t.state === "running",
      );
      const entry: LiveTool = {
        server: event.server,
        tool: event.tool,
        state: "done",
        result: typeof event.result === "string" ? event.result.slice(0, 160) : "✓",
      };
      if (existing >= 0) tools[existing] = entry;
      else tools.push(entry);
      return { ...base, tools };
    }
    case "approval_needed":
      return {
        ...base,
        approvals: [
          ...base.approvals,
          {
            approval_id: event.approval_id,
            title: event.title,
            body: event.body,
            risk_label: event.risk_label,
            tier: event.tier,
          },
        ],
      };
    case "blocked":
      return { ...base, blocked: event.reason };
    case "usage":
      return { ...base, usage: { model: event.model, cost_usd: event.cost_usd } };
    default:
      return base;
  }
}

function Message({ message }: { message: MessageRow }) {
  if (message.role === "tool") {
    return (
      <div className="flex items-center gap-2 px-1 text-xs text-zinc-600">
        <Badge tone="zinc">tool</Badge>
        <span className="font-mono">{message.tool_name}</span>
        <span className="truncate">{message.content.slice(0, 140)}</span>
      </div>
    );
  }
  const isUser = message.role === "user";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[80%] rounded-xl px-4 py-2 text-sm leading-6 ${
          isUser ? "bg-sky-600/20 text-sky-100" : "border border-zinc-800 bg-zinc-900/70 text-zinc-200"
        }`}
      >
        <div className="whitespace-pre-wrap">{message.content}</div>
        <div className="mt-1 flex items-center gap-2 text-[10px] text-zinc-600">
          <span>{timeAgo(message.created_at)}</span>
          {message.model && <span>{message.model}</span>}
        </div>
      </div>
    </div>
  );
}
