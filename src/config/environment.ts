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
  readonly JUPITER_API_BASE_URL?: string | undefined;
  readonly JUPITER_API_KEY?: string | undefined;
  readonly JUPITER_REFERRAL_ACCOUNT?: string | undefined;
  readonly JUPITER_REFERRAL_FEE_BPS?: string | undefined;
  readonly COINGECKO_API_BASE_URL?: string | undefined;
  readonly COINGECKO_API_KEY?: string | undefined;
  readonly COINGECKO_WEBHOOK_SECRET?: string | undefined;
  readonly PHOENIX_API_BASE_URL?: string | undefined;
  readonly PHOENIX_WS_URL?: string | undefined;
  readonly PHOENIX_BUILDER_CODE?: string | undefined;
}

export function loadEnvironment(): Result<AppConfig, AppError> {
  return parseEnvironment({
    APP_ENV: Bun.env["APP_ENV"],
    PORT: Bun.env["PORT"],
    HOST: Bun.env["HOST"],
    PUBLIC_BASE_URL: Bun.env["PUBLIC_BASE_URL"],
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
    JUPITER_API_BASE_URL: Bun.env["JUPITER_API_BASE_URL"],
    JUPITER_API_KEY: Bun.env["JUPITER_API_KEY"],
    JUPITER_REFERRAL_ACCOUNT: Bun.env["JUPITER_REFERRAL_ACCOUNT"],
    JUPITER_REFERRAL_FEE_BPS: Bun.env["JUPITER_REFERRAL_FEE_BPS"],
    COINGECKO_API_BASE_URL: Bun.env["COINGECKO_API_BASE_URL"],
    COINGECKO_API_KEY: Bun.env["COINGECKO_API_KEY"],
    COINGECKO_WEBHOOK_SECRET: Bun.env["COINGECKO_WEBHOOK_SECRET"],
    PHOENIX_API_BASE_URL: Bun.env["PHOENIX_API_BASE_URL"],
    PHOENIX_WS_URL: Bun.env["PHOENIX_WS_URL"],
    PHOENIX_BUILDER_CODE: Bun.env["PHOENIX_BUILDER_CODE"],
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

export interface PhoenixConfig {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly builderCode: string;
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
  readonly jupiter: JupiterConfig;
  readonly phoenix: PhoenixConfig;
  readonly jwtAccessSecret: string;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
  readonly accessTokenTtlSeconds: number;
  readonly refreshTokenTtlSeconds: number;
  readonly challengeTtlSeconds: number;
  readonly rpcTokenSecret: string;
  readonly solanaWebhookSecret: string;
  readonly coingeckoWebhookSecret: string;
}

const DEFAULT_REDIS_URL = "redis://localhost:6379/0";

const rawEnvSchema = z.object({
  APP_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().trim().min(1).default("0.0.0.0"),
  PUBLIC_BASE_URL: z.url().default("http://localhost:3000"),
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
  JUPITER_API_BASE_URL: z.url().default("https://api.jup.ag"),
  JUPITER_API_KEY: z.string().default(""),
  JUPITER_REFERRAL_ACCOUNT: z.string().default(""),
  JUPITER_REFERRAL_FEE_BPS: z.coerce.number().int().min(0).max(250).default(50),
  PHOENIX_API_BASE_URL: z.url().default("https://perp-api.phoenix.trade"),
  PHOENIX_WS_URL: z.url().default("wss://perp-api.phoenix.trade/v1/ws"),
  PHOENIX_BUILDER_CODE: z.string().default(""),
  JWT_ACCESS_SECRET: z.string().min(MIN_SECRET_LENGTH),
  JWT_ISSUER: z.string().min(1).default("https://api.otakufinance.trade"),
  JWT_AUDIENCE: z.string().min(1).default("io.hellootaku.app"),
  RPC_TOKEN_SECRET: z.string().min(MIN_SECRET_LENGTH),
  SOLANA_WEBHOOK_SECRET: z.string().min(MIN_SECRET_LENGTH),
  COINGECKO_WEBHOOK_SECRET: z.string().min(MIN_SECRET_LENGTH),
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
    data.COINGECKO_WEBHOOK_SECRET,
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

  return ok({
    appEnv: data.APP_ENV,
    port: data.PORT,
    host: data.HOST,
    publicBaseUrl: data.PUBLIC_BASE_URL,
    siwsDomain: publicUrl.host,
    trustProxyHeaders: data.TRUST_PROXY_HEADERS,
    corsAllowedOrigins: parseOriginAllowlist(data.CORS_ALLOWED_ORIGINS),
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
    jupiter: {
      baseUrl: data.JUPITER_API_BASE_URL.replace(/\/+$/u, ""),
      apiKey: data.JUPITER_API_KEY.trim(),
      referralAccount: data.JUPITER_REFERRAL_ACCOUNT.trim(),
      referralFeeBps: data.JUPITER_REFERRAL_FEE_BPS,
    },
    phoenix: {
      baseUrl: data.PHOENIX_API_BASE_URL.replace(/\/+$/u, ""),
      wsUrl: data.PHOENIX_WS_URL,
      builderCode: data.PHOENIX_BUILDER_CODE.trim(),
    },
    jwtAccessSecret: data.JWT_ACCESS_SECRET,
    jwtIssuer: data.JWT_ISSUER,
    jwtAudience: data.JWT_AUDIENCE,
    accessTokenTtlSeconds: 900,
    refreshTokenTtlSeconds: 30 * 24 * 60 * 60,
    challengeTtlSeconds: 300,
    rpcTokenSecret: data.RPC_TOKEN_SECRET,
    solanaWebhookSecret: data.SOLANA_WEBHOOK_SECRET,
    coingeckoWebhookSecret: data.COINGECKO_WEBHOOK_SECRET,
  });
}
