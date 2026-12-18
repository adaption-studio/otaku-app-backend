import { describe, expect, test } from "bun:test";

import { AUTONOMOUS_AGENT_STATIC_SYSTEM_PROMPT } from "@/application/agents/agentCoroutineRunner.ts";
import { OTAKU_STATIC_SYSTEM_PROMPT } from "@/application/ai/aiChatUseCases.ts";
import {
  buildDeepSeekCacheUserId,
  buildDeepSeekResponsesProviderOptions,
  extractDeepSeekCacheTelemetry,
  formatDeepSeekCacheLogFields,
} from "@/application/ai/deepSeekCacheOptions.ts";
import { DeepSeekModelProvider } from "@/infrastructure/ai/deepSeekModelProvider.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";

const noopLogger: Logger = {
  info() {},
  warn() {},
  error() {},
};

describe("DeepSeekModelProvider and KV-cache optimization", () => {
  test("resolves DeepSeek Responses models when configured and fails closed without API key", async () => {
    const logger = noopLogger;

    const configured = new DeepSeekModelProvider(
      {
        apiBaseUrl: "https://api.deepseek.com",
        apiKey: "sk-test-deepseek-key",
        modelId: "deepseek-flash",
        titleModelId: "deepseek-flash",
      },
      logger,
    );

    const modelRes = await configured.resolveModel();
    const titleRes = await configured.resolveTitleModel();

    expect(modelRes.ok).toBe(true);
    expect(titleRes.ok).toBe(true);

    const missingKey = new DeepSeekModelProvider(
      {
        apiBaseUrl: "https://api.deepseek.com",
        apiKey: "",
        modelId: "deepseek-flash",
        titleModelId: "deepseek-flash",
      },
      logger,
    );

    const missingRes = await missingKey.resolveModel();
    expect(missingRes.ok).toBe(false);
  });

  test("sanitizes opaque DeepSeek cache userId to ^[a-zA-Z0-9_-]{1,512}$ without PII", () => {
    const id = buildDeepSeekCacheUserId("wallet", "01a28026-e716-7000/bad spaces@!");
    expect(/^[a-zA-Z0-9_-]{1,512}$/u.test(id)).toBe(true);
    expect(id.startsWith("wallet_")).toBe(true);

    const oversized = buildDeepSeekCacheUserId("agent", "a".repeat(600));
    expect(oversized.length).toBeLessThanOrEqual(512);
    expect(/^[a-zA-Z0-9_-]{1,512}$/u.test(oversized)).toBe(true);

    const options = buildDeepSeekResponsesProviderOptions("wallet", "user-123");
    expect(options.deepseek.userId).toBe("wallet_user-123");
    expect(options.deepseek.thinking?.type).toBe("disabled");
  });

  test("computes and formats DeepSeek KV-cache hit telemetry accurately", () => {
    const stats = extractDeepSeekCacheTelemetry({
      inputTokens: 15_890,
      inputTokenDetails: {
        cacheReadTokens: 15_744,
        noCacheTokens: 146,
      },
    });

    expect(stats.inputTokens).toBe(15_890);
    expect(stats.cacheHitTokens).toBe(15_744);
    expect(stats.cacheMissTokens).toBe(146);
    expect(stats.cacheHitPct).toBe(99.08);

    const logFields = formatDeepSeekCacheLogFields({
      inputTokens: 15_890,
      inputTokenDetails: {
        cacheReadTokens: 15_744,
        noCacheTokens: 146,
      },
    });

    expect(logFields).toContain("cacheHitPct=99.08%");

    const emptyStats = extractDeepSeekCacheTelemetry(undefined);
    expect(emptyStats.cacheHitPct).toBe(0);
  });

  test("keeps static system prompts 100% invariant with zero dynamic per-user data", () => {
    expect(OTAKU_STATIC_SYSTEM_PROMPT).toContain("<session_context>");
    expect(OTAKU_STATIC_SYSTEM_PROMPT).not.toContain("Saved User Memory:");
    expect(OTAKU_STATIC_SYSTEM_PROMPT).not.toContain("Recalled Long-Term User Context");

    expect(AUTONOMOUS_AGENT_STATIC_SYSTEM_PROMPT).toContain("TOOL & STRUCTURED OUTPUT CONTRACT:");
    expect(AUTONOMOUS_AGENT_STATIC_SYSTEM_PROMPT).not.toContain("OWNER STRATEGY / INSTRUCTIONS:");
    expect(AUTONOMOUS_AGENT_STATIC_SYSTEM_PROMPT).not.toContain("LONG-TERM AGENT MEMORY");
  });
});
