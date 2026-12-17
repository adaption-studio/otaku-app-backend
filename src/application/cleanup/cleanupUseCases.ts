import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { TokenCleanupCardContract } from "@/domain/ai/schemas.ts";
import type {
  CleanupMode,
  CleanupScanMode,
  CleanupTargetPair,
  EnrichedCleanupAccount,
  PreparedCleanupResult,
  TokenCleanupGateway,
  WalletTokenAccountCandidate,
} from "@/domain/cleanup/ports.ts";
import type { PortfolioTokenView } from "@/domain/portfolio/ports.ts";
import { LAMPORTS_PER_SOL } from "@/infrastructure/solana/splBurnCloseBuilder.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const MAX_SCAN_CARD_ACCOUNTS = 30;

const MAX_PREPARE_ACCOUNTS = 48;

export interface ScanWalletCleanupOutcome {
  readonly emptyAccountCount: number;
  readonly burnableAccountCount: number;
  readonly totalReclaimableLamports: number;
  readonly totalReclaimableSol: number;
  readonly accounts: readonly EnrichedCleanupAccount[];
  readonly preselectedEmptyAccounts: readonly string[];
  readonly card: TokenCleanupCardContract;
}

function shortenAddress(address: string): string {
  if (address.length <= 10) {
    return address;
  }

  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

function toScanCard(input: {
  readonly mode: CleanupScanMode;
  readonly accounts: readonly EnrichedCleanupAccount[];
  readonly emptyAccountCount: number;
  readonly burnableAccountCount: number;
  readonly totalReclaimableLamports: number;
  readonly selectedAccounts: readonly string[];
  readonly status: "select" | "ready";
}): TokenCleanupCardContract {
  const cardMode: TokenCleanupCardContract["mode"] =
    input.mode === "empty"
      ? "close_empty"
      : input.mode === "burnable"
        ? "burn_and_close"
        : "all";

  const title =
    input.mode === "empty"
      ? "Reclaim SOL from Empty Accounts"
      : input.mode === "burnable"
        ? "Burn Tokens & Reclaim SOL"
        : "Reclaim SOL & Clean Wallet";

  return {
    type: "token_cleanup",
    title,
    mode: cardMode,
    totalAccounts: input.emptyAccountCount + input.burnableAccountCount,
    emptyAccountCount: input.emptyAccountCount,
    burnableAccountCount: input.burnableAccountCount,
    totalReclaimableSol: Number((input.totalReclaimableLamports / LAMPORTS_PER_SOL).toFixed(6)),
    accounts: input.accounts.slice(0, MAX_SCAN_CARD_ACCOUNTS).map((acct) => ({
      tokenAccount: acct.tokenAccount,
      mint: acct.mint,
      name: acct.name,
      ticker: acct.symbol,
      logoUrl: acct.logoUrl,
      balanceUi: acct.uiAmount,
      rawAmount: acct.rawAmount,
      decimals: acct.decimals,
      usdValue: acct.usdValue,
      rentSol: Number((acct.rentLamports / LAMPORTS_PER_SOL).toFixed(6)),
      tokenProgram: acct.tokenProgram,
      isEmpty: acct.rawAmount === "0",
      canBurn: acct.eligibleForBurnAndClose,
      isFrozen: acct.isFrozen,
      isWrappedSol: acct.isWrappedSol,
      ineligibleReason: acct.ineligibleReason,
    })),
    selectedAccounts: input.selectedAccounts.slice(0, MAX_PREPARE_ACCOUNTS),
    status: input.status,
  };
}

export class TokenCleanupApplicationService {
  readonly #cleanupGateway: TokenCleanupGateway;
  readonly #portfolioService: PortfolioApplicationService;

  constructor(deps: {
    readonly cleanupGateway: TokenCleanupGateway;
    readonly portfolioService: PortfolioApplicationService;
  }) {
    this.#cleanupGateway = deps.cleanupGateway;
    this.#portfolioService = deps.portfolioService;
  }

  async #enrichCandidates(
    walletId: string,
    publicKey: string,
    candidates: readonly WalletTokenAccountCandidate[],
  ): Promise<readonly EnrichedCleanupAccount[]> {
    const metadataByMint = new Map<string, PortfolioTokenView>();

    try {
      const portfolioRes = await this.#portfolioService.getUnifiedPortfolio({
        walletId,
        publicKey,
        bypassCache: false,
        currency: "USD",
      });

      if (portfolioRes.ok) {
        for (const token of portfolioRes.value.items) {
          metadataByMint.set(token.mintAddress, token);
        }
      }
    } catch {
      // Metadata enrichment is strictly best-effort; cleanup proceeds even if CoinGecko/Helius metadata fails.
    }

    const enriched: EnrichedCleanupAccount[] = [];

    for (const candidate of candidates) {
      const meta = metadataByMint.get(candidate.mint);
      const isEmpty = candidate.rawAmount === "0";

      const fallbackSymbol = candidate.isWrappedSol
        ? "WSOL"
        : shortenAddress(candidate.mint);

      const fallbackName = candidate.isWrappedSol
        ? "Wrapped SOL"
        : `Token ${shortenAddress(candidate.mint)}`;

      const usdValue = isEmpty
        ? 0
        : meta !== undefined && meta.price > 0
          ? Number((candidate.uiAmount * meta.price).toFixed(4))
          : meta !== undefined && meta.numericValue > 0 && meta.balance > 0
            ? Number(((candidate.uiAmount / meta.balance) * meta.numericValue).toFixed(4))
            : null;

      const logoUrl =
        meta !== undefined && meta.icon.trim().startsWith("https://")
          ? meta.icon.trim()
          : null;

      enriched.push({
        ...candidate,
        name: meta !== undefined && meta.name.trim().length > 0 ? meta.name.trim() : fallbackName,
        symbol:
          meta !== undefined && meta.symbol.trim().length > 0
            ? meta.symbol.trim()
            : fallbackSymbol,
        logoUrl,
        usdValue,
      });
    }

    // Empty accounts first (safe rent reclaim), then zero/lowest-USD dust tokens, major assets last.
    enriched.sort((a, b) => {
      const aEmpty = a.rawAmount === "0" ? 0 : 1;
      const bEmpty = b.rawAmount === "0" ? 0 : 1;

      if (aEmpty !== bEmpty) {
        return aEmpty - bEmpty;
      }

      const aUsd = a.usdValue ?? 0;
      const bUsd = b.usdValue ?? 0;

      if (aUsd !== bUsd) {
        return aUsd - bUsd;
      }

      return a.tokenAccount.localeCompare(b.tokenAccount);
    });

    return enriched;
  }

  async scanAccounts(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly mode: CleanupScanMode;
  }): Promise<Result<ScanWalletCleanupOutcome, AppError>> {
    const scanRes = await this.#cleanupGateway.scanWalletTokenAccounts(input.publicKey);

    if (!scanRes.ok) {
      return scanRes;
    }

    const enrichedAll = await this.#enrichCandidates(
      input.walletId,
      input.publicKey,
      scanRes.value,
    );

    const emptyAccounts: EnrichedCleanupAccount[] = [];
    const burnableAccounts: EnrichedCleanupAccount[] = [];
    const visibleAccounts: EnrichedCleanupAccount[] = [];
    let totalReclaimableLamports = 0;

    for (const acct of enrichedAll) {
      const isEmpty = acct.rawAmount === "0";

      if (isEmpty && acct.eligibleForCloseEmpty) {
        emptyAccounts.push(acct);
        totalReclaimableLamports += acct.rentLamports;
      } else if (!isEmpty && acct.eligibleForBurnAndClose) {
        burnableAccounts.push(acct);
        totalReclaimableLamports += acct.rentLamports;
      }

      if (input.mode === "empty") {
        if (isEmpty) {
          visibleAccounts.push(acct);
        }
      } else if (input.mode === "burnable") {
        if (!isEmpty && !acct.isWrappedSol) {
          visibleAccounts.push(acct);
        }
      } else {
        visibleAccounts.push(acct);
      }
    }

    const preselectedEmptyAccounts: string[] = [];

    if (input.mode !== "burnable") {
      for (const emptyAcct of emptyAccounts) {
        if (preselectedEmptyAccounts.length >= MAX_PREPARE_ACCOUNTS) {
          break;
        }

        preselectedEmptyAccounts.push(emptyAcct.tokenAccount);
      }
    }

    const card = toScanCard({
      mode: input.mode,
      accounts: visibleAccounts,
      emptyAccountCount: emptyAccounts.length,
      burnableAccountCount: burnableAccounts.length,
      totalReclaimableLamports,
      selectedAccounts: preselectedEmptyAccounts,
      status: "select",
    });

    return ok({
      emptyAccountCount: emptyAccounts.length,
      burnableAccountCount: burnableAccounts.length,
      totalReclaimableLamports,
      totalReclaimableSol: Number((totalReclaimableLamports / LAMPORTS_PER_SOL).toFixed(6)),
      accounts: visibleAccounts.slice(0, MAX_SCAN_CARD_ACCOUNTS),
      preselectedEmptyAccounts,
      card,
    });
  }

  async prepareCleanup(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly mode: CleanupMode;
    readonly tokenAccounts: readonly string[];
    readonly chunkSize?: number | undefined;
  }): Promise<
    Result<
      {
        readonly prepared: PreparedCleanupResult;
        readonly card: TokenCleanupCardContract;
      },
      AppError
    >
  > {
    const deduped: string[] = [];
    const seen = new Set<string>();

    for (const rawAddr of input.tokenAccounts) {
      const addr = rawAddr.trim();

      if (addr.length === 0 || seen.has(addr)) {
        continue;
      }

      seen.add(addr);
      deduped.push(addr);
    }

    if (deduped.length === 0 || deduped.length > MAX_PREPARE_ACCOUNTS) {
      return err(
        AppError.validation(
          `Select between 1 and ${MAX_PREPARE_ACCOUNTS} token accounts for cleanup.`,
        ),
      );
    }

    // Re-scan live on-chain token accounts so only verified JWT-owned accounts are ever touched (OWASP A01/A08).
    const scanRes = await this.#cleanupGateway.scanWalletTokenAccounts(input.publicKey);

    if (!scanRes.ok) {
      return scanRes;
    }

    const byTokenAccount = new Map<string, WalletTokenAccountCandidate>();

    for (const candidate of scanRes.value) {
      byTokenAccount.set(candidate.tokenAccount, candidate);
    }

    const pairs: CleanupTargetPair[] = [];
    const matchedCandidates: WalletTokenAccountCandidate[] = [];

    for (const accountAddress of deduped) {
      const candidate = byTokenAccount.get(accountAddress);

      if (candidate === undefined) {
        return err(
          AppError.validation(
            `Token account ${shortenAddress(accountAddress)} was not found in your wallet.`,
          ),
        );
      }

      if (candidate.isFrozen || candidate.hasWithheldFees) {
        return err(
          AppError.validation(
            candidate.ineligibleReason ??
              `Token account ${shortenAddress(accountAddress)} is ineligible for cleanup.`,
          ),
        );
      }

      if (input.mode === "close_empty" && !candidate.eligibleForCloseEmpty) {
        return err(
          AppError.validation(
            `Token account ${shortenAddress(accountAddress)} has a non-zero balance. Choose Burn & Reclaim to close non-empty accounts.`,
          ),
        );
      }

      if (input.mode === "burn_and_close" && !candidate.eligibleForBurnAndClose) {
        return err(
          AppError.validation(
            candidate.ineligibleReason ??
              `Token account ${shortenAddress(accountAddress)} cannot be burned.`,
          ),
        );
      }

      pairs.push({
        tokenAccount: candidate.tokenAccount,
        mint: candidate.mint,
        tokenProgramId: candidate.tokenProgramId,
        rawAmount: candidate.rawAmount,
        decimals: candidate.decimals,
        rentLamports: candidate.rentLamports,
      });
      matchedCandidates.push(candidate);
    }

    const buildRes =
      input.mode === "close_empty"
        ? await this.#cleanupGateway.buildCloseEmptyTransactions({
            ownerPublicKey: input.publicKey,
            pairs,
            chunkSize: input.chunkSize,
          })
        : await this.#cleanupGateway.buildBurnAndCloseTransactions({
            ownerPublicKey: input.publicKey,
            pairs,
            chunkSize: input.chunkSize,
          });

    if (!buildRes.ok) {
      return buildRes;
    }

    const enrichedSelected = await this.#enrichCandidates(
      input.walletId,
      input.publicKey,
      matchedCandidates,
    );

    let emptyCount = 0;
    let burnableCount = 0;

    for (const item of enrichedSelected) {
      if (item.rawAmount === "0") {
        emptyCount += 1;
      } else {
        burnableCount += 1;
      }
    }

    const card = toScanCard({
      mode: input.mode === "close_empty" ? "empty" : "burnable",
      accounts: enrichedSelected,
      emptyAccountCount: emptyCount,
      burnableAccountCount: burnableCount,
      totalReclaimableLamports: buildRes.value.totalEstimatedReclaimLamports,
      selectedAccounts: deduped,
      status: "ready",
    });

    return ok({
      prepared: buildRes.value,
      card,
    });
  }
}
