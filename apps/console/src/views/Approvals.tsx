import { useCallback, useEffect, useState } from "react";
import type { ApprovalDto } from "@ai/shared";
import { api, post, timeAgo } from "../api";
import { Badge, Btn, Card, Empty, ErrorNote, Spinner, riskTone } from "../components/ui";

const STATUS_TONE: Record<string, "green" | "red" | "amber" | "blue" | "zinc"> = {
  approved: "green",
  executed: "green",
  rejected: "red",
  failed: "red",
  pending: "amber",
  expired: "zinc",
};

export function Approvals({
  focusId,
  onNavigate,
}: {
  focusId: string | null;
  onNavigate: (id: string) => void;
}) {
  const [approvals, setApprovals] = useState<ApprovalDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tokenNote, setTokenNote] = useState<string | null>(null);

  const load = useCallback(() => {
    api<{ approvals: ApprovalDto[] }>("/api/approvals")
      .then((r) => setApprovals(r.approvals))
      .catch((err) => setError(String(err)));
  }, []);

  useEffect(load, [load]);

  // Deep link from an emailed approval: the token is exchanged for the record.
  useEffect(() => {
    let id = focusId;
    let token: string | null = null;
    try {
      const stored = sessionStorage.getItem("approval_token");
      if (stored) {
        const parsed = JSON.parse(stored) as { id: string; token: string };
        token = parsed.token;
        id = parsed.id || id;
        sessionStorage.removeItem("approval_token");
      }
    } catch {
      /* ignore malformed stash */
    }
    if (!token) {
      const query = new URLSearchParams(window.location.search);
      token = query.get("token");
      id = query.get("id") ?? id;
    }
    if (token && id) {
      post<{ approval: ApprovalDto }>("/api/approvals/resolve-token", { id, token })
        .then((r) => {
          setApprovals((list) =>
            list.some((a) => a.id === r.approval.id) ? list : [r.approval, ...list],
          );
          onNavigate(r.approval.id);
          setTokenNote("Email link verified — decide below with your session.");
        })
        .catch(() => setTokenNote("That email link is invalid or expired."));
    }
  }, [focusId, onNavigate]);

  const decide = async (id: string, decision: "approved" | "rejected") => {
    setBusy(true);
    setError(null);
    try {
      await post(`/api/approvals/${id}/decide`, { decision });
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const focused = focusId ? approvals.find((a) => a.id === focusId) ?? null : null;

  if (focusId) {
    return (
      <div className="h-full overflow-y-auto p-6">
        <button
          onClick={() => onNavigate("")}
          className="mb-4 text-xs text-zinc-500 hover:text-zinc-300"
        >
          ← All approvals
        </button>
        {tokenNote && <div className="mb-3 text-xs text-sky-400">{tokenNote}</div>}
        {error && <ErrorNote>{error}</ErrorNote>}
        {!focused ? (
          <Spinner label="Loading approval…" />
        ) : (
          <ApprovalDetail approval={focused} busy={busy} onDecide={decide} />
        )}
      </div>
    );
  }

  const pending = approvals.filter((a) => a.status === "pending");
  const rest = approvals.filter((a) => a.status !== "pending");

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="mb-4 flex items-center gap-3">
        <h2 className="text-sm font-semibold text-zinc-200">
          Pending <span className="text-zinc-500">({pending.length})</span>
        </h2>
        <Btn onClick={load} className="!px-2 !py-1 !text-xs">
          Refresh
        </Btn>
      </div>
      {tokenNote && <div className="mb-3 text-xs text-sky-400">{tokenNote}</div>}
      {error && <ErrorNote>{error}</ErrorNote>}
      {approvals.length === 0 && <Empty>No approvals yet — risky actions land here first.</Empty>}

      <div className="space-y-2">
        {pending.map((a) => (
          <ApprovalRow key={a.id} approval={a} onOpen={() => onNavigate(a.id)} />
        ))}
      </div>

      {rest.length > 0 && (
        <>
          <h2 className="mb-2 mt-6 text-sm font-semibold text-zinc-400">History</h2>
          <div className="space-y-2">
            {rest.map((a) => (
              <ApprovalRow key={a.id} approval={a} onOpen={() => onNavigate(a.id)} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function ApprovalRow({ approval, onOpen }: { approval: ApprovalDto; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className="block w-full text-left">
      <Card className="flex items-center gap-3 px-4 py-3 transition hover:border-zinc-700">
        <Badge tone={riskTone(approval.tier)}>T{approval.tier}</Badge>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm text-zinc-200">{approval.preview_title}</div>
          <div className="truncate text-xs text-zinc-500">{approval.preview_body}</div>
        </div>
        <span className="shrink-0 text-[11px] text-zinc-600">{timeAgo(approval.created_at)}</span>
        <Badge tone={STATUS_TONE[approval.status] ?? "zinc"}>{approval.status}</Badge>
      </Card>
    </button>
  );
}

function ApprovalDetail({
  approval,
  busy,
  onDecide,
}: {
  approval: ApprovalDto;
  busy: boolean;
  onDecide: (id: string, decision: "approved" | "rejected") => void;
}) {
  return (
    <Card className="max-w-2xl space-y-4 p-5">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={riskTone(approval.tier)}>Tier {approval.tier}</Badge>
        <Badge>{approval.risk_label}</Badge>
        <Badge tone={STATUS_TONE[approval.status] ?? "zinc"}>{approval.status}</Badge>
        <span className="text-xs text-zinc-500">{approval.action_type}</span>
      </div>
      <div>
        <h2 className="text-base font-semibold text-zinc-100">{approval.preview_title}</h2>
        <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-400">{approval.preview_body}</p>
      </div>
      <dl className="grid grid-cols-2 gap-2 text-xs text-zinc-500">
        <div>
          Requested {timeAgo(approval.created_at)}
          {approval.requester_name ? ` by ${approval.requester_name}` : ""}
        </div>
        {approval.decided_at && <div>Decided {timeAgo(approval.decided_at)}</div>}
        {approval.decision_note && <div className="col-span-2">Note: {approval.decision_note}</div>}
        {approval.error && <div className="col-span-2 text-red-400">{approval.error}</div>}
      </dl>
      {approval.status === "pending" &&
        (approval.can_decide ? (
          <div className="flex gap-2">
            <Btn tone="green" disabled={busy} onClick={() => onDecide(approval.id, "approved")}>
              Approve & run
            </Btn>
            <Btn tone="red" disabled={busy} onClick={() => onDecide(approval.id, "rejected")}>
              Reject
            </Btn>
          </div>
        ) : (
          <div className="text-xs text-zinc-500">
            Waiting for an approver at this risk level (you cannot approve your own request).
          </div>
        ))}
    </Card>
  );
}
