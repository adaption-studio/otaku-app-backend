import { generateText, Output } from "ai";
import { z } from "zod";

import { buildDeepSeekResponsesProviderOptions } from "@/application/ai/deepSeekCacheOptions.ts";

import type {
  AgentMemoryGraphRepository,
  AiLanguageModelProvider,
  MemoryEntityRef,
  MemoryExtractionJob,
  MemoryFactDraft,
  TextEmbeddingGenerator,
} from "@/domain/ai/ports.ts";
import { AppError } from "@/shared/errors.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const PEM_KEY_PATTERN = /-----BEGIN\s+(?:[A-Z0-9\s]+\s+)?PRIVATE KEY-----/i;

const BYTE_ARRAY_KEY_PATTERN = /\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/;

const LABELED_SECRET_PATTERN =
  /(?:private[\s_-]*key|secret[\s_-]*key|seed[\s_-]*phrase|recovery[\s_-]*phrase|mnemonic|keypair)\s*(?:is|=|:|-)?\s*(?:["']?[1-9A-HJ-NP-Za-km-z]{44,128}["']?|(?:[a-z]{3,8}\s+){11,}[a-z]{3,8})/i;

const TWELVE_TO_TWENTYFOUR_WORDS_PATTERN =
  /(?:^|[\s:="'])([a-z]{3,8}(?:\s+[a-z]{3,8}){11,23})(?:$|[\s."'])/;

const BARE_LONG_KEYPAIR_PATTERN = /(?:^|[\s:="'])([1-9A-HJ-NP-Za-km-z]{64,128})(?:$|[\s."'])/;

const SOLANA_TX_SIGNATURE_CONTEXT_PATTERN =
  /(?:tx|transaction|signature|txid|solscan|explorer|orbmarkets|hash)/i;

const extractedEntitySchema = z.object({
  key: z
    .string()
    .describe("Canonical lowercase key like 'user:profile', 'token:sol', or 'pref:slippage'."),
  name: z.string().describe("Human-readable label for the entity."),
  entityType: z
    .enum(["user", "token", "preference", "goal", "strategy", "watchlist"])
    .describe("Category of entity."),
});

const extractedFactSchema = z.object({
  slot: z
    .string()
    .describe(
      "Canonical key for facts that replace older values, e.g. 'pref/slippage_bps', 'pref/base_currency', 'strategy/dca', 'watchlist/sol'.",
    ),
  text: z
    .string()
    .describe("Short atomic factual statement under 220 characters describing a durable user preference or fact."),
  aboutKeys: z
    .array(z.string())
    .describe("List of entity keys from entities array referenced by this fact."),
});

const memoryExtractionOutputSchema = z.object({
  shouldStore: z
    .boolean()
    .describe("True only when the turn reveals a durable user preference, portfolio rule, goal, or fact."),
  entities: z.array(extractedEntitySchema).describe("Up to 4 normalized entities."),
  facts: z.array(extractedFactSchema).describe("Up to 3 concise atomic facts."),
});

export function containsPotentialSecret(text: string): boolean {
  if (PEM_KEY_PATTERN.test(text) || BYTE_ARRAY_KEY_PATTERN.test(text)) {
    return true;
  }

  if (LABELED_SECRET_PATTERN.test(text)) {
    return true;
  }

  const wordRun = TWELVE_TO_TWENTYFOUR_WORDS_PATTERN.exec(text);

  if (wordRun !== null && wordRun[1] !== undefined) {
    const words = wordRun[1].trim().split(/\s+/);

    if (words.length === 12 || words.length === 15 || words.length === 18 || words.length === 24) {
      return true;
    }
  }

  const longBase58 = BARE_LONG_KEYPAIR_PATTERN.exec(text);

  if (
    longBase58 !== null &&
    longBase58[1] !== undefined &&
    !SOLANA_TX_SIGNATURE_CONTEXT_PATTERN.test(text)
  ) {
    return true;
  }

  return false;
}

function normalizeIdentifier(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:/_.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);

  return cleaned.length > 0 ? cleaned : fallback;
}

function parseOccurredAt(iso: string, fallback: Date): Date {
  const parsed = new Date(iso);

  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

export async function recordExplicitGraphMemory(input: {
  readonly memoryGraph: AgentMemoryGraphRepository;
  readonly embeddingGenerator?: TextEmbeddingGenerator | undefined;
  readonly walletId: string;
  readonly key: string;
  readonly serializedValue: string;
  readonly occurredAt: Date;
  readonly logger: Logger;
}): Promise<void> {
  try {
    const cleanKey = input.key.trim();
    const factText = `${cleanKey}: ${input.serializedValue}`.slice(0, 320);
    let embedding: readonly number[] | null = null;

    if (input.embeddingGenerator !== undefined && input.embeddingGenerator.enabled) {
      const embedResult = await input.embeddingGenerator.embedText(factText);

      if (embedResult.ok) {
        embedding = embedResult.value;
      }
    }

    const slotKey = `kv/${cleanKey.toLowerCase()}`;

    const prefEntityKey = `pref:${cleanKey.toLowerCase()}`;

    const graphResult = await input.memoryGraph.recordEpisodeAndFacts({
      walletId: input.walletId,
      sessionId: `explicit_${input.walletId}`,
      episodeId: `ep_${Bun.randomUUIDv7()}`,
      kind: "explicit_memory",
      occurredAt: input.occurredAt,
      text: `Explicit memory save ${factText}`.slice(0, 400),
      entities: [
        { key: "user:self", name: "Wallet Owner", entityType: "user" },
        { key: prefEntityKey, name: cleanKey, entityType: "preference" },
      ],
      facts: [
        {
          id: `fact_${Bun.randomUUIDv7()}`,
          slot: slotKey,
          text: factText,
          aboutKeys: ["user:self", prefEntityKey],
          validFrom: input.occurredAt,
          embedding,
        },
      ],
    });

    if (!graphResult.ok) {
      input.logger.warn({
        event: "ai.memory_graph_explicit_sync_failed",
        detail: `code=${graphResult.error.code}`,
      });
    }
  } catch (error) {
    input.logger.warn({
      event: "ai.memory_graph_explicit_sync_failed",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface AgentMemoryExtractionDependencies {
  readonly modelProvider: AiLanguageModelProvider;
  readonly memoryGraph: AgentMemoryGraphRepository;
  readonly embeddingGenerator?: TextEmbeddingGenerator | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

export class AgentMemoryExtractionService {
  readonly #modelProvider: AiLanguageModelProvider;
  readonly #memoryGraph: AgentMemoryGraphRepository;
  readonly #embeddingGenerator: TextEmbeddingGenerator | undefined;
  readonly #clock: Clock;
  readonly #logger: Logger;

  constructor(deps: AgentMemoryExtractionDependencies) {
    this.#modelProvider = deps.modelProvider;
    this.#memoryGraph = deps.memoryGraph;
    this.#embeddingGenerator = deps.embeddingGenerator;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
  }

  async processJob(job: MemoryExtractionJob): Promise<Result<number, AppError>> {
    const userText = job.userText.trim().slice(0, 1200);
    const assistantText = job.assistantText.trim().slice(0, 1200);

    if (userText.length === 0) {
      return ok(0);
    }

    if (containsPotentialSecret(userText) || containsPotentialSecret(assistantText)) {
      this.#logger.warn({
        event: "ai.memory_extraction_secret_blocked",
        detail: `walletId=${job.walletId}`,
      });

      return ok(0);
    }

    const modelResult =
      this.#modelProvider.resolveTitleModel !== undefined
        ? await this.#modelProvider.resolveTitleModel()
        : await this.#modelProvider.resolveModel();

    if (!modelResult.ok) {
      return err(modelResult.error);
    }

    const generated = await generateText({
      model: modelResult.value,
      instructions: [
        "Extract ONLY durable user preferences, trading constraints, risk settings, watchlist interests, or explicit personal goals from this Solana wallet chat turn.",
        "IGNORE transient spot prices, one-off greetings, general market trivia, and assistant tool disclaimers.",
        "NEVER extract private keys, seed phrases, mnemonics, or passwords.",
        "Use stable canonical slot names like 'pref/slippage_bps', 'pref/currency', 'pref/risk_profile', 'watchlist/token', or 'goal/portfolio' so newer preferences supersede older values cleanly.",
      ].join("\n"),
      prompt: `User: ${userText}\nAssistant: ${assistantText}`,
      output: Output.object({
        schema: memoryExtractionOutputSchema,
      }),
      maxOutputTokens: 450,
      providerOptions: buildDeepSeekResponsesProviderOptions("memory", job.walletId),
    });

    const parsed = memoryExtractionOutputSchema.safeParse(generated.output);

    if (!parsed.success || !parsed.data.shouldStore || parsed.data.facts.length === 0) {
      return ok(0);
    }

    const entities: MemoryEntityRef[] = [
      {
        key: "user:self",
        name: "Wallet Owner",
        entityType: "user",
      },
    ];

    const seenKeys = new Set<string>(["user:self"]);

    for (const entity of parsed.data.entities.slice(0, 4)) {
      const cleanKey = normalizeIdentifier(entity.key, "entity:unknown");

      if (seenKeys.has(cleanKey)) {
        continue;
      }

      seenKeys.add(cleanKey);
      entities.push({
        key: cleanKey,
        name: entity.name.trim().slice(0, 80) || cleanKey,
        entityType: entity.entityType,
      });
    }

    const occurredAt = parseOccurredAt(job.occurredAtIso, this.#clock.nowDate());
    const factDrafts: MemoryFactDraft[] = [];

    for (const fact of parsed.data.facts.slice(0, 3)) {
      const cleanFactText = fact.text.trim().slice(0, 320);

      if (cleanFactText.length < 4 || containsPotentialSecret(cleanFactText)) {
        continue;
      }

      const cleanSlot = normalizeIdentifier(fact.slot, "fact/general");
      const aboutKeys: string[] = [];

      for (const rawKey of fact.aboutKeys.slice(0, 4)) {
        const cleanAbout = normalizeIdentifier(rawKey, "");

        if (cleanAbout.length > 0 && seenKeys.has(cleanAbout)) {
          aboutKeys.push(cleanAbout);
        }
      }

      if (aboutKeys.length === 0) {
        aboutKeys.push("user:self");
      }

      let embedding: readonly number[] | null = null;

      if (this.#embeddingGenerator !== undefined && this.#embeddingGenerator.enabled) {
        const embedResult = await this.#embeddingGenerator.embedText(cleanFactText);

        if (embedResult.ok) {
          embedding = embedResult.value;
        } else {
          this.#logger.warn({
            event: "ai.memory_embedding_skipped",
            detail: `code=${embedResult.error.code}`,
          });
        }
      }

      factDrafts.push({
        id: `fact_${Bun.randomUUIDv7()}`,
        slot: cleanSlot,
        text: cleanFactText,
        aboutKeys,
        validFrom: occurredAt,
        embedding,
      });
    }

    if (factDrafts.length === 0) {
      return ok(0);
    }

    const episodeSummary = `User: ${userText.slice(0, 220)} | Assistant: ${assistantText.slice(0, 150)}`.slice(
      0,
      400,
    );

    return this.#memoryGraph.recordEpisodeAndFacts({
      walletId: job.walletId,
      sessionId: job.chatId,
      episodeId: `ep_${Bun.randomUUIDv7()}`,
      kind: "message",
      occurredAt,
      text: episodeSummary,
      entities,
      facts: factDrafts,
    });
  }
}
