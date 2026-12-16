import { z } from "zod";

import type { AzureAiConfig } from "@/config/environment.ts";
import type { TextEmbeddingGenerator } from "@/domain/ai/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const EMBEDDING_TIMEOUT_MS = 8_000;

const MAX_EMBEDDING_INPUT_CHARS = 2_000;

const embeddingResponseSchema = z.object({
  data: z
    .array(
      z.object({
        embedding: z.array(z.number()),
      }),
    )
    .min(1),
});

export class AzureOpenAiEmbeddingClient implements TextEmbeddingGenerator {
  readonly #config: AzureAiConfig;
  readonly #logger: Logger;
  readonly dimensions: number;
  readonly enabled: boolean;

  constructor(config: AzureAiConfig, dimensions: number, logger: Logger) {
    this.#config = config;
    this.dimensions = dimensions;
    this.#logger = logger;
    this.enabled =
      config.apiKey.length > 0 && config.embeddingModelId.trim().length > 0;
  }

  async embedText(text: string): Promise<Result<readonly number[], AppError>> {
    if (!this.enabled) {
      return err(
        AppError.upstream("AI text embedding model is not configured on the server."),
      );
    }

    const cleanInput = text.trim().slice(0, MAX_EMBEDDING_INPUT_CHARS);

    if (cleanInput.length === 0) {
      return err(AppError.validation("Embedding input text must not be empty."));
    }

    const url = new URL(`${this.#config.endpoint}/embeddings`);

    try {
      const response = await fetch(url.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "api-key": this.#config.apiKey,
          Authorization: `Bearer ${this.#config.apiKey}`,
        },
        body: JSON.stringify({
          model: this.#config.embeddingModelId,
          input: cleanInput,
          dimensions: this.dimensions,
        }),
        signal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.warn({
          event: "ai.embedding_http_error",
          statusCode: response.status,
        });

        return err(AppError.upstream(`Embedding endpoint returned HTTP ${response.status}.`));
      }

      const parsed = embeddingResponseSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "ai.embedding_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected response format from AI embedding endpoint."));
      }

      const first = parsed.data.data[0];

      if (first === undefined || first.embedding.length !== this.dimensions) {
        return err(
          AppError.upstream(
            `Embedding vector length (${first?.embedding.length ?? 0}) did not match configured ${this.dimensions} dimensions.`,
          ),
        );
      }

      return ok(first.embedding);
    } catch (error) {
      this.#logger.warn({
        event: "ai.embedding_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("AI embedding request timed out or failed."));
    }
  }
}
