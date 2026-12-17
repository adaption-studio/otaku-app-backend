/**
 * Pure-Bun Non-Custodial SPL Token / Token-2022 Burn & Account Close Transaction Builder.
 *
 * Adapted from `unclaimed-sol/spl-burn-close-sdk` (MIT License):
 * preserves bounded batch chunking, strict 1,232-byte MTU packet size validation,
 * and hard separation between close-empty (never burns) and burn-and-close paths.
 *
 * Upgraded for Otaku Serverless to compile native SPL Token (`BurnChecked` [15] +
 * `CloseAccount` [9]) and Token-2022 instructions directly into unsigned v0
 * transactions with 0% third-party protocol fees — 100% of reclaimed rent SOL returns
 * to the verified owner signer.
 */

import { z } from "zod";

import type {
  BuildCleanupTransactionsInput,
  CleanupMode,
  CleanupTargetPair,
  PreparedCleanupBatch,
  PreparedCleanupResult,
  TokenCleanupGateway,
  TokenProgramKind,
  WalletTokenAccountCandidate,
} from "@/domain/cleanup/ports.ts";
import type { SolanaRpcUpstream } from "@/domain/rpc/ports.ts";
import {
  buildUnsignedV0TransactionBase64,
  encodeU64LE,
  SOL_MINT_ADDRESS,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  type RawInstructionSpec,
} from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { decodeBase58, decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export const PACKET_DATA_SIZE = 1_232;

export const LAMPORTS_PER_SOL = 1_000_000_000;

export const STANDARD_ATA_RENT_LAMPORTS = 2_039_280;

export const TOKEN_IX_CLOSE_ACCOUNT = 9;

export const TOKEN_IX_BURN_CHECKED = 15;

export const DEFAULT_CLOSE_EMPTY_CHUNK_SIZE = 12;

export const DEFAULT_BURN_CLOSE_CHUNK_SIZE = 6;

const latestBlockhashReplySchema = z.object({
  result: z
    .object({
      value: z.object({
        blockhash: z.string().min(32).max(44),
      }),
    })
    .optional(),
});

const parsedTokenAmountSchema = z.object({
  amount: z.string().regex(/^\d+$/u),
  decimals: z.number().int().min(0).max(18),
  uiAmount: z.number().nullable().optional(),
  uiAmountString: z.string().optional(),
});

const transferFeeExtensionSchema = z.object({
  extension: z.literal("transferFeeAmount"),
  state: z
    .object({
      withheldAmount: z.union([z.string(), z.number()]).optional(),
    })
    .optional(),
});

const genericExtensionSchema = z.object({
  extension: z.string(),
});

const parsedTokenAccountInfoSchema = z.object({
  mint: z.string().min(32).max(44),
  owner: z.string().min(32).max(44),
  state: z.enum(["initialized", "frozen", "uninitialized"]).optional(),
  tokenAmount: parsedTokenAmountSchema,
  extensions: z.array(z.union([transferFeeExtensionSchema, genericExtensionSchema])).optional(),
});

const parsedRpcAccountEntrySchema = z.object({
  pubkey: z.string().min(32).max(44),
  account: z.object({
    lamports: z.number().int().nonnegative().optional(),
    owner: z.string().min(32).max(44),
    data: z.object({
      parsed: z.object({
        info: parsedTokenAccountInfoSchema,
        type: z.string(),
      }),
    }),
  }),
});

const tokenAccountsByOwnerReplySchema = z.object({
  result: z
    .object({
      value: z.array(parsedRpcAccountEntrySchema),
    })
    .optional(),
});

export function buildCloseAccountInstruction(input: {
  readonly tokenAccount: string;
  readonly owner: string;
  readonly tokenProgramId: string;
}): RawInstructionSpec {
  return {
    programId: input.tokenProgramId,
    accounts: [
      { address: input.tokenAccount, isWritable: true },
      { address: input.owner, isWritable: true },
      { address: input.owner, isWritable: true },
    ],
    data: new Uint8Array([TOKEN_IX_CLOSE_ACCOUNT]),
  };
}

export function buildBurnCheckedInstruction(input: {
  readonly tokenAccount: string;
  readonly mint: string;
  readonly owner: string;
  readonly amount: bigint;
  readonly decimals: number;
  readonly tokenProgramId: string;
}): RawInstructionSpec {
  const data = new Uint8Array(10);

  data[0] = TOKEN_IX_BURN_CHECKED;
  data.set(encodeU64LE(input.amount), 1);
  data[9] = input.decimals & 0xff;

  return {
    programId: input.tokenProgramId,
    accounts: [
      { address: input.tokenAccount, isWritable: true },
      { address: input.mint, isWritable: true },
      { address: input.owner, isWritable: true },
    ],
    data,
  };
}

function measureTxWireBytes(base64Tx: string): number {
  return Buffer.from(base64Tx, "base64").byteLength;
}

function sumReclaimLamports(pairs: readonly CleanupTargetPair[]): number {
  let total = 0;

  for (const pair of pairs) {
    total += pair.rentLamports > 0 ? pair.rentLamports : STANDARD_ATA_RENT_LAMPORTS;
  }

  return total;
}

function validatePairsCommon(
  owner: string,
  pairs: readonly CleanupTargetPair[],
  recentBlockhash: string,
): Result<null, AppError> {
  if (!decodeSolanaPublicKey(owner).ok) {
    return err(AppError.validation("Invalid owner Solana public key."));
  }

  const blockhashBytes = decodeBase58(recentBlockhash);

  if (!blockhashBytes.ok || blockhashBytes.value.length !== 32) {
    return err(AppError.upstream("Solana RPC returned an invalid recent blockhash."));
  }

  if (pairs.length === 0) {
    return err(AppError.validation("Select at least one token account."));
  }

  const seenAccounts = new Set<string>();

  for (const pair of pairs) {
    if (!decodeSolanaPublicKey(pair.tokenAccount).ok) {
      return err(AppError.validation("Invalid token account address."));
    }

    if (!decodeSolanaPublicKey(pair.mint).ok) {
      return err(AppError.validation("Invalid token mint address."));
    }

    if (
      pair.tokenProgramId !== SPL_TOKEN_PROGRAM_ID &&
      pair.tokenProgramId !== TOKEN_2022_PROGRAM_ID
    ) {
      return err(AppError.validation("Unsupported token program for cleanup."));
    }

    if (seenAccounts.has(pair.tokenAccount)) {
      return err(AppError.validation("Duplicate token account in cleanup request."));
    }

    seenAccounts.add(pair.tokenAccount);
  }

  return ok(null);
}

function buildInstructionsForPairs(
  owner: string,
  pairs: readonly CleanupTargetPair[],
  mode: CleanupMode,
): Result<readonly RawInstructionSpec[], AppError> {
  const instructions: RawInstructionSpec[] = [];

  for (const pair of pairs) {
    if (!/^\d+$/u.test(pair.rawAmount)) {
      return err(AppError.validation("Invalid token raw balance."));
    }

    const amount = BigInt(pair.rawAmount);

    if (mode === "close_empty") {
      if (amount !== 0n) {
        return err(
          AppError.validation(
            "close_empty only accepts zero-balance accounts. Use burn_and_close to burn non-zero balances.",
          ),
        );
      }

      instructions.push(
        buildCloseAccountInstruction({
          tokenAccount: pair.tokenAccount,
          owner,
          tokenProgramId: pair.tokenProgramId,
        }),
      );

      continue;
    }

    if (pair.mint === SOL_MINT_ADDRESS) {
      return err(
        AppError.validation(
          "Wrapped SOL (WSOL) accounts cannot be burned; close or unwrap WSOL safely instead.",
        ),
      );
    }

    if (amount > 0n) {
      instructions.push(
        buildBurnCheckedInstruction({
          tokenAccount: pair.tokenAccount,
          mint: pair.mint,
          owner,
          amount,
          decimals: pair.decimals,
          tokenProgramId: pair.tokenProgramId,
        }),
      );
    }

    instructions.push(
      buildCloseAccountInstruction({
        tokenAccount: pair.tokenAccount,
        owner,
        tokenProgramId: pair.tokenProgramId,
      }),
    );
  }

  return ok(instructions);
}

function compilePackedBatches(input: {
  readonly owner: string;
  readonly pairs: readonly CleanupTargetPair[];
  readonly recentBlockhash: string;
  readonly mode: CleanupMode;
  readonly maxChunkSize: number;
}): Result<PreparedCleanupResult, AppError> {
  const validation = validatePairsCommon(input.owner, input.pairs, input.recentBlockhash);

  if (!validation.ok) {
    return validation;
  }

  if (!Number.isInteger(input.maxChunkSize) || input.maxChunkSize <= 0) {
    return err(AppError.validation("chunkSize must be a positive integer."));
  }

  interface CompiledChunk {
    readonly pairs: readonly CleanupTargetPair[];
    readonly transactionBase64: string;
    readonly wireBytes: number;
  }

  const compiledChunks: CompiledChunk[] = [];
  let cursor = 0;

  while (cursor < input.pairs.length) {
    let take = Math.min(input.maxChunkSize, input.pairs.length - cursor);
    let fitted: CompiledChunk | undefined = undefined;

    while (take >= 1) {
      const candidatePairs = input.pairs.slice(cursor, cursor + take);
      const ixResult = buildInstructionsForPairs(input.owner, candidatePairs, input.mode);

      if (!ixResult.ok) {
        return ixResult;
      }

      const compiled = buildUnsignedV0TransactionBase64({
        feePayer: input.owner,
        recentBlockhash: input.recentBlockhash,
        instructions: ixResult.value,
      });

      if (compiled.ok) {
        const wireBytes = measureTxWireBytes(compiled.value);

        if (wireBytes <= PACKET_DATA_SIZE) {
          fitted = {
            pairs: candidatePairs,
            transactionBase64: compiled.value,
            wireBytes,
          };
          break;
        }
      }

      if (take === 1) {
        return compiled.ok
          ? err(
              AppError.validation(
                "Token account instructions exceed Solana 1,232-byte packet limit.",
              ),
            )
          : compiled;
      }

      take -= 1;
    }

    if (fitted === undefined) {
      return err(AppError.internal("Failed to pack cleanup batch within Solana MTU."));
    }

    compiledChunks.push(fitted);
    cursor += fitted.pairs.length;
  }

  const totalBatches = compiledChunks.length;
  const batches: PreparedCleanupBatch[] = [];
  let totalEstimatedReclaimLamports = 0;

  for (let idx = 0; idx < compiledChunks.length; idx += 1) {
    const chunk = compiledChunks[idx];

    if (chunk === undefined) {
      continue;
    }

    const lamports = sumReclaimLamports(chunk.pairs);

    totalEstimatedReclaimLamports += lamports;

    const accountAddresses: string[] = [];

    for (const pair of chunk.pairs) {
      accountAddresses.push(pair.tokenAccount);
    }

    batches.push({
      batchIndex: idx,
      totalBatches,
      mode: input.mode,
      transactionBase64: chunk.transactionBase64,
      wireBytes: chunk.wireBytes,
      accountCount: chunk.pairs.length,
      estimatedReclaimLamports: lamports,
      estimatedReclaimSol: Number((lamports / LAMPORTS_PER_SOL).toFixed(6)),
      accounts: accountAddresses,
    });
  }

  return ok({
    mode: input.mode,
    totalAccounts: input.pairs.length,
    totalEstimatedReclaimLamports,
    totalEstimatedReclaimSol: Number((totalEstimatedReclaimLamports / LAMPORTS_PER_SOL).toFixed(6)),
    batches,
  });
}

export function buildCloseEmptyTokenAccountTransactions(input: {
  readonly owner: string;
  readonly pairs: readonly CleanupTargetPair[];
  readonly recentBlockhash: string;
  readonly chunkSize?: number | undefined;
}): Result<PreparedCleanupResult, AppError> {
  return compilePackedBatches({
    owner: input.owner,
    pairs: input.pairs,
    recentBlockhash: input.recentBlockhash,
    mode: "close_empty",
    maxChunkSize: input.chunkSize ?? DEFAULT_CLOSE_EMPTY_CHUNK_SIZE,
  });
}

export function buildBurnAndCloseTokenAccountTransactions(input: {
  readonly owner: string;
  readonly pairs: readonly CleanupTargetPair[];
  readonly recentBlockhash: string;
  readonly chunkSize?: number | undefined;
}): Result<PreparedCleanupResult, AppError> {
  return compilePackedBatches({
    owner: input.owner,
    pairs: input.pairs,
    recentBlockhash: input.recentBlockhash,
    mode: "burn_and_close",
    maxChunkSize: input.chunkSize ?? DEFAULT_BURN_CLOSE_CHUNK_SIZE,
  });
}

function hasPositiveWithheldAmount(
  extensions: z.infer<typeof parsedTokenAccountInfoSchema>["extensions"],
): boolean {
  if (extensions === undefined) {
    return false;
  }

  for (const ext of extensions) {
    const parsedExt = transferFeeExtensionSchema.safeParse(ext);

    if (!parsedExt.success) {
      continue;
    }

    const raw = parsedExt.data.state?.withheldAmount;

    if (raw !== undefined && String(raw) !== "0" && String(raw).trim().length > 0) {
      return true;
    }
  }

  return false;
}

export class SolanaRpcTokenCleanupGateway implements TokenCleanupGateway {
  readonly #rpcUpstream: SolanaRpcUpstream;

  constructor(rpcUpstream: SolanaRpcUpstream) {
    this.#rpcUpstream = rpcUpstream;
  }

  async #fetchProgramAccounts(
    ownerPublicKey: string,
    programId: string,
    tokenProgram: TokenProgramKind,
  ): Promise<Result<readonly WalletTokenAccountCandidate[], AppError>> {
    const rpcRes = await this.#rpcUpstream.forwardJsonRpc(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTokenAccountsByOwner",
        params: [ownerPublicKey, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }],
      }),
    );

    if (!rpcRes.ok) {
      return rpcRes;
    }

    let parsedData: z.infer<typeof tokenAccountsByOwnerReplySchema>;

    try {
      const check = tokenAccountsByOwnerReplySchema.safeParse(JSON.parse(rpcRes.value.rawBody));

      if (!check.success || check.data.result === undefined) {
        return err(AppError.upstream("Unexpected Solana RPC token account response."));
      }

      parsedData = check.data;
    } catch {
      return err(AppError.upstream("Solana RPC returned malformed token accounts JSON."));
    }

    const candidates: WalletTokenAccountCandidate[] = [];

    for (const entry of parsedData.result?.value ?? []) {
      const info = entry.account.data.parsed.info;

      if (info.owner !== ownerPublicKey) {
        continue;
      }

      const rawAmount = info.tokenAmount.amount;
      const decimals = info.tokenAmount.decimals;
      const isEmpty = rawAmount === "0";

      const uiAmount =
        info.tokenAmount.uiAmount !== null && info.tokenAmount.uiAmount !== undefined
          ? info.tokenAmount.uiAmount
          : Number(rawAmount) / 10 ** decimals;

      const isFrozen = info.state === "frozen";
      const isWrappedSol = info.mint === SOL_MINT_ADDRESS;
      const hasWithheldFees = hasPositiveWithheldAmount(info.extensions);

      const rentLamports =
        entry.account.lamports !== undefined && entry.account.lamports > 0
          ? entry.account.lamports
          : STANDARD_ATA_RENT_LAMPORTS;

      let ineligibleReason: string | null = null;

      if (isFrozen) {
        ineligibleReason = "Account is frozen by mint freeze authority";
      } else if (hasWithheldFees) {
        ineligibleReason = "Token-2022 account has withheld transfer fees";
      } else if (isWrappedSol && !isEmpty) {
        ineligibleReason = "Funded WSOL account cannot be burned; unwrap SOL instead";
      }

      candidates.push({
        tokenAccount: entry.pubkey,
        mint: info.mint,
        tokenProgram,
        tokenProgramId: programId,
        rawAmount,
        decimals,
        uiAmount: Number.isFinite(uiAmount) ? uiAmount : 0,
        rentLamports,
        isFrozen,
        isWrappedSol,
        hasWithheldFees,
        eligibleForCloseEmpty: isEmpty && !isFrozen && !hasWithheldFees,
        eligibleForBurnAndClose: !isFrozen && !hasWithheldFees && (!isWrappedSol || isEmpty),
        ineligibleReason,
      });
    }

    return ok(candidates);
  }

  async #fetchRecentBlockhash(): Promise<Result<string, AppError>> {
    const res = await this.#rpcUpstream.forwardJsonRpc(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestBlockhash",
        params: [{ commitment: "confirmed" }],
      }),
    );

    if (!res.ok) {
      return res;
    }

    let parsedBlockhash: z.infer<typeof latestBlockhashReplySchema>;

    try {
      const check = latestBlockhashReplySchema.safeParse(JSON.parse(res.value.rawBody));

      if (!check.success || check.data.result === undefined) {
        return err(AppError.upstream("Solana RPC failed to return a recent blockhash."));
      }

      parsedBlockhash = check.data;
    } catch {
      return err(AppError.upstream("Solana RPC returned invalid blockhash JSON."));
    }

    const blockhash = parsedBlockhash.result?.value.blockhash;

    if (blockhash === undefined) {
      return err(AppError.upstream("Solana RPC failed to return a recent blockhash."));
    }

    return ok(blockhash);
  }

  async scanWalletTokenAccounts(
    ownerPublicKey: string,
  ): Promise<Result<readonly WalletTokenAccountCandidate[], AppError>> {
    if (!decodeSolanaPublicKey(ownerPublicKey).ok) {
      return err(AppError.validation("Invalid owner Solana public key."));
    }

    const [splRes, token22Res] = await Promise.all([
      this.#fetchProgramAccounts(ownerPublicKey, SPL_TOKEN_PROGRAM_ID, "spl_token"),
      this.#fetchProgramAccounts(ownerPublicKey, TOKEN_2022_PROGRAM_ID, "token_2022"),
    ]);

    if (!splRes.ok) {
      return splRes;
    }

    if (!token22Res.ok) {
      return token22Res;
    }

    return ok([...splRes.value, ...token22Res.value]);
  }

  async buildCloseEmptyTransactions(
    input: BuildCleanupTransactionsInput,
  ): Promise<Result<PreparedCleanupResult, AppError>> {
    const blockhashResult = await this.#fetchRecentBlockhash();

    if (!blockhashResult.ok) {
      return blockhashResult;
    }

    return buildCloseEmptyTokenAccountTransactions({
      owner: input.ownerPublicKey,
      pairs: input.pairs,
      recentBlockhash: blockhashResult.value,
      chunkSize: input.chunkSize,
    });
  }

  async buildBurnAndCloseTransactions(
    input: BuildCleanupTransactionsInput,
  ): Promise<Result<PreparedCleanupResult, AppError>> {
    const blockhashResult = await this.#fetchRecentBlockhash();

    if (!blockhashResult.ok) {
      return blockhashResult;
    }

    return buildBurnAndCloseTokenAccountTransactions({
      owner: input.ownerPublicKey,
      pairs: input.pairs,
      recentBlockhash: blockhashResult.value,
      chunkSize: input.chunkSize,
    });
  }
}
