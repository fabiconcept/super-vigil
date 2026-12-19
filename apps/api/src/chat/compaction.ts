import { scrub } from "@ai/shared";
import { query, queryOne } from "../db.js";
import { startStream } from "../model/adapter.js";

/**
 * Compaction (PRD §7): older turns collapse into a versioned rolling
 * summary; the most recent turns stay word for word; the raw archive in
 * `messages` is never touched.
 */

/** Messages kept verbatim in the prompt (both directions). */
export const RECENT_MESSAGE_WINDOW = 12;
/** Compact when older-than-window content exceeds ~70% of a 100k window. */
export const CONTEXT_TOKEN_BUDGET = 60_000;
/** Tool and assistant output is cut down in the prompt (archive keeps all). */
export const MAX_PROMPT_MESSAGE_CHARS = 4_000;
export const ARCHIVE_NOTE =
  "\n…[truncated for context — full text kept in the archive]";

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Bulky message → short result plus a reference to the archive (PRD §7). */
export function trimForPrompt(
  content: string,
  max = MAX_PROMPT_MESSAGE_CHARS,
): string {
  if (content.length <= max) return content;
  return content.slice(0, max) + ARCHIVE_NOTE;
}

export interface SummaryRow {
  version: number;
  summary: string;
  covers_up_to_seq: string;
  created_at: string;
  created_by: string;
}

/** Text of one versioned summary (null when version 0 = none). */
export async function getSummaryVersion(
  threadId: string,
  version: number,
): Promise<string | null> {
  if (version <= 0) return null;
  const row = await queryOne<{ summary: string }>(
    "SELECT summary FROM thread_summaries WHERE thread_id = $1 AND version = $2",
    [threadId, version],
  );
  return row?.summary ?? null;
}

/** Highest seq already folded into a summary (0 when none). */
async function lastCoveredSeq(threadId: string): Promise<string> {
  const row = await queryOne<{ covers_up_to_seq: string }>(
    `SELECT covers_up_to_seq FROM thread_summaries
      WHERE thread_id = $1 ORDER BY version DESC LIMIT 1`,
    [threadId],
  );
  return row?.covers_up_to_seq ?? "0";
}

async function transcriptFor(
  threadId: string,
): Promise<{ older: string; olderCount: number; newestSeq: string }> {
  const covered = await lastCoveredSeq(threadId);
  const { rows } = await query<{ seq: string; role: string; content: string }>(
    `SELECT seq, role, content FROM messages
      WHERE thread_id = $1 AND role IN ('user','assistant') AND seq > $2
      ORDER BY seq DESC
      OFFSET $3`,
    [threadId, covered, RECENT_MESSAGE_WINDOW],
  );
  const ordered = rows.reverse();
  const lines = ordered.map((r) => {
    const who = r.role === "user" ? "Person" : "Assistant";
    const body =
      r.content.length > 2000 ? r.content.slice(0, 2000) + "…" : r.content;
    return `${who}: ${body}`;
  });
  return {
    older: lines.join("\n\n"),
    olderCount: ordered.length,
    newestSeq: ordered.at(-1)?.seq ?? covered,
  };
}

const SUMMARY_SYSTEM = `You are the Librarian, the memory agent of the AI Operations Assistant.
Summarize the conversation excerpt you are given into exactly these sections:

## Decisions
## Open tasks
## People and entities
## Preferences
## Unresolved questions

Rules: keep it under 250 words, plain language, no preamble, no markdown
fences. If the excerpt continues an earlier summary, merge them instead of
repeating. Never invent facts that are not in the text.`;

export type Summarizer = (transcript: string, previous: string | null) => Promise<string>;

/** Default summarizer: the cheap model role with fallback (PRD §6). */
export const modelSummarizer: Summarizer = async (transcript, previous) => {
  const userContent =
    (previous ? `Existing summary to merge with:\n${previous}\n\n---\n\n` : "") +
    `Conversation excerpt:\n${transcript}`;
  const started = await startStream("cheap", {
    system: SUMMARY_SYSTEM,
    messages: [{ role: "user", content: userContent }],
    maxSteps: 1,
  });
  let text = "";
  for await (const part of started.stream) {
    const p = part as { type: string; text?: string; textDelta?: string };
    if (p.type === "text-delta") text += String(p.text ?? p.textDelta ?? "");
  }
  const final = scrub(text.trim());
  if (!final) throw new Error("librarian produced an empty summary");
  return final;
};

export interface CompactResult {
  version: number;
  summarizedMessages: number;
}

/**
 * Summarize the messages beyond the recent window into a new version and
 * point the thread at it. Pure DB + injectable summarizer, so tests can run
 * without a model key.
 */
export async function compactThread(
  threadId: string,
  opts: { summarizer?: Summarizer; createdBy?: string } = {},
): Promise<CompactResult> {
  const summarizer = opts.summarizer ?? modelSummarizer;
  const thread = await queryOne<{
    summary: string | null;
    summary_version: number;
  }>("SELECT summary, summary_version FROM threads WHERE id = $1", [threadId]);
  if (!thread) throw new Error("thread_not_found");

  const { older, olderCount, newestSeq } = await transcriptFor(threadId);
  if (olderCount === 0) {
    return { version: thread.summary_version, summarizedMessages: 0 };
  }

  const text = await summarizer(older, thread.summary);
  // MAX(version)+1, not summary_version+1: a rollback lowers summary_version
  // while old versions still exist (UNIQUE(thread_id, version)).
  const maxRow = await queryOne<{ v: string }>(
    "SELECT COALESCE(MAX(version), 0)::text AS v FROM thread_summaries WHERE thread_id = $1",
    [threadId],
  );
  const version = Number(maxRow?.v ?? 0) + 1;
  await query(
    `INSERT INTO thread_summaries (thread_id, version, summary, covers_up_to_seq, created_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [threadId, version, text, newestSeq, opts.createdBy ?? "librarian"],
  );
  const contextTokens =
    estimateTokens(text) +
    estimateTokens((await transcriptForRecent(threadId)).recent);
  await query(
    `UPDATE threads
        SET summary = $2, summary_version = $3, last_compacted_at = now(),
            context_tokens = $4, updated_at = updated_at
      WHERE id = $1`,
    [threadId, text, version, contextTokens],
  );
  return { version, summarizedMessages: olderCount };
}

async function transcriptForRecent(threadId: string): Promise<{ recent: string }> {
  const { rows } = await query<{ content: string }>(
    `SELECT content FROM messages
      WHERE thread_id = $1 AND role IN ('user','assistant')
      ORDER BY seq DESC LIMIT $2`,
    [threadId, RECENT_MESSAGE_WINDOW],
  );
  return { recent: rows.reverse().map((r) => r.content).join("\n") };
}

/** Tokens held by messages beyond the recent window and not yet summarized. */
export async function bulkTokens(threadId: string): Promise<number> {
  const covered = await lastCoveredSeq(threadId);
  const row = await queryOne<{ chars: string | null }>(
    `SELECT sum(length(content))::text AS chars FROM (
       SELECT content FROM messages
        WHERE thread_id = $1 AND role IN ('user','assistant') AND seq > $2
        ORDER BY seq DESC OFFSET $3
     ) older`,
    [threadId, covered, RECENT_MESSAGE_WINDOW],
  );
  // chars arrives as text from sum()::text — parse it, never estimate on the
  // digits themselves ("96" would estimate as 2 chars, not 96).
  return row?.chars ? Math.ceil(Number(row.chars) / 4) : 0;
}

/** Compact only when the older bulk crosses the budget (PRD §7 trigger). */
export async function maybeCompact(
  threadId: string,
  opts: { summarizer?: Summarizer } = {},
): Promise<CompactResult | null> {
  const bulk = await bulkTokens(threadId);
  if (bulk < CONTEXT_TOKEN_BUDGET) return null;
  return compactThread(threadId, opts);
}

/** Roll back to an earlier summary version (PRD: "a bad one can be rolled back"). */
export async function rollbackSummary(
  threadId: string,
  version: number,
): Promise<string | null> {
  const summary = await getSummaryVersion(threadId, version);
  if (version > 0 && summary === null) {
    const err = new Error("summary_version_not_found") as Error & {
      statusCode: number;
    };
    err.statusCode = 404;
    throw err;
  }
  await query(
    `UPDATE threads SET summary = $2, summary_version = $3 WHERE id = $1`,
    [threadId, summary, version],
  );
  return summary;
}
