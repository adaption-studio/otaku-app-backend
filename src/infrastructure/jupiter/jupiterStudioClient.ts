import { z } from "zod";

import type { JupiterConfig } from "@/config/environment.ts";
import type {
  ClaimStudioCreatorFeeInput,
  CreateStudioTokenInput,
  JupiterStudioGateway,
  JupiterStudioImageContentType,
  JupiterStudioPreset,
  PreparedStudioFeeClaim,
  PreparedStudioTokenLaunch,
  StudioCreatorFeeBalance,
  StudioPoolAddresses,
  SubmittedStudioTokenLaunch,
  SubmitStudioTokenInput,
} from "@/domain/studio/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const STUDIO_TIMEOUT_MS = 12_000;

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const SOL_MINT = "So11111111111111111111111111111111111111112";

// Minimal valid 1x1 transparent PNG used when the creator does not upload custom artwork.
const DEFAULT_TOKEN_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const createDbcResponseSchema = z.object({
  transaction: z.string().min(32),
  mint: z.string().min(32).max(44),
  imagePresignedUrl: z.string().url(),
  metadataPresignedUrl: z.string().url(),
  imageUrl: z.string().url(),
});

const submitDbcResponseSchema = z.object({
  success: z.boolean(),
  data: z
    .object({
      mint: z.string().min(32).max(44),
      configKey: z.string().min(1),
    })
    .optional(),
  error: z.string().optional(),
});

const poolAddressesResponseSchema = z.object({
  success: z.boolean(),
  data: z
    .object({
      poolAddress: z.string().nullable().optional(),
      dbcPoolAddress: z.string().nullable().optional(),
      configKey: z.string().nullable().optional(),
      dammV2PoolAddress: z.string().nullable().optional(),
    })
    .optional(),
});

const dbcFeeResponseSchema = z.object({
  unclaimed: z.string().regex(/^\d+$/u),
  total: z.string().regex(/^\d+$/u),
});

const dbcClaimFeeResponseSchema = z.object({
  transaction: z.string().min(32),
});

interface ResolvedPresetCurve {
  readonly quoteMint: string;
  readonly initialMarketCap: number;
  readonly migrationMarketCap: number;
  readonly tokenQuoteDecimal: number;
  readonly totalLockedVestingAmount: number;
  readonly numberOfVestingPeriod: number;
  readonly totalVestingDuration: number;
  readonly antiSniping: boolean;
  readonly feeBps: 100 | 200;
  readonly isLpLocked: boolean;
}

export function isSafeStudioUploadUrl(raw: string, configuredBaseUrl: string): boolean {
  try {
    const parsed = new URL(raw);

    if (parsed.protocol === "https:") {
      return true;
    }

    const isLoopbackConfigured =
      configuredBaseUrl.startsWith("http://127.0.0.1") ||
      configuredBaseUrl.startsWith("http://localhost");

    const isLoopbackTarget =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");

    return isLoopbackConfigured && isLoopbackTarget;
  } catch {
    return false;
  }
}

function resolveCurveForPreset(input: CreateStudioTokenInput): ResolvedPresetCurve {
  const quoteMint = input.quoteMint === SOL_MINT ? SOL_MINT : USDC_MINT;
  const tokenQuoteDecimal = quoteMint === SOL_MINT ? 9 : 6;

  if (input.preset === "indie") {
    return {
      quoteMint: USDC_MINT,
      initialMarketCap: 32_000,
      migrationMarketCap: 240_000,
      tokenQuoteDecimal: 6,
      totalLockedVestingAmount: 100_000_000,
      numberOfVestingPeriod: 365,
      totalVestingDuration: 31_536_000,
      antiSniping: input.antiSniping ?? true,
      feeBps: input.feeBps ?? 100,
      isLpLocked: input.isLpLocked ?? true,
    };
  }

  if (input.preset === "custom") {
    const initialMc = Math.max(
      1_000,
      Math.min(1_000_000, Math.round(input.initialMarketCap ?? 16_000)),
    );

    const migrationMc = Math.max(
      initialMc + 5_000,
      Math.min(10_000_000, Math.round(input.migrationMarketCap ?? 69_000)),
    );

    return {
      quoteMint,
      initialMarketCap: initialMc,
      migrationMarketCap: migrationMc,
      tokenQuoteDecimal,
      totalLockedVestingAmount: 0,
      numberOfVestingPeriod: 0,
      totalVestingDuration: 0,
      antiSniping: input.antiSniping ?? true,
      feeBps: input.feeBps ?? 100,
      isLpLocked: input.isLpLocked ?? true,
    };
  }

  // Default "meme" preset matching Jupiter Studio documentation.
  return {
    quoteMint: USDC_MINT,
    initialMarketCap: 16_000,
    migrationMarketCap: 69_000,
    tokenQuoteDecimal: 6,
    totalLockedVestingAmount: 0,
    numberOfVestingPeriod: 0,
    totalVestingDuration: 0,
    antiSniping: input.antiSniping ?? false,
    feeBps: input.feeBps ?? 100,
    isLpLocked: input.isLpLocked ?? true,
  };
}

interface DecodedImageAsset {
  readonly bytes: Uint8Array;
  readonly contentType: JupiterStudioImageContentType;
}

function decodeImageBytes(
  base64Payload: string | undefined,
  requestedType: JupiterStudioImageContentType | undefined,
): DecodedImageAsset {
  if (base64Payload !== undefined && base64Payload.trim().length > 0) {
    const buf = Buffer.from(base64Payload.trim(), "base64");

    if (buf.byteLength > 0 && buf.byteLength <= 1_500_000) {
      return {
        bytes: new Uint8Array(buf),
        contentType: requestedType ?? "image/png",
      };
    }
  }

  return {
    bytes: new Uint8Array(Buffer.from(DEFAULT_TOKEN_PNG_BASE64, "base64")),
    contentType: "image/png",
  };
}

export class HttpJupiterStudioGateway implements JupiterStudioGateway {
  readonly #config: JupiterConfig;
  readonly #logger: Logger;

  constructor(config: JupiterConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger;
  }

  #buildHeaders(includeJsonContentType: boolean): Headers {
    const headers = new Headers({ Accept: "application/json" });

    if (includeJsonContentType) {
      headers.set("Content-Type", "application/json");
    }

    if (this.#config.apiKey.length > 0) {
      headers.set("x-api-key", this.#config.apiKey);
    }

    return headers;
  }

  async prepareTokenLaunch(
    input: CreateStudioTokenInput,
  ): Promise<Result<PreparedStudioTokenLaunch, AppError>> {
    const preset: JupiterStudioPreset = input.preset;
    const curve = resolveCurveForPreset(input);

    const { bytes: imageBytes, contentType } = decodeImageBytes(
      input.imageBytesBase64,
      input.imageContentType,
    );

    const createUrl = new URL("/studio/v1/dbc-pool/create-tx", this.#config.baseUrl);

    const requestPayload = {
      buildCurveByMarketCapParam: {
        quoteMint: curve.quoteMint,
        initialMarketCap: curve.initialMarketCap,
        migrationMarketCap: curve.migrationMarketCap,
        tokenQuoteDecimal: curve.tokenQuoteDecimal,
        lockedVestingParam: {
          totalLockedVestingAmount: curve.totalLockedVestingAmount,
          cliffUnlockAmount: 0,
          numberOfVestingPeriod: curve.numberOfVestingPeriod,
          totalVestingDuration: curve.totalVestingDuration,
          cliffDurationFromMigrationTime: 0,
        },
      },
      antiSniping: curve.antiSniping,
      fee: { feeBps: curve.feeBps },
      isLpLocked: curve.isLpLocked,
      tokenName: input.tokenName.trim().slice(0, 48),
      tokenSymbol: input.tokenSymbol.trim().toUpperCase().slice(0, 12),
      tokenImageContentType: contentType,
      creator: input.creatorPublicKey,
    };

    try {
      const createRes = await fetch(createUrl.toString(), {
        method: "POST",
        headers: this.#buildHeaders(true),
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
      });

      const rawText = await createRes.text();

      if (!createRes.ok) {
        this.#logger.warn({
          event: "jupiter.studio_create_tx_failed",
          statusCode: createRes.status,
        });

        return err(
          createRes.status >= 500
            ? AppError.upstream("Jupiter Studio API is temporarily unavailable.")
            : AppError.validation("Jupiter Studio rejected the token launch configuration."),
        );
      }

      const parsed = createDbcResponseSchema.safeParse(JSON.parse(rawText));

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected response envelope from Jupiter Studio API."));
      }

      const {
        transaction,
        mint,
        imagePresignedUrl,
        metadataPresignedUrl,
        imageUrl,
      } = parsed.data;

      if (
        !isSafeStudioUploadUrl(imagePresignedUrl, this.#config.baseUrl) ||
        !isSafeStudioUploadUrl(metadataPresignedUrl, this.#config.baseUrl) ||
        !isSafeStudioUploadUrl(imageUrl, this.#config.baseUrl)
      ) {
        return err(AppError.upstream("Jupiter Studio returned non-HTTPS presigned upload URLs."));
      }

      const metadataPayload = JSON.stringify({
        name: requestPayload.tokenName,
        symbol: requestPayload.tokenSymbol,
        description: input.description.trim().slice(0, 280),
        image: imageUrl,
        website: input.websiteUrl ?? "",
        twitter: input.twitterUrl ?? "",
        telegram: input.telegramUrl ?? "",
      });

      const [imgUploadRes, metaUploadRes] = await Promise.all([
        fetch(imagePresignedUrl, {
          method: "PUT",
          headers: { "Content-Type": contentType },
          body: imageBytes,
          signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
        }),
        fetch(metadataPresignedUrl, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: metadataPayload,
          signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
        }),
      ]);

      if (!imgUploadRes.ok || !metaUploadRes.ok) {
        this.#logger.warn({
          event: "jupiter.studio_presigned_upload_failed",
          detail: `imgStatus=${imgUploadRes.status} metaStatus=${metaUploadRes.status}`,
        });

        return err(AppError.upstream("Failed to upload token artwork or metadata to Jupiter Studio."));
      }

      return ok({
        transactionBase64: transaction,
        mint,
        imageUrl,
        preset,
        quoteMint: curve.quoteMint,
        initialMarketCap: curve.initialMarketCap,
        migrationMarketCap: curve.migrationMarketCap,
        antiSniping: curve.antiSniping,
        feeBps: curve.feeBps,
        isLpLocked: curve.isLpLocked,
        studioUrl: `https://jup.ag/studio/${mint}`,
      });
    } catch (error) {
      this.#logger.warn({
        event: "jupiter.studio_prepare_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Jupiter Studio prepare request timed out or failed."));
    }
  }

  async submitSignedTokenLaunch(
    input: SubmitStudioTokenInput,
  ): Promise<Result<SubmittedStudioTokenLaunch, AppError>> {
    const submitUrl = new URL("/studio/v1/dbc-pool/submit", this.#config.baseUrl);
    const formData = new FormData();

    formData.append("transaction", input.signedTransactionBase64);
    formData.append("owner", input.ownerPublicKey);

    if (input.content !== undefined && input.content.trim().length > 0) {
      formData.append("content", input.content.trim().slice(0, 500));
    }

    const headers = new Headers({ Accept: "application/json" });

    if (this.#config.apiKey.length > 0) {
      headers.set("x-api-key", this.#config.apiKey);
    }

    try {
      const response = await fetch(submitUrl.toString(), {
        method: "POST",
        headers,
        body: formData,
        signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
      });

      const rawText = await response.text();

      if (!response.ok) {
        this.#logger.warn({
          event: "jupiter.studio_submit_failed",
          statusCode: response.status,
        });

        return err(
          response.status >= 500
            ? AppError.upstream("Jupiter Studio submission is temporarily unavailable.")
            : AppError.validation("Jupiter Studio rejected the signed launch transaction."),
        );
      }

      const parsed = submitDbcResponseSchema.safeParse(JSON.parse(rawText));

      if (!parsed.success || !parsed.data.success || parsed.data.data === undefined) {
        return err(
          AppError.upstream(
            parsed.success && parsed.data.error !== undefined
              ? parsed.data.error
              : "Jupiter Studio transaction submission failed.",
          ),
        );
      }

      return ok({
        mint: parsed.data.data.mint,
        configKey: parsed.data.data.configKey,
        studioUrl: `https://jup.ag/studio/${parsed.data.data.mint}`,
      });
    } catch (error) {
      this.#logger.warn({
        event: "jupiter.studio_submit_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Jupiter Studio submit request timed out or failed."));
    }
  }

  async getPoolAddressesByMint(mint: string): Promise<Result<StudioPoolAddresses, AppError>> {
    const cleanMint = mint.trim();

    const url = new URL(
      `/studio/v1/dbc-pool/addresses/${encodeURIComponent(cleanMint)}`,
      this.#config.baseUrl,
    );

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildHeaders(false),
        signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
      });

      if (!response.ok) {
        return err(AppError.upstream(`Jupiter Studio lookup returned HTTP ${response.status}.`));
      }

      const parsed = poolAddressesResponseSchema.safeParse(await response.json());

      if (!parsed.success || !parsed.data.success || parsed.data.data === undefined) {
        return err(AppError.upstream("Unexpected response from Jupiter Studio pool lookup."));
      }

      return ok({
        dbcPoolAddress:
          parsed.data.data.dbcPoolAddress ?? parsed.data.data.poolAddress ?? null,
        configKey: parsed.data.data.configKey ?? null,
        dammV2PoolAddress: parsed.data.data.dammV2PoolAddress ?? null,
      });
    } catch {
      return err(AppError.upstream("Jupiter Studio pool lookup timed out or failed."));
    }
  }

  async getCreatorFees(poolAddress: string): Promise<Result<StudioCreatorFeeBalance, AppError>> {
    const cleanPool = poolAddress.trim();
    const url = new URL("/studio/v1/dbc/fee", this.#config.baseUrl);

    try {
      const response = await fetch(url.toString(), {
        method: "POST",
        headers: this.#buildHeaders(true),
        body: JSON.stringify({ poolAddress: cleanPool }),
        signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
      });

      const rawText = await response.text();

      if (response.status === 404) {
        return err(AppError.notFound("Jupiter Studio DBC pool was not found."));
      }

      if (!response.ok) {
        this.#logger.warn({
          event: "jupiter.studio_creator_fees_failed",
          statusCode: response.status,
        });

        return err(
          response.status >= 500
            ? AppError.upstream("Jupiter Studio creator fee service is temporarily unavailable.")
            : AppError.validation("Jupiter Studio rejected the creator fee lookup request."),
        );
      }

      const parsed = dbcFeeResponseSchema.safeParse(JSON.parse(rawText));

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected response from Jupiter Studio creator fee API."));
      }

      return ok({
        poolAddress: cleanPool,
        unclaimedRaw: parsed.data.unclaimed,
        totalRaw: parsed.data.total,
      });
    } catch (error) {
      this.#logger.warn({
        event: "jupiter.studio_creator_fees_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Jupiter Studio creator fee lookup timed out or failed."));
    }
  }

  async prepareClaimCreatorFees(
    input: ClaimStudioCreatorFeeInput,
  ): Promise<Result<PreparedStudioFeeClaim, AppError>> {
    const cleanPool = input.poolAddress.trim();
    const url = new URL("/studio/v1/dbc/fee/create-tx", this.#config.baseUrl);

    try {
      const response = await fetch(url.toString(), {
        method: "POST",
        headers: this.#buildHeaders(true),
        body: JSON.stringify({
          ownerWallet: input.ownerPublicKey,
          poolAddress: cleanPool,
          maxQuoteAmount: input.maxQuoteAmount,
        }),
        signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
      });

      const rawText = await response.text();

      if (response.status === 403) {
        return err(
          AppError.forbidden("Your wallet is not the creator/owner of this Jupiter Studio pool."),
        );
      }

      if (response.status === 404) {
        return err(AppError.notFound("Creator fee pool or proxy account was not found."));
      }

      if (!response.ok) {
        this.#logger.warn({
          event: "jupiter.studio_claim_fee_failed",
          statusCode: response.status,
        });

        return err(
          response.status >= 500
            ? AppError.upstream("Jupiter Studio fee claim builder is temporarily unavailable.")
            : AppError.validation("Jupiter Studio rejected the creator fee claim parameters."),
        );
      }

      const parsed = dbcClaimFeeResponseSchema.safeParse(JSON.parse(rawText));

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected response from Jupiter Studio fee claim API."));
      }

      return ok({
        transactionBase64: parsed.data.transaction,
        poolAddress: cleanPool,
        maxQuoteAmount: input.maxQuoteAmount,
      });
    } catch (error) {
      this.#logger.warn({
        event: "jupiter.studio_claim_fee_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Jupiter Studio fee claim request timed out or failed."));
    }
  }
}
