import { describe, expect, test } from "bun:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

import { AiChatApplicationService } from "@/application/ai/aiChatUseCases.ts";
import { createOtakuToolExecutors } from "@/application/ai/createOtakuAiTools.ts";
import {
  AgentMemoryExtractionService,
  containsPotentialSecret,
} from "@/application/ai/memoryExtractionService.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import type {
  AgentMemoryGraphRepository,
  MemoryExtractionJob,
  MemoryExtractionQueue,
  TextEmbeddingGenerator,
} from "@/domain/ai/ports.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import {
  redactSensitiveText,
  StructuredJsonLogger,
} from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import { HttpRelateMemoryRepository } from "@/infrastructure/memory/httpRelateMemoryRepository.ts";
import {
  InMemoryAgentMemoryGraphRepository,
  InMemoryAiMemoryRepository,
  InMemoryChatHistoryRepository,
} from "@/infrastructure/memory/inMemoryAiStores.ts";
import { InMemoryWalletAndReferralStore } from "@/infrastructure/memory/inMemoryAuthAndReferralRepositories.ts";
import {
  InMemoryKeyValueCache,
  ManualClock,
} from "@/infrastructure/memory/inMemoryStores.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { OnChainSnsDomainResolver } from "@/infrastructure/solana/snsDomainResolver.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema, type JsonObject } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

interface RecordedRelateQuery {
  readonly path: string;
  readonly authHeader: string | null;
  readonly statement: string;
  readonly parameters: JsonObject;
}

const relateRequestBodySchema = z.object({
  statement: z.string(),
  parameters: z.record(z.string(), jsonValueSchema).default({}),
});

function createTestEnvironment(relateHttpUrl = "") {
  return parseEnvironment({
    APP_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: "https://api.otaku.local",
    DATABASE_URL: "postgres://otaku:otaku@127.0.0.1:5432/otaku_test",
    REDIS_CACHE_URL: "redis://127.0.0.1:6379/0",
    REDIS_QUEUE_URL: "redis://127.0.0.1:6379/1",
    JWT_ACCESS_SECRET: "test-jwt-secret-with-plenty-of-entropy-1234567890",
    RPC_TOKEN_SECRET: "test-rpc-secret-with-plenty-of-entropy-1234567890",
    SOLANA_WEBHOOK_SECRET: "test-webhook-secret-entropy-1234567890",
    SOLANA_RPC_PRIMARY_URL: "https://mainnet.helius-rpc.com/?api-key=test-key",
    SOLANA_RPC_FALLBACK_URL: "https://mainnet.helius-rpc.com/?api-key=test-key",
    RELATE_HTTP_URL: relateHttpUrl,
    RELATE_DATABASE: "neo4j",
    RELATE_AUTH: "relate:super-secret-password",
    RELATE_EMBEDDING_DIMENSIONS: "64",
  });
}

function unitVector64(primaryWeight = 1, secondaryWeight = 0): readonly number[] {
  const vector: number[] = [];

  for (let i = 0; i < 64; i += 1) {
    if (i === 0) {
      vector.push(primaryWeight);
    } else if (i === 1) {
      vector.push(secondaryWeight);
    } else {
      vector.push(0);
    }
  }

  return vector;
}

describe("RelateDB Bi-Temporal Graph + Vector Memory", () => {
  test("HttpRelateMemoryRepository sends Basic Auth, single-statement parameterized Cypher, schema, recall, close, clear, and prune", async () => {
    const queries: RecordedRelateQuery[] = [];
    let forceHttpError = false;
    let forceInvalidJson = false;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (forceHttpError) {
          return Response.json(
            { errors: [{ code: "50N00", message: "RelateDB temporarily unavailable" }] },
            { status: 503 },
          );
        }

        if (forceInvalidJson) {
          return new Response("not-json", { status: 200 });
        }

        const url = new URL(req.url);
        const bodyParsed = relateRequestBodySchema.safeParse(await req.json());

        if (!bodyParsed.success) {
          return Response.json({ errors: [{ code: "42N02", message: "Bad query payload" }] }, { status: 400 });
        }

        const statement = bodyParsed.data.statement;

        queries.push({
          path: url.pathname,
          authHeader: req.headers.get("authorization"),
          statement,
          parameters: bodyParsed.data.parameters,
        });

        if (statement.includes("CREATE (new:Fact")) {
          return Response.json({
            data: { fields: ["id"], values: [["fact_1"]] },
          });
        }

        if (statement.includes("VECTOR INDEX fact_embedding") || statement.includes("RETURN f.id AS id")) {
          return Response.json({
            data: {
              fields: ["id", "memory", "slot", "score", "about", "learnedFrom", "recordedAt", "replaced"],
              values: [
                [
                  "fact_1",
                  "User prefers 25 bps slippage on SOL swaps",
                  "w_alpha/pref/slippage_bps",
                  0.97,
                  ["pref:slippage", "Wallet Owner"],
                  "message",
                  "2026-12-16T10:00:00.000Z",
                  ["User previously used 50 bps slippage"],
                ],
              ],
            },
          });
        }

        if (statement.includes("DETACH DELETE n")) {
          return Response.json({ data: { fields: ["removed"], values: [[3]] } });
        }

        if (statement.includes("RETURN count(f) AS closedCount")) {
          return Response.json({ data: { fields: ["closedCount"], values: [[1]] } });
        }

        if (statement.includes("DETACH DELETE f")) {
          return Response.json({ data: { fields: ["removed"], values: [[2]] } });
        }

        return Response.json({ data: { fields: [], values: [] } });
      },
    });

    try {
      const envRes = createTestEnvironment(server.url.origin);

      expect(envRes.ok).toBe(true);

      if (!envRes.ok) {
        return;
      }

      const logger = new StructuredJsonLogger(() => {});
      const repo = new HttpRelateMemoryRepository(envRes.value.relate, logger);

      const schemaFirst = await repo.ensureSchema();
      const schemaSecond = await repo.ensureSchema();

      expect(schemaFirst.ok).toBe(true);
      expect(schemaSecond.ok).toBe(true);

      // Should create 3 uniqueness constraints + 1 slot index + 1 vector index WITH [f.walletId, f.closedAt], and second ensureSchema is a no-op
      const schemaCountAfterInit = queries.length;

      expect(schemaCountAfterInit).toBe(5);
      expect(queries.some((q) => q.statement.includes("WITH [f.walletId, f.closedAt]"))).toBe(true);

      const expectedAuth = `Basic ${Buffer.from("relate:super-secret-password", "utf8").toString("base64")}`;

      for (const recorded of queries) {
        expect(recorded.path).toBe("/db/neo4j/query/v2");
        expect(recorded.authHeader).toBe(expectedAuth);
        expect(recorded.statement.includes(";")).toBe(false);
      }

      const now = new Date("2026-12-16T10:00:00.000Z");

      const writeRes = await repo.recordEpisodeAndFacts({
        walletId: "w_alpha",
        sessionId: "chat_1",
        episodeId: "ep_1",
        kind: "message",
        occurredAt: now,
        text: "Set my default slippage to 25 bps",
        entities: [
          { key: "user:self", name: "Wallet Owner", entityType: "user" },
          { key: "pref:slippage", name: "Slippage", entityType: "preference" },
        ],
        facts: [
          {
            id: "fact_1",
            slot: "pref/slippage_bps",
            text: "User prefers 25 bps slippage on SOL swaps",
            aboutKeys: ["user:self", "pref:slippage"],
            validFrom: now,
            embedding: unitVector64(0.8, 0.2),
          },
        ],
      });

      expect(writeRes.ok).toBe(true);

      if (writeRes.ok) {
        expect(writeRes.value).toBe(1);
      }

      const recallVectorRes = await repo.recall({
        walletId: "w_alpha",
        queryVector: unitVector64(0.8, 0.2),
        queryText: "what is my slippage",
        limit: 5,
      });

      expect(recallVectorRes.ok).toBe(true);

      if (recallVectorRes.ok) {
        expect(recallVectorRes.value.length).toBe(1);
        expect(recallVectorRes.value[0]?.slot).toBe("w_alpha/pref/slippage_bps");
      }

      const lastVectorQuery = queries[queries.length - 1];

      expect(lastVectorQuery?.statement).toContain("VECTOR INDEX fact_embedding FOR $vector");
      expect(lastVectorQuery?.statement).toContain("WHERE f.walletId = $walletId AND f.closedAt IS NULL");
      expect(lastVectorQuery?.parameters["walletId"]).toBe("w_alpha");

      const recallRecencyRes = await repo.recall({
        walletId: "w_alpha",
        queryVector: null,
        queryText: "",
        limit: 5,
      });

      expect(recallRecencyRes.ok).toBe(true);

      const closeRes = await repo.closeSlot({
        walletId: "w_alpha",
        slot: "pref/slippage_bps",
        closedAt: now,
      });

      expect(closeRes.ok).toBe(true);

      if (closeRes.ok) {
        expect(closeRes.value).toBe(true);
      }

      const pruneRes = await repo.pruneStaleMemories({
        maxActiveFactsPerWallet: 200,
        maxClosedAgeDays: 30,
        now,
      });

      expect(pruneRes.ok).toBe(true);

      const clearRes = await repo.clearWalletMemory("w_alpha");

      expect(clearRes.ok).toBe(true);

      if (clearRes.ok) {
        expect(clearRes.value).toBe(3);
      }

      forceHttpError = true;

      const err503 = await repo.recall({
        walletId: "w_alpha",
        queryVector: null,
        queryText: "test",
        limit: 3,
      });

      expect(err503.ok).toBe(false);

      forceHttpError = false;
      forceInvalidJson = true;

      const errInvalid = await repo.recall({
        walletId: "w_alpha",
        queryVector: null,
        queryText: "test",
        limit: 3,
      });

      expect(errInvalid.ok).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("InMemoryAgentMemoryGraphRepository supports bi-temporal SUPERSEDES, vector similarity, wallet isolation, and pruning", async () => {
    const repo = new InMemoryAgentMemoryGraphRepository();
    const t1 = new Date("2026-11-01T10:00:00.000Z");
    const t2 = new Date("2026-12-16T10:00:00.000Z");

    await repo.recordEpisodeAndFacts({
      walletId: "wallet_a",
      sessionId: "s1",
      episodeId: "ep_a1",
      kind: "message",
      occurredAt: t1,
      text: "User wants conservative 50 bps slippage",
      entities: [{ key: "pref:slippage", name: "Slippage", entityType: "preference" }],
      facts: [
        {
          id: "f_a1",
          slot: "pref/slippage_bps",
          text: "Prefers 50 bps slippage",
          aboutKeys: ["pref:slippage"],
          validFrom: t1,
          embedding: [1, 0, 0, 0],
        },
        {
          id: "f_a_risk",
          slot: "pref/risk_tier",
          text: "Focuses on blue-chip SOL and USDC yields",
          aboutKeys: ["pref:slippage"],
          validFrom: t1,
          embedding: [0, 1, 0, 0],
        },
      ],
    });

    await repo.recordEpisodeAndFacts({
      walletId: "wallet_a",
      sessionId: "s2",
      episodeId: "ep_a2",
      kind: "message",
      occurredAt: t2,
      text: "Change slippage to 25 bps",
      entities: [{ key: "pref:slippage", name: "Slippage", entityType: "preference" }],
      facts: [
        {
          id: "f_a2",
          slot: "pref/slippage_bps",
          text: "Prefers 25 bps slippage",
          aboutKeys: ["pref:slippage"],
          validFrom: t2,
          embedding: [0.95, 0.05, 0, 0],
        },
      ],
    });

    await repo.recordEpisodeAndFacts({
      walletId: "wallet_b",
      sessionId: "s3",
      episodeId: "ep_b1",
      kind: "message",
      occurredAt: t2,
      text: "Wallet B prefers meme coins",
      entities: [{ key: "user:self", name: "Wallet B", entityType: "user" }],
      facts: [
        {
          id: "f_b1",
          slot: "pref/slippage_bps",
          text: "Wallet B uses 300 bps slippage",
          aboutKeys: ["user:self"],
          validFrom: t2,
          embedding: [1, 0, 0, 0],
        },
      ],
    });

    const recallA = await repo.recall({
      walletId: "wallet_a",
      queryVector: [1, 0, 0, 0],
      queryText: "slippage preference",
      limit: 5,
    });

    expect(recallA.ok).toBe(true);

    if (recallA.ok) {
      expect(recallA.value.length).toBe(2);
      expect(recallA.value[0]?.text).toBe("Prefers 25 bps slippage");
      expect(recallA.value[0]?.replaced).toEqual(["Prefers 50 bps slippage"]);
    }

    // OWASP A01 cross-wallet isolation
    const closeAttemptByB = await repo.closeSlot({
      walletId: "wallet_b",
      slot: "wallet_a/pref/slippage_bps",
      closedAt: t2,
    });

    expect(closeAttemptByB.ok).toBe(true);

    const recallB = await repo.recall({
      walletId: "wallet_b",
      queryVector: [1, 0, 0, 0],
      queryText: "slippage",
      limit: 5,
    });

    expect(recallB.ok).toBe(true);

    if (recallB.ok) {
      expect(recallB.value.length).toBe(1);
      expect(recallB.value[0]?.text).toBe("Wallet B uses 300 bps slippage");
    }

    const pruned = await repo.pruneStaleMemories({
      maxActiveFactsPerWallet: 1,
      maxClosedAgeDays: 30,
      now: new Date("2027-02-01T00:00:00.000Z"),
    });

    expect(pruned.ok).toBe(true);

    if (pruned.ok) {
      expect(pruned.value).toBe(2);
    }
  });

  test("AgentMemoryExtractionService extracts durable facts and blocks 12/24-word mnemonics, byte keypairs, and PEM keys", async () => {
    expect(
      containsPotentialSecret(
        "abandon ability able about above absent absorb abstract absurd abuse access accident",
      ),
    ).toBe(true);
    expect(
      containsPotentialSecret(
        "abandon ability able about above absent absorb abstract absurd abuse access accident abandon ability able about above absent absorb abstract absurd abuse access art",
      ),
    ).toBe(true);
    expect(
      containsPotentialSecret(
        `[${Array.from({ length: 64 }, (_, i) => i + 1).join(",")}]`,
      ),
    ).toBe(true);
    expect(containsPotentialSecret("-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----")).toBe(true);
    expect(
      containsPotentialSecret(
        "check tx 5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW please",
      ),
    ).toBe(false);

    let llmCalls = 0;

    const extractionModel = new MockLanguageModelV3({
      doGenerate: async () => {
        llmCalls += 1;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                shouldStore: true,
                entities: [
                  { key: "pref:currency", name: "Display Currency", entityType: "preference" },
                ],
                facts: [
                  {
                    slot: "pref/base_currency",
                    text: "User wants portfolio and swap totals shown in EUR.",
                    aboutKeys: ["pref:currency"],
                  },
                ],
              }),
            },
          ],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 20, text: 20, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });

    const memoryGraph = new InMemoryAgentMemoryGraphRepository();

    const fakeEmbedder: TextEmbeddingGenerator = {
      enabled: true,
      dimensions: 4,
      async embedText() {
        return ok([0.25, 0.5, 0.25, 0]);
      },
    };

    const service = new AgentMemoryExtractionService({
      modelProvider: {
        async resolveModel() {
          return ok(extractionModel);
        },
        async resolveTitleModel() {
          return ok(extractionModel);
        },
      },
      memoryGraph,
      embeddingGenerator: fakeEmbedder,
      clock: new ManualClock(Date.parse("2026-12-16T12:00:00.000Z")),
      logger: new StructuredJsonLogger(() => {}),
    });

    const secretJobRes = await service.processJob({
      walletId: "w_sec",
      chatId: "chat_sec",
      userText:
        "my seed phrase is abandon ability able about above absent absorb abstract absurd abuse access accident",
      assistantText: "Never share seed phrases.",
      occurredAtIso: "2026-12-16T12:00:00.000Z",
    });

    expect(secretJobRes.ok).toBe(true);

    if (secretJobRes.ok) {
      expect(secretJobRes.value).toBe(0);
    }

    expect(llmCalls).toBe(0);

    const normalJobRes = await service.processJob({
      walletId: "w_user",
      chatId: "chat_1",
      userText: "Please always show my amounts in EUR from now on.",
      assistantText: "Got it, I'll note your EUR display currency preference.",
      occurredAtIso: "2026-12-16T12:00:00.000Z",
    });

    expect(normalJobRes.ok).toBe(true);

    if (normalJobRes.ok) {
      expect(normalJobRes.value).toBe(1);
    }

    expect(llmCalls).toBe(1);

    const recalled = await memoryGraph.recall({
      walletId: "w_user",
      queryVector: [0.25, 0.5, 0.25, 0],
      queryText: "currency",
      limit: 5,
    });

    expect(recalled.ok).toBe(true);

    if (recalled.ok) {
      expect(recalled.value[0]?.slot).toBe("w_user/pref/base_currency");
      expect(recalled.value[0]?.text).toContain("EUR");
    }
  });

  test("AiChatApplicationService injects RelateDB recall, fails open on RelateDB outages, deduplicates extraction jobs, syncs agentMemory, and redacts Basic Auth logs", async () => {
    expect(redactSensitiveText("Authorization=Basic dXNlcjpzZWNyZXQ=")).toBe(
      "Authorization=Basic [REDACTED]",
    );

    const envRes = createTestEnvironment("");

    if (!envRes.ok) {
      throw new Error(envRes.error.message);
    }

    const config = envRes.value;
    const clock = new ManualClock(Date.parse("2026-12-16T14:00:00.000Z"));
    const logger = new StructuredJsonLogger(() => {});
    const cache = new InMemoryKeyValueCache(clock);
    const store = new InMemoryWalletAndReferralStore();
    const rpcUpstream = new HttpSolanaRpcUpstream(config.solanaRpc, logger);
    const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);
    const marketClient = new CoinGeckoAndJupiterMarketClient(config.coingecko, config.jupiter, logger);

    const portfolioService = new PortfolioApplicationService({
      holdingsGateway: heliusClient,
      priceGateway: marketClient,
      nftCollectionGateway: marketClient,
      historyGateway: heliusClient,
      domainResolver: new OnChainSnsDomainResolver(rpcUpstream, logger),
      snapshotRepository: store,
      webhookRegistry: store,
      cache,
      clock,
      logger,
      profileRepository: store,
    });

    const marketService = new MarketDiscoveryApplicationService({
      gateway: marketClient,
      cache,
      logger,
      fxRateResolver: portfolioService,
    });

    const tokenIntelligence = new CoinGeckoHeliusTokenIntelligenceClient(
      config.coingecko,
      config.jupiter,
      rpcUpstream,
      logger,
    );

    const chatRepository = new InMemoryChatHistoryRepository();
    const memoryRepository = new InMemoryAiMemoryRepository();
    const memoryGraph = new InMemoryAgentMemoryGraphRepository();
    const enqueuedJobs: MemoryExtractionJob[] = [];

    const memoryExtractionQueue: MemoryExtractionQueue = {
      async enqueue(job) {
        enqueuedJobs.push(job);
      },
    };

    await memoryGraph.recordEpisodeAndFacts({
      walletId: "w_chat",
      sessionId: "prev",
      episodeId: "ep_prev",
      kind: "message",
      occurredAt: clock.nowDate(),
      text: "User trades JitoSOL and prefers 20 bps slippage",
      entities: [{ key: "pref:slippage", name: "Slippage", entityType: "preference" }],
      facts: [
        {
          id: "f_seeded",
          slot: "pref/slippage_bps",
          text: "Prefers 20 bps max slippage on Jupiter routes",
          aboutKeys: ["pref:slippage"],
          validFrom: clock.nowDate(),
          embedding: null,
        },
      ],
    });

    const capturedSystemPrompts: string[] = [];
    const capturedUserPrompts: string[] = [];

    const mockModel = new MockLanguageModelV3({
      doStream: async (options) => {
        for (const msg of options.prompt) {
          if (msg.role === "system") {
            capturedSystemPrompts.push(msg.content);
          }

          if (msg.role === "user") {
            const text = msg.content
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("\n");

            capturedUserPrompts.push(text);
          }
        }

        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t1" },
              {
                type: "text-delta",
                id: "t1",
                delta: JSON.stringify({
                  content: "Using your 20 bps preference.",
                  card: { type: "conversation" },
                }),
              },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 10, text: 10, reasoning: 0 },
                },
              },
            ],
          }),
        };
      },
    });

    const aiService = new AiChatApplicationService({
      modelProvider: {
        async resolveModel() {
          return ok(mockModel);
        },
      },
      maxSteps: 3,
      chatRepository,
      memoryRepository,
      portfolioService,
      marketService,
      tokenIntelligence,
      memoryGraph,
      memoryExtractionQueue,
      clock,
      logger,
    });

    const createdSession = await aiService.createChatSession({
      walletId: "w_chat",
      title: "Test Session",
    });

    const streamRes = await aiService.streamChat({
      walletId: "w_chat",
      publicKey: "11111111111111111111111111111111",
      requestId: "req_1",
      messages: [
        {
          role: "user",
          content: "Remember my slippage preference?",
        },
      ],
    });

    expect(streamRes.ok).toBe(true);

    if (streamRes.ok) {
      const bodyText = await streamRes.value.text();

      const reassembledDelta = [...bodyText.matchAll(/"delta":"((?:\\.|[^"\\])*)"/gu)]
        .map((m) => JSON.parse(`"${m[1] ?? ""}"`))
        .join("");

      expect(reassembledDelta).toContain("Using your 20 bps preference.");
    }

    expect(capturedSystemPrompts[0]).not.toContain("Recalled Long-Term User Context (RelateDB):");
    expect(capturedUserPrompts[0]).toContain("<wallet_context>");
    expect(capturedUserPrompts[1]).toContain("Recalled Long-Term User Context (RelateDB):");
    expect(capturedUserPrompts[1]).toContain("Prefers 20 bps max slippage on Jupiter routes");
    expect(enqueuedJobs.length).toBe(1);

    // Syncing the exact same user message right after streamChat must deduplicate
    await aiService.syncChatMessages({
      walletId: "w_chat",
      chatId: createdSession.id,
      messages: [
        {
          localId: "l1",
          role: "user",
          contentText: "Remember my slippage preference?",
          contentParts: [],
        },
        {
          localId: "l2",
          role: "assistant",
          contentText: "Using your 20 bps preference.",
          contentParts: [],
        },
      ],
    });

    expect(enqueuedJobs.length).toBe(1);

    // Syncing explicit agentMemory save + secret rejection + clear
    const toolExecutors = createOtakuToolExecutors({
      walletId: "w_chat",
      publicKey: "11111111111111111111111111111111",
      memoryRepository,
      portfolioService,
      marketService,
      tokenIntelligence,
      memoryGraph,
      clock,
      logger,
    });

    const blockedToolSave = await toolExecutors.agentMemory({
      action: "save",
      key: "seed",
      valueJson:
        "abandon ability able about above absent absorb abstract absurd abuse access accident",
    });

    expect(blockedToolSave.ok).toBe(false);

    const validToolSave = await toolExecutors.agentMemory({
      action: "save",
      key: "risk_style",
      valueJson: "moderate",
    });

    expect(validToolSave.ok).toBe(true);

    const kvStored = await memoryRepository.getAll("w_chat");

    expect(kvStored["risk_style"]).toBe("moderate");

    const graphAfterToolSave = await memoryGraph.recall({
      walletId: "w_chat",
      queryVector: null,
      queryText: "risk_style",
      limit: 10,
    });

    expect(graphAfterToolSave.ok).toBe(true);

    if (graphAfterToolSave.ok) {
      expect(graphAfterToolSave.value.some((f) => f.slot === "w_chat/kv/risk_style")).toBe(true);
    }

    await aiService.clearMemory("w_chat", "risk_style");

    const graphAfterClearKey = await memoryGraph.recall({
      walletId: "w_chat",
      queryVector: null,
      queryText: "risk_style",
      limit: 10,
    });

    expect(graphAfterClearKey.ok).toBe(true);

    if (graphAfterClearKey.ok) {
      expect(graphAfterClearKey.value.some((f) => f.slot === "w_chat/kv/risk_style")).toBe(false);
    }

    // Fail-open when RelateDB returns 503
    const failingGraph: AgentMemoryGraphRepository = {
      async ensureSchema(): Promise<Result<true, AppError>> {
        return err(AppError.upstream("RelateDB down"));
      },
      async recordEpisodeAndFacts(): Promise<Result<number, AppError>> {
        return err(AppError.upstream("RelateDB down"));
      },
      async closeSlot(): Promise<Result<boolean, AppError>> {
        return err(AppError.upstream("RelateDB down"));
      },
      async recall() {
        return err(AppError.upstream("RelateDB down"));
      },
      async clearWalletMemory(): Promise<Result<number, AppError>> {
        return err(AppError.upstream("RelateDB down"));
      },
      async pruneStaleMemories(): Promise<Result<number, AppError>> {
        return err(AppError.upstream("RelateDB down"));
      },
    };

    const failOpenService = new AiChatApplicationService({
      modelProvider: {
        async resolveModel() {
          return ok(mockModel);
        },
      },
      maxSteps: 3,
      chatRepository,
      memoryRepository,
      portfolioService,
      marketService,
      tokenIntelligence,
      memoryGraph: failingGraph,
      clock,
      logger,
    });

    const failOpenRes = await failOpenService.streamChat({
      walletId: "w_chat",
      publicKey: "11111111111111111111111111111111",
      requestId: "req_fail_open",
      messages: [{ role: "user", content: "Hello" }],
    });

    expect(failOpenRes.ok).toBe(true);
  });
});
