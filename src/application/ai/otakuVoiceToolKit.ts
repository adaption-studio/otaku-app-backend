import { z } from "zod";

import {
  createOtakuToolExecutors,
  type OtakuAiToolDependencies,
} from "@/application/ai/createOtakuAiTools.ts";
import type { ZoomToolDefinition } from "@/infrastructure/ai/zoomVoiceProtocol.ts";
import { jsonObjectSchema, jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";

export interface VoiceToolExecutionResult {
  readonly ok: boolean;
  readonly toolName: string;
  readonly outputJson: string;
  readonly structured: JsonValue;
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
});

const getTokenDetailsArgsSchema = z.object({
  mint: z.string().min(32).max(44),
});

const searchTokensArgsSchema = z.object({
  query: z.string().min(1).max(120),
  limit: z.coerce.number().int().min(1).max(10).default(5),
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
      "Fetch live Solana market discovery lists (trending, gainers, volume, stocks, market_cap, new_pairs) powered by CoinGecko Pro and Jupiter.",
    parameters: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["trending", "new_pairs", "market_cap", "volume", "top_picks", "gainers", "stocks"],
        },
        limit: { type: "integer", minimum: 1, maximum: 25 },
      },
      required: ["category"],
    },
  },
  {
    type: "function",
    name: "searchTokens",
    description:
      "Search verified Solana tokens by name, ticker symbol (SOL, BONK, JUP), or mint address.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 10 },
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
];

function parseToolArgsObject(rawJson: string): JsonObject | undefined {
  try {
    const parsed = jsonObjectSchema.safeParse(JSON.parse(rawJson || "{}"));

    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function serializeSafeResult(toolName: string, rawOutput: JsonValue): VoiceToolExecutionResult {
  const outputJson = JSON.stringify(rawOutput);

  return {
    ok: true,
    toolName,
    outputJson,
    structured: rawOutput,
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
  const executors = createOtakuToolExecutors(deps);

  return {
    definitions: VOICE_TOOL_DEFINITIONS,

    async execute(toolName: string, rawArgumentsJson: string): Promise<VoiceToolExecutionResult> {
      const rawArgs = parseToolArgsObject(rawArgumentsJson);

      if (rawArgs === undefined) {
        return buildToolErrorResult(toolName, "Tool arguments must be a valid JSON object.");
      }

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

            const result = await executors.getTokenDetails(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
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
