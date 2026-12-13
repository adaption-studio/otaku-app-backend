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
  readonly CORS_ALLOWED_ORIGINS?: string | undefined;
  readonly DATABASE_URL?: string | undefined;
  readonly DATABASE_MAX_CONNECTIONS?: string | undefined;
  readonly VALKEY_CACHE_URL?: string | undefined;
  readonly VALKEY_QUEUE_URL?: string | undefined;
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
  readonly COINGECKO_API_BASE_URL?: string | undefined;
  readonly COINGECKO_API_KEY?: string | undefined;
  readonly COINGECKO_WEBHOOK_SECRET?: string | undefined;
  readonly PHOENIX_API_BASE_URL?: string | undefined;
  readonly PHOENIX_WS_URL?: string | undefined;
}

export function loadEnvironment(): Result<AppConfig, AppError> {
  return parseEnvironment({
    APP_ENV: Bun.env["APP_ENV"],
    PORT: Bun.env["PORT"],
    HOST: Bun.env["HOST"],
    PUBLIC_BASE_URL: Bun.env["PUBLIC_BASE_URL"],
    CORS_ALLOWED_ORIGINS: Bun.env["CORS_ALLOWED_ORIGINS"],
    DATABASE_URL: Bun.env["DATABASE_URL"],
    DATABASE_MAX_CONNECTIONS: Bun.env["DATABASE_MAX_CONNECTIONS"],
    VALKEY_CACHE_URL: Bun.env["VALKEY_CACHE_URL"],
    VALKEY_QUEUE_URL: Bun.env["VALKEY_QUEUE_URL"],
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
    COINGECKO_API_BASE_URL: Bun.env["COINGECKO_API_BASE_URL"],
    COINGECKO_API_KEY: Bun.env["COINGECKO_API_KEY"],
    COINGECKO_WEBHOOK_SECRET: Bun.env["COINGECKO_WEBHOOK_SECRET"],
    PHOENIX_API_BASE_URL: Bun.env["PHOENIX_API_BASE_URL"],
    PHOENIX_WS_URL: Bun.env["PHOENIX_WS_URL"],
  });
}

export interface AppConfig {
  readonly appEnv: RuntimeEnvironment;
  readonly port: number;
  readonly host: string;
  readonly publicBaseUrl: string;
  readonly corsAllowedOrigins: ReadonlySet<string>;
  readonly maxRequestBodyBytes: number;
  readonly databaseUrl: string;
  readonly databaseMaxConnections: number;
  readonly valkeyCacheUrl: string;
  readonly valkeyQueueUrl: string;
  readonly jwtAccessSecret: string;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
  readonly rpcTokenSecret: string;
  readonly solanaWebhookSecret: string;
  readonly coingeckoWebhookSecret: string;
}

const rawEnvSchema = z.object({
  APP_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().trim().min(1).default("0.0.0.0"),
  PUBLIC_BASE_URL: z.url().default("http://localhost:3000"),
  CORS_ALLOWED_ORIGINS: z.string().default(""),
  DATABASE_URL: z.string().min(1).default("postgres://localhost:5432/otaku_db"),
  DATABASE_MAX_CONNECTIONS: z.coerce.number().int().min(1).max(100).default(25),
  VALKEY_CACHE_URL: z.string().min(1).default("redis://localhost:6379/0"),
  VALKEY_QUEUE_URL: z.string().min(1).default("redis://localhost:6380/0"),
  JWT_ACCESS_SECRET: z.string().min(MIN_SECRET_LENGTH),
  JWT_ISSUER: z.string().min(1).default("https://api.otakufinance.trade"),
  JWT_AUDIENCE: z.string().min(1).default("io.hellootaku.app"),
  RPC_TOKEN_SECRET: z.string().min(MIN_SECRET_LENGTH),
  SOLANA_WEBHOOK_SECRET: z.string().min(MIN_SECRET_LENGTH),
  COINGECKO_WEBHOOK_SECRET: z.string().min(MIN_SECRET_LENGTH),
});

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
  ];

  if (data.APP_ENV === "production" && hasPlaceholderSecret(criticalSecrets)) {
    return err(
      AppError.validation(
        "Production environment refuses placeholder cryptographic secrets.",
        "One or more secrets start with change_me_ in production.",
      ),
    );
  }

  return ok({
    appEnv: data.APP_ENV,
    port: data.PORT,
    host: data.HOST,
    publicBaseUrl: data.PUBLIC_BASE_URL,
    corsAllowedOrigins: parseOriginAllowlist(data.CORS_ALLOWED_ORIGINS),
    maxRequestBodyBytes: 2 * 1024 * 1024,
    databaseUrl: data.DATABASE_URL,
    databaseMaxConnections: data.DATABASE_MAX_CONNECTIONS,
    valkeyCacheUrl: data.VALKEY_CACHE_URL,
    valkeyQueueUrl: data.VALKEY_QUEUE_URL,
    jwtAccessSecret: data.JWT_ACCESS_SECRET,
    jwtIssuer: data.JWT_ISSUER,
    jwtAudience: data.JWT_AUDIENCE,
    rpcTokenSecret: data.RPC_TOKEN_SECRET,
    solanaWebhookSecret: data.SOLANA_WEBHOOK_SECRET,
    coingeckoWebhookSecret: data.COINGECKO_WEBHOOK_SECRET,
  });
}
