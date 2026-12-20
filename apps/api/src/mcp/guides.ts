import { query, queryOne } from "../db.js";
import { startStream } from "../model/adapter.js";

/**
 * Plain-language per-MCP usage guides (FR-9, T4.3): a deterministic base
 * built from the registry, optionally polished with the cheap model. The
 * guide is stored on the server row and shown to the whole team.
 */

interface GuideRow {
  display_name: string | null;
  description: string | null;
  usage_guide: string | null;
}

interface GuideTool {
  tool_name: string;
  description: string | null;
  risk_kind: string;
}

function baseGuide(name: string, row: GuideRow, tools: GuideTool[]): string {
  const title = row.display_name ?? name;
  const lines: string[] = [`# ${title} — how to use it in chat`, ""];
  lines.push(row.description?.trim() || `The ${title} connection lets the assistant work with this part of the platform.`, "");
  lines.push("## What it can do", "");
  if (tools.length === 0) {
    lines.push("- No tools registered yet — an admin can sync the server to pick them up.");
  } else {
    for (const t of tools) {
      const desc = t.description?.trim();
      lines.push(`- \`${t.tool_name}\` (${t.risk_kind})${desc ? ` — ${desc.slice(0, 160)}` : ""}`);
    }
  }
  lines.push("");
  lines.push("## How to ask for it", "");
  lines.push(
    `Just say what you need in plain words — for example “look up … with ${title}”. ` +
      "The assistant picks the right tool. Reads run immediately; changes show a preview first and may wait for an approval.",
  );
  lines.push("");
  lines.push("## Good to know", "");
  lines.push(
    "- Tools only do what your own platform role allows.",
    "- Nothing here can see or change your private chat memory.",
    "- If something looks wrong, tell the owner — the connection can be paused from the MCP Registry.",
  );
  return lines.join("\n");
}

export interface GuideResult {
  guide: string;
  source: "model" | "template";
}

/** Generates (or regenerates) the guide and stores it on the server row. */
export async function generateGuide(name: string): Promise<GuideResult | null> {
  const row = await queryOne<GuideRow>(
    "SELECT display_name, description, usage_guide FROM mcp_servers WHERE name = $1",
    [name],
  );
  if (!row) return null;
  const tools = await query<GuideTool>(
    `SELECT tool_name, description, risk_kind FROM mcp_tools
      WHERE server_name = $1 AND enabled = TRUE ORDER BY tool_name`,
    [name],
  );
  const base = baseGuide(name, row, tools.rows);

  let guide = base;
  let source: GuideResult["source"] = "template";
  if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_COMPAT_API_KEY) {
    try {
      const polish = async (): Promise<string> => {
        const started = await startStream("cheap", {
          system:
            "You rewrite a per-MCP usage guide for team members. Keep every fact and every tool name " +
            "exactly as given, do not invent tools, plain language only, markdown, max 30 lines.",
          messages: [{ role: "user", content: base.slice(0, 8_000) }],
        });
        let out = "";
        for await (const part of started.stream) {
          const p = part as { type: string; text?: string };
          if (p.type === "text-delta" && p.text) out += p.text;
        }
        return out.trim();
      };
      const result = await Promise.race([
        polish(),
        new Promise<string>((resolve) => setTimeout(() => resolve(""), 15_000)),
      ]);
      // Keep the polished version only if it still names the tools.
      const toolNames = tools.rows.map((t) => t.tool_name);
      const keepsFacts =
        result.length > 200 && toolNames.every((t) => result.includes(t) || toolNames.length === 0);
      if (keepsFacts) {
        guide = result;
        source = "model";
      }
    } catch {
      // fall back to the deterministic guide
    }
  }

  await query(
    `UPDATE mcp_servers SET usage_guide = $2, guide_generated_at = now(), updated_at = now()
      WHERE name = $1`,
    [name, guide],
  );
  return { guide, source };
}
