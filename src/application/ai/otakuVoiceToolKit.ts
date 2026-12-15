import { z } from "zod";

import {
  createOtakuToolExecutors,
  type OtakuAiToolDependencies,
} from "@/application/ai/createOtakuAiTools.ts";
import type { AssistantTxProposal } from "@/domain/ai/schemas.ts";
import type { ZoomToolDefinition } from "@/infrastructure/ai/zoomVoiceProtocol.ts";
import { jsonObjectSchema, jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";

export interface VoiceToolExecutionResult {
  readonly ok: boolean;
  readonly toolName: string;
  readonly outputJson: string;
  readonly structured: JsonValue;
  readonly txProposal?: AssistantTxProposal | undefined;
}

export interface OtakuVoiceToolKit {
  readonly definitions: readonly ZoomToolDefinition[];
  execute(toolName: string, rawArgumentsJson: string): Promise<VoiceToolExecutionResult>;
}

const agentMemoryArgsSchema = z.object({
  action: z.enum(["save", "load", "clear"]),
  key: z.string().min(1).max(120),
  valueJson: z.string().nullable().default(null),
});

const getMarketDataArgsSchema = z.object({
  category: z.enum([
    "trending",
    "new_pairs",
    "market_cap",
    "volume",
    "top_picks",
    "gainers",
    "stocks",
  ]),
  limit: z.coerce.number().int().min(1).max(25).default(6),
  minPriceUsd: z.coerce.number().min(0).nullable().default(null),
  maxPriceUsd: z.coerce.number().min(0).nullable().default(null),
  minMarketCapUsd: z.coerce.number().min(0).nullable().default(null),
  maxMarketCapUsd: z.coerce.number().min(0).nullable().default(null),
  minVolume24hUsd: z.coerce.number().min(0).nullable().default(null),
  minChange24hPct: z.coerce.number().nullable().default(null),
  maxChange24hPct: z.coerce.number().nullable().default(null),
  sortBy: z
    .enum([
      "default",
      "price_desc",
      "price_asc",
      "change_24h_desc",
      "change_24h_asc",
      "market_cap_desc",
      "volume_24h_desc",
    ])
    .default("default"),
});

const getTokenDetailsArgsSchema = z.object({
  mint: z.string().min(32).max(44),
});

const searchTokensArgsSchema = z.object({
  query: z.string().min(1).max(120),
  limit: z.coerce.number().int().min(1).max(15).default(5),
  minMarketCapUsd: z.coerce.number().min(0).nullable().default(null),
  maxMarketCapUsd: z.coerce.number().min(0).nullable().default(null),
  minVolume24hUsd: z.coerce.number().min(0).nullable().default(null),
  minChange24hPct: z.coerce.number().nullable().default(null),
  sortBy: z
    .enum([
      "relevance",
      "price_desc",
      "price_asc",
      "change_24h_desc",
      "market_cap_desc",
      "volume_24h_desc",
    ])
    .default("relevance"),
});

const checkTokenSafetyArgsSchema = z.object({
  mint: z.string().min(32).max(44),
});

const analyzeWalletArgsSchema = z.object({
  address: z.string().min(32).max(44).nullable().default(null),
});

const getWalletHistoryArgsSchema = z.object({
  address: z.string().min(32).max(44).nullable().default(null),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

const resolveSolanaDomainArgsSchema = z.object({
  domain: z.string().min(5).max(128),
});

const getNftCollectionArgsSchema = z.object({
  collectionId: z.string().min(2).max(100),
});

const quoteSwapArgsSchema = z.object({
  inputMint: z.string().min(32).max(44),
  outputMint: z.string().min(32).max(44),
  amountBaseUnits: z.string().regex(/^[1-9]\d{0,29}$/u),
  slippageBps: z.coerce.number().int().min(1).max(5000).default(50),
});

const searchPredictionMarketsArgsSchema = z.object({
  query: z.string().max(120).nullable().default(null),
  category: z.string().max(40).nullable().default(null),
  limit: z.coerce.number().int().min(1).max(10).default(5),
});

const getPerpMarketsArgsSchema = z.object({
  symbol: z.string().max(24).nullable().default(null),
});

const prepareSwapArgsSchema = z.object({
  inputMint: z.string().min(32).max(44),
  outputMint: z.string().min(32).max(44),
  amount: z.string().min(1).max(40),
  slippageBps: z.coerce.number().int().min(1).max(5000).default(50),
});

const prepareTransferArgsSchema = z.object({
  recipient: z.string().min(5).max(128),
  mint: z.string().min(32).max(44).nullable().default(null),
  amount: z.string().min(1).max(40),
});

const preparePredictionOrderArgsSchema = z.object({
  marketId: z.string().min(1).max(128),
  side: z.enum(["yes", "no"]),
  amountUsdc: z.string().min(1).max(24),
});

const preparePerpOrderArgsSchema = z.object({
  symbol: z.string().min(2).max(24),
  side: z.enum(["bid", "ask", "buy", "sell"]),
  size: z.string().min(1).max(24),
  leverage: z.coerce.number().min(1).max(50).nullable().default(null),
  reduceOnly: z.boolean().default(false),
  maxSlippageBps: z.coerce.number().int().min(1).max(5000).nullable().default(null),
});

const VOICE_TOOL_DEFINITIONS: readonly ZoomToolDefinition[] = [
  {
    type: "function",
    name: "agentMemory",
    description:
      "Save, load, or clear persistent per-user memory (trading style, watchlists, preferences).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["save", "load", "clear"] },
        key: { type: "string" },
        valueJson: { type: ["string", "null"] },
      },
      required: ["action", "key"],
    },
  },
  {
    type: "function",
    name: "getMarketData",
    description:
      "Fetch and filter live Solana market discovery lists (trending, gainers, volume, stocks, market_cap, new_pairs) with optional price, market cap, 24h volume, 24h % change filters and sorting.",
    parameters: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["trending", "new_pairs", "market_cap", "volume", "top_picks", "gainers", "stocks"],
        },
        limit: { type: "integer", minimum: 1, maximum: 25 },
        minPriceUsd: { type: ["number", "null"] },
        maxPriceUsd: { type: ["number", "null"] },
        minMarketCapUsd: { type: ["number", "null"] },
        maxMarketCapUsd: { type: ["number", "null"] },
        minVolume24hUsd: { type: ["number", "null"] },
        minChange24hPct: { type: ["number", "null"] },
        maxChange24hPct: { type: ["number", "null"] },
        sortBy: {
          type: "string",
          enum: [
            "default",
            "price_desc",
            "price_asc",
            "change_24h_desc",
            "change_24h_asc",
            "market_cap_desc",
            "volume_24h_desc",
          ],
        },
      },
      required: ["category"],
    },
  },
  {
    type: "function",
    name: "searchTokens",
    description:
      "Search verified Solana tokens by name, ticker symbol (SOL, BONK, JUP), or mint address, with optional market cap, volume, 24h change filters and sorting.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 15 },
        minMarketCapUsd: { type: ["number", "null"] },
        maxMarketCapUsd: { type: ["number", "null"] },
        minVolume24hUsd: { type: ["number", "null"] },
        minChange24hPct: { type: ["number", "null"] },
        sortBy: {
          type: "string",
          enum: [
            "relevance",
            "price_desc",
            "price_asc",
            "change_24h_desc",
            "market_cap_desc",
            "volume_24h_desc",
          ],
        },
      },
      required: ["query"],
    },
  },
  {
    type: "function",
    name: "getTokenDetails",
    description:
      "Deep dive on a single Solana token mint address using CoinGecko Pro, Helius DAS, and on-chain safety checks. Call searchTokens first if you only have a ticker.",
    parameters: {
      type: "object",
      properties: {
        mint: { type: "string" },
      },
      required: ["mint"],
    },
  },
  {
    type: "function",
    name: "checkTokenSafety",
    description:
      "Run an on-chain Solana token safety audit via Helius DAS and RPC (mint authority, freeze authority, top-10 holder concentration).",
    parameters: {
      type: "object",
      properties: {
        mint: { type: "string" },
      },
      required: ["mint"],
    },
  },
  {
    type: "function",
    name: "analyzeWallet",
    description:
      "Summarize token balances, total portfolio value, and NFT count for the authenticated user's wallet (address=null) or any Solana wallet address.",
    parameters: {
      type: "object",
      properties: {
        address: { type: ["string", "null"] },
      },
    },
  },
  {
    type: "function",
    name: "getWalletTransactionHistory",
    description:
      "Fetch recent decoded Solana transactions (swaps, transfers) via Helius Parsed Events. Pass address=null for the authenticated user's wallet.",
    parameters: {
      type: "object",
      properties: {
        address: { type: ["string", "null"] },
        limit: { type: "integer", minimum: 1, maximum: 25 },
      },
    },
  },
  {
    type: "function",
    name: "resolveSolanaDomain",
    description: "Resolve a .sol Bonfida SNS domain name (e.g. 'toly.sol') to its Solana address.",
    parameters: {
      type: "object",
      properties: {
        domain: { type: "string" },
      },
      required: ["domain"],
    },
  },
  {
    type: "function",
    name: "getNftCollection",
    description:
      "Get Solana NFT collection floor price, 24h volume, market cap, and links from CoinGecko Pro.",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string" },
      },
      required: ["collectionId"],
    },
  },
  {
    type: "function",
    name: "quoteSwap",
    description:
      "Fetch a live non-custodial Jupiter Swap v2 quote between two Solana token mint addresses.",
    parameters: {
      type: "object",
      properties: {
        inputMint: { type: "string" },
        outputMint: { type: "string" },
        amountBaseUnits: { type: "string" },
        slippageBps: { type: "integer", minimum: 1, maximum: 5000 },
      },
      required: ["inputMint", "outputMint", "amountBaseUnits"],
    },
  },
  {
    type: "function",
    name: "searchPredictionMarkets",
    description:
      "Search live Solana prediction markets (Jupiter Prediction + Polymarket) by keyword or category.",
    parameters: {
      type: "object",
      properties: {
        query: { type: ["string", "null"] },
        category: { type: ["string", "null"] },
        limit: { type: "integer", minimum: 1, maximum: 10 },
      },
      required: ["limit"],
    },
  },
  {
    type: "function",
    name: "getPerpMarkets",
    description:
      "Fetch live Phoenix Trade perpetual futures mark prices, funding rates, open interest, and orderbook.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: ["string", "null"] },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "prepareSwapTransaction",
    description:
      "Build an unsigned non-custodial Jupiter Swap v2 transaction for on-device Biometric review & signing. Never executes on-chain directly. Call searchTokens first if you only have ticker symbols.",
    parameters: {
      type: "object",
      properties: {
        inputMint: { type: "string" },
        outputMint: { type: "string" },
        amount: { type: "string" },
        slippageBps: { type: "integer", minimum: 1, maximum: 5000 },
      },
      required: ["inputMint", "outputMint", "amount"],
    },
  },
  {
    type: "function",
    name: "prepareTransferTransaction",
    description:
      "Build an unsigned non-custodial SOL or SPL/Token-2022 transfer transaction for on-device Biometric review & signing. Pass mint=null for native SOL.",
    parameters: {
      type: "object",
      properties: {
        recipient: { type: "string" },
        mint: { type: ["string", "null"] },
        amount: { type: "string" },
      },
      required: ["recipient", "amount"],
    },
  },
  {
    type: "function",
    name: "preparePredictionOrder",
    description:
      "Build an unsigned non-custodial Jupiter Prediction market order transaction for on-device Biometric review & signing.",
    parameters: {
      type: "object",
      properties: {
        marketId: { type: "string" },
        side: { type: "string", enum: ["yes", "no"] },
        amountUsdc: { type: "string" },
      },
      required: ["marketId", "side", "amountUsdc"],
    },
  },
  {
    type: "function",
    name: "preparePerpOrder",
    description:
      "Build an unsigned non-custodial Phoenix Trade perpetual futures market order transaction for on-device Biometric review & signing.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string" },
        side: { type: "string", enum: ["bid", "ask", "buy", "sell"] },
        size: { type: "string" },
        leverage: { type: ["number", "null"] },
        reduceOnly: { type: "boolean" },
        maxSlippageBps: { type: ["integer", "null"] },
      },
      required: ["symbol", "side", "size"],
    },
  },
];

function parseToolArgsObject(rawJson: string): JsonObject | undefined {
  try {
    const parsed = jsonObjectSchema.safeParse(JSON.parse(rawJson || "{}"));

    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function serializeSafeResult(
  toolName: string,
  rawOutput: JsonValue,
  txProposal?: AssistantTxProposal | undefined,
): VoiceToolExecutionResult {
  const outputJson = JSON.stringify(rawOutput);

  return {
    ok: true,
    toolName,
    outputJson,
    structured: rawOutput,
    txProposal,
  };
}

function buildToolErrorResult(toolName: string, message: string): VoiceToolExecutionResult {
  const structured: JsonObject = { ok: false, error: message };

  return {
    ok: false,
    toolName,
    outputJson: JSON.stringify(structured),
    structured,
  };
}

export function createOtakuVoiceToolKit(deps: OtakuAiToolDependencies): OtakuVoiceToolKit {
  const readExecutors = createOtakuToolExecutors(deps);

  return {
    definitions: VOICE_TOOL_DEFINITIONS,

    async execute(toolName: string, rawArgumentsJson: string): Promise<VoiceToolExecutionResult> {
      const rawArgs = parseToolArgsObject(rawArgumentsJson);

      if (rawArgs === undefined) {
        return buildToolErrorResult(toolName, "Tool arguments must be a valid JSON object.");
      }

      const executors = readExecutors;
      let capturedProposal: AssistantTxProposal | undefined = undefined;

      const buildTxExecutors = () =>
        createOtakuToolExecutors({
          ...deps,
          onTransactionProposal: (proposal) => {
            capturedProposal = proposal;
            deps.onTransactionProposal?.(proposal);
          },
        });

      try {
        switch (toolName) {
          case "agentMemory": {
            const parsed = agentMemoryArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid agentMemory arguments.");
            }

            const result = await executors.agentMemory(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: true },
            );
          }

          case "getMarketData": {
            const parsed = getMarketDataArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getMarketData arguments.");
            }

            const result = await executors.getMarketData(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "searchTokens": {
            const parsed = searchTokensArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid searchTokens arguments.");
            }

            const result = await executors.searchTokens(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "getTokenDetails": {
            const parsed = getTokenDetailsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getTokenDetails arguments.");
            }

            let capturedFullToken: JsonValue | undefined = undefined;

            const voiceDetailExecutors = createOtakuToolExecutors({
              ...deps,
              onTokenDetailsFetched: (fullToken) => {
                const fullNormalized = jsonValueSchema.safeParse({ ok: true, token: fullToken });

                if (fullNormalized.success) {
                  capturedFullToken = fullNormalized.data;
                }
              },
            });

            const result = await voiceDetailExecutors.getTokenDetails(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);
            const llmOutput = normalized.success ? normalized.data : { ok: false };

            return {
              ok: true,
              toolName,
              outputJson: JSON.stringify(llmOutput),
              structured: capturedFullToken ?? llmOutput,
            };
          }

          case "checkTokenSafety": {
            const parsed = checkTokenSafetyArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid checkTokenSafety arguments.");
            }

            const result = await executors.checkTokenSafety(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "analyzeWallet": {
            const parsed = analyzeWalletArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid analyzeWallet arguments.");
            }

            const result = await executors.analyzeWallet(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "getWalletTransactionHistory": {
            const parsed = getWalletHistoryArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getWalletTransactionHistory arguments.");
            }

            const result = await executors.getWalletTransactionHistory(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "resolveSolanaDomain": {
            const parsed = resolveSolanaDomainArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid resolveSolanaDomain arguments.");
            }

            const result = await executors.resolveSolanaDomain(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "getNftCollection": {
            const parsed = getNftCollectionArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getNftCollection arguments.");
            }

            const result = await executors.getNftCollection(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "quoteSwap": {
            const parsed = quoteSwapArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid quoteSwap arguments.");
            }

            const result = await executors.quoteSwap(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "searchPredictionMarkets": {
            const parsed = searchPredictionMarketsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid searchPredictionMarkets arguments.");
            }

            const result = await executors.searchPredictionMarkets(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "getPerpMarkets": {
            const parsed = getPerpMarketsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getPerpMarkets arguments.");
            }

            const result = await executors.getPerpMarkets(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "prepareSwapTransaction": {
            const parsed = prepareSwapArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareSwapTransaction arguments.");
            }

            const result = await buildTxExecutors().prepareSwapTransaction(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "prepareTransferTransaction": {
            const parsed = prepareTransferArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(
                toolName,
                "Invalid prepareTransferTransaction arguments.",
              );
            }

            const result = await buildTxExecutors().prepareTransferTransaction(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "preparePredictionOrder": {
            const parsed = preparePredictionOrderArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid preparePredictionOrder arguments.");
            }

            const result = await buildTxExecutors().preparePredictionOrder(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "preparePerpOrder": {
            const parsed = preparePerpOrderArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid preparePerpOrder arguments.");
            }

            const result = await buildTxExecutors().preparePerpOrder(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          default:
            return buildToolErrorResult(toolName, `Unsupported tool '${toolName}'.`);
        }
      } catch (error) {
        deps.logger.error({
          event: "ai.voice_tool_execution_error",
          detail: `${toolName}: ${error instanceof Error ? error.message : String(error)}`,
        });

        return buildToolErrorResult(toolName, "Tool execution failed.");
      }
    },
  };
}
