import { query } from "./db.js";

/**
 * Test-only cleanup: removes users created by fixtures along with every
 * non-cascading row that references them (audit, approvals, workers, …).
 */
export async function purgeTestUsersByPlatformIds(platformIds: string[]): Promise<void> {
  if (platformIds.length === 0) return;
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM users WHERE platform_user_id = ANY($1::text[])`,
    [platformIds],
  );
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return;
  await purgeTestUsersById(ids);
}

export async function purgeTestUsersById(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await query(`DELETE FROM audit_log WHERE actor_id = ANY($1::uuid[])`, [ids]);
  await query(`DELETE FROM deliveries WHERE user_id = ANY($1::uuid[])`, [ids]);
  await query(`DELETE FROM usage WHERE user_id = ANY($1::uuid[])`, [ids]);
  await query(`DELETE FROM code_runs WHERE requester_id = ANY($1::uuid[])`, [ids]);
  // invites reference approvals (approval_id) and users (SET NULL) — clear
  // every invite tied to these users or their approvals before both go.
  await query(
    `DELETE FROM invites
      WHERE user_id = ANY($1::uuid[])
         OR created_by = ANY($1::uuid[])
         OR approval_id IN (
              SELECT id FROM approvals
               WHERE requester_id = ANY($1::uuid[]) OR approver_id = ANY($1::uuid[])
            )`,
    [ids],
  );
  // workers first: they reference approvals (schedule_id SET NULL on delete).
  await query(
    `DELETE FROM workers WHERE created_by = ANY($1::uuid[]) OR owner_id = ANY($1::uuid[])`,
    [ids],
  );
  await query(
    `DELETE FROM approvals WHERE requester_id = ANY($1::uuid[]) OR approver_id = ANY($1::uuid[])`,
    [ids],
  );
  await query(`DELETE FROM schedules WHERE owner_id = ANY($1::uuid[])`, [ids]);
  await query(`DELETE FROM jobs WHERE owner_id = ANY($1::uuid[])`, [ids]);
  await query(`DELETE FROM reminders WHERE created_by = ANY($1::uuid[])`, [ids]);
  await query(`UPDATE settings SET updated_by = NULL WHERE updated_by = ANY($1::uuid[])`, [ids]);
  await query(`UPDATE kill_switch SET changed_by = NULL WHERE changed_by = ANY($1::uuid[])`, [ids]);
  await query(`UPDATE mcp_catalog SET approved_by = NULL WHERE approved_by = ANY($1::uuid[])`, [ids]);
  await query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [ids]);
}
