import { query } from "../db.js";

/**
 * Memory layers 3 and 4 (PRD §7): the editable user memory and the shared
 * platform knowledge, surfaced to the model as prompt sections. Retrieval is
 * keyword (search_tsv) for now; the embedding column lights up later with
 * the librarian's embed pass.
 */

/** Shown to every user on their personal thread (PRD §7 privacy notice). */
export const PRIVACY_NOTICE =
  "Privacy: summaries of your thread are visible to the owner, so they can help you. " +
  "Your memory notes are only yours; you can edit or forget them any time.";

export interface MemoryRow {
  id: string;
  kind: string;
  content: string;
  pinned: boolean;
  updated_at: string;
}

/** The signed-in user's active memory, pinned first. */
export async function userMemoryContext(userId: string): Promise<string> {
  const { rows } = await query<{ kind: string; content: string }>(
    `SELECT kind, content FROM user_memory
      WHERE user_id = $1 AND forgotten_at IS NULL
      ORDER BY pinned DESC, updated_at DESC
      LIMIT 12`,
    [userId],
  );
  if (rows.length === 0) return "";
  const bullets = rows.map((r) => `- (${r.kind}) ${r.content}`).join("\n");
  return `\n\n## What you remember about this person\n${bullets}`;
}

function queryWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4)
    .slice(0, 8);
}

/**
 * Platform knowledge relevant to the current message (hybrid-ready FTS:
 * keyword match first, recency fallback so the section is never empty when
 * anything exists).
 */
export async function knowledgeContext(text: string): Promise<string> {
  const words = queryWords(text);
  let rows: Array<{ title: string; content: string }> = [];
  if (words.length > 0) {
    const { rows: found } = await query<{ title: string; content: string }>(
      `SELECT title, content FROM platform_knowledge
        WHERE search_tsv @@ plainto_tsquery('english', $1)
        ORDER BY updated_at DESC
        LIMIT 3`,
      [words.join(" ")],
    );
    rows = found;
  }
  if (rows.length === 0) {
    const { rows: recent } = await query<{ title: string; content: string }>(
      `SELECT title, content FROM platform_knowledge
        ORDER BY updated_at DESC LIMIT 2`,
    );
    rows = recent;
  }
  if (rows.length === 0) return "";
  const items = rows
    .map((r) => {
      const body =
        r.content.length > 600 ? r.content.slice(0, 600) + "…" : r.content;
      return `### ${r.title}\n${body}`;
    })
    .join("\n\n");
  return `\n\n## Platform knowledge (shared by all agents)\n${items}`;
}

/** One prompt block for a turn: memory + knowledge, either may be empty. */
export async function buildContextSections(
  userId: string,
  message: string,
): Promise<{ memory: string; knowledge: string }> {
  const [memory, knowledge] = await Promise.all([
    userMemoryContext(userId),
    knowledgeContext(message),
  ]);
  return { memory, knowledge };
}
