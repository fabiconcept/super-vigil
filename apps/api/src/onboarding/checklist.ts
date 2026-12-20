import { query, queryOne } from "../db.js";
import { notify } from "../notifications.js";

/**
 * Role-based starter checklists (FR-29) and progress tracking (FR-30).
 * Tasks are seeded when an invited member accepts their invite; completion
 * comes from real actions (chat, reminders, memory, MCP calls) or from the
 * console's checklist UI. The Concierge picks up the Onboarding-agent
 * section while any task is still open.
 */

export interface ChecklistTask {
  key: string;
  title: string;
  detail: string;
  /** auto: completed by the action itself; view: completed when opened. */
  how: "auto" | "view";
}

const BASE_TASKS: ChecklistTask[] = [
  {
    key: "first_message",
    title: "Say hello in chat",
    detail: "Send your first message and ask what you can do here.",
    how: "auto",
  },
  {
    key: "create_reminder",
    title: "Create a reminder",
    detail: "Ask the assistant to remind you about something real, in your own words.",
    how: "auto",
  },
  {
    key: "save_memory",
    title: "Teach the assistant something",
    detail: "Tell it one thing to remember about you or your work.",
    how: "auto",
  },
];

const OPERATOR_TASKS: ChecklistTask[] = [
  ...BASE_TASKS,
  {
    key: "platform_task",
    title: "Do one real platform lookup",
    detail: "Ask the assistant to look something up on the platform for you.",
    how: "auto",
  },
];

const ADMIN_TASKS: ChecklistTask[] = [
  ...OPERATOR_TASKS,
  {
    key: "review_approvals",
    title: "Review the Approvals inbox",
    detail: "Open Approvals once to see what waits for a decision.",
    how: "view",
  },
];

export function tasksForRole(role: string): ChecklistTask[] {
  return role === "admin" ? ADMIN_TASKS : OPERATOR_TASKS;
}

/** Seeds missing checklist rows — only for members who accepted an invite. */
export async function ensureOnboardingTasks(userId: string): Promise<boolean> {
  const invited = await queryOne<{ id: string }>(
    `SELECT id FROM invites WHERE user_id = $1 AND status = 'accepted' LIMIT 1`,
    [userId],
  );
  if (!invited) return false;
  const user = await queryOne<{ platform_role: string }>(
    "SELECT platform_role FROM users WHERE id = $1",
    [userId],
  );
  if (!user) return false;
  for (const task of tasksForRole(user.platform_role)) {
    await query(
      `INSERT INTO onboarding_tasks (user_id, key, title, detail)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, key) DO NOTHING`,
      [userId, task.key, task.title, task.detail],
    );
  }
  return true;
}

export interface OnboardingStatus {
  tasks: Array<{ key: string; title: string; detail: string; status: string; completed_at: string | null }>;
  done: number;
  total: number;
  next: { key: string; title: string; detail: string } | null;
}

export async function getOnboardingStatus(userId: string): Promise<OnboardingStatus> {
  const { rows } = await query<{
    key: string;
    title: string;
    detail: string;
    status: string;
    completed_at: Date | null;
  }>(
    `SELECT key, title, detail, status, completed_at FROM onboarding_tasks
      WHERE user_id = $1
      ORDER BY CASE status WHEN 'todo' THEN 0 ELSE 1 END, created_at`,
    [userId],
  );
  const done = rows.filter((r) => r.status === "done").length;
  const nextRow = rows.find((r) => r.status === "todo");
  return {
    tasks: rows.map((r) => ({
      key: r.key,
      title: r.title,
      detail: r.detail,
      status: r.status,
      completed_at: r.completed_at ? new Date(r.completed_at).toISOString() : null,
    })),
    done,
    total: rows.length,
    next: nextRow ? { key: nextRow.key, title: nextRow.title, detail: nextRow.detail } : null,
  };
}

/**
 * Marks one task done (idempotent) and sends the member a short piece of
 * feedback naming the next task (FR-29).
 */
export async function completeOnboardingTask(
  userId: string,
  key: string,
): Promise<{ completed: boolean; status: OnboardingStatus }> {
  const { rows } = await query<{ title: string }>(
    `UPDATE onboarding_tasks SET status = 'done', completed_at = now()
      WHERE user_id = $1 AND key = $2 AND status = 'todo'
      RETURNING title`,
    [userId, key],
  );
  const status = await getOnboardingStatus(userId);
  if (rows.length > 0) {
    const title = rows[0]!.title;
    const complete = status.next == null;
    await notify({
      userId,
      kind: "onboarding",
      title: complete
        ? `Onboarding: checklist complete — welcome aboard!`
        : `Onboarding: ${title} done`,
      body: complete
        ? "Checklist complete — welcome aboard!"
        : `Nice — “${title}” is done. Next up: ${status.next!.title} — ${status.next!.detail}`,
      severity: "info",
      refType: "onboarding",
      refId: key,
    });
    return { completed: true, status };
  }
  return { completed: false, status };
}

/**
 * Prompt section for the personal thread: the Concierge acts as the
 * Onboarding agent while the member's checklist is unfinished (FR-29).
 */
export async function onboardingContext(userId: string, name: string): Promise<string> {
  const status = await getOnboardingStatus(userId);
  if (status.total === 0 || status.done >= status.total) return "";
  const lines = status.tasks.map(
    (t) => `- [${t.status === "done" ? "x" : " "}] ${t.title} — ${t.detail}`,
  );
  const firstEver = status.done === 0 && status.total > 0;
  return `
## Onboarding — you are the Onboarding agent for ${name}
Their starter checklist (${status.done} of ${status.total} done):
${lines.join("\n")}
Next task: ${status.next?.title} — ${status.next?.detail}
How to help: ${firstEver ? "This is likely your first conversation with them — greet them warmly, explain in one or two sentences what this assistant can do for their role, then start them on the first task. " : ""}When they complete a task, acknowledge it briefly with specific, positive feedback and point them to the next one. When all tasks are done, welcome them aboard and stop mentioning the checklist.`;
}

export interface DashboardInvite {
  id: string;
  user_id: string | null;
  name: string;
  role: string;
  email: string;
  status: string;
  created_at: string;
  accepted_at: string | null;
}

export interface DashboardMember {
  user_id: string;
  name: string;
  platform_role: string;
  done: number;
  total: number;
  first_task_minutes: number | null;
  last_activity: string | null;
}

/** Owner dashboard: invites, per-member progress and onboarding metrics (FR-30). */
export async function getOnboardingDashboard(): Promise<{
  invites: DashboardInvite[];
  members: DashboardMember[];
  metrics: {
    invited: number;
    accepted: number;
    stuck: number;
    avg_minutes_to_first_task: number | null;
  };
}> {
  const invites = await query<DashboardInvite>(
    `SELECT id, user_id, name, role, email, status, created_at, accepted_at
       FROM invites ORDER BY created_at DESC LIMIT 50`,
  );
  const members = await query<DashboardMember>(
    `SELECT u.id AS user_id, u.name, u.platform_role,
            count(t.id) FILTER (WHERE t.status = 'done')::int AS done,
            count(t.id)::int AS total,
            EXTRACT(EPOCH FROM (min(t.completed_at) - i.accepted_at)) / 60 AS first_task_minutes,
            max(t.completed_at) AS last_activity
       FROM users u
       JOIN invites i ON i.user_id = u.id AND i.status = 'accepted'
       LEFT JOIN onboarding_tasks t ON t.user_id = u.id
      GROUP BY u.id, u.name, u.platform_role, i.accepted_at
      ORDER BY u.name`,
  );
  const accepted = invites.rows.filter((i) => i.status === "accepted").length;
  const stuck = invites.rows.filter(
    (i) =>
      i.status === "invited" &&
      Date.now() - new Date(i.created_at).getTime() > 48 * 3600_000,
  ).length;
  const times = members.rows
    .map((m) => m.first_task_minutes)
    .filter((t): t is number => t != null && Number.isFinite(t));
  return {
    invites: invites.rows,
    members: members.rows,
    metrics: {
      invited: invites.rows.length,
      accepted,
      stuck,
      avg_minutes_to_first_task:
        times.length > 0 ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
    },
  };
}
