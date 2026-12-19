import { anthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  isStepCount,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai";
import type { ModelEndpoint, ModelRole, SettingsDocs } from "@ai/shared";
import { getModelSettings } from "../settings.js";

export interface StreamParams {
  system: string;
  messages: ModelMessage[];
  tools?: ToolSet;
  maxSteps?: number;
}

export interface StartedStream {
  /** Consume fullStream; yields text deltas, tool calls and results. */
  stream: AsyncIterable<unknown>;
  /** Await after the stream finishes. */
  usage: Promise<{ inputTokens: number; outputTokens: number }>;
  provider: string;
  model: string;
  role: ModelRole;
}

function resolveModel(endpoint: ModelEndpoint): LanguageModel {
  if (endpoint.provider === "anthropic") {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error("ANTHROPIC_API_KEY is not set");
    }
    return anthropic(endpoint.model);
  }
  const apiKey = process.env.OPENAI_COMPAT_API_KEY;
  const baseURL = process.env.OPENAI_COMPAT_BASE_URL;
  if (!apiKey || !baseURL) {
    throw new Error("OPENAI_COMPAT_API_KEY / OPENAI_COMPAT_BASE_URL not set");
  }
  const provider = createOpenAICompatible({ name: endpoint.provider, baseURL, apiKey });
  return provider(endpoint.model);
}

/**
 * Starts a streaming completion for a role, retrying once on the fallback
 * model if the primary fails before emitting anything (PRD §6: provider down
 * or rate-limited → retry on the fallback model).
 */
export async function startStream(
  role: ModelRole,
  params: StreamParams,
): Promise<StartedStream> {
  const settings: SettingsDocs["models"] = await getModelSettings();
  const primary = settings[role];
  const fallback = primary.fallback;

  const attempt = (endpoint: ModelEndpoint) => {
    const result = streamText({
      model: resolveModel(endpoint),
      system: params.system,
      messages: params.messages,
      tools: params.tools,
      stopWhen: isStepCount(params.maxSteps ?? 8),
      maxOutputTokens: 4096,
    });
    // Captured eagerly so the promise survives regardless of which attempt
    // ends up serving the response.
    usagePromise = Promise.resolve(result.usage)
      .then((u) => ({
        inputTokens: u.inputTokens ?? 0,
        outputTokens: u.outputTokens ?? 0,
      }))
      .catch(() => ({ inputTokens: 0, outputTokens: 0 }));
    return result;
  };

  let usagePromise: Promise<{ inputTokens: number; outputTokens: number }> =
    Promise.resolve({ inputTokens: 0, outputTokens: 0 });
  let used = primary;

  const begin = (endpoint: ModelEndpoint): AsyncIterable<unknown> => {
    const result = attempt(endpoint);
    used = endpoint;
    return (async function* () {
      for await (const part of result.fullStream) {
        const p = part as { type: string };
        if (p.type === "error") {
          throw (part as { error: unknown }).error;
        }
        yield part;
      }
    })();
  };

  let stream = begin(primary);
  if (fallback) {
    // Probe the first chunk; on failure before any emission, switch models.
    const iterator = stream[Symbol.asyncIterator]();
    try {
      const first = await iterator.next();
      if (first.done) {
        stream = (async function* () {})();
      } else {
        stream = (async function* () {
          yield first.value;
          for (;;) {
            const next = await iterator.next();
            if (next.done) return;
            yield next.value;
          }
        })();
      }
    } catch (err) {
      console.warn(
        `[adapter] ${primary.provider}/${primary.model} failed before first chunk, falling back to ${fallback.provider}/${fallback.model}:`,
        String(err).slice(0, 300),
      );
      stream = begin(fallback);
    }
  }

  return {
    stream,
    usage: usagePromise,
    provider: used.provider,
    model: used.model,
    role,
  };
}
