import { createDeepSeek } from "@ai-sdk/deepseek";
import type { LanguageModel } from "ai";

import type { AiLanguageModelProvider } from "@/domain/ai/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export interface DeepSeekModelProviderConfig {
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly modelId: string;
  readonly titleModelId: string;
}

/**
 * Direct DeepSeek language model provider using the official `@ai-sdk/deepseek`
 * Responses API (`deepseek-flash` = DeepSeek-V4.1-Flash 1214 with native JSON schema
 * structured output, text + image input, and automatic prefix KV caching).
 */
export class DeepSeekModelProvider implements AiLanguageModelProvider {
  readonly #config: DeepSeekModelProviderConfig;
  readonly #logger: Logger;

  constructor(config: DeepSeekModelProviderConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger;
  }

  async resolveModel(): Promise<Result<LanguageModel, AppError>> {
    return this.#resolveByModelId(this.#config.modelId);
  }

  async resolveTitleModel(): Promise<Result<LanguageModel, AppError>> {
    return this.#resolveByModelId(this.#config.titleModelId);
  }

  #resolveByModelId(modelId: string): Result<LanguageModel, AppError> {
    if (this.#config.apiKey.length === 0) {
      this.#logger.error({
        event: "ai.deepseek_api_key_missing",
        detail: "Set DEEPSEEK_API_KEY to enable the AI assistant.",
      });

      return err(AppError.upstream("DeepSeek API key is not configured on the server."));
    }

    const provider = createDeepSeek({
      baseURL: this.#config.apiBaseUrl,
      apiKey: this.#config.apiKey,
    });

    return ok(provider.responses(modelId));
  }
}
