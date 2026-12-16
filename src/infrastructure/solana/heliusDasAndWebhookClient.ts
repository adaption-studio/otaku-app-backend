import { z } from "zod";

import type { HeliusWebhookConfig, SolanaRpcConfig } from "@/config/environment.ts";
import {
  type EnrichedTokenTransferView,
  type EnrichedTransactionView,
  type HeliusWebhookGateway,
  type ParsedTransactionDetailView,
  type RawCollectibleHolding,
  type RawFungibleHolding,
  type RemoteHeliusWebhookSummary,
  type TransactionHistoryGateway,
  type TransactionHistoryPage,
  type WalletHoldingsGateway,
  type WalletHoldingsSnapshot,
  WRAPPED_SOL_MINT,
} from "@/domain/portfolio/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, fromNullable, none, ok, some, type Option, type Result } from "@/shared/result.ts";

const HELIUS_TIMEOUT_MS = 10_000;

const LAMPORTS_PER_SOL = 1_000_000_000;

const SOL_ICON_URL =
  "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png";

const dasAssetSchema = z.object({
  id: z.string(),
  interface: z.string().optional(),
  content: z
    .object({
      metadata: z
        .object({
          name: z.string().nullable().optional(),
          symbol: z.string().nullable().optional(),
          description: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
      links: z
        .object({
          image: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  grouping: z
    .array(
      z.object({
        group_key: z.string(),
        group_value: z.string(),
        collection_metadata: z
          .object({
            name: z.string().nullable().optional(),
          })
          .nullable()
          .optional(),
      }),
    )
    .optional(),
  token_info: z
    .object({
      symbol: z.string().nullable().optional(),
      balance: z.number().nullable().optional(),
      decimals: z.number().int().nullable().optional(),
      price_info: z
        .object({
          price_per_token: z.number().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

const dasResponseSchema = z.object({
  result: z
    .object({
      items: z.array(dasAssetSchema),
      nativeBalance: z
        .object({
          lamports: z.number().nonnegative(),
          price_per_sol: z.number().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});

const parsedEventsItemSchema = z.object({
  signature: z.string(),
  parserStatus: z.string().optional(),
  parsed: z
    .object({
      blockTime: z.number().nullable().optional(),
      fee: z.number().nullable().optional(),
      summary: z
        .object({
          type: z.string().nullable().optional(),
          description: z.string().nullable().optional(),
          parsedData: z
            .object({
              protocol: z.string().nullable().optional(),
            })
            .nullable()
            .optional(),
        })
        .nullable()
        .optional(),
      nativeTransfers: z
        .array(
          z.object({
            fromUserAccount: z.string().nullable().optional(),
            toUserAccount: z.string().nullable().optional(),
            amount: z.number(),
          }),
        )
        .optional(),
      tokenTransfers: z
        .array(
          z.object({
            mint: z.string(),
            fromUserAccount: z.string().nullable().optional(),
            toUserAccount: z.string().nullable().optional(),
            rawTokenAmount: z.union([z.string(), z.number()]).optional(),
            tokenAmount: z.number().optional(),
            decimals: z.number().int().optional(),
            symbol: z.string().nullable().optional(),
          }),
        )
        .optional(),
    })
    .nullable()
    .optional(),
});

const parsedEventsHistoryReplySchema = z.object({
  data: z.array(parsedEventsItemSchema),
  paginationToken: z.string().nullable().optional(),
});

const heliusWebhookReplySchema = z.object({
  webhookID: z.string(),
  webhookURL: z.string(),
  accountAddresses: z.array(z.string()).optional().default([]),
});

const heliusEnhancedTxSchema = z.object({
  signature: z.string(),
  type: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  fee: z.number().nullable().optional(),
  timestamp: z.number().nullable().optional(),
  transactionError: jsonUnknownNullOrObjSchema().optional(),
  nativeTransfers: z
    .array(
      z.object({
        fromUserAccount: z.string().nullable().optional(),
        toUserAccount: z.string().nullable().optional(),
        amount: z.number().optional(),
      }),
    )
    .optional(),
  tokenTransfers: z
    .array(
      z.object({
        mint: z.string(),
        fromUserAccount: z.string().nullable().optional(),
        toUserAccount: z.string().nullable().optional(),
        tokenAmount: z.number().nullable().optional(),
      }),
    )
    .optional(),
});

function jsonUnknownNullOrObjSchema() {
  return z.union([z.null(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))]);
}

const rpcGetTransactionReplySchema = z.object({
  result: z
    .object({
      blockTime: z.number().nullable().optional(),
      meta: z
        .object({
          fee: z.number().nullable().optional(),
          err: z.union([z.null(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))]).optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});

function isFungibleInterface(iface: string | undefined): boolean {
  return iface === "FungibleToken" || iface === "FungibleAsset";
}

function mapParsedEventToTransaction(
  item: z.infer<typeof parsedEventsItemSchema>,
  ownerPublicKey: string,
): Option<EnrichedTransactionView> {
  const parsed = item.parsed;

  if (parsed === null || parsed === undefined) {
    return none();
  }

  const transfers: EnrichedTokenTransferView[] = [];
  const allFrom: EnrichedTokenTransferView[] = [];
  const allTo: EnrichedTokenTransferView[] = [];

  for (const native of parsed.nativeTransfers ?? []) {
    if (native.amount <= 0) {
      continue;
    }

    const isOut = native.fromUserAccount === ownerPublicKey;
    const isIn = native.toUserAccount === ownerPublicKey;

    if (!isOut && !isIn) {
      continue;
    }

    const entry: EnrichedTokenTransferView = {
      mint: WRAPPED_SOL_MINT,
      amount: native.amount / LAMPORTS_PER_SOL,
      symbol: "SOL",
      direction: isOut ? "out" : "in",
      icon: SOL_ICON_URL,
      from: native.fromUserAccount ?? undefined,
      to: native.toUserAccount ?? undefined,
    };

    transfers.push(entry);

    if (isOut) {
      allFrom.push(entry);
    } else {
      allTo.push(entry);
    }
  }

  for (const tok of parsed.tokenTransfers ?? []) {
    const decimals = tok.decimals ?? 0;

    const amount = tok.tokenAmount !== undefined
      ? tok.tokenAmount
      : Number(tok.rawTokenAmount ?? 0) / 10 ** decimals;

    if (!Number.isFinite(amount) || amount <= 0) {
      continue;
    }

    const isOut = tok.fromUserAccount === ownerPublicKey;
    const isIn = tok.toUserAccount === ownerPublicKey;

    if (!isOut && !isIn) {
      continue;
    }

    const entry: EnrichedTokenTransferView = {
      mint: tok.mint,
      amount,
      symbol: tok.symbol ?? "SPL",
      direction: isOut ? "out" : "in",
      from: tok.fromUserAccount ?? undefined,
      to: tok.toUserAccount ?? undefined,
    };

    transfers.push(entry);

    if (isOut) {
      allFrom.push(entry);
    } else {
      allTo.push(entry);
    }
  }

  return some({
    signature: item.signature,
    timestamp: parsed.blockTime ?? Math.floor(Date.now() / 1000),
    type: (parsed.summary?.type ?? "UNKNOWN").toUpperCase(),
    fee: (parsed.fee ?? 0) / LAMPORTS_PER_SOL,
    tokenTransfers: transfers,
    description: parsed.summary?.description ?? undefined,
    source: parsed.summary?.parsedData?.protocol ?? undefined,
    from: allFrom[0],
    to: allTo[0],
    allFrom,
    allTo,
    transfers,
  });
}

export class HeliusDasAndWebhookClient
  implements WalletHoldingsGateway, TransactionHistoryGateway, HeliusWebhookGateway
{
  readonly #rpcConfig: SolanaRpcConfig;
  readonly #webhookConfig: HeliusWebhookConfig;
  readonly #logger: Logger;

  constructor(rpcConfig: SolanaRpcConfig, webhookConfig: HeliusWebhookConfig, logger: Logger) {
    this.#rpcConfig = rpcConfig;
    this.#webhookConfig = webhookConfig;
    this.#logger = logger;
  }

  async fetchWalletHoldings(publicKey: string): Promise<Result<WalletHoldingsSnapshot, AppError>> {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: "otaku-das-holdings",
      method: "getAssetsByOwner",
      params: {
        ownerAddress: publicKey,
        page: 1,
        limit: 500,
        displayOptions: {
          showFungible: true,
          showNativeBalance: true,
        },
      },
    });

    try {
      const response = await fetch(this.#rpcConfig.primaryUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body,
        signal: AbortSignal.timeout(HELIUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "helius.das_http_error",
          statusCode: response.status,
          detail: `getAssetsByOwner failed for ${publicKey}`,
        });

        return err(AppError.upstream("Helius DAS getAssetsByOwner returned an error."));
      }

      const parsed = dasResponseSchema.safeParse(await response.json());

      if (!parsed.success || parsed.data.result === undefined) {
        this.#logger.error({
          event: "helius.das_schema_mismatch",
          detail: parsed.success
            ? (parsed.data.error?.message ?? "missing_das_result")
            : parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected Helius DAS getAssetsByOwner payload."));
      }

      const tokens: RawFungibleHolding[] = [];
      const collectibles: RawCollectibleHolding[] = [];

      const nativeLamports = parsed.data.result.nativeBalance?.lamports ?? 0;

      if (nativeLamports > 0) {
        tokens.push({
          mintAddress: WRAPPED_SOL_MINT,
          name: "Solana",
          symbol: "SOL",
          iconUrl: SOL_ICON_URL,
          decimals: 9,
          balance: nativeLamports / LAMPORTS_PER_SOL,
          fallbackUnitPriceUsd: parsed.data.result.nativeBalance?.price_per_sol ?? 0,
        });
      }

      for (const asset of parsed.data.result.items) {
        if (isFungibleInterface(asset.interface)) {
          const rawBalance = asset.token_info?.balance ?? 0;
          const decimals = asset.token_info?.decimals ?? 0;
          const humanBalance = rawBalance / 10 ** decimals;

          if (!Number.isFinite(humanBalance) || humanBalance <= 0 || asset.id === WRAPPED_SOL_MINT) {
            continue;
          }

          const symbol =
            asset.token_info?.symbol ??
            asset.content?.metadata?.symbol ??
            "SPL";

          tokens.push({
            mintAddress: asset.id,
            name: asset.content?.metadata?.name ?? symbol,
            symbol,
            iconUrl: asset.content?.links?.image ?? "",
            decimals,
            balance: humanBalance,
            fallbackUnitPriceUsd: asset.token_info?.price_info?.price_per_token ?? 0,
          });

          continue;
        }

        const collectionGroup = asset.grouping?.find((grp) => grp.group_key === "collection");

        collectibles.push({
          id: asset.id,
          name: asset.content?.metadata?.name ?? "Solana Collectible",
          description: asset.content?.metadata?.description ?? "",
          imageUrl: asset.content?.links?.image ?? "",
          symbol: asset.content?.metadata?.symbol ?? "NFT",
          collectionName: fromNullable(collectionGroup?.collection_metadata?.name ?? null),
          collectionAddress: fromNullable(collectionGroup?.group_value ?? null),
        });
      }

      return ok({
        publicKey,
        tokens,
        collectibles,
        fetchedAtMs: Date.now(),
      });
    } catch (error) {
      this.#logger.error({
        event: "helius.das_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Helius DAS portfolio holdings request timed out or failed."));
    }
  }

  async fetchWalletTransactions(query: {
    readonly publicKey: string;
    readonly limit: number;
    readonly beforeCursor: Option<string>;
  }): Promise<Result<TransactionHistoryPage, AppError>> {
    if (this.#webhookConfig.apiKey.length === 0) {
      return ok({ items: [], nextCursor: none() });
    }

    const url = new URL("/v1/parsed-events/transaction-history", this.#webhookConfig.apiBaseUrl);

    url.searchParams.set("api-key", this.#webhookConfig.apiKey);

    const requestBody = JSON.stringify(
      query.beforeCursor.present
        ? {
            address: query.publicKey,
            limit: query.limit,
            sortOrder: "desc",
            tokenAccounts: "balanceChanged",
            paginationToken: query.beforeCursor.value,
          }
        : {
            address: query.publicKey,
            limit: query.limit,
            sortOrder: "desc",
            tokenAccounts: "balanceChanged",
          },
    );

    try {
      const response = await fetch(url.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: requestBody,
        signal: AbortSignal.timeout(HELIUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "helius.parsed_events_http_error",
          statusCode: response.status,
          detail: `transaction-history failed for ${query.publicKey}`,
        });

        return err(AppError.upstream("Helius Parsed Events transaction history failed."));
      }

      const parsed = parsedEventsHistoryReplySchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "helius.parsed_events_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected Helius Parsed Events response schema."));
      }

      const items: EnrichedTransactionView[] = [];

      for (const item of parsed.data.data) {
        if (item.parserStatus !== undefined && item.parserStatus !== "OK") {
          continue;
        }

        const mapped = mapParsedEventToTransaction(item, query.publicKey);

        if (mapped.present) {
          items.push(mapped.value);
        }
      }

      return ok({
        items,
        nextCursor: fromNullable(parsed.data.paginationToken ?? null),
      });
    } catch (error) {
      this.#logger.error({
        event: "helius.parsed_events_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Helius transaction history request timed out or failed."));
    }
  }

  async fetchTransactionBySignature(
    signature: string,
  ): Promise<Result<ParsedTransactionDetailView, AppError>> {
    if (this.#webhookConfig.apiKey.length > 0) {
      const url = new URL("/v0/transactions", this.#webhookConfig.apiBaseUrl);

      url.searchParams.set("api-key", this.#webhookConfig.apiKey);

      try {
        const response = await fetch(url.toString(), {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ transactions: [signature] }),
          signal: AbortSignal.timeout(HELIUS_TIMEOUT_MS),
        });

        if (response.ok) {
          const parsed = z.array(heliusEnhancedTxSchema).safeParse(await response.json());

          if (parsed.success && parsed.data[0] !== undefined) {
            const tx = parsed.data[0];
            const transfers: EnrichedTokenTransferView[] = [];

            for (const native of tx.nativeTransfers ?? []) {
              const lamports = native.amount ?? 0;

              if (lamports <= 0) {
                continue;
              }

              transfers.push({
                mint: WRAPPED_SOL_MINT,
                amount: lamports / LAMPORTS_PER_SOL,
                symbol: "SOL",
                direction: "out",
                icon: SOL_ICON_URL,
                from: native.fromUserAccount ?? undefined,
                to: native.toUserAccount ?? undefined,
              });
            }

            for (const tok of tx.tokenTransfers ?? []) {
              const amt = tok.tokenAmount ?? 0;

              if (!Number.isFinite(amt) || amt <= 0) {
                continue;
              }

              transfers.push({
                mint: tok.mint,
                amount: amt,
                symbol: tok.mint.slice(0, 4),
                direction: "in",
                from: tok.fromUserAccount ?? undefined,
                to: tok.toUserAccount ?? undefined,
              });
            }

            const hasError = tx.transactionError !== undefined && tx.transactionError !== null;

            return ok({
              signature: tx.signature,
              status: hasError ? "failed" : "confirmed",
              timestamp: tx.timestamp ?? null,
              type: (tx.type ?? "TRANSACTION").toUpperCase(),
              description: tx.description?.trim() || "Solana on-chain transaction",
              protocol: tx.source ?? null,
              feeSol: tx.fee !== undefined && tx.fee !== null ? tx.fee / LAMPORTS_PER_SOL : null,
              tokenTransfers: transfers,
            });
          }
        }
      } catch (error) {
        this.#logger.warn({
          event: "helius.parse_tx_enhanced_fallback",
          detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });
      }
    }

    try {
      const rpcResponse = await fetch(this.#rpcConfig.primaryUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "otaku-get-tx",
          method: "getTransaction",
          params: [
            signature,
            {
              encoding: "jsonParsed",
              commitment: "confirmed",
              maxSupportedTransactionVersion: 1,
            },
          ],
        }),
        signal: AbortSignal.timeout(HELIUS_TIMEOUT_MS),
      });

      if (!rpcResponse.ok) {
        return err(AppError.upstream("Solana RPC getTransaction returned an HTTP error."));
      }

      const parsedRpc = rpcGetTransactionReplySchema.safeParse(await rpcResponse.json());

      if (!parsedRpc.success || parsedRpc.data.result === undefined || parsedRpc.data.result === null) {
        return err(AppError.notFound("Transaction not found on Solana."));
      }

      const txResult = parsedRpc.data.result;
      const failed = txResult.meta?.err !== undefined && txResult.meta?.err !== null;

      return ok({
        signature,
        status: failed ? "failed" : "confirmed",
        timestamp: txResult.blockTime ?? null,
        type: "TRANSACTION",
        description: failed ? "Failed Solana transaction" : "Confirmed Solana transaction",
        protocol: null,
        feeSol:
          txResult.meta?.fee !== undefined && txResult.meta?.fee !== null
            ? txResult.meta.fee / LAMPORTS_PER_SOL
            : null,
        tokenTransfers: [],
      });
    } catch (error) {
      this.#logger.warn({
        event: "solana.get_transaction_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Failed to query Solana transaction details."));
    }
  }

  #buildWebhookEndpointUrl(suffixPath: string): URL {
    const url = new URL(suffixPath, this.#webhookConfig.apiBaseUrl);

    url.searchParams.set("api-key", this.#webhookConfig.apiKey);

    return url;
  }

  async createEnhancedWebhook(input: {
    readonly webhookUrl: string;
    readonly authHeader: string;
    readonly accountAddresses: readonly string[];
  }): Promise<Result<RemoteHeliusWebhookSummary, AppError>> {
    const url = this.#buildWebhookEndpointUrl("/v0/webhooks");

    return await this.#sendWebhookMutation(url, "POST", {
      webhookURL: input.webhookUrl,
      webhookType: "enhanced",
      authHeader: input.authHeader,
      accountAddresses: input.accountAddresses,
      txnStatus: "success",
    });
  }

  async updateEnhancedWebhook(input: {
    readonly webhookId: string;
    readonly webhookUrl: string;
    readonly authHeader: string;
    readonly accountAddresses: readonly string[];
  }): Promise<Result<RemoteHeliusWebhookSummary, AppError>> {
    const url = this.#buildWebhookEndpointUrl(
      `/v0/webhooks/${encodeURIComponent(input.webhookId)}`,
    );

    return await this.#sendWebhookMutation(url, "PUT", {
      webhookURL: input.webhookUrl,
      webhookType: "enhanced",
      authHeader: input.authHeader,
      accountAddresses: input.accountAddresses,
      txnStatus: "success",
    });
  }

  async getWebhook(webhookId: string): Promise<Result<RemoteHeliusWebhookSummary, AppError>> {
    const url = this.#buildWebhookEndpointUrl(`/v0/webhooks/${encodeURIComponent(webhookId)}`);

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(HELIUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "helius.get_webhook_http_error",
          statusCode: response.status,
          detail: `webhookId=${webhookId}`,
        });

        return err(AppError.upstream("Helius Get Webhook returned an error."));
      }

      const parsed = heliusWebhookReplySchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "helius.get_webhook_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected Helius Get Webhook response."));
      }

      return ok({
        webhookId: parsed.data.webhookID,
        webhookUrl: parsed.data.webhookURL,
        accountAddresses: parsed.data.accountAddresses,
      });
    } catch (error) {
      this.#logger.error({
        event: "helius.get_webhook_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Helius Get Webhook request timed out or failed."));
    }
  }

  async listAllWebhooks(): Promise<Result<readonly RemoteHeliusWebhookSummary[], AppError>> {
    const url = this.#buildWebhookEndpointUrl("/v0/webhooks");

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(HELIUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "helius.list_webhooks_http_error",
          statusCode: response.status,
        });

        return err(AppError.upstream("Helius List Webhooks returned an error."));
      }

      const parsed = z.array(heliusWebhookReplySchema).safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "helius.list_webhooks_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected Helius List Webhooks response."));
      }

      const items: RemoteHeliusWebhookSummary[] = [];

      for (const wh of parsed.data) {
        items.push({
          webhookId: wh.webhookID,
          webhookUrl: wh.webhookURL,
          accountAddresses: wh.accountAddresses,
        });
      }

      return ok(items);
    } catch (error) {
      this.#logger.error({
        event: "helius.list_webhooks_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Helius List Webhooks request timed out or failed."));
    }
  }

  async toggleWebhook(webhookId: string, active: boolean): Promise<Result<true, AppError>> {
    const url = this.#buildWebhookEndpointUrl(
      `/v0/webhooks/${encodeURIComponent(webhookId)}/toggle`,
    );

    try {
      const response = await fetch(url.toString(), {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ active }),
        signal: AbortSignal.timeout(HELIUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "helius.toggle_webhook_http_error",
          statusCode: response.status,
          detail: `webhookId=${webhookId} active=${String(active)}`,
        });

        return err(AppError.upstream("Helius Toggle Webhook failed."));
      }

      return ok(true);
    } catch (error) {
      this.#logger.error({
        event: "helius.toggle_webhook_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Helius Toggle Webhook request timed out or failed."));
    }
  }

  async deleteWebhook(webhookId: string): Promise<Result<true, AppError>> {
    const url = this.#buildWebhookEndpointUrl(`/v0/webhooks/${encodeURIComponent(webhookId)}`);

    try {
      const response = await fetch(url.toString(), {
        method: "DELETE",
        signal: AbortSignal.timeout(HELIUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "helius.delete_webhook_http_error",
          statusCode: response.status,
          detail: `webhookId=${webhookId}`,
        });

        return err(AppError.upstream("Helius Delete Webhook failed."));
      }

      return ok(true);
    } catch (error) {
      this.#logger.error({
        event: "helius.delete_webhook_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Helius Delete Webhook request timed out or failed."));
    }
  }

  async #sendWebhookMutation(
    url: URL,
    method: "POST" | "PUT",
    payload: {
      readonly webhookURL: string;
      readonly webhookType: "enhanced";
      readonly authHeader: string;
      readonly accountAddresses: readonly string[];
      readonly txnStatus: "success";
    },
  ): Promise<Result<RemoteHeliusWebhookSummary, AppError>> {
    try {
      const response = await fetch(url.toString(), {
        method,
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(HELIUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "helius.webhook_mutation_http_error",
          statusCode: response.status,
          detail: `method=${method} addresses=${payload.accountAddresses.length}`,
        });

        return err(AppError.upstream(`Helius ${method} Webhook failed with HTTP ${response.status}.`));
      }

      const parsed = heliusWebhookReplySchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "helius.webhook_mutation_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected Helius Webhook response payload."));
      }

      return ok({
        webhookId: parsed.data.webhookID,
        webhookUrl: parsed.data.webhookURL,
        accountAddresses: parsed.data.accountAddresses,
      });
    } catch (error) {
      this.#logger.error({
        event: "helius.webhook_mutation_network_error",
        detail: `${method} ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return err(AppError.upstream("Helius Webhook management call timed out or failed."));
    }
  }
}
