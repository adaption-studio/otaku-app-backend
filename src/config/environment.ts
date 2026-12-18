import { z } from "zod";

import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const MIN_SECRET_LENGTH = 32;

const PLACEHOLDER_PREFIX = "change_me_";

export type RuntimeEnvironment = "development" | "test" | "production";

export interface EnvironmentVariablesInput {
  readonly APP_ENV?: string | undefined;
  readonly PORT?: string | undefined;
  readonly HOST?: string | undefined;
  readonly PUBLIC_BASE_URL?: string | undefined;
  readonly WEBHOOK_PUBLIC_BASE_URL?: string | undefined;
  readonly TRUST_PROXY_HEADERS?: string | undefined;
  readonly CORS_ALLOWED_ORIGINS?: string | undefined;
  readonly DATABASE_URL?: string | undefined;
  readonly DATABASE_MAX_CONNECTIONS?: string | undefined;
  readonly REDIS_URL?: string | undefined;
  readonly REDIS_CACHE_URL?: string | undefined;
  readonly REDIS_QUEUE_URL?: string | undefined;
  readonly S3_ENDPOINT?: string | undefined;
  readonly S3_REGION?: string | undefined;
  readonly S3_BUCKET?: string | undefined;
  readonly S3_ACCESS_KEY_ID?: string | undefined;
  readonly S3_SECRET_ACCESS_KEY?: string | undefined;
  readonly S3_PUBLIC_CDN_URL?: string | undefined;
  readonly JWT_ACCESS_SECRET?: string | undefined;
  readonly JWT_ISSUER?: string | undefined;
  readonly JWT_AUDIENCE?: string | undefined;
  readonly RPC_TOKEN_SECRET?: string | undefined;
  readonly SOLANA_CLUSTER?: string | undefined;
  readonly SOLANA_RPC_PRIMARY_URL?: string | undefined;
  readonly SOLANA_RPC_FALLBACK_URL?: string | undefined;
  readonly SOLANA_WEBHOOK_SECRET?: string | undefined;
  readonly HELIUS_API_KEY?: string | undefined;
  readonly JUPITER_API_BASE_URL?: string | undefined;
  readonly JUPITER_API_KEY?: string | undefined;
  readonly JUPITER_REFERRAL_ACCOUNT?: string | undefined;
  readonly JUPITER_REFERRAL_FEE_BPS?: string | undefined;
  readonly COINGECKO_API_BASE_URL?: string | undefined;
  readonly COINGECKO_API_KEY?: string | undefined;
  readonly PHOENIX_API_BASE_URL?: string | undefined;
  readonly PHOENIX_WS_URL?: string | undefined;
  readonly PHOENIX_BUILDER_CODE?: string | undefined;
  readonly YIELD_XYZ_API_BASE_URL?: string | undefined;
  readonly YIELD_XYZ_API_KEY?: string | undefined;
  readonly EXPO_PUSH_API_URL?: string | undefined;
  readonly EXPO_ACCESS_TOKEN?: string | undefined;
  readonly AZURE_AI_ENDPOINT?: string | undefined;
  readonly AZURE_AI_API_KEY?: string | undefined;
  readonly AI_MODEL_ID?: string | undefined;
  readonly AI_TITLE_MODEL_ID?: string | undefined;
  readonly AI_EMBEDDING_MODEL_ID?: string | undefined;
  readonly AI_CHAT_MAX_STEPS?: string | undefined;
  readonly RELATE_HTTP_URL?: string | undefined;
  readonly RELATE_DATABASE?: string | undefined;
  readonly RELATE_AUTH?: string | undefined;
  readonly RELATE_EMBEDDING_DIMENSIONS?: string | undefined;
  readonly ZOOM_API_KEY?: string | undefined;
  readonly ZOOM_VOICE_WS_URL?: string | undefined;
  readonly ZOOM_VOICE_AGENT_VOICE?: string | undefined;
  readonly ZOOM_SCRIBE_WS_URL?: string | undefined;
  readonly ZOOM_TTS_URL?: string | undefined;
  readonly VOICE_PIPELINE?: string | undefined;
  readonly TWITTER_PROXY_URL?: string | undefined;
  readonly TWITTER_PROXY_PATH_PREFIX?: string | undefined;
  readonly DEEPSEEK_API_BASE_URL?: string | undefined;
  readonly DEEPSEEK_API_KEY?: string | undefined;
  readonly CDP_API_KEY_ID?: string | undefined;
  readonly CDP_API_KEY_SECRET?: string | undefined;
  readonly CDP_WALLET_SECRET?: string | undefined;
}

export function loadEnvironment(): Result<AppConfig, AppError> {
  return parseEnvironment({
    APP_ENV: Bun.env["APP_ENV"],
    PORT: Bun.env["PORT"],
    HOST: Bun.env["HOST"],
    PUBLIC_BASE_URL: Bun.env["PUBLIC_BASE_URL"],
    WEBHOOK_PUBLIC_BASE_URL: Bun.env["WEBHOOK_PUBLIC_BASE_URL"],
    TRUST_PROXY_HEADERS: Bun.env["TRUST_PROXY_HEADERS"],
    CORS_ALLOWED_ORIGINS: Bun.env["CORS_ALLOWED_ORIGINS"],
    DATABASE_URL: Bun.env["DATABASE_URL"],
    DATABASE_MAX_CONNECTIONS: Bun.env["DATABASE_MAX_CONNECTIONS"],
    REDIS_URL: Bun.env["REDIS_URL"],
    REDIS_CACHE_URL: Bun.env["REDIS_CACHE_URL"],
    REDIS_QUEUE_URL: Bun.env["REDIS_QUEUE_URL"],
    S3_ENDPOINT: Bun.env["S3_ENDPOINT"],
    S3_REGION: Bun.env["S3_REGION"],
    S3_BUCKET: Bun.env["S3_BUCKET"],
    S3_ACCESS_KEY_ID: Bun.env["S3_ACCESS_KEY_ID"],
    S3_SECRET_ACCESS_KEY: Bun.env["S3_SECRET_ACCESS_KEY"],
    S3_PUBLIC_CDN_URL: Bun.env["S3_PUBLIC_CDN_URL"],
    JWT_ACCESS_SECRET: Bun.env["JWT_ACCESS_SECRET"],
    JWT_ISSUER: Bun.env["JWT_ISSUER"],
    JWT_AUDIENCE: Bun.env["JWT_AUDIENCE"],
    RPC_TOKEN_SECRET: Bun.env["RPC_TOKEN_SECRET"],
    SOLANA_CLUSTER: Bun.env["SOLANA_CLUSTER"],
    SOLANA_RPC_PRIMARY_URL: Bun.env["SOLANA_RPC_PRIMARY_URL"],
    SOLANA_RPC_FALLBACK_URL: Bun.env["SOLANA_RPC_FALLBACK_URL"],
    SOLANA_WEBHOOK_SECRET: Bun.env["SOLANA_WEBHOOK_SECRET"],
    HELIUS_API_KEY: Bun.env["HELIUS_API_KEY"],
    JUPITER_API_BASE_URL: Bun.env["JUPITER_API_BASE_URL"],
    JUPITER_API_KEY: Bun.env["JUPITER_API_KEY"],
    JUPITER_REFERRAL_ACCOUNT: Bun.env["JUPITER_REFERRAL_ACCOUNT"],
    JUPITER_REFERRAL_FEE_BPS: Bun.env["JUPITER_REFERRAL_FEE_BPS"],
    COINGECKO_API_BASE_URL: Bun.env["COINGECKO_API_BASE_URL"],
    COINGECKO_API_KEY: Bun.env["COINGECKO_API_KEY"],
    PHOENIX_API_BASE_URL: Bun.env["PHOENIX_API_BASE_URL"],
    PHOENIX_WS_URL: Bun.env["PHOENIX_WS_URL"],
    PHOENIX_BUILDER_CODE: Bun.env["PHOENIX_BUILDER_CODE"],
    YIELD_XYZ_API_BASE_URL: Bun.env["YIELD_XYZ_API_BASE_URL"],
    YIELD_XYZ_API_KEY: Bun.env["YIELD_XYZ_API_KEY"],
    EXPO_PUSH_API_URL: Bun.env["EXPO_PUSH_API_URL"],
    EXPO_ACCESS_TOKEN: Bun.env["EXPO_ACCESS_TOKEN"],
    AZURE_AI_ENDPOINT: Bun.env["AZURE_AI_ENDPOINT"],
    AZURE_AI_API_KEY: Bun.env["AZURE_AI_API_KEY"],
    AI_MODEL_ID: Bun.env["AI_MODEL_ID"],
    AI_TITLE_MODEL_ID: Bun.env["AI_TITLE_MODEL_ID"],
    AI_EMBEDDING_MODEL_ID: Bun.env["AI_EMBEDDING_MODEL_ID"],
    AI_CHAT_MAX_STEPS: Bun.env["AI_CHAT_MAX_STEPS"],
    RELATE_HTTP_URL: Bun.env["RELATE_HTTP_URL"],
    RELATE_DATABASE: Bun.env["RELATE_DATABASE"],
    RELATE_AUTH: Bun.env["RELATE_AUTH"],
    RELATE_EMBEDDING_DIMENSIONS: Bun.env["RELATE_EMBEDDING_DIMENSIONS"],
    ZOOM_API_KEY: Bun.env["ZOOM_API_KEY"],
    ZOOM_VOICE_WS_URL: Bun.env["ZOOM_VOICE_WS_URL"],
    ZOOM_VOICE_AGENT_VOICE: Bun.env["ZOOM_VOICE_AGENT_VOICE"],
    ZOOM_SCRIBE_WS_URL: Bun.env["ZOOM_SCRIBE_WS_URL"],
    ZOOM_TTS_URL: Bun.env["ZOOM_TTS_URL"],
    VOICE_PIPELINE: Bun.env["VOICE_PIPELINE"],
    TWITTER_PROXY_URL: Bun.env["TWITTER_PROXY_URL"],
    TWITTER_PROXY_PATH_PREFIX: Bun.env["TWITTER_PROXY_PATH_PREFIX"],
    DEEPSEEK_API_BASE_URL: Bun.env["DEEPSEEK_API_BASE_URL"],
    DEEPSEEK_API_KEY: Bun.env["DEEPSEEK_API_KEY"],
    CDP_API_KEY_ID: Bun.env["CDP_API_KEY_ID"],
    CDP_API_KEY_SECRET: Bun.env["CDP_API_KEY_SECRET"],
    CDP_WALLET_SECRET: Bun.env["CDP_WALLET_SECRET"],
  });
}

export interface S3StorageConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly publicCdnUrl: string;
}

export interface SolanaRpcConfig {
  readonly cluster: string;
  readonly primaryUrl: string;
  readonly fallbackUrl: string;
}

export interface JupiterConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly referralAccount: string;
  readonly referralFeeBps: number;
}

export interface CoingeckoConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly isPro: boolean;
}

export interface HeliusWebhookConfig {
  readonly enabled: boolean;
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly targetWebhookUrl: string;
}

export interface PhoenixConfig {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly builderCode: string;
}

export interface YieldXyzConfig {
  readonly apiBaseUrl: string;
  readonly apiKey: string;
}

export interface ExpoPushConfig {
  readonly apiUrl: string;
  readonly accessToken: string;
}

export interface AzureAiConfig {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly modelId: string;
  readonly titleModelId: string;
  readonly embeddingModelId: string;
  readonly maxSteps: number;
}

export interface RelateMemoryConfig {
  readonly httpUrl: string;
  readonly database: string;
  readonly auth: string;
  readonly embeddingDimensions: number;
}

export type VoicePipelineMode = "cascade" | "zoom_s2s";

export interface ZoomVoiceConfig {
  readonly apiKey: string;
  readonly wsUrl: string;
  readonly scribeWsUrl: string;
  readonly ttsUrl: string;
  readonly defaultVoice: string;
  readonly pipeline: VoicePipelineMode;
}

export interface SocialFeedConfig {
  readonly twitterProxyUrl: string;
  readonly twitterProxyPathPrefix: string;
}

export interface DeepSeekConfig {
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly enabled: boolean;
}

export interface CdpConfig {
  readonly enabled: boolean;
  readonly apiKeyId: string;
  readonly apiKeySecret: string;
  readonly walletSecret: string;
}

export interface AppConfig {
  readonly appEnv: RuntimeEnvironment;
  readonly port: number;
  readonly host: string;
  readonly publicBaseUrl: string;
  readonly siwsDomain: string;
  readonly trustProxyHeaders: boolean;
  readonly corsAllowedOrigins: ReadonlySet<string>;
  readonly maxRequestBodyBytes: number;
  readonly databaseUrl: string;
  readonly databaseMaxConnections: number;
  readonly redisCacheUrl: string;
  readonly redisQueueUrl: string;
  readonly s3: S3StorageConfig;
  readonly solanaRpc: SolanaRpcConfig;
  readonly heliusWebhook: HeliusWebhookConfig;
  readonly jupiter: JupiterConfig;
  readonly coingecko: CoingeckoConfig;
  readonly phoenix: PhoenixConfig;
  readonly yieldXyz: YieldXyzConfig;
  readonly expoPush: ExpoPushConfig;
  readonly ai: AzureAiConfig;
  readonly relate: RelateMemoryConfig;
  readonly voice: ZoomVoiceConfig;
  readonly socialFeed: SocialFeedConfig;
  readonly deepSeek: DeepSeekConfig;
  readonly cdp: CdpConfig;
  readonly jwtAccessSecret: string;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
  readonly accessTokenTtlSeconds: number;
  readonly refreshTokenTtlSeconds: number;
  readonly challengeTtlSeconds: number;
  readonly rpcTokenSecret: string;
  readonly solanaWebhookSecret: string;
}

const DEFAULT_REDIS_URL = "redis://localhost:6379/0";

const rawEnvSchema = z.object({
  APP_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().trim().min(1).default("0.0.0.0"),
  PUBLIC_BASE_URL: z.url().default("http://localhost:3000"),
  WEBHOOK_PUBLIC_BASE_URL: z.url().optional(),
  TRUST_PROXY_HEADERS: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  CORS_ALLOWED_ORIGINS: z.string().default(""),
  DATABASE_URL: z.string().min(1).default("postgres://localhost:5432/otaku_db"),
  DATABASE_MAX_CONNECTIONS: z.coerce.number().int().min(1).max(100).default(25),
  REDIS_URL: z.string().optional(),
  REDIS_CACHE_URL: z.string().optional(),
  REDIS_QUEUE_URL: z.string().optional(),
  S3_ENDPOINT: z.url().default("http://localhost:3900"),
  S3_REGION: z.string().trim().min(1).default("auto"),
  S3_BUCKET: z.string().trim().min(1).default("user-avatar"),
  S3_ACCESS_KEY_ID: z.string().default("change_me_s3_access_key"),
  S3_SECRET_ACCESS_KEY: z.string().default("change_me_s3_secret_key"),
  S3_PUBLIC_CDN_URL: z.url().default("http://localhost:3900/user-avatar"),
  SOLANA_CLUSTER: z.string().trim().min(1).default("mainnet-beta"),
  SOLANA_RPC_PRIMARY_URL: z.url().default("https://api.mainnet-beta.solana.com"),
  SOLANA_RPC_FALLBACK_URL: z.url().default("https://api.mainnet-beta.solana.com"),
  HELIUS_API_KEY: z.string().default(""),
  JUPITER_API_BASE_URL: z.url().default("https://api.jup.ag"),
  JUPITER_API_KEY: z.string().default(""),
  JUPITER_REFERRAL_ACCOUNT: z.string().default(""),
  JUPITER_REFERRAL_FEE_BPS: z.coerce.number().int().min(0).max(250).default(50),
  COINGECKO_API_BASE_URL: z.url().default("https://pro-api.coingecko.com/api/v3"),
  COINGECKO_API_KEY: z.string().default(""),
  PHOENIX_API_BASE_URL: z.url().default("https://perp-api.phoenix.trade"),
  PHOENIX_WS_URL: z.url().default("wss://perp-api.phoenix.trade/v1/ws"),
  PHOENIX_BUILDER_CODE: z.string().default(""),
  YIELD_XYZ_API_BASE_URL: z.url().default("https://api.yield.xyz"),
  YIELD_XYZ_API_KEY: z.string().default(""),
  EXPO_PUSH_API_URL: z.url().default("https://exp.host/--/api/v2/push/send"),
  EXPO_ACCESS_TOKEN: z.string().default(""),
  AZURE_AI_ENDPOINT: z.url().default("https://change-me.services.ai.azure.com/openai/v1"),
  AZURE_AI_API_KEY: z.string().default(""),
  AI_MODEL_ID: z.string().trim().min(1).default("deepseek-flash"),
  AI_TITLE_MODEL_ID: z.string().trim().min(1).default("deepseek-flash"),
  AI_EMBEDDING_MODEL_ID: z.string().trim().default(""),
  AI_CHAT_MAX_STEPS: z.coerce.number().int().min(1).max(10).default(6),
  RELATE_HTTP_URL: z
    .string()
    .trim()
    .refine(
      (value) => value.length === 0 || value.startsWith("http://") || value.startsWith("https://"),
      { message: "RELATE_HTTP_URL must start with http:// or https:// when set" },
    )
    .default(""),
  RELATE_DATABASE: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,32}$/u, "RELATE_DATABASE must be 1-32 alphanumeric/underscore/dash characters")
    .default("neo4j"),
  RELATE_AUTH: z.string().trim().default(""),
  RELATE_EMBEDDING_DIMENSIONS: z.coerce.number().int().min(64).max(3072).default(512),
  ZOOM_API_KEY: z.string().default(""),
  ZOOM_VOICE_WS_URL: z.url().default("wss://api.zoom.us/v2/ws/aiservices/voice-agent/live"),
  ZOOM_VOICE_AGENT_VOICE: z.string().trim().min(1).default("jenna"),
  ZOOM_SCRIBE_WS_URL: z
    .url()
    .refine((value) => value.startsWith("wss://"), { message: "ZOOM_SCRIBE_WS_URL must use wss://" })
    .default("wss://api.zoom.us/v2/aiservices/scribe/live"),
  ZOOM_TTS_URL: z
    .url()
    .refine((value) => value.startsWith("https://"), { message: "ZOOM_TTS_URL must use https://" })
    .default("https://api.zoom.us/v2/aiservices/tts/synthesize"),
  VOICE_PIPELINE: z.enum(["cascade", "zoom_s2s"]).default("cascade"),
  TWITTER_PROXY_URL: z
    .string()
    .trim()
    .refine((value) => value.length === 0 || value.startsWith("https://"), {
      message: "TWITTER_PROXY_URL must use https:// when set",
    })
    .default(""),
  TWITTER_PROXY_PATH_PREFIX: z.string().trim().default("/twitter-x-api8"),
  DEEPSEEK_API_BASE_URL: z.url().default("https://api.deepseek.com"),
  DEEPSEEK_API_KEY: z.string().trim().default(""),
  CDP_API_KEY_ID: z.string().trim().default(""),
  CDP_API_KEY_SECRET: z.string().trim().default(""),
  CDP_WALLET_SECRET: z.string().trim().default(""),
  JWT_ACCESS_SECRET: z.string().min(MIN_SECRET_LENGTH),
  JWT_ISSUER: z.string().min(1).default("https://api.otakufinance.trade"),
  JWT_AUDIENCE: z.string().min(1).default("io.hellootaku.app"),
  RPC_TOKEN_SECRET: z.string().min(MIN_SECRET_LENGTH),
  SOLANA_WEBHOOK_SECRET: z.string().min(MIN_SECRET_LENGTH),
});

function resolveRedisUrl(specificUrl: string | undefined, sharedUrl: string | undefined): string {
  const trimmedSpecific = specificUrl?.trim() ?? "";

  if (trimmedSpecific.length > 0) {
    return trimmedSpecific;
  }

  const trimmedShared = sharedUrl?.trim() ?? "";

  if (trimmedShared.length > 0) {
    return trimmedShared;
  }

  return DEFAULT_REDIS_URL;
}

function parseOriginAllowlist(rawCsv: string): ReadonlySet<string> {
  const origins = new Set<string>();

  for (const entry of rawCsv.split(",")) {
    const trimmed = entry.trim();

    if (trimmed.length > 0 && trimmed !== "*") {
      origins.add(trimmed);
    }
  }

  return origins;
}

function hasPlaceholderSecret(secrets: readonly string[]): boolean {
  for (const secret of secrets) {
    if (secret.toLowerCase().startsWith(PLACEHOLDER_PREFIX)) {
      return true;
    }
  }

  return false;
}

function resolveHeliusWebhookConfig(input: {
  readonly primaryRpcUrl: string;
  readonly explicitHeliusKey: string;
  readonly webhookBaseUrl: string;
}): HeliusWebhookConfig {
  const rpcParsed = new URL(input.primaryRpcUrl);

  const keyFromRpc = rpcParsed.hostname.endsWith("helius-rpc.com")
    ? (rpcParsed.searchParams.get("api-key")?.trim() ?? "")
    : "";

  const apiKey = input.explicitHeliusKey.trim().length > 0
    ? input.explicitHeliusKey.trim()
    : keyFromRpc;

  const apiBaseUrl = rpcParsed.hostname.endsWith("helius-rpc.com")
    ? `${rpcParsed.protocol}//${rpcParsed.host}`
    : "https://mainnet.helius-rpc.com";

  const normalizedBase = input.webhookBaseUrl.replace(/\/+$/u, "");
  const targetWebhookUrl = `${normalizedBase}/api/v1/webhooks/solana`;
  const enabled = apiKey.length > 0 && normalizedBase.startsWith("https://");

  return {
    enabled,
    apiBaseUrl,
    apiKey,
    targetWebhookUrl,
  };
}

export function parseEnvironment(source: EnvironmentVariablesInput): Result<AppConfig, AppError> {
  const parsed = rawEnvSchema.safeParse(source);

  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");

    return err(AppError.validation("Invalid server environment configuration.", summary));
  }

  const data = parsed.data;

  const criticalSecrets = [
    data.JWT_ACCESS_SECRET,
    data.RPC_TOKEN_SECRET,
    data.SOLANA_WEBHOOK_SECRET,
    data.S3_ACCESS_KEY_ID,
    data.S3_SECRET_ACCESS_KEY,
  ];

  if (data.APP_ENV === "production" && hasPlaceholderSecret(criticalSecrets)) {
    return err(
      AppError.validation(
        "Production environment refuses placeholder cryptographic secrets.",
        "One or more secrets start with change_me_ in production.",
      ),
    );
  }

  const publicUrl = new URL(data.PUBLIC_BASE_URL);
  const allowedOrigins = new Set<string>(parseOriginAllowlist(data.CORS_ALLOWED_ORIGINS));

  // Same-origin WebSocket upgrades (e.g. React Native sending Origin = PUBLIC_BASE_URL) are never CSWSH.
  allowedOrigins.add(publicUrl.origin);

  return ok({
    appEnv: data.APP_ENV,
    port: data.PORT,
    host: data.HOST,
    publicBaseUrl: data.PUBLIC_BASE_URL,
    siwsDomain: publicUrl.host,
    trustProxyHeaders: data.TRUST_PROXY_HEADERS,
    corsAllowedOrigins: allowedOrigins,
    maxRequestBodyBytes: 2 * 1024 * 1024,
    databaseUrl: data.DATABASE_URL,
    databaseMaxConnections: data.DATABASE_MAX_CONNECTIONS,
    redisCacheUrl: resolveRedisUrl(data.REDIS_CACHE_URL, data.REDIS_URL),
    redisQueueUrl: resolveRedisUrl(data.REDIS_QUEUE_URL, data.REDIS_URL),
    s3: {
      endpoint: data.S3_ENDPOINT.replace(/\/+$/u, ""),
      region: data.S3_REGION,
      bucket: data.S3_BUCKET,
      accessKeyId: data.S3_ACCESS_KEY_ID,
      secretAccessKey: data.S3_SECRET_ACCESS_KEY,
      publicCdnUrl: data.S3_PUBLIC_CDN_URL.replace(/\/+$/u, ""),
    },
    solanaRpc: {
      cluster: data.SOLANA_CLUSTER,
      primaryUrl: data.SOLANA_RPC_PRIMARY_URL,
      fallbackUrl: data.SOLANA_RPC_FALLBACK_URL,
    },
    heliusWebhook: resolveHeliusWebhookConfig({
      primaryRpcUrl: data.SOLANA_RPC_PRIMARY_URL,
      explicitHeliusKey: data.HELIUS_API_KEY,
      webhookBaseUrl: data.WEBHOOK_PUBLIC_BASE_URL ?? data.PUBLIC_BASE_URL,
    }),
    jupiter: {
      baseUrl: data.JUPITER_API_BASE_URL.replace(/\/+$/u, ""),
      apiKey: data.JUPITER_API_KEY.trim(),
      referralAccount: data.JUPITER_REFERRAL_ACCOUNT.trim(),
      referralFeeBps: data.JUPITER_REFERRAL_FEE_BPS,
    },
    coingecko: {
      baseUrl: data.COINGECKO_API_BASE_URL.replace(/\/+$/u, ""),
      apiKey: data.COINGECKO_API_KEY.trim(),
      isPro: new URL(data.COINGECKO_API_BASE_URL).hostname.startsWith("pro-api."),
    },
    phoenix: {
      baseUrl: data.PHOENIX_API_BASE_URL.replace(/\/+$/u, ""),
      wsUrl: data.PHOENIX_WS_URL,
      builderCode: data.PHOENIX_BUILDER_CODE.trim(),
    },
    yieldXyz: {
      apiBaseUrl: data.YIELD_XYZ_API_BASE_URL.replace(/\/+$/u, ""),
      apiKey: data.YIELD_XYZ_API_KEY.trim(),
    },
    expoPush: {
      apiUrl: data.EXPO_PUSH_API_URL,
      accessToken: data.EXPO_ACCESS_TOKEN.trim(),
    },
    ai: {
      endpoint: data.AZURE_AI_ENDPOINT.replace(/\/+$/u, ""),
      apiKey: data.AZURE_AI_API_KEY.trim(),
      modelId: data.AI_MODEL_ID,
      titleModelId: data.AI_TITLE_MODEL_ID,
      embeddingModelId: data.AI_EMBEDDING_MODEL_ID,
      maxSteps: data.AI_CHAT_MAX_STEPS,
    },
    relate: {
      httpUrl: data.RELATE_HTTP_URL.replace(/\/+$/u, ""),
      database: data.RELATE_DATABASE,
      auth: data.RELATE_AUTH,
      embeddingDimensions: data.RELATE_EMBEDDING_DIMENSIONS,
    },
    voice: {
      apiKey: data.ZOOM_API_KEY.trim(),
      wsUrl: data.ZOOM_VOICE_WS_URL,
      scribeWsUrl: data.ZOOM_SCRIBE_WS_URL,
      ttsUrl: data.ZOOM_TTS_URL,
      defaultVoice: data.ZOOM_VOICE_AGENT_VOICE.toLowerCase(),
      pipeline: data.VOICE_PIPELINE,
    },
    socialFeed: {
      twitterProxyUrl: data.TWITTER_PROXY_URL.replace(/\/+$/u, ""),
      twitterProxyPathPrefix: data.TWITTER_PROXY_PATH_PREFIX.startsWith("/")
        ? data.TWITTER_PROXY_PATH_PREFIX.replace(/\/+$/u, "")
        : `/${data.TWITTER_PROXY_PATH_PREFIX.replace(/\/+$/u, "")}`,
    },
    deepSeek: {
      apiBaseUrl: data.DEEPSEEK_API_BASE_URL.replace(/\/+$/u, ""),
      apiKey: data.DEEPSEEK_API_KEY,
      enabled:
        data.DEEPSEEK_API_KEY.length > 0 && !hasPlaceholderSecret([data.DEEPSEEK_API_KEY]),
    },
    cdp: {
      enabled:
        data.CDP_API_KEY_ID.length > 0 &&
        data.CDP_API_KEY_SECRET.length > 0 &&
        data.CDP_WALLET_SECRET.length > 0 &&
        !hasPlaceholderSecret([
          data.CDP_API_KEY_ID,
          data.CDP_API_KEY_SECRET,
          data.CDP_WALLET_SECRET,
        ]),
      apiKeyId: data.CDP_API_KEY_ID,
      apiKeySecret: data.CDP_API_KEY_SECRET,
      walletSecret: data.CDP_WALLET_SECRET,
    },
    jwtAccessSecret: data.JWT_ACCESS_SECRET,
    jwtIssuer: data.JWT_ISSUER,
    jwtAudience: data.JWT_AUDIENCE,
    accessTokenTtlSeconds: 900,
    refreshTokenTtlSeconds: 30 * 24 * 60 * 60,
    challengeTtlSeconds: 300,
    rpcTokenSecret: data.RPC_TOKEN_SECRET,
    solanaWebhookSecret: data.SOLANA_WEBHOOK_SECRET,
  });
}
