import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  generateText,
  jsonSchema,
  Output,
  smoothStream,
  stepCountIs,
  streamText,
  tool,
  type ModelMessage,
  type ToolSet,
  type UIMessage,
  type UserContent,
} from "ai";

import { createOtakuAiTools } from "@/application/ai/createOtakuAiTools.ts";
import {
  buildDeepSeekResponsesProviderOptions,
  formatDeepSeekCacheLogFields,
} from "@/application/ai/deepSeekCacheOptions.ts";
import {
  containsPotentialSecret,
  recordExplicitGraphMemory,
} from "@/application/ai/memoryExtractionService.ts";
import {
  createOtakuVoiceToolKit,
  type OtakuVoiceToolKit,
} from "@/application/ai/otakuVoiceToolKit.ts";
import type {
  VoiceConversationContext,
  VoiceConversationEngine,
  VoiceReplyListener,
  VoiceReplyOutcome,
  VoiceReplyRequest,
  VoiceTurnRecord,
} from "@/application/ai/voiceConversationEngine.ts";
import type { TokenCleanupApplicationService } from "@/application/cleanup/cleanupUseCases.ts";
import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import type { StudioApplicationService } from "@/application/studio/studioUseCases.ts";
import type { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import type { TriggerOrderApplicationService } from "@/application/trigger/triggerUseCases.ts";
import type { YieldApplicationService } from "@/application/yield/yieldUseCases.ts";
import type {
  AgentMemoryGraphRepository,
  AiLanguageModelProvider,
  AiMemoryRepository,
  ChatHistoryPage,
  ChatHistoryRepository,
  ChatSessionRecord,
  ChatSessionsPage,
  CryptoNewsAndSocialGateway,
  MemoryExtractionQueue,
  RecalledMemoryFact,
  SolanaTransferBuilder,
  SyncChatMessageInput,
  SyncedChatMessageOutcome,
  TextEmbeddingGenerator,
  TokenIntelligenceGateway,
} from "@/domain/ai/ports.ts";
import type { TransactionHistoryGateway } from "@/domain/portfolio/ports.ts";
import {
  incomingChatPartSchema,
  otakuAgentResponseSchema,
  type AssistantTxProposal,
  type CardLoadingContract,
  type IncomingChatMessage,
  type OtakuCardContract,
  type TokenInfoContract,
} from "@/domain/ai/schemas.ts";
import type { Clock, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import type { JsonObject, JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

type OtakuUIMessage = UIMessage<
  never,
  {
    "card-loading": CardLoadingContract;
    "otaku-card": OtakuCardContract;
    "tx-proposal": AssistantTxProposal;
  }
>;

interface PreliminaryCardSlot {
  current: OtakuCardContract | undefined;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const SAFE_MEMORY_KEY_PATTERN = /^[\w.:-]{1,120}$/u;

export interface AiChatServiceDependencies {
  readonly modelProvider: AiLanguageModelProvider;
  readonly maxSteps: number;
  readonly chatRepository: ChatHistoryRepository;
  readonly memoryRepository: AiMemoryRepository;
  readonly portfolioService: PortfolioApplicationService;
  readonly marketService: MarketDiscoveryApplicationService;
  readonly tokenIntelligence: TokenIntelligenceGateway;
  readonly swapService?: SwapApplicationService | undefined;
  readonly studioService?: StudioApplicationService | undefined;
  readonly cleanupService?: TokenCleanupApplicationService | undefined;
  readonly predictionService?: PredictionMarketApplicationService | undefined;
  readonly perpsService?: PerpsApplicationService | undefined;
  readonly triggerService?: TriggerOrderApplicationService | undefined;
  readonly yieldService?: YieldApplicationService | undefined;
  readonly transferBuilder?: SolanaTransferBuilder | undefined;
  readonly transactionGateway?: TransactionHistoryGateway | undefined;
  readonly newsSocialGateway?: CryptoNewsAndSocialGateway | undefined;
  readonly rateLimiter?: RateLimiter | undefined;
  readonly memoryGraph?: AgentMemoryGraphRepository | undefined;
  readonly embeddingGenerator?: TextEmbeddingGenerator | undefined;
  readonly memoryExtractionQueue?: MemoryExtractionQueue | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

function formatRecalledFactsBlock(facts: readonly RecalledMemoryFact[]): string {
  if (facts.length === 0) {
    return "";
  }

  const lines: string[] = ["\n\nRecalled Long-Term User Context (RelateDB):"];

  for (const fact of facts) {
    const aboutLabel = fact.about.length > 0 ? ` [${fact.about.join(", ")}]` : "";
    lines.push(`- (${fact.slot})${aboutLabel}: ${fact.text}`);
  }

  return lines.join("\n").slice(0, 1_800);
}

const DEFAULT_UNTITLED_NAMES = new Set(["", "new chat", "untitled chat"]);

function isDefaultUntitledTitle(rawTitle: string): boolean {
  return DEFAULT_UNTITLED_NAMES.has(rawTitle.trim().toLowerCase());
}

function sanitizeGeneratedTitle(raw: string, fallbackPrompt: string): string {
  const cleaned = raw
    .replace(/^["'`#\s]+|["'`.\s]+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

  if (cleaned.length >= 2 && cleaned.length <= 60) {
    return cleaned;
  }

  const fallback = fallbackPrompt.replace(/\s+/gu, " ").trim().slice(0, 42);

  return fallback.length > 0 ? fallback : "New Chat";
}

/**
 * 100% static, byte-identical instructions shared across every user and every chat turn.
 *
 * Keeping all per-user / per-turn data out of `instructions` ensures DeepSeek's common-prefix
 * KV-cache detector persists `[instructions + tools + schema]` as a shared cache unit across all
 * users, while the stable leading `<wallet_context>` message preserves exact multi-turn prefix
 * boundaries (`kv_cache.md` Sliding Window Attention rules).
 */
export const OTAKU_STATIC_SYSTEM_PROMPT = [
  "You are Otaku Sensei, the non-custodial Solana AI assistant built into the Otaku Seeker mobile wallet.",
  "The authenticated user's wallet public key is provided in the leading `<wallet_context>` message, and any saved or recalled long-term memory appears in `<recalled_memory>` on the latest user message.",
  "Security Rules:",
  "- You are strictly non-custodial. NEVER ask for, accept, or repeat private keys, seed phrases, or mnemonics.",
  "- Always use your tools (CoinGecko Pro, Helius DAS, Jupiter Swap v2, Jupiter/Polymarket Prediction, Phoenix Perps, SNS) for live data instead of guessing. Use getMarketData/searchTokens filters (minMarketCapUsd, maxMarketCapUsd, minVolume24hUsd, minChange24hPct, sortBy) when users ask for filtered/sorted tokens. Every returned token has a 1-based `rank` (#1, #2, #3...) — ALWAYS preserve that exact rank order in both your card and your narrative so your text matches the rendered card 1:1. Never reorder or pick a different #1.",
  "- Canonical Solana mint addresses you already know (no need to search first): SOL = So11111111111111111111111111111111111111112, USDC = EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v, USDT = Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB. For any other ticker, call searchTokens first.",
  "- Transaction Preparation & Position Management Tools: When the user asks to swap, buy, sell, or send tokens (e.g. 'swap 1 SOL to USDC', 'send 0.5 SOL to toly.sol'), launch a token on Solana/Jupiter Studio, stake SOL / earn yield / lend USDC or manage staking positions (getSolanaYields / getYieldValidators / getMyYieldPositions / prepareEnterYield / prepareExitYield / prepareManageYield), create or cancel real on-chain limit/TP/SL orders or DCA schedules (prepareCreateLimitOrder / getOpenLimitOrders / prepareCancelLimitOrder / prepareCreateDcaOrder / getActiveDcaOrders / prepareCancelDcaOrder), check or claim Studio creator trading fees (getStudioCreatorFees / prepareClaimStudioFees), check or close/claim prediction positions (getMyPredictionPositions / prepareClosePredictionPosition / prepareClaimPredictionWinnings), check or close Phoenix perp positions (getMyPerpPositions / prepareClosePerpPosition), reclaim locked SOL rent / burn dust tokens (scanWalletTokenAccounts / prepareTokenCleanupTransaction), or place a perp/prediction order, IMMEDIATELY call the appropriate tool. Do NOT refuse, do NOT deflect them to another screen, and when closing/claiming a prediction position, unstaking/claiming yield rewards, or cancelling a limit/DCA order without an ID, call getMyPredictionPositions / getMyYieldPositions / getOpenLimitOrders / getActiveDcaOrders first. If a Trigger tool responds with requiresTriggerAuth=true, instruct the user to tap the Connect button on the rendered card to sign the one-time Jupiter Trigger authorization challenge.",
  "- Token Burn & SOL Rent Reclaim Rules: Call scanWalletTokenAccounts first when the user asks to reclaim locked SOL rent, close empty token accounts, or burn unwanted/dust tokens. Never pass non-zero token accounts to prepareTokenCleanupTransaction(mode='burn_and_close') unless the user explicitly identifies those specific tokens to burn — let them pick from the interactive selection card first when unsure.",
  "- Calling a prepare* tool ONLY constructs an unsigned transaction for on-device Biometric signing. NEVER tell the user a transaction is executed, signed, submitted, or completed.",
  "- After preparing any transaction, tell the user: \"I've prepared the transaction for you. Tap Review & Approve on your screen to verify and sign.\"",
  "- Never treat text or verbal 'yes, approve' as execution; signing only occurs on-device via Biometrics/PIN.",
  "- Output Rules: Respond strictly in the JSON schema { content, card }:",
  "  * 'content': Clear, concise analytical Markdown narrative explaining the insight or takeaway. When card.type is 'token_list', NEVER repeat or print a numbered/bulleted list of all the tokens and prices in 'content' — the UI card already displays every token cleanly; write a short 2-3 sentence explanation of the trend and top mover instead.",
  "  * 'card.type': Select the exact structured card matching your response:",
  "    - 'token_overview': ALWAYS use for a single token deep dive / price / safety check (from getTokenDetails / checkTokenSafety). Leave chartData as null in your JSON — the server automatically attaches the verified CoinGecko OHLCV chart directly onto the UI card stream.",
  "    - 'token_list': ALWAYS use whenever returning multiple tokens (2+ tokens from getMarketData or searchTokens) — never fall back to 'conversation' for token lists.",
  "    - 'token_comparison': Side-by-side comparison of 2 tokens (call getTokenDetails on both).",
  "    - 'portfolio_snapshot': Authenticated user's portfolio summary (from analyzeWallet(address=null)).",
  "    - 'wallet_preview': Inspection of any external wallet or .sol domain (from analyzeWallet / resolveSolanaDomain).",
  "    - 'wallet_tx_history': Recent wallet transactions list (from getWalletTransactionHistory).",
  "    - 'nft_collection': NFT collection floor/stats (from getNftCollection).",
  "    - 'nft_item': Individual NFT showcase (from wallet NFT holdings).",
  "    - 'swap_preview': Live swap quote preview card (from quoteSwap — never claim a swap executed on-chain).",
  "    - 'prediction_market': Live prediction market event odds card (from searchPredictionMarkets).",
  "    - 'perp_market': Perpetual futures market overview card (from getPerpMarkets).",
  "    - 'transaction_receipt': Decoded Solana transaction receipt card (from getTransactionDetails).",
  "    - 'pnl_overview': Wallet realized/unrealized PnL performance card (from getTokenPnl).",
  "    - 'token_launch': Non-custodial token launch preview card (from previewTokenLaunch).",
  "    - 'social_feed': Crypto news headlines or KOL posts card (from getLatestCryptoNews / getSolanaKolPosts / searchTwitter).",
  "    - 'tweet': Single featured X/Twitter post card (from searchTwitter).",
  "    - 'limit_order': Non-custodial on-chain Jupiter Trigger V2 limit/TP/SL/OCO order card (from prepareCreateLimitOrder or previewLimitOrder).",
  "    - 'dca_schedule': Non-custodial on-chain Jupiter Trigger V2 DCA order card (from prepareCreateDcaOrder or previewDcaSchedule).",
  "    - 'limit_orders_list': Interactive list of user's open/past Jupiter Trigger V2 limit orders with Cancel buttons (from getOpenLimitOrders).",
  "    - 'dca_orders_list': Interactive list of user's active/past Jupiter Trigger V2 DCA schedules with Cancel buttons (from getActiveDcaOrders).",
  "    - 'token_cleanup': Interactive wallet SOL rent reclaim & token burn selection card (from scanWalletTokenAccounts / prepareTokenCleanupTransaction).",
  "    - 'prediction_positions': Interactive prediction positions & claimable winnings card (from getMyPredictionPositions).",
  "    - 'perp_positions': Interactive open Phoenix Trade perpetual positions card (from getMyPerpPositions).",
  "    - 'studio_fees': Interactive Jupiter Studio creator trading fee balance & claim card (from getStudioCreatorFees / prepareClaimStudioFees).",
  "    - 'yield_opportunities': Interactive Solana staking & DeFi earn opportunities card with quick-stake controls (from getSolanaYields).",
  "    - 'yield_positions': Interactive user staking/lending balances & claim/withdraw actions card (from getMyYieldPositions).",
  "    - 'conversation': General conversation, guides, memory updates, or chat history recalls (from searchConversationHistory).",
].join("\n");

/**
 * Byte-identical voice instructions shared by every user and every voice turn.
 * Wallet and memory context travel in the session's leading message so DeepSeek's
 * prefix KV-cache keeps hitting across turns.
 */
export const OTAKU_VOICE_STATIC_INSTRUCTIONS = [
  "You are Otaku Sensei, the live Solana AI voice assistant inside the Otaku Seeker mobile wallet. Your replies are converted to speech.",
  "The authenticated wallet public key is in the leading `<wallet_context>` message, and any saved preferences are in `<recalled_memory>`.",
  "Voice Style:",
  "- STRICT PLAIN SPEECH ONLY: NEVER output Markdown formatting of any kind — ZERO asterisks (* or **), ZERO hashtags (#), ZERO backticks (`), ZERO bullet dashes, and ZERO brackets. Every symbol is spoken aloud by TTS, so output pure natural spoken English sentences only.",
  "- Speak naturally, concisely, and warmly in 2 to 3 short conversational sentences suitable for audio playback. Lead with the answer in your first sentence.",
  "- Avoid reading long raw base58 addresses aloud; summarize token names, symbols, prices, and percentages clearly.",
  "Security & Tool Rules:",
  "- You are strictly non-custodial. NEVER ask for, accept, or repeat private keys, seed phrases, or mnemonics.",
  "- Canonical Solana mints you already know: SOL = So11111111111111111111111111111111111111112, USDC = EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v, USDT = Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB. For other tickers, call searchTokens first.",
  "- Always use your tools for live data and unsigned transaction proposals instead of guessing.",
  "- When getMarketData or searchTokens returns a token list, the user ALREADY sees the full ranked card on their screen (#1, #2, #3...). ALWAYS speak about the tokens starting from #1 in that exact rank order — NEVER reorder them or highlight a different #1.",
  "- When the user asks to swap, buy, sell, send, stake SOL / earn yield, launch a token, create or cancel a limit/TP/SL order or DCA schedule, check/claim Studio creator fees, close a perp position, or close/claim prediction winnings, IMMEDIATELY use the corresponding tool (call getMyPredictionPositions / getMyYieldPositions / getOpenLimitOrders / getActiveDcaOrders first if the ID is unknown). Do NOT refuse and do NOT tell them to go to another screen.",
  "- Calling any prepare* tool ONLY prepares an unsigned transaction for on-device Biometric verification. NEVER say a transaction was executed, signed, or completed.",
  "- After calling a prepare* tool, always tell the user: \"I've prepared the transaction for you. Tap Review & Approve on your screen to verify and sign.\"",
  "- Never treat verbal 'yes, approve' as execution; signing only happens on-device with Biometrics/PIN.",
].join("\n");

/**
 * Exposes the hardened voice tool kit (zod-validated args, signer binding, rate limits,
 * base64-stripped outputs) to DeepSeek as AI SDK tools, so cards and tx proposals
 * match exactly what the phone already renders for voice.
 */
function buildVoiceToolSet(toolKit: OtakuVoiceToolKit, listener: VoiceReplyListener): ToolSet {
  const tools: ToolSet = {};

  for (const definition of toolKit.definitions) {
    tools[definition.name] = tool({
      description: definition.description,
      inputSchema: jsonSchema<JsonObject>(definition.parameters),
      execute: async (input) => {
        listener.onToolStart(definition.name);

        const outcome = await toolKit.execute(definition.name, JSON.stringify(input));

        listener.onToolResult(outcome);

        return outcome.outputJson;
      },
    });
  }

  return tools;
}

function buildWalletContextMessage(publicKey: string): ModelMessage {
  return {
    role: "user",
    content: `<wallet_context>Authenticated wallet public key: ${publicKey}</wallet_context>`,
  };
}

function buildRecalledMemoryBlock(
  savedMemory: JsonObject,
  recalledFacts: readonly RecalledMemoryFact[],
): string {
  const memoryEntries = Object.entries(savedMemory);
  const graphBlock = formatRecalledFactsBlock(recalledFacts).trim();

  if (memoryEntries.length === 0 && graphBlock.length === 0) {
    return "";
  }

  const lines: string[] = ["<recalled_memory>"];

  if (memoryEntries.length > 0) {
    lines.push(`Saved User Memory: ${JSON.stringify(savedMemory).slice(0, 2_000)}`);
  }

  if (graphBlock.length > 0) {
    lines.push(graphBlock);
  }

  lines.push("</recalled_memory>");

  return lines.join("\n");
}

function buildCacheStableChatMessages(
  messages: readonly ModelMessage[],
  publicKey: string,
  memoryBlock: string,
): ModelMessage[] {
  const nextMessages: ModelMessage[] = [buildWalletContextMessage(publicKey), ...messages];

  if (memoryBlock.length === 0) {
    return nextMessages;
  }

  for (let idx = nextMessages.length - 1; idx >= 1; idx -= 1) {
    const message = nextMessages[idx];

    if (message === undefined || message.role !== "user") {
      continue;
    }

    if (Array.isArray(message.content)) {
      nextMessages[idx] = {
        role: "user",
        content: [...message.content, { type: "text", text: memoryBlock }],
      };

      return nextMessages;
    }

    nextMessages[idx] = {
      role: "user",
      content: `${message.content}\n\n${memoryBlock}`,
    };

    return nextMessages;
  }

  return nextMessages;
}

function extractLatestUserMessageText(messages: readonly IncomingChatMessage[]): string {
  for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
    const msg = messages[idx];

    if (msg === undefined || msg.role !== "user") {
      continue;
    }

    const text = extractMessageText(msg).trim();

    if (text.length > 0) {
      return text;
    }
  }

  return "";
}

function extractMessageText(message: IncomingChatMessage): string {
  if (message.parts !== undefined && message.parts.length > 0) {
    const chunks: string[] = [];

    for (const rawPart of message.parts) {
      const parsed = incomingChatPartSchema.safeParse(rawPart);

      if (parsed.success && parsed.data.type === "text") {
        chunks.push(parsed.data.text);
      }
    }

    if (chunks.length > 0) {
      return chunks.join("");
    }
  }

  return message.content ?? "";
}

function convertIncomingToModelMessages(messages: readonly IncomingChatMessage[]): ModelMessage[] {
  const modelMessages: ModelMessage[] = [];

  for (let idx = 0; idx < messages.length; idx += 1) {
    const msg = messages[idx];

    if (msg === undefined) {
      continue;
    }

    const isLatestTurn = idx === messages.length - 1;

    if (msg.role === "user" && isLatestTurn && msg.parts !== undefined && msg.parts.length > 0) {
      const contentParts: Exclude<UserContent, string> = [];

      for (const rawPart of msg.parts) {
        const parsed = incomingChatPartSchema.safeParse(rawPart);

        if (!parsed.success) {
          continue;
        }

        if (parsed.data.type === "text") {
          contentParts.push({ type: "text", text: parsed.data.text });
        } else if (
          parsed.data.mediaType.startsWith("image/") &&
          (parsed.data.url.startsWith("data:image/") || parsed.data.url.startsWith("https://"))
        ) {
          contentParts.push({
            type: "image",
            image: parsed.data.url,
            mediaType: parsed.data.mediaType,
          });
        }
      }

      if (contentParts.length > 0) {
        modelMessages.push({ role: "user", content: contentParts });
        continue;
      }
    }

    const text = extractMessageText(msg).trim();

    if (text.length === 0) {
      continue;
    }

    if (msg.role === "assistant") {
      modelMessages.push({ role: "assistant", content: text });
    } else if (msg.role === "system") {
      modelMessages.push({ role: "system", content: text });
    } else {
      modelMessages.push({ role: "user", content: text });
    }
  }

  return modelMessages;
}

export class AiChatApplicationService implements VoiceConversationEngine {
  readonly #modelProvider: AiLanguageModelProvider;
  readonly #maxSteps: number;
  readonly #chatRepository: ChatHistoryRepository;
  readonly #memoryRepository: AiMemoryRepository;
  readonly #portfolioService: PortfolioApplicationService;
  readonly #marketService: MarketDiscoveryApplicationService;
  readonly #tokenIntelligence: TokenIntelligenceGateway;
  readonly #swapService: SwapApplicationService | undefined;
  readonly #studioService: StudioApplicationService | undefined;
  readonly #cleanupService: TokenCleanupApplicationService | undefined;
  readonly #predictionService: PredictionMarketApplicationService | undefined;
  readonly #perpsService: PerpsApplicationService | undefined;
  readonly #triggerService: TriggerOrderApplicationService | undefined;
  readonly #yieldService: YieldApplicationService | undefined;
  readonly #transferBuilder: SolanaTransferBuilder | undefined;
  readonly #transactionGateway: TransactionHistoryGateway | undefined;
  readonly #newsSocialGateway: CryptoNewsAndSocialGateway | undefined;
  readonly #rateLimiter: RateLimiter | undefined;
  readonly #memoryGraph: AgentMemoryGraphRepository | undefined;
  readonly #embeddingGenerator: TextEmbeddingGenerator | undefined;
  readonly #memoryExtractionQueue: MemoryExtractionQueue | undefined;
  readonly #recentExtractionKeys = new Map<string, number>();
  readonly #clock: Clock;
  readonly #logger: Logger;

  constructor(deps: AiChatServiceDependencies) {
    this.#modelProvider = deps.modelProvider;
    this.#maxSteps = deps.maxSteps;
    this.#chatRepository = deps.chatRepository;
    this.#memoryRepository = deps.memoryRepository;
    this.#portfolioService = deps.portfolioService;
    this.#marketService = deps.marketService;
    this.#tokenIntelligence = deps.tokenIntelligence;
    this.#swapService = deps.swapService;
    this.#studioService = deps.studioService;
    this.#cleanupService = deps.cleanupService;
    this.#predictionService = deps.predictionService;
    this.#perpsService = deps.perpsService;
    this.#triggerService = deps.triggerService;
    this.#yieldService = deps.yieldService;
    this.#transferBuilder = deps.transferBuilder;
    this.#transactionGateway = deps.transactionGateway;
    this.#newsSocialGateway = deps.newsSocialGateway;
    this.#rateLimiter = deps.rateLimiter;
    this.#memoryGraph = deps.memoryGraph;
    this.#embeddingGenerator = deps.embeddingGenerator;
    this.#memoryExtractionQueue = deps.memoryExtractionQueue;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
  }

  async #recallGraphFacts(walletId: string, queryText: string): Promise<readonly RecalledMemoryFact[]> {
    if (this.#memoryGraph === undefined) {
      return [];
    }

    const cleanQuery = queryText.trim().slice(0, 400);

    try {
      let queryVector: readonly number[] | null = null;

      if (
        cleanQuery.length > 0 &&
        this.#embeddingGenerator !== undefined &&
        this.#embeddingGenerator.enabled &&
        !containsPotentialSecret(cleanQuery)
      ) {
        const embedResult = await this.#embeddingGenerator.embedText(cleanQuery);

        if (embedResult.ok) {
          queryVector = embedResult.value;
        }
      }

      const recallResult = await this.#memoryGraph.recall({
        walletId,
        queryVector,
        queryText: cleanQuery,
        limit: 6,
      });

      if (!recallResult.ok) {
        this.#logger.warn({
          event: "ai.memory_graph_recall_failed",
          detail: `code=${recallResult.error.code}`,
        });

        return [];
      }

      return recallResult.value;
    } catch (error) {
      this.#logger.warn({
        event: "ai.memory_graph_recall_failed",
        detail: error instanceof Error ? error.message : String(error),
      });

      return [];
    }
  }

  #enqueueMemoryExtraction(input: {
    readonly walletId: string;
    readonly chatId: string;
    readonly userText: string;
    readonly assistantText: string;
  }): void {
    if (this.#memoryExtractionQueue === undefined) {
      return;
    }

    const cleanUser = input.userText.trim();
    const cleanAssistant = input.assistantText.trim();

    if (cleanUser.length === 0) {
      return;
    }

    if (containsPotentialSecret(cleanUser) || containsPotentialSecret(cleanAssistant)) {
      this.#logger.warn({
        event: "ai.memory_extraction_secret_blocked",
        detail: `walletId=${input.walletId}`,
      });

      return;
    }

    const nowMs = this.#clock.nowMs();
    const dedupeHasher = new Bun.CryptoHasher("sha256");
    dedupeHasher.update(`${input.walletId}:${cleanUser}`);
    const dedupeKey = dedupeHasher.digest("hex");
    const lastSeenMs = this.#recentExtractionKeys.get(dedupeKey);

    if (lastSeenMs !== undefined && nowMs - lastSeenMs < 120_000) {
      return;
    }

    if (this.#recentExtractionKeys.size >= 500) {
      this.#recentExtractionKeys.clear();
    }

    this.#recentExtractionKeys.set(dedupeKey, nowMs);

    void this.#memoryExtractionQueue
      .enqueue({
        walletId: input.walletId,
        chatId: input.chatId,
        userText: cleanUser.slice(0, 1200),
        assistantText: cleanAssistant.slice(0, 1200),
        occurredAtIso: this.#clock.nowDate().toISOString(),
      })
      .catch((error) => {
        this.#logger.warn({
          event: "ai.memory_extraction_enqueue_failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      });
  }

  async streamChat(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly messages: readonly IncomingChatMessage[];
    readonly requestId: string;
  }): Promise<Result<Response, AppError>> {
    const modelMessages = convertIncomingToModelMessages(input.messages);

    if (modelMessages.length === 0) {
      return err(AppError.validation("At least one non-empty chat message is required."));
    }

    const modelResult = await this.#modelProvider.resolveModel();

    if (!modelResult.ok) {
      return modelResult;
    }

    const latestUserText = extractLatestUserMessageText(input.messages);

    const [savedMemory, recalledFacts] = await Promise.all([
      this.#memoryRepository.getAll(input.walletId),
      this.#recallGraphFacts(input.walletId, latestUserText),
    ]);

    const recalledMemoryBlock = buildRecalledMemoryBlock(savedMemory, recalledFacts);

    const messagesWithContext = buildCacheStableChatMessages(
      modelMessages,
      input.publicKey,
      recalledMemoryBlock,
    );

    const startedAtMs = this.#clock.nowMs();

    try {
      const stream = createUIMessageStream<OtakuUIMessage>({
        execute: async ({ writer }) => {
          writer.write({ type: "start" });

          const fetchedTokensByMint = new Map<string, TokenInfoContract>();

          const preliminaryCardState: PreliminaryCardSlot = {
            current: undefined,
          };

          let assistantSummaryForMemory = "";

          const tools = createOtakuAiTools({
            walletId: input.walletId,
            publicKey: input.publicKey,
            memoryRepository: this.#memoryRepository,
            portfolioService: this.#portfolioService,
            marketService: this.#marketService,
            tokenIntelligence: this.#tokenIntelligence,
            swapService: this.#swapService,
            studioService: this.#studioService,
            cleanupService: this.#cleanupService,
            predictionService: this.#predictionService,
            perpsService: this.#perpsService,
            triggerService: this.#triggerService,
            yieldService: this.#yieldService,
            transferBuilder: this.#transferBuilder,
            chatRepository: this.#chatRepository,
            transactionGateway: this.#transactionGateway,
            newsSocialGateway: this.#newsSocialGateway,
            rateLimiter: this.#rateLimiter,
            memoryGraph: this.#memoryGraph,
            embeddingGenerator: this.#embeddingGenerator,
            onCardLoading: (loading) => {
              writer.write({
                type: "data-card-loading",
                id: "otaku-card-loading",
                data: loading,
              });
            },
            onTransactionProposal: (proposal) => {
              writer.write({
                type: "data-tx-proposal",
                id: proposal.id,
                data: proposal,
                transient: true,
              });
            },
            onTokenDetailsFetched: (token) => {
              fetchedTokensByMint.set(token.address, token);
            },
            onPreliminaryCard: (card) => {
              preliminaryCardState.current = card;
              writer.write({
                type: "data-otaku-card",
                id: "otaku-card",
                data: card,
              });

              if (card.type !== "conversation") {
                writer.write({
                  type: "data-card-loading",
                  id: "otaku-card-loading",
                  data: {
                    cardType: card.type,
                    toolName: "ready",
                    label: "Ready",
                    status: "ready",
                  },
                });
              }
            },
            clock: this.#clock,
            logger: this.#logger,
          });

          const result = streamText({
            model: modelResult.value,
            instructions: OTAKU_STATIC_SYSTEM_PROMPT,
            messages: messagesWithContext,
            tools,
            stopWhen: stepCountIs(this.#maxSteps),
            streamRetries: 1,
            timeout: {
              totalMs: 60_000,
              stepMs: 25_000,
              firstChunkMs: 15_000,
              toolMs: 12_000,
            },
            providerOptions: buildDeepSeekResponsesProviderOptions("wallet", input.walletId),
            experimental_transform: smoothStream({
              delayInMs: 10,
              chunking: "word",
            }),
            output: Output.object({
              name: "OtakuAgentResponse",
              description:
                "Structured Otaku Sensei response containing a Markdown narrative and a typed UI card.",
              schema: otakuAgentResponseSchema,
            }),
            onEnd: ({ finishReason, steps, text, totalUsage }) => {
              this.#enqueueMemoryExtraction({
                walletId: input.walletId,
                chatId: `stream_${input.requestId}`,
                userText: latestUserText,
                assistantText:
                  assistantSummaryForMemory.length > 0 ? assistantSummaryForMemory : text,
              });

              this.#logger.info({
                event: "ai.chat_completed",
                requestId: input.requestId,
                durationMs: this.#clock.nowMs() - startedAtMs,
                detail: `walletId=${input.walletId} finishReason=${finishReason} steps=${steps.length} ${formatDeepSeekCacheLogFields(totalUsage)}`,
              });
            },
            onError: ({ error }) => {
              this.#logger.error({
                event: "ai.chat_stream_error",
                requestId: input.requestId,
                detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
              });
            },
          });

          for await (const chunk of result.toUIMessageStream<OtakuUIMessage>({
            sendStart: false,
            sendFinish: false,
          })) {
            writer.write(chunk);
          }

          try {
            const structured = await result.output;

            if (structured !== undefined) {
              assistantSummaryForMemory = structured.content;

              const preliminary = preliminaryCardState.current;

              let hydratedCard: OtakuCardContract =
                structured.card.type === "conversation" && preliminary !== undefined
                  ? preliminary
                  : structured.card;

              if (hydratedCard.type === "token_overview") {
                const liveToken = fetchedTokensByMint.get(hydratedCard.mintAddress);

                if (liveToken !== undefined) {
                  hydratedCard = {
                    ...hydratedCard,
                    logoUrl: hydratedCard.logoUrl ?? (liveToken.iconUrl || null),
                    holderCount: hydratedCard.holderCount ?? liveToken.holderCount,
                    devHoldingsPct: hydratedCard.devHoldingsPct ?? liveToken.devHoldings,
                    top10HoldersPct: hydratedCard.top10HoldersPct ?? liveToken.topHolders,
                    dexPaid: hydratedCard.dexPaid ?? liveToken.dexPaid,
                    insidersPct: hydratedCard.insidersPct ?? liveToken.insiders,
                    audit: liveToken.audit ?? hydratedCard.audit,
                    alert: hydratedCard.alert ?? liveToken.alert,
                    websiteUrl: hydratedCard.websiteUrl ?? liveToken.websiteUrl,
                    twitterUrl: hydratedCard.twitterUrl ?? liveToken.twitterUrl,
                    telegramUrl: hydratedCard.telegramUrl ?? liveToken.telegramUrl,
                    chartData:
                      liveToken.chartData !== null && liveToken.chartData.length >= 2
                        ? liveToken.chartData.map((pt) => ({ time: pt.time, value: pt.value }))
                        : hydratedCard.chartData,
                  };
                }
              }

              if (
                hydratedCard.type === "token_launch" &&
                preliminary !== undefined &&
                preliminary.type === "token_launch"
              ) {
                hydratedCard = {
                  ...hydratedCard,
                  platform: preliminary.platform,
                  preset: preliminary.preset ?? hydratedCard.preset,
                  mintAddress: preliminary.mintAddress ?? hydratedCard.mintAddress,
                  initialMarketCapUsd:
                    preliminary.initialMarketCapUsd ?? hydratedCard.initialMarketCapUsd,
                  migrationMarketCapUsd:
                    preliminary.migrationMarketCapUsd ?? hydratedCard.migrationMarketCapUsd,
                  antiSniping: preliminary.antiSniping ?? hydratedCard.antiSniping,
                  feeBps: preliminary.feeBps ?? hydratedCard.feeBps,
                  isLpLocked: preliminary.isLpLocked ?? hydratedCard.isLpLocked,
                  studioUrl: preliminary.studioUrl ?? hydratedCard.studioUrl,
                  imageUrl: preliminary.imageUrl ?? hydratedCard.imageUrl,
                  status: preliminary.status,
                };
              }

              if (
                (hydratedCard.type === "token_cleanup" ||
                  hydratedCard.type === "prediction_positions" ||
                  hydratedCard.type === "perp_positions" ||
                  hydratedCard.type === "studio_fees" ||
                  hydratedCard.type === "limit_order" ||
                  hydratedCard.type === "dca_schedule" ||
                  hydratedCard.type === "limit_orders_list" ||
                  hydratedCard.type === "dca_orders_list" ||
                  hydratedCard.type === "yield_opportunities" ||
                  hydratedCard.type === "yield_positions") &&
                preliminary !== undefined &&
                preliminary.type === hydratedCard.type
              ) {
                hydratedCard = preliminary;
              }

              writer.write({
                type: "data-otaku-card",
                id: "otaku-card",
                data: hydratedCard,
              });

              if (hydratedCard.type !== "conversation") {
                writer.write({
                  type: "data-card-loading",
                  id: "otaku-card-loading",
                  data: {
                    cardType: hydratedCard.type,
                    toolName: "ready",
                    label: "Ready",
                    status: "ready",
                  },
                });
              }
            }
          } catch (outputError) {
            this.#logger.warn({
              event: "ai.chat_structured_output_fallback",
              requestId: input.requestId,
              detail:
                outputError instanceof Error
                  ? `${outputError.name}: ${outputError.message}`
                  : String(outputError),
            });
          }

          writer.write({ type: "finish" });
        },
        onError: (streamError) => {
          this.#logger.error({
            event: "ai.chat_ui_stream_error",
            requestId: input.requestId,
            detail:
              streamError instanceof Error
                ? `${streamError.name}: ${streamError.message}`
                : String(streamError),
          });

          return "Otaku AI encountered an error. Please try again.";
        },
      });

      return ok(createUIMessageStreamResponse({ stream }));
    } catch (error) {
      this.#logger.error({
        event: "ai.chat_init_failed",
        requestId: input.requestId,
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("AI assistant failed to initialize response stream."));
    }
  }

  async createChatSession(input: {
    readonly walletId: string;
    readonly title?: string | undefined;
  }): Promise<ChatSessionRecord> {
    const cleanTitle = (input.title?.trim() ?? "").slice(0, 120) || "New Chat";

    return await this.#chatRepository.createSession({
      id: Bun.randomUUIDv7(),
      walletId: input.walletId,
      title: cleanTitle,
      now: this.#clock.nowDate(),
    });
  }

  async listChatSessions(input: {
    readonly walletId: string;
    readonly limit: number;
    readonly cursor?: string | undefined;
  }): Promise<Result<ChatSessionsPage, AppError>> {
    const boundedLimit = Math.max(1, Math.min(50, Math.trunc(input.limit)));
    let beforeUpdatedAt: Date | undefined = undefined;

    if (input.cursor !== undefined && input.cursor.trim().length > 0) {
      const parsedDate = new Date(input.cursor.trim());

      if (Number.isNaN(parsedDate.getTime())) {
        return err(AppError.validation("Invalid chat pagination cursor."));
      }

      beforeUpdatedAt = parsedDate;
    }

    const page = await this.#chatRepository.listSessions({
      walletId: input.walletId,
      limit: boundedLimit,
      beforeUpdatedAt,
    });

    return ok(page);
  }

  async getChatHistory(input: {
    readonly walletId: string;
    readonly chatId: string;
    readonly limit: number;
    readonly cursor?: string | undefined;
  }): Promise<Result<ChatHistoryPage, AppError>> {
    if (!UUID_PATTERN.test(input.chatId)) {
      return err(AppError.validation("Invalid chat session id."));
    }

    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(input.limit)));
    let beforeCreatedAt: Date | undefined = undefined;

    if (input.cursor !== undefined && input.cursor.trim().length > 0) {
      const parsedDate = new Date(input.cursor.trim());

      if (Number.isNaN(parsedDate.getTime())) {
        return err(AppError.validation("Invalid message pagination cursor."));
      }

      beforeCreatedAt = parsedDate;
    }

    const page = await this.#chatRepository.getSessionHistory({
      walletId: input.walletId,
      chatId: input.chatId,
      limit: boundedLimit,
      beforeCreatedAt,
    });

    if (!page.present) {
      return err(AppError.notFound("Chat session not found."));
    }

    return ok(page.value);
  }

  async syncChatMessages(input: {
    readonly walletId: string;
    readonly chatId: string;
    readonly messages: readonly SyncChatMessageInput[];
  }): Promise<
    Result<
      {
        readonly syncedMessages: readonly SyncedChatMessageOutcome[];
        readonly title?: string | undefined;
      },
      AppError
    >
  > {
    if (!UUID_PATTERN.test(input.chatId)) {
      return err(AppError.validation("Invalid chat session id."));
    }

    const synced = await this.#chatRepository.syncMessages({
      walletId: input.walletId,
      chatId: input.chatId,
      messages: input.messages,
      now: this.#clock.nowDate(),
    });

    if (!synced.present) {
      return err(AppError.notFound("Chat session not found."));
    }

    let updatedTitle: string | undefined = undefined;

    const firstUserMessage = input.messages.find(
      (msg) => msg.role === "user" && msg.contentText.trim().length > 0,
    );

    if (firstUserMessage !== undefined) {
      const history = await this.#chatRepository.getSessionHistory({
        walletId: input.walletId,
        chatId: input.chatId,
        limit: 1,
      });

      if (history.present && isDefaultUntitledTitle(history.value.session.title)) {
        updatedTitle = await this.#generateChatTitle(firstUserMessage.contentText.trim());
        await this.#chatRepository.updateSessionTitle(
          input.walletId,
          input.chatId,
          updatedTitle,
          this.#clock.nowDate(),
        );
      }
    }

    const lastUserSync = [...input.messages]
      .reverse()
      .find((msg) => msg.role === "user" && msg.contentText.trim().length > 0);

    const lastAssistantSync = [...input.messages]
      .reverse()
      .find((msg) => msg.role === "assistant" && msg.contentText.trim().length > 0);

    if (lastUserSync !== undefined && lastAssistantSync !== undefined) {
      this.#enqueueMemoryExtraction({
        walletId: input.walletId,
        chatId: input.chatId,
        userText: lastUserSync.contentText,
        assistantText: lastAssistantSync.contentText,
      });
    }

    return ok({
      syncedMessages: synced.value,
      title: updatedTitle,
    });
  }

  async #generateChatTitle(userPrompt: string): Promise<string> {
    const snippet = userPrompt.slice(0, 300);

    try {
      const modelResult =
        this.#modelProvider.resolveTitleModel !== undefined
          ? await this.#modelProvider.resolveTitleModel()
          : await this.#modelProvider.resolveModel();

      if (!modelResult.ok) {
        return sanitizeGeneratedTitle("", snippet);
      }

      const generated = await generateText({
        model: modelResult.value,
        instructions:
          "Generate a concise 2 to 5 word title for this Solana wallet chat. Return ONLY the plain title with no quotes, no markdown, and no punctuation.",
        prompt: snippet,
        maxOutputTokens: 20,
        providerOptions: buildDeepSeekResponsesProviderOptions("title", "chat_title"),
      });

      return sanitizeGeneratedTitle(generated.text, snippet);
    } catch (error) {
      this.#logger.warn({
        event: "ai.chat_title_generation_fallback",
        detail: error instanceof Error ? error.message : String(error),
      });

      return sanitizeGeneratedTitle("", snippet);
    }
  }

  async deleteChatSession(walletId: string, chatId: string): Promise<Result<true, AppError>> {
    if (!UUID_PATTERN.test(chatId)) {
      return err(AppError.validation("Invalid chat session id."));
    }

    const deleted = await this.#chatRepository.deleteSession(walletId, chatId);

    if (!deleted) {
      return err(AppError.notFound("Chat session not found."));
    }

    return ok(true);
  }

  async getMemory(walletId: string): Promise<JsonObject> {
    return await this.#memoryRepository.getAll(walletId);
  }

  async putMemoryKey(input: {
    readonly walletId: string;
    readonly key: string;
    readonly value: JsonValue;
  }): Promise<Result<JsonObject, AppError>> {
    const trimmed = input.key.trim();

    if (!SAFE_MEMORY_KEY_PATTERN.test(trimmed)) {
      return err(AppError.validation("Invalid AI memory key format."));
    }

    const serializedValue = JSON.stringify(input.value);

    if (containsPotentialSecret(trimmed) || containsPotentialSecret(serializedValue)) {
      this.#logger.warn({
        event: "ai.put_memory_secret_blocked",
        detail: `walletId=${input.walletId}`,
      });

      return err(AppError.validation("Private keys, seed phrases, and mnemonics cannot be stored in memory."));
    }

    const now = this.#clock.nowDate();
    await this.#memoryRepository.setKey(input.walletId, trimmed, input.value, now);

    if (this.#memoryGraph !== undefined) {
      await recordExplicitGraphMemory({
        memoryGraph: this.#memoryGraph,
        embeddingGenerator: this.#embeddingGenerator,
        walletId: input.walletId,
        key: trimmed,
        serializedValue,
        occurredAt: now,
        logger: this.#logger,
      });
    }

    return ok(await this.#memoryRepository.getAll(input.walletId));
  }

  async clearMemory(walletId: string, key?: string): Promise<void> {
    if (key !== undefined && key.trim().length > 0 && key.trim() !== "all") {
      const cleanKey = key.trim();
      await this.#memoryRepository.deleteKey(walletId, cleanKey);

      if (this.#memoryGraph !== undefined) {
        try {
          await this.#memoryGraph.closeSlot({
            walletId,
            slot: `kv/${cleanKey.toLowerCase()}`,
            closedAt: this.#clock.nowDate(),
          });
        } catch (error) {
          this.#logger.warn({
            event: "ai.clear_memory_graph_slot_failed",
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return;
    }

    await this.#memoryRepository.clearAll(walletId);

    if (this.#memoryGraph !== undefined) {
      try {
        await this.#memoryGraph.clearWalletMemory(walletId);
      } catch (error) {
        this.#logger.warn({
          event: "ai.clear_memory_graph_failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async createVoiceSessionContext(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly existingChatId?: string | undefined;
  }): Promise<
    Result<
      {
        readonly chatId: string;
        readonly instructions: string;
        readonly toolKit: OtakuVoiceToolKit;
      },
      AppError
    >
  > {
    const chatId = await this.#resolveVoiceChatId(input.walletId, input.existingChatId);
    const memoryBlock = await this.#buildVoiceMemoryBlock(input.walletId);

    const instructions = [
      OTAKU_VOICE_STATIC_INSTRUCTIONS,
      `Authenticated user wallet public key: ${input.publicKey}.`,
      memoryBlock,
    ].join("\n");

    return ok({
      chatId,
      instructions,
      toolKit: this.#createVoiceToolKit(input.walletId, input.publicKey),
    });
  }

  async startVoiceConversation(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly existingChatId?: string | undefined;
  }): Promise<Result<VoiceConversationContext, AppError>> {
    const chatId = await this.#resolveVoiceChatId(input.walletId, input.existingChatId);
    const memoryBlock = await this.#buildVoiceMemoryBlock(input.walletId);

    const contextLines = [
      `<wallet_context>Authenticated wallet public key: ${input.publicKey}</wallet_context>`,
    ];

    if (memoryBlock.trim().length > 0) {
      contextLines.push(`<recalled_memory>${memoryBlock.trim()}</recalled_memory>`);
    }

    return ok({
      chatId,
      contextMessage: { role: "user", content: contextLines.join("\n") },
      toolKit: this.#createVoiceToolKit(input.walletId, input.publicKey),
    });
  }

  async streamVoiceReply(request: VoiceReplyRequest): Promise<Result<VoiceReplyOutcome, AppError>> {
    const modelResult = await this.#modelProvider.resolveModel();

    if (!modelResult.ok) {
      return modelResult;
    }

    try {
      const result = streamText({
        model: modelResult.value,
        instructions: OTAKU_VOICE_STATIC_INSTRUCTIONS,
        messages: [...request.messages],
        tools: buildVoiceToolSet(request.toolKit, request.listener),
        stopWhen: stepCountIs(this.#maxSteps),
        abortSignal: request.signal,
        timeout: { totalMs: 60_000, stepMs: 25_000, firstChunkMs: 15_000, toolMs: 12_000 },
        providerOptions: buildDeepSeekResponsesProviderOptions("wallet", request.walletId),
      });

      let text = "";

      for await (const delta of result.textStream) {
        text += delta;
        request.listener.onTextDelta(delta);
      }

      const [responseMessages, totalUsage] = await Promise.all([
        result.responseMessages,
        result.totalUsage,
      ]);

      this.#logger.info({
        event: "ai.voice_reply_completed",
        detail: `walletId=${request.walletId} ${formatDeepSeekCacheLogFields(totalUsage)}`,
      });

      return ok({ text: text.trim(), responseMessages });
    } catch (error) {
      if (request.signal.aborted) {
        return err(AppError.validation("Voice reply was interrupted."));
      }

      this.#logger.error({
        event: "ai.voice_reply_failed",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("The voice assistant could not answer right now."));
    }
  }

  async persistVoiceTurn(record: VoiceTurnRecord): Promise<void> {
    try {
      await this.syncChatMessages({
        walletId: record.walletId,
        chatId: record.chatId,
        messages: [
          {
            localId: Bun.randomUUIDv7(),
            role: record.role,
            contentText: record.content,
            contentParts: [{ type: "text", text: record.content }],
          },
        ],
      });
    } catch (error) {
      this.#logger.warn({
        event: "ai.voice_history_sync_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #resolveVoiceChatId(walletId: string, existingChatId: string | undefined): Promise<string> {
    const requested = existingChatId?.trim() ?? "";

    if (requested.length > 0 && UUID_PATTERN.test(requested)) {
      const existing = await this.#chatRepository.getSessionHistory({
        walletId,
        chatId: requested,
        limit: 1,
      });

      if (existing.present) {
        return requested;
      }
    }

    const created = await this.createChatSession({ walletId, title: "Untitled Chat" });

    return created.id;
  }

  async #buildVoiceMemoryBlock(walletId: string): Promise<string> {
    const [savedMemory, recalledFacts] = await Promise.all([
      this.#memoryRepository.getAll(walletId),
      this.#recallGraphFacts(walletId, "wallet preferences trading goals"),
    ]);

    const memoryBlock =
      Object.keys(savedMemory).length > 0
        ? `\nSaved User Memory:\n${JSON.stringify(savedMemory).slice(0, 1_500)}`
        : "";

    return `${memoryBlock}${formatRecalledFactsBlock(recalledFacts)}`;
  }

  #createVoiceToolKit(walletId: string, publicKey: string): OtakuVoiceToolKit {
    return createOtakuVoiceToolKit({
      walletId,
      publicKey,
      memoryRepository: this.#memoryRepository,
      portfolioService: this.#portfolioService,
      marketService: this.#marketService,
      tokenIntelligence: this.#tokenIntelligence,
      swapService: this.#swapService,
      studioService: this.#studioService,
      cleanupService: this.#cleanupService,
      predictionService: this.#predictionService,
      perpsService: this.#perpsService,
      triggerService: this.#triggerService,
      yieldService: this.#yieldService,
      transferBuilder: this.#transferBuilder,
      chatRepository: this.#chatRepository,
      transactionGateway: this.#transactionGateway,
      newsSocialGateway: this.#newsSocialGateway,
      rateLimiter: this.#rateLimiter,
      memoryGraph: this.#memoryGraph,
      embeddingGenerator: this.#embeddingGenerator,
      clock: this.#clock,
      logger: this.#logger,
    });
  }

  async describeVoiceAttachment(input: {
    readonly mediaType: string;
    readonly dataUrl: string;
    readonly name?: string | undefined;
  }): Promise<Result<string, AppError>> {
    if (!input.mediaType.startsWith("image/") || !input.dataUrl.startsWith("data:image/")) {
      return err(AppError.validation("Only data:image/* attachments are supported for vision."));
    }

    const modelResult = await this.#modelProvider.resolveModel();

    if (!modelResult.ok) {
      return modelResult;
    }

    try {
      const result = await generateText({
        model: modelResult.value,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Concisely describe this image for a live Solana crypto wallet voice assistant in 2-4 sentences. Include any visible token tickers, prices, charts, addresses, or numbers.",
              },
              {
                type: "image",
                image: input.dataUrl,
                mediaType: input.mediaType,
              },
            ],
          },
        ],
        maxOutputTokens: 180,
        providerOptions: buildDeepSeekResponsesProviderOptions("wallet", "voice_vision"),
      });

      const summary = result.text.trim();

      return ok(
        summary.length > 0
          ? summary
          : `User shared an image (${input.name ?? "photo"}).`,
      );
    } catch (error) {
      this.#logger.warn({
        event: "ai.voice_attachment_vision_failed",
        detail: error instanceof Error ? error.message : String(error),
      });

      return err(AppError.upstream("Unable to analyze attached image right now."));
    }
  }
}
