import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

import type { AzureAiConfig } from "@/config/environment.ts";
import type { AiLanguageModelProvider } from "@/domain/ai/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export class AzureOpenAiModelProvider implements AiLanguageModelProvider {
  readonly #config: AzureAiConfig;
  readonly #logger: Logger;

  constructor(config: AzureAiConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger;
  }

  async resolveModel(): Promise<Result<LanguageModel, AppError>> {
    return this.#resolveByDeployment(this.#config.modelId);
  }

  async resolveTitleModel(): Promise<Result<LanguageModel, AppError>> {
    return this.#resolveByDeployment(this.#config.titleModelId);
  }

  #resolveByDeployment(deploymentId: string): Result<LanguageModel, AppError> {
    if (this.#config.apiKey.length === 0) {
      this.#logger.error({
        event: "ai.azure_api_key_missing",
        detail: "Set AZURE_AI_API_KEY to enable the AI assistant.",
      });

      return err(AppError.upstream("Azure AI API key is not configured on the server."));
    }

    const provider = createOpenAI({
      baseURL: this.#config.endpoint,
      apiKey: this.#config.apiKey,
      headers: { "api-key": this.#config.apiKey },
    });

    return ok(provider.chat(deploymentId));
  }
}
