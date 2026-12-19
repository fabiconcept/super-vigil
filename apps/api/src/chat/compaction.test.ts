import { afterAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DEV_LOGIN ??= "1";
  process.env.SESSION_SECRET ??= "test-secret";
});

const hasDb = Boolean(process.env.DATABASE_URL);
const dbDescribe = hasDb ? describe : describe.skip;

import {
  ARCHIVE_NOTE,
  bulkTokens,
  compactThread,
  estimateTokens,
  getSummaryVersion,
  maybeCompact,
  rollbackSummary,
  trimForPrompt,
} from "./compaction.js";
import { query, queryOne, closePool } from "../db.js";

describe("trimForPrompt (T2.2 tool-output trimming)", () => {
  it("keeps short messages untouched", () => {
    expect(trimForPrompt("hello world")).toBe("hello world");
  });

  it("cuts bulky output to a short result plus an archive reference", () => {
    const bulky = "x".repeat(20_000);
    const trimmed = trimForPrompt(bulky, 1_000);
    expect(trimmed.length).toBeLessThan(1_200);
    expect(trimmed).toContain(ARCHIVE_NOTE);
    expect(trimmed.startsWith("x".repeat(1_000))).toBe(true);
  });

  it("estimates tokens as ~chars/4", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcdefgh")).toBe(2);
  });
});

// ── DB-backed recall / compaction behaviour (needs a migrated database) ────

interface Fixture {
  userId: string;
  threadId: string;
}

async function makeThread(title: string): Promise<Fixture> {
  const user = await queryOne<{ id: string }>(
    `INSERT INTO users (platform_user_id, name, platform_role)
     VALUES ($1, $2, 'operator') RETURNING id`,
    [`test:${title}:${Date.now()}`, `Recall ${title}`],
  );
  const thread = await queryOne<{ id: string }>(
    `INSERT INTO threads (kind, user_id, title) VALUES ('personal', $1, $2) RETURNING id`,
    [user!.id, title],
  );
  return { userId: user!.id, threadId: thread!.id };
}

async function addMessages(threadId: string, count: number, prefix = "msg"): Promise<void> {
  for (let i = 1; i <= count; i++) {
    await query(
      `INSERT INTO messages (thread_id, role, content) VALUES ($1, 'user', $2)`,
      [threadId, `${prefix}-${i} alpha bravo charlie`],
    );
  }
}

async function cleanup(fixtures: Fixture[]): Promise<void> {
  for (const f of fixtures) {
    await query("DELETE FROM users WHERE id = $1", [f.userId]);
  }
}

dbDescribe("compaction + recall (T2.2/T2.6)", () => {
  const fixtures: Fixture[] = [];
  const summarizer = vi.fn(async (transcript: string) => {
    // c1-1 (first fixture's earliest turn) only appears in the first run.
    const decisions = transcript.includes("c1-1 ") ? "early" : "later";
    return `SUMMARY[${decisions}]: ${transcript.slice(0, 80)}`;
  });

  afterAll(async () => {
    await cleanup(fixtures);
    await closePool();
  });

  it("summarizes only messages beyond the recent window, keeping raw archive", async () => {
    const f = await makeThread("compact-1");
    fixtures.push(f);
    await addMessages(f.threadId, 20, "c1");

    const before = await queryOne<{ n: string }>(
      "SELECT count(*)::text AS n FROM messages WHERE thread_id = $1",
      [f.threadId],
    );
    const result = await compactThread(f.threadId, { summarizer });

    expect(result.version).toBe(1);
    expect(result.summarizedMessages).toBe(8); // 20 - 12 recent
    const after = await queryOne<{ n: string }>(
      "SELECT count(*)::text AS n FROM messages WHERE thread_id = $1",
      [f.threadId],
    );
    expect(after!.n).toBe(before!.n); // archive never trimmed

    const thread = await queryOne<{ summary: string; summary_version: number }>(
      "SELECT summary, summary_version FROM threads WHERE id = $1",
      [f.threadId],
    );
    expect(thread!.summary).toContain("SUMMARY[early]");
    expect(thread!.summary_version).toBe(1);
  });

  it("second compaction only sees messages not yet covered (recall without re-reading old turns)", async () => {
    const f = fixtures[0]!;
    summarizer.mockClear();
    await addMessages(f.threadId, 15, "c1b"); // 35 total

    const result = await compactThread(f.threadId, { summarizer });
    expect(result.version).toBe(2);
    expect(result.summarizedMessages).toBe(15); // 35 - 12 recent - 8 already covered
    const transcript = summarizer.mock.calls[0]![0] as string;
    expect(transcript).not.toContain("c1-1 "); // old turn stays summarized
    expect(transcript).toContain("c1b-3"); // newest beyond the window
    expect(transcript).not.toContain("c1b-4 "); // recent window stays word-for-word
  });

  it("rollbacks are versioned and a re-compact does not collide (MAX+1)", async () => {
    const f = fixtures[0]!;
    const v1 = await getSummaryVersion(f.threadId, 1);
    expect(v1).toContain("SUMMARY[early]");

    await rollbackSummary(f.threadId, 0);
    const cleared = await queryOne<{ summary: string | null }>(
      "SELECT summary FROM threads WHERE id = $1",
      [f.threadId],
    );
    expect(cleared!.summary).toBeNull();

    await rollbackSummary(f.threadId, 1);
    const restored = await queryOne<{ summary: string | null }>(
      "SELECT summary FROM threads WHERE id = $1",
      [f.threadId],
    );
    expect(restored!.summary).toBe(v1);

    // New compaction must take version 3, not overwrite 1 or 2.
    await addMessages(f.threadId, 13, "c1c");
    const result = await compactThread(f.threadId, { summarizer });
    expect(result.version).toBe(3);

    await expect(rollbackSummary(f.threadId, 99)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("bulkTokens counts only unsummarized messages beyond the window", async () => {
    const f = await makeThread("bulk-1");
    fixtures.push(f);
    await addMessages(f.threadId, 12, "b1"); // exactly the recent window
    expect(await bulkTokens(f.threadId)).toBe(0);

    await addMessages(f.threadId, 4, "b1");
    const bulk = await bulkTokens(f.threadId);
    const { rows } = await query<{ content: string }>(
      `SELECT content FROM messages WHERE thread_id = $1 AND role = 'user'
        ORDER BY seq DESC OFFSET 12`,
      [f.threadId],
    );
    const expectedChars = rows.reduce((sum, r) => sum + r.content.length, 0);
    expect(bulk).toBe(Math.ceil(expectedChars / 4));
    expect(rows).toHaveLength(4); // exactly the beyond-window messages
  });

  it("maybeCompact stays quiet under budget and compacts over it", async () => {
    const f = await makeThread("maybe-1");
    fixtures.push(f);
    await addMessages(f.threadId, 15, "m1");
    expect(await maybeCompact(f.threadId, { summarizer })).toBeNull();

    // Bulky messages must be OLDER than the recent window: insert them first,
    // then bury them under 15 fresh turns (4 × 70k chars ≈ 70k tokens older).
    const bulky = await makeThread("maybe-1-bulky");
    fixtures.push(bulky);
    for (let i = 0; i < 4; i++) {
      await query(
        `INSERT INTO messages (thread_id, role, content) VALUES ($1, 'user', $2)`,
        [bulky.threadId, "z".repeat(70_000)],
      );
    }
    await addMessages(bulky.threadId, 15, "m2");
    const result = await maybeCompact(bulky.threadId, { summarizer });
    expect(result?.version).toBe(1);
    expect(await maybeCompact(bulky.threadId, { summarizer })).toBeNull();
  });

  it("memory recall: active notes surface, forgotten notes disappear", async () => {
    const { userMemoryContext } = await import("./context.js");
    const f = await makeThread("memory-recall");
    fixtures.push(f);

    await query(
      `INSERT INTO user_memory (user_id, kind, content) VALUES ($1, 'preference', 'prefers plain language')`,
      [f.userId],
    );
    const forgetMe = await queryOne<{ id: string }>(
      `INSERT INTO user_memory (user_id, kind, content) VALUES ($1, 'fact', 'secret project codename') RETURNING id`,
      [f.userId],
    );
    const active = await userMemoryContext(f.userId);
    expect(active).toContain("prefers plain language");

    await query("UPDATE user_memory SET forgotten_at = now() WHERE id = $1", [
      forgetMe!.id,
    ]);
    const afterForget = await userMemoryContext(f.userId);
    expect(afterForget).toContain("prefers plain language");
    expect(afterForget).not.toContain("secret project codename");
  });
});
