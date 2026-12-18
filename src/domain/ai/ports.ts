import type { LanguageModel } from "ai";

import type {
  KolTier,
  KolTierFilter,
  NewsCategory,
} from "@/domain/ai/curatedSocialAccounts.ts";
import type { TokenInfoContract, TokenSummaryContract } from "@/domain/ai/schemas.ts";
import type { AppError } from "@/shared/errors.ts";
import type { JsonObject, JsonValue } from "@/shared/json.ts";
import type { Option, Result } from "@/shared/result.ts";

export interface ChatSessionRecord {
  readonly id: string;
  readonly walletId: string;
  readonly title: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ChatMessageRecord {
  readonly id: string;
  readonly chatId: string;
  readonly localId: string;
  readonly role: "user" | "assistant" | "system";
  readonly contentText: string;
  readonly contentParts: readonly JsonValue[];
  readonly createdAt: Date;
}

export interface SyncChatMessageInput {
  readonly localId: string;
  readonly role: "user" | "assistant" | "system";
  readonly contentText: string;
  readonly contentParts: readonly JsonValue[];
}

export interface SyncedChatMessageOutcome {
  readonly localId: string;
  readonly serverId: string;
  readonly createdAt: Date;
}

export interface ChatHistoryPage {
  readonly session: ChatSessionRecord;
  readonly messages: readonly ChatMessageRecord[];
  readonly nextCursor: Option<string>;
  readonly hasMore: boolean;
}

export interface ChatSessionsPage {
  readonly sessions: readonly ChatSessionRecord[];
  readonly nextCursor: Option<string>;
  readonly hasMore: boolean;
}

export interface ChatSearchHitRecord {
  readonly chatId: string;
  readonly chatTitle: string;
  readonly messageId: string;
  readonly role: "user" | "assistant" | "system";
  readonly contentText: string;
  readonly createdAt: Date;
}

export interface ChatHistoryRepository {
  createSession(input: {
    readonly id: string;
    readonly walletId: string;
    readonly title: string;
    readonly now: Date;
  }): Promise<ChatSessionRecord>;
  listSessions(input: {
    readonly walletId: string;
    readonly limit: number;
    readonly beforeUpdatedAt?: Date | undefined;
  }): Promise<ChatSessionsPage>;
  getSessionHistory(input: {
    readonly walletId: string;
    readonly chatId: string;
    readonly limit: number;
    readonly beforeCreatedAt?: Date | undefined;
  }): Promise<Option<ChatHistoryPage>>;
  syncMessages(input: {
    readonly walletId: string;
    readonly chatId: string;
    readonly messages: readonly SyncChatMessageInput[];
    readonly now: Date;
  }): Promise<Option<readonly SyncedChatMessageOutcome[]>>;
  updateSessionTitle(walletId: string, chatId: string, title: string, now: Date): Promise<void>;
  deleteSession(walletId: string, chatId: string): Promise<boolean>;
  searchMessages?(input: {
    readonly walletId: string;
    readonly query: string;
    readonly limit: number;
  }): Promise<readonly ChatSearchHitRecord[]>;
}

export interface AiMemoryRepository {
  getAll(walletId: string): Promise<JsonObject>;
  setKey(walletId: string, key: string, value: JsonValue, now: Date): Promise<void>;
  deleteKey(walletId: string, key: string): Promise<boolean>;
  clearAll(walletId: string): Promise<void>;
}

export interface OnChainTokenSafetyReport {
  readonly mint: string;
  readonly audit: "pass" | "warn" | "fail";
  readonly securityLevel?: "verified" | "healthy" | "fair" | "low" | "whale" | "rug" | undefined;
  readonly mintAuthorityRevoked: boolean;
  readonly freezeAuthorityRevoked: boolean;
  readonly top10HoldersPct: number | null;
  readonly rugScoreNormalized?: number | null | undefined;
  readonly rugged?: boolean | undefined;
  readonly insidersDetected?: number | null | undefined;
  readonly insidersPct?: number | null | undefined;
  readonly lpLockedPct?: number | null | undefined;
  readonly warnings: readonly string[];
}

export type SolanaDexSlug =
  | "raydium"
  | "orca"
  | "meteora"
  | "pump-fun"
  | "pumpswap"
  | "launchlab";

export interface TokenIntelligenceGateway {
  fetchTokenDetails(mint: string): Promise<Result<TokenInfoContract, AppError>>;
  searchTokens(query: string, limit: number): Promise<Result<readonly TokenSummaryContract[], AppError>>;
  checkTokenSafety(mint: string): Promise<Result<OnChainTokenSafetyReport, AppError>>;
  fetchDexPools?(
    dex: SolanaDexSlug,
    limit: number,
  ): Promise<Result<readonly TokenSummaryContract[], AppError>>;
}

export interface CryptoNewsArticleRecord {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly author: string;
  readonly source: string;
  readonly category?: "crypto" | "business" | "world" | undefined;
  readonly url: string | null;
  readonly publishedAt: string;
  readonly imageUrl: string | null;
  readonly sentiment: "bullish" | "bearish" | "neutral" | null;
}

export interface SocialPostRecord {
  readonly id: string;
  readonly authorName: string;
  readonly authorHandle: string;
  readonly authorAvatarUrl: string | null;
  readonly verified: boolean;
  readonly text: string;
  readonly createdAt: string;
  readonly likes: number | null;
  readonly retweets: number | null;
  readonly replies: number | null;
  readonly tweetUrl: string | null;
  readonly tier?: KolTier | undefined;
  readonly kolCategory?: string | undefined;
}

export interface CryptoNewsAndSocialGateway {
  fetchLatestCryptoNews(input: {
    readonly category?: NewsCategory | undefined;
    readonly query?: string | undefined;
    readonly limit: number;
  }): Promise<Result<readonly CryptoNewsArticleRecord[], AppError>>;
  fetchSolanaKolPosts(input: {
    readonly tier?: KolTierFilter | undefined;
    readonly handle?: string | undefined;
    readonly limit: number;
  }): Promise<Result<readonly SocialPostRecord[], AppError>>;
  searchTwitter(input: {
    readonly query: string;
    readonly sortType: "Top" | "Latest";
    readonly limit: number;
  }): Promise<Result<readonly SocialPostRecord[], AppError>>;
  refreshCuratedNewsCache?(): Promise<number>;
  refreshCuratedKolCache?(): Promise<number>;
}

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly summary: string;
  readonly content: string;
  readonly siteName: string | null;
  readonly date: string | null;
  readonly authority: number;
  readonly rerankScore: number;
}

export interface WebSearchResponse {
  readonly query: string;
  readonly results: readonly WebSearchResultItem[];
}

export interface WebFetchResponse {
  readonly url: string;
  readonly title: string;
  readonly content: string;
}

export interface WebResearchGateway {
  readonly enabled: boolean;
  searchWeb(input: {
    readonly query: string;
    readonly count?: number | undefined;
    readonly needContent?: boolean | undefined;
    readonly originalQuestion?: string | undefined;
  }): Promise<Result<WebSearchResponse, AppError>>;
  fetchWebPage(input: { readonly url: string }): Promise<Result<WebFetchResponse, AppError>>;
}

export interface PreparedTransferResult {
  readonly transactionBase64: string;
  readonly blockhash: string;
  readonly amountBaseUnits: string;
  readonly decimals: number;
  readonly mint: string | null;
  readonly createsDestinationAta: boolean;
}

export interface SolanaMintMetadata {
  readonly mint: string;
  readonly decimals: number;
  readonly tokenProgramId: string;
}

export interface SolanaTransferBuilder {
  getMintMetadata(mint: string): Promise<Result<SolanaMintMetadata, AppError>>;
  buildUnsignedTransfer(input: {
    readonly fromPublicKey: string;
    readonly recipientPublicKey: string;
    readonly mint: string | null;
    readonly amountDecimal: string;
  }): Promise<Result<PreparedTransferResult, AppError>>;
}

export interface AiLanguageModelProvider {
  resolveModel(): Promise<Result<LanguageModel, AppError>>;
  resolveTitleModel?(): Promise<Result<LanguageModel, AppError>>;
}

export interface MemoryEntityRef {
  readonly key: string;
  readonly name: string;
  readonly entityType: string;
}

export interface MemoryFactDraft {
  readonly id: string;
  readonly slot: string;
  readonly text: string;
  readonly aboutKeys: readonly string[];
  readonly validFrom: Date;
  readonly embedding: readonly number[] | null;
}

export interface RecordMemoryEpisodeInput {
  readonly walletId: string;
  readonly sessionId: string;
  readonly episodeId: string;
  readonly kind: "message" | "tool_call" | "explicit_memory";
  readonly occurredAt: Date;
  readonly text: string;
  readonly entities: readonly MemoryEntityRef[];
  readonly facts: readonly MemoryFactDraft[];
}

export interface RecalledMemoryFact {
  readonly id: string;
  readonly text: string;
  readonly slot: string;
  readonly score: number;
  readonly about: readonly string[];
  readonly learnedFrom: string;
  readonly recordedAt: string;
  readonly replaced: readonly string[];
}

export interface AgentMemoryGraphRepository {
  ensureSchema(): Promise<Result<true, AppError>>;
  recordEpisodeAndFacts(input: RecordMemoryEpisodeInput): Promise<Result<number, AppError>>;
  closeSlot(input: {
    readonly walletId: string;
    readonly slot: string;
    readonly closedAt: Date;
  }): Promise<Result<boolean, AppError>>;
  recall(input: {
    readonly walletId: string;
    readonly queryVector: readonly number[] | null;
    readonly queryText: string;
    readonly limit: number;
  }): Promise<Result<readonly RecalledMemoryFact[], AppError>>;
  clearWalletMemory(walletId: string): Promise<Result<number, AppError>>;
  pruneStaleMemories(input: {
    readonly maxActiveFactsPerWallet: number;
    readonly maxClosedAgeDays: number;
    readonly now: Date;
  }): Promise<Result<number, AppError>>;
}

export interface TextEmbeddingGenerator {
  readonly enabled: boolean;
  readonly dimensions: number;
  embedText(text: string): Promise<Result<readonly number[], AppError>>;
}

export interface MemoryExtractionJob {
  readonly walletId: string;
  readonly chatId: string;
  readonly userText: string;
  readonly assistantText: string;
  readonly occurredAtIso: string;
}

export interface MemoryExtractionQueue {
  enqueue(job: MemoryExtractionJob): Promise<void>;
}
