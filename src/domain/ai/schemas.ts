import { z } from "zod";

import { jsonValueSchema } from "@/shared/json.ts";

export const chartPointSchema = z.object({
  value: z.number().describe("Price at this point in USD"),
  time: z.number().describe("Unix timestamp in seconds"),
});

export const tokenInfoSchema = z.object({
  name: z.string().describe("Full token name, e.g. 'Bonk'"),
  symbol: z.string().describe("Ticker symbol, e.g. 'BONK'"),
  address: z.string().describe("On-chain mint address"),
  iconUrl: z.string().describe("Token logo image or Icon URL"),
  price: z.number().nullable().describe("Current price in USD; null if unavailable"),
  priceChange: z
    .number()
    .nullable()
    .describe("24-hour price change as a percentage (e.g. -4.25 for -4.25%); null if unavailable"),
  marketCap: z.number().nullable().describe("Market capitalisation in USD; null if unavailable"),
  liquidity: z.number().nullable().describe("Total pool liquidity in USD; null if unavailable"),
  volume: z.number().nullable().describe("24-hour trading volume in USD; null if unavailable"),
  description: z.string().nullable().describe("Token project description (1-3 sentences)"),
  websiteUrl: z.string().nullable().describe("Official website; empty string if none"),
  twitterUrl: z.string().nullable().describe("Twitter/X profile URL; empty string if none"),
  telegramUrl: z.string().nullable().describe("Telegram group URL; empty string if none"),
  dexPaid: z.string().nullable().describe("DEX Paid status if known, otherwise null"),
  alert: z.string().nullable().describe("Short risk or opportunity alert string for display badges"),
  devHoldings: z
    .string()
    .nullable()
    .describe("Developer/deployer wallet holdings as a percentage string, e.g. '4.25%'"),
  topHolders: z
    .string()
    .nullable()
    .describe("Combined top-10 wallet holdings as a percentage string, e.g. '38.10%'"),
  holderCount: z.string().nullable().describe("Total unique holder count as a string, e.g. '12400'"),
  audit: z
    .enum(["pass", "warn"])
    .nullable()
    .describe("Security audit result from on-chain analysis tools"),
  insiders: z
    .string()
    .nullable()
    .describe("Insider/sniper wallet holdings as a percentage string, e.g. '12.50%'"),
  chartData: z
    .array(chartPointSchema)
    .nullable()
    .describe("Time-series price data for rendering a sparkline or OHLC chart"),
});

export const tokenSummarySchema = z.object({
  name: z.string().describe("Full token name"),
  symbol: z.string().describe("Ticker symbol"),
  address: z.string().describe("On-chain mint address"),
  iconUrl: z.string().describe("Token logo URL; empty string '' if unavailable"),
  price: z.number().nullable().describe("Current price in USD; null if unavailable"),
  priceChange: z.number().nullable().describe("24h percentage change; null if unavailable"),
  marketCap: z.number().nullable().describe("Market cap in USD; null if unavailable"),
  volume: z.number().nullable().describe("24h volume in USD; null if unavailable"),
});

export const otakuAgentResponseSchema = z.object({
  type: z
    .enum(["chat", "token_info", "token_list"])
    .describe("Discriminator determining which structured card envelope is active"),
  content: z
    .string()
    .describe("Primary user-facing copy: concise summary, insight, or context narrative"),
  token: tokenInfoSchema
    .nullable()
    .describe("Present only when type === 'token_info'; otherwise null"),
  tokens: z
    .array(tokenSummarySchema)
    .nullable()
    .describe("Present only when type === 'token_list'; otherwise null"),
});

export type TokenInfoContract = z.infer<typeof tokenInfoSchema>;

export type TokenSummaryContract = z.infer<typeof tokenSummarySchema>;

export type OtakuAgentResponseContract = z.infer<typeof otakuAgentResponseSchema>;

export const incomingChatPartSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string().max(16_000),
  }),
  z.object({
    type: z.literal("file"),
    mediaType: z.string().min(3).max(120),
    filename: z.string().max(256).optional(),
    url: z.string().min(1).max(200_000),
  }),
]);

export const incomingChatMessageSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string().max(16_000).optional(),
  parts: z.array(jsonValueSchema).max(32).optional(),
});

export type IncomingChatMessage = z.infer<typeof incomingChatMessageSchema>;
