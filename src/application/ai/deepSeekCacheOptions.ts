import type { DeepSeekLanguageModelResponsesOptions } from "@ai-sdk/deepseek";

const SAFE_USER_ID_CHARS = /[^a-zA-Z0-9_-]/gu;

const MAX_DEEPSEEK_USER_ID_LENGTH = 512;

export type DeepSeekCacheScope = "wallet" | "agent" | "title" | "memory";

export interface DeepSeekCacheTelemetry {
  readonly inputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheMissTokens: number;
  readonly cacheHitPct: number;
}

/**
 * Builds an opaque, PII-free `userId` conforming to DeepSeek's `^[a-zA-Z0-9_-]{1,512}$`
 * contract for KV-cache routing and scheduling isolation.
 */
export function buildDeepSeekCacheUserId(scope: DeepSeekCacheScope, opaqueId: string): string {
  const sanitized = opaqueId.replace(SAFE_USER_ID_CHARS, "_").slice(0, MAX_DEEPSEEK_USER_ID_LENGTH - 12);

  return sanitized.length > 0 ? `${scope}_${sanitized}` : `${scope}_anon`;
}

export type DeepSeekResponsesProviderOptionsEnvelope = {
  readonly deepseek: DeepSeekLanguageModelResponsesOptions;
};

/**
 * Provider options for DeepSeek Responses API requests.
 * Disables thinking mode by default for low-latency chat, structured JSON, and
 * deterministic KV-cache reuse while preserving KV-cache affinity via `userId`.
 */
export function buildDeepSeekResponsesProviderOptions(
  scope: DeepSeekCacheScope,
  opaqueId: string,
): DeepSeekResponsesProviderOptionsEnvelope {
  return {
    deepseek: {
      userId: buildDeepSeekCacheUserId(scope, opaqueId),
      thinking: { type: "disabled" },
    },
  };
}

export interface TokenUsageSnapshot {
  readonly inputTokens?: number | undefined;
  readonly inputTokenDetails?:
    | {
        readonly cacheReadTokens?: number | undefined;
        readonly noCacheTokens?: number | undefined;
      }
    | undefined;
}

export function extractDeepSeekCacheTelemetry(
  usage: TokenUsageSnapshot | undefined,
): DeepSeekCacheTelemetry {
  const inputTokens = usage?.inputTokens ?? 0;
  const cacheHitTokens = usage?.inputTokenDetails?.cacheReadTokens ?? 0;

  const cacheMissTokens =
    usage?.inputTokenDetails?.noCacheTokens ?? Math.max(0, inputTokens - cacheHitTokens);

  const cacheHitPct =
    inputTokens > 0 ? Math.round((cacheHitTokens / inputTokens) * 10_000) / 100 : 0;

  return {
    inputTokens,
    cacheHitTokens,
    cacheMissTokens,
    cacheHitPct,
  };
}

export function formatDeepSeekCacheLogFields(usage: TokenUsageSnapshot | undefined): string {
  const stats = extractDeepSeekCacheTelemetry(usage);

  return `inputTokens=${stats.inputTokens} cacheHitTokens=${stats.cacheHitTokens} cacheMissTokens=${stats.cacheMissTokens} cacheHitPct=${stats.cacheHitPct}%`;
}
