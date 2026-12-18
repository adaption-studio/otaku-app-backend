import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";

import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import type {
  AgentRepository,
  AgentSignalJob,
  AgentSignalQueue,
  AgentWalletGateway,
  AutonomousAgent,
} from "@/domain/agents/ports.ts";
import type {
  AiLanguageModelProvider,
  CryptoNewsAndSocialGateway,
  SolanaTransferBuilder,
  TokenIntelligenceGateway,
} from "@/domain/ai/ports.ts";
import type { PushNotificationQueue } from "@/domain/push/ports.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import type { SignedTransactionBroadcaster } from "@/domain/swap/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import {
  parseDecimalToBaseUnits,
  SOL_MINT_ADDRESS,
} from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const USDC_MINT_ADDRESS = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const MAX_AGENT_SLIPPAGE_BPS = 500;

const MIN_AGENT_SLIPPAGE_BPS = 10;

const MAX_TOOL_STEPS = 5;

const TWITTER_LAST_ID_TTL_SECONDS = 86_400 * 7;

export interface AgentCoroutineRunnerDependencies {
  readonly agentRepository: AgentRepository;
  readonly walletGateway: AgentWalletGateway;
  readonly signalQueue: AgentSignalQueue;
  readonly modelProvider: AiLanguageModelProvider;
  readonly portfolioService: PortfolioApplicationService;
  readonly marketService: MarketDiscoveryApplicationService;
  readonly tokenIntelligence: TokenIntelligenceGateway;
  readonly swapService: SwapApplicationService;
  readonly transactionBroadcaster: SignedTransactionBroadcaster;
  readonly pushQueue: PushNotificationQueue;
  readonly transferBuilder?: SolanaTransferBuilder | undefined;
  readonly newsSocialGateway?: CryptoNewsAndSocialGateway | undefined;
  readonly cache: KeyValueCache;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface TwitterPollSummary {
  readonly polledAgents: number;
  readonly polledHandles: number;
  readonly enqueuedSignals: number;
}

export interface ProcessSignalOutcome {
  readonly processed: boolean;
  readonly reason: string;
}

const getAgentPortfolioInputSchema = z.object({});

const getTokenDetailsInputSchema = z.object({
  mintAddress: z.string().trim().min(32).max(48),
});

const getTrendingTokensInputSchema = z.object({
  category: z.enum(["trending", "gainers", "volume", "market_cap", "new"]).default("trending"),
  limit: z.number().int().min(1).max(15).default(8),
});

const searchTokensInputSchema = z.object({
  query: z.string().trim().min(1).max(80),
  limit: z.number().int().min(1).max(10).default(5),
});

const getWatchedWalletActivityInputSchema = z.object({
  walletAddress: z.string().trim().min(32).max(48),
  limit: z.number().int().min(1).max(15).default(5),
});

const swapParamsInputSchema = z.object({
  inputMint: z.string().trim().min(32).max(48),
  outputMint: z.string().trim().min(32).max(48),
  amountDecimal: z.string().trim().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u),
  slippageBps: z.number().int().min(MIN_AGENT_SLIPPAGE_BPS).max(MAX_AGENT_SLIPPAGE_BPS).default(100),
});

const notifyOwnerInputSchema = z.object({
  title: z.string().trim().min(1).max(80),
  body: z.string().trim().min(1).max(240),
});

function buildAgentSystemPrompt(agent: AutonomousAgent): string {
  const watchedWalletsLine =
    agent.watchWallets.length > 0 ? agent.watchWallets.join(", ") : "none configured";

  const watchedTwitterLine =
    agent.watchTwitter.length > 0
      ? agent.watchTwitter.map((h) => `@${h}`).join(", ")
      : "none configured";

  return [
    `You are "${agent.name}", an autonomous Solana trading & intelligence agent running in Otaku Worker.`,
    `Your dedicated Coinbase CDP Solana Server Wallet address is: ${agent.cdpWalletAddress}`,
    `Your owner's Solana address is: ${agent.ownerPublicKey}`,
    `Watched Solana wallets: ${watchedWalletsLine}`,
    `Watched X (Twitter) handles: ${watchedTwitterLine}`,
    "",
    "OWNER STRATEGY / INSTRUCTIONS:",
    agent.systemInstruction,
    "",
    "STRICT OPERATING RULES:",
    "1. Use your tools carefully to inspect portfolio balances, live token prices, liquidity, rug safety, watched wallet transactions, and Jupiter quotes.",
    "2. Never invent prices, balances, or transaction signatures — rely strictly on tool results.",
    "3. Before swapping into any unfamiliar meme token, inspect token safety/liquidity first and verify the agent wallet holds enough SOL/token balance.",
    "4. Keep slippage <= 500 bps (5%).",
    "5. After an important signal or trade execution, call notifyOwner with a concise alert.",
    "6. Keep your final response concise (1-4 plain sentences, no markdown tables or fluff).",
  ].join("\n");
}

function buildSignalPrompt(job: AgentSignalJob): string {
  const serializedPayload = JSON.stringify(job.payload);

  return [
    `Signal Type: ${job.type}`,
    `Signal ID: ${job.signalId}`,
    `Timestamp (ms): ${String(job.createdAtMs)}`,
    `Summary: ${job.summary}`,
    `Payload JSON: ${serializedPayload}`,
    "",
    "Evaluate this signal against your strategy and decide whether to inspect market/wallet state, execute a trade with your CDP wallet, alert your owner, or stand by.",
  ].join("\n");
}

export class AgentCoroutineRunnerService {
  readonly #deps: AgentCoroutineRunnerDependencies;

  constructor(deps: AgentCoroutineRunnerDependencies) {
    this.#deps = deps;
  }

  async #resolveAmountBaseUnits(
    inputMint: string,
    amountDecimal: string,
  ): Promise<Result<string, AppError>> {
    if (this.#deps.transferBuilder !== undefined) {
      const meta = await this.#deps.transferBuilder.getMintMetadata(inputMint);

      if (!meta.ok) {
        return meta;
      }

      const units = parseDecimalToBaseUnits(amountDecimal, meta.value.decimals);

      if (!units.ok) {
        return units;
      }

      return ok(units.value.toString());
    }

    if (inputMint === SOL_MINT_ADDRESS) {
      const units = parseDecimalToBaseUnits(amountDecimal, 9);

      return units.ok ? ok(units.value.toString()) : units;
    }

    if (inputMint === USDC_MINT_ADDRESS) {
      const units = parseDecimalToBaseUnits(amountDecimal, 6);

      return units.ok ? ok(units.value.toString()) : units;
    }

    return err(
      AppError.validation(
        "Token decimal conversion unavailable for this mint without RPC mint metadata.",
      ),
    );
  }

  #buildToolsForAgent(agent: AutonomousAgent) {
    const deps = this.#deps;
    const allowedWalletSet = new Set<string>([agent.cdpWalletAddress, ...agent.watchWallets]);

    return {
      getAgentPortfolio: tool({
        description:
          "Inspect the autonomous agent's own Coinbase CDP Solana wallet SOL and SPL token balances.",
        inputSchema: getAgentPortfolioInputSchema,
        execute: async () => {
          const portfolio = await deps.portfolioService.getUnifiedPortfolio({
            walletId: `agent:${agent.id}`,
            publicKey: agent.cdpWalletAddress,
            bypassCache: true,
          });

          if (!portfolio.ok) {
            return { ok: false, error: portfolio.error.message };
          }

          return {
            ok: true,
            walletAddress: agent.cdpWalletAddress,
            totalUsd: portfolio.value.totalBalance,
            items: portfolio.value.items.slice(0, 20),
          };
        },
      }),

      getTokenDetails: tool({
        description:
          "Fetch live CoinGecko/Helius token price, market cap, liquidity, 24h change, and on-chain rug safety audit for a Solana mint.",
        inputSchema: getTokenDetailsInputSchema,
        execute: async ({ mintAddress }) => {
          const cleanMint = mintAddress.trim();

          if (!decodeSolanaPublicKey(cleanMint).ok) {
            return { ok: false, error: "Invalid Solana token mint address." };
          }

          const [details, safety] = await Promise.all([
            deps.tokenIntelligence.fetchTokenDetails(cleanMint),
            deps.tokenIntelligence.checkTokenSafety(cleanMint),
          ]);

          if (!details.ok) {
            return { ok: false, error: details.error.message };
          }

          return {
            ok: true,
            token: {
              ...details.value,
              chartData: null,
            },
            safety: safety.ok ? safety.value : null,
          };
        },
      }),

      getTrendingTokens: tool({
        description: "List trending, top gainers, volume leaders, or new Solana tokens via CoinGecko.",
        inputSchema: getTrendingTokensInputSchema,
        execute: async ({ category, limit }) => {
          const listed = await deps.marketService.listTokens({
            tab: category,
            limit,
          });

          if (!listed.ok) {
            return { ok: false, error: listed.error.message };
          }

          return { ok: true, tokens: listed.value };
        },
      }),

      searchTokens: tool({
        description: "Search Solana tokens by name, ticker symbol, or mint address.",
        inputSchema: searchTokensInputSchema,
        execute: async ({ query, limit }) => {
          const found = await deps.tokenIntelligence.searchTokens(query, limit);

          if (!found.ok) {
            return { ok: false, error: found.error.message };
          }

          return { ok: true, tokens: found.value };
        },
      }),

      getWatchedWalletActivity: tool({
        description:
          "Fetch recent Helius parsed transactions for either the agent's own wallet or one of its configured watched wallets.",
        inputSchema: getWatchedWalletActivityInputSchema,
        execute: async ({ walletAddress, limit }) => {
          const target = walletAddress.trim();

          if (!allowedWalletSet.has(target)) {
            return {
              ok: false,
              error: "Wallet address is not in this agent's allowed watched wallet list.",
            };
          }

          const history = await deps.portfolioService.getTransactionHistory({
            publicKey: target,
            limit,
          });

          if (!history.ok) {
            return { ok: false, error: history.error.message };
          }

          return {
            ok: true,
            walletAddress: target,
            transactions: history.value.items,
          };
        },
      }),

      getSwapQuote: tool({
        description: "Get a live Jupiter v2 swap quote before executing a trade.",
        inputSchema: swapParamsInputSchema,
        execute: async ({ inputMint, outputMint, amountDecimal, slippageBps }) => {
          const cleanInput = inputMint.trim();
          const cleanOutput = outputMint.trim();

          if (!decodeSolanaPublicKey(cleanInput).ok || !decodeSolanaPublicKey(cleanOutput).ok) {
            return { ok: false, error: "Invalid Solana input or output mint address." };
          }

          const baseUnitsResult = await this.#resolveAmountBaseUnits(cleanInput, amountDecimal);

          if (!baseUnitsResult.ok) {
            return { ok: false, error: baseUnitsResult.error.message };
          }

          const boundedSlippage = Math.max(
            MIN_AGENT_SLIPPAGE_BPS,
            Math.min(MAX_AGENT_SLIPPAGE_BPS, Math.trunc(slippageBps)),
          );

          const quote = await deps.swapService.getQuote({
            inputMint: cleanInput,
            outputMint: cleanOutput,
            amountBaseUnits: baseUnitsResult.value,
            slippageBps: boundedSlippage,
          });

          if (!quote.ok) {
            return { ok: false, error: quote.error.message };
          }

          return { ok: true, quote: quote.value };
        },
      }),

      executeAgentSwap: tool({
        description:
          "Execute an autonomous Solana token swap from the agent's Coinbase CDP wallet using Jupiter Swap v2 and broadcast it on-chain.",
        inputSchema: swapParamsInputSchema,
        execute: async ({ inputMint, outputMint, amountDecimal, slippageBps }) => {
          const cleanInput = inputMint.trim();
          const cleanOutput = outputMint.trim();

          if (!decodeSolanaPublicKey(cleanInput).ok || !decodeSolanaPublicKey(cleanOutput).ok) {
            return { ok: false, error: "Invalid Solana input or output mint address." };
          }

          if (cleanInput === cleanOutput) {
            return { ok: false, error: "Input and output mints must differ." };
          }

          const baseUnitsResult = await this.#resolveAmountBaseUnits(cleanInput, amountDecimal);

          if (!baseUnitsResult.ok) {
            return { ok: false, error: baseUnitsResult.error.message };
          }

          const boundedSlippage = Math.max(
            MIN_AGENT_SLIPPAGE_BPS,
            Math.min(MAX_AGENT_SLIPPAGE_BPS, Math.trunc(slippageBps)),
          );

          const built = await deps.swapService.buildSwapTransaction({
            takerPublicKey: agent.cdpWalletAddress,
            inputMint: cleanInput,
            outputMint: cleanOutput,
            amountBaseUnits: baseUnitsResult.value,
            slippageBps: boundedSlippage,
            gasless: false,
          });

          if (!built.ok) {
            return { ok: false, error: built.error.message };
          }

          const signed = await deps.walletGateway.signTransaction({
            address: agent.cdpWalletAddress,
            unsignedTransactionBase64: built.value.swapTransaction,
            idempotencyKey: Bun.randomUUIDv7(),
          });

          if (!signed.ok) {
            return { ok: false, error: signed.error.message };
          }

          const broadcast = await deps.transactionBroadcaster.broadcastSignedTransaction(
            signed.value,
          );

          if (!broadcast.ok) {
            return { ok: false, error: broadcast.error.message };
          }

          const txSignature = broadcast.value;

          await deps.agentRepository.recordAction({
            id: Bun.randomUUIDv7(),
            agentId: agent.id,
            ownerWalletId: agent.ownerWalletId,
            actionType: "swap",
            message: `Swapped ${amountDecimal} from ${cleanInput} to ${cleanOutput}.`,
            txSignature,
            metadata: {
              inputMint: cleanInput,
              outputMint: cleanOutput,
              amountDecimal,
              amountBaseUnits: baseUnitsResult.value,
              slippageBps: boundedSlippage,
              jupiterRequestId: built.value.jupiterRequestId,
            },
          });

          return {
            ok: true,
            txSignature,
            inputMint: cleanInput,
            outputMint: cleanOutput,
            amountDecimal,
          };
        },
      }),

      notifyOwner: tool({
        description:
          "Send a push notification alert to the agent owner's mobile device and log an alert action.",
        inputSchema: notifyOwnerInputSchema,
        execute: async ({ title, body }) => {
          await deps.pushQueue.enqueue({
            walletId: agent.ownerWalletId,
            title,
            body,
            eventType: "AGENT_ALERT",
          });

          await deps.agentRepository.recordAction({
            id: Bun.randomUUIDv7(),
            agentId: agent.id,
            ownerWalletId: agent.ownerWalletId,
            actionType: "alert",
            message: `${title}: ${body}`,
            metadata: { title, body },
          });

          return { ok: true, notified: true };
        },
      }),
    };
  }

  async processSignal(job: AgentSignalJob): Promise<ProcessSignalOutcome> {
    const found = await this.#deps.agentRepository.findById(job.agentId);

    if (!found.present) {
      return { processed: false, reason: "agent_not_found" };
    }

    const agent = found.value;

    if (agent.status !== "active") {
      return { processed: false, reason: `agent_status_${agent.status}` };
    }

    const modelResult = await this.#deps.modelProvider.resolveModel();

    if (!modelResult.ok) {
      this.#deps.logger.warn({
        event: "agent.model_unavailable",
        detail: `agentId=${agent.id} code=${modelResult.error.code}`,
      });

      await this.#deps.agentRepository.recordAction({
        id: Bun.randomUUIDv7(),
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        actionType: "error",
        message: "AI model is temporarily unavailable to process signal.",
        metadata: { signalId: job.signalId, signalType: job.type },
      });

      return { processed: false, reason: "model_unavailable" };
    }

    try {
      const response = await generateText({
        model: modelResult.value,
        system: buildAgentSystemPrompt(agent),
        prompt: buildSignalPrompt(job),
        tools: this.#buildToolsForAgent(agent),
        stopWhen: stepCountIs(MAX_TOOL_STEPS),
      });

      const summaryText = response.text.trim();

      if (summaryText.length > 0) {
        await this.#deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: "thought",
          message: summaryText,
          metadata: {
            signalId: job.signalId,
            signalType: job.type,
            stepsUsed: response.steps.length,
          },
        });
      }

      await this.#deps.agentRepository.touchLastActive(
        agent.id,
        this.#deps.clock.nowDate().toISOString(),
      );

      return { processed: true, reason: "completed" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      this.#deps.logger.error({
        event: "agent.signal_execution_failed",
        detail: `agentId=${agent.id} signalId=${job.signalId} error=${message}`,
      });

      await this.#deps.agentRepository.recordAction({
        id: Bun.randomUUIDv7(),
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        actionType: "error",
        message: `Signal execution encountered an error (${job.type}).`,
        metadata: { signalId: job.signalId, signalType: job.type },
      });

      return { processed: false, reason: "execution_error" };
    }
  }

  async pollWatchedTwitterAccounts(): Promise<TwitterPollSummary> {
    if (this.#deps.newsSocialGateway === undefined) {
      return { polledAgents: 0, polledHandles: 0, enqueuedSignals: 0 };
    }

    const agents = await this.#deps.agentRepository.listActiveWithWatchTwitter();
    let polledHandles = 0;
    let enqueuedSignals = 0;

    for (const agent of agents) {
      for (const handle of agent.watchTwitter) {
        polledHandles += 1;

        const postsResult = await this.#deps.newsSocialGateway.fetchSolanaKolPosts({
          handle,
          limit: 3,
        });

        if (!postsResult.ok || postsResult.value.length === 0) {
          continue;
        }

        const latestPost = postsResult.value[0];

        if (latestPost === undefined) {
          continue;
        }

        const cacheKey = `agent:twitter:last:${agent.id}:${handle.toLowerCase()}`;
        const previousId = await this.#deps.cache.readString(cacheKey);

        if (previousId.present && previousId.value === latestPost.id) {
          continue;
        }

        await this.#deps.cache.writeString({
          key: cacheKey,
          value: latestPost.id,
          ttlSeconds: TWITTER_LAST_ID_TTL_SECONDS,
        });

        // Seed cache on initial sight so old posts never trigger backdated trades on deploy.
        if (!previousId.present) {
          continue;
        }

        await this.#deps.signalQueue.enqueue({
          signalId: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          type: "TWITTER_POST",
          summary: `New post by @${latestPost.authorHandle}: ${latestPost.text}`,
          payload: {
            handle: latestPost.authorHandle,
            postId: latestPost.id,
            text: latestPost.text,
            tweetUrl: latestPost.tweetUrl,
            createdAt: latestPost.createdAt,
          },
          createdAtMs: this.#deps.clock.nowMs(),
        });

        enqueuedSignals += 1;
      }
    }

    return {
      polledAgents: agents.length,
      polledHandles,
      enqueuedSignals,
    };
  }
}
