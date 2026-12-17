import { z } from "zod";

import type {
  PreparedTransferResult,
  SolanaMintMetadata,
  SolanaTransferBuilder,
} from "@/domain/ai/ports.ts";
import type { SolanaRpcUpstream } from "@/domain/rpc/ports.ts";
import { deriveSolanaProgramAddress } from "@/infrastructure/solana/snsDomainResolver.ts";
import { decodeBase58, decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export const SOL_MINT_ADDRESS = "So11111111111111111111111111111111111111112";

const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";

export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

const MAX_U64 = 0xffff_ffff_ffff_ffffn;

const DECIMAL_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;

const SPL_MINT_MIN_BYTES = 82;

const SPL_MINT_DECIMALS_OFFSET = 44;

const SPL_MINT_INITIALIZED_OFFSET = 45;

const SYSTEM_TRANSFER_IX_INDEX = 2;

const ATA_CREATE_IDEMPOTENT_IX_INDEX = 1;

const TOKEN_TRANSFER_CHECKED_IX_INDEX = 12;

const latestBlockhashReplySchema = z.object({
  result: z
    .object({
      value: z.object({
        blockhash: z.string().min(32).max(44),
      }),
    })
    .optional(),
});

const accountInfoReplySchema = z.object({
  result: z
    .object({
      value: z
        .object({
          owner: z.string().min(32).max(44),
          data: z.tuple([z.string(), z.string()]),
        })
        .nullable(),
    })
    .optional(),
});

const multipleAccountsReplySchema = z.object({
  result: z
    .object({
      value: z.array(
        z
          .object({
            owner: z.string().min(32).max(44),
          })
          .nullable(),
      ),
    })
    .optional(),
});

export interface InstructionAccountSpec {
  readonly address: string;
  readonly isWritable: boolean;
}

export interface RawInstructionSpec {
  readonly programId: string;
  readonly accounts: readonly InstructionAccountSpec[];
  readonly data: Uint8Array;
}

function encodeCompactU16(value: number): Uint8Array {
  const bytes: number[] = [];
  let rem = value;

  while (true) {
    let elem = rem & 0x7f;

    rem >>= 7;

    if (rem === 0) {
      bytes.push(elem);
      break;
    }

    elem |= 0x80;
    bytes.push(elem);
  }

  return new Uint8Array(bytes);
}

function encodeU32LE(value: number): Uint8Array {
  const buf = new ArrayBuffer(4);

  new DataView(buf).setUint32(0, value >>> 0, true);

  return new Uint8Array(buf);
}

export function encodeU64LE(value: bigint): Uint8Array {
  const buf = new ArrayBuffer(8);

  new DataView(buf).setBigUint64(0, value, true);

  return new Uint8Array(buf);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let totalLength = 0;

  for (const chunk of chunks) {
    totalLength += chunk.length;
  }

  const out = new Uint8Array(totalLength);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }

  return out;
}

export function parseDecimalToBaseUnits(
  rawDecimal: string,
  decimals: number,
): Result<bigint, AppError> {
  const clean = rawDecimal.trim();

  if (!DECIMAL_PATTERN.test(clean)) {
    return err(AppError.validation("Amount must be a positive decimal number."));
  }

  if (decimals < 0 || decimals > 18 || !Number.isInteger(decimals)) {
    return err(AppError.validation("Unsupported token decimals."));
  }

  const parts = clean.split(".");
  const whole = parts[0] ?? "0";
  const frac = parts[1] ?? "";

  if (frac.length > decimals) {
    return err(
      AppError.validation(`Amount supports at most ${decimals} decimal places for this asset.`),
    );
  }

  const paddedFrac = frac.padEnd(decimals, "0");
  const baseUnits = BigInt(`${whole}${paddedFrac}`);

  if (baseUnits <= 0n || baseUnits > MAX_U64) {
    return err(AppError.validation("Transfer amount is out of supported range."));
  }

  return ok(baseUnits);
}

/**
 * Compiles instructions into an unsigned Solana v0 transaction (zero address table lookups)
 * with `feePayer` strictly placed as the sole required signer at index 0.
 */
export function buildUnsignedV0TransactionBase64(input: {
  readonly feePayer: string;
  readonly recentBlockhash: string;
  readonly instructions: readonly RawInstructionSpec[];
}): Result<string, AppError> {
  const feePayerKey = decodeSolanaPublicKey(input.feePayer);

  if (!feePayerKey.ok) {
    return err(AppError.validation("Invalid feePayer Solana public key."));
  }

  const blockhashBytes = decodeBase58(input.recentBlockhash);

  if (!blockhashBytes.ok || blockhashBytes.value.length !== 32) {
    return err(AppError.upstream("Solana RPC returned an invalid recent blockhash."));
  }

  const writableByAddress = new Map<string, boolean>();
  const keyBytesByAddress = new Map<string, Uint8Array>();

  writableByAddress.set(input.feePayer, true);
  keyBytesByAddress.set(input.feePayer, feePayerKey.value);

  for (const ix of input.instructions) {
    const programDecoded = decodeSolanaPublicKey(ix.programId);

    if (!programDecoded.ok) {
      return err(AppError.validation("Invalid Solana program id."));
    }

    if (!writableByAddress.has(ix.programId)) {
      writableByAddress.set(ix.programId, false);
    }

    keyBytesByAddress.set(ix.programId, programDecoded.value);

    for (const acc of ix.accounts) {
      const accDecoded = decodeSolanaPublicKey(acc.address);

      if (!accDecoded.ok) {
        return err(AppError.validation("Invalid instruction account public key."));
      }

      const prevWritable = writableByAddress.get(acc.address) ?? false;

      writableByAddress.set(acc.address, prevWritable || acc.isWritable);
      keyBytesByAddress.set(acc.address, accDecoded.value);
    }
  }

  const writableNonSigners: string[] = [];
  const readonlyNonSigners: string[] = [];

  for (const [address, isWritable] of writableByAddress) {
    if (address === input.feePayer) {
      continue;
    }

    if (isWritable) {
      writableNonSigners.push(address);
    } else {
      readonlyNonSigners.push(address);
    }
  }

  const staticAccounts = [input.feePayer, ...writableNonSigners, ...readonlyNonSigners];

  if (staticAccounts.length > 64) {
    return err(AppError.validation("Transaction exceeds supported account count."));
  }

  const indexByAddress = new Map<string, number>();

  for (let i = 0; i < staticAccounts.length; i += 1) {
    const addr = staticAccounts[i];

    if (addr !== undefined) {
      indexByAddress.set(addr, i);
    }
  }

  const staticKeyBuffers: Uint8Array[] = [];

  for (const addr of staticAccounts) {
    const bytes = keyBytesByAddress.get(addr);

    if (bytes === undefined) {
      return err(AppError.internal("Missing compiled static account key."));
    }

    staticKeyBuffers.push(bytes);
  }

  const compiledIxChunks: Uint8Array[] = [encodeCompactU16(input.instructions.length)];

  for (const ix of input.instructions) {
    const programIdx = indexByAddress.get(ix.programId);

    if (programIdx === undefined) {
      return err(AppError.internal("Missing compiled program index."));
    }

    const accountIndices = new Uint8Array(ix.accounts.length);

    for (let i = 0; i < ix.accounts.length; i += 1) {
      const acc = ix.accounts[i];
      const accIdx = acc !== undefined ? indexByAddress.get(acc.address) : undefined;

      if (accIdx === undefined) {
        return err(AppError.internal("Missing compiled account index."));
      }

      accountIndices[i] = accIdx;
    }

    compiledIxChunks.push(
      new Uint8Array([programIdx]),
      encodeCompactU16(accountIndices.length),
      accountIndices,
      encodeCompactU16(ix.data.length),
      ix.data,
    );
  }

  // Message v0: 0x80 | header (3B) | static accounts | blockhash | instructions | 0 ALTs (0x00)
  const messageBytes = concatBytes([
    new Uint8Array([0x80, 1, 0, readonlyNonSigners.length]),
    encodeCompactU16(staticAccounts.length),
    ...staticKeyBuffers,
    blockhashBytes.value,
    ...compiledIxChunks,
    new Uint8Array([0]),
  ]);

  // Envelope: compactU16(1 signer) | 64 zero bytes (unsigned slot) | compiled v0 message
  const txBytes = concatBytes([
    encodeCompactU16(1),
    new Uint8Array(64),
    messageBytes,
  ]);

  if (txBytes.byteLength > 1232) {
    return err(AppError.validation("Serialized Solana transaction exceeds MTU limit."));
  }

  return ok(Buffer.from(txBytes).toString("base64"));
}

export class SolanaRpcTransferBuilder implements SolanaTransferBuilder {
  readonly #rpcUpstream: SolanaRpcUpstream;

  constructor(rpcUpstream: SolanaRpcUpstream) {
    this.#rpcUpstream = rpcUpstream;
  }

  async getMintMetadata(mint: string): Promise<Result<SolanaMintMetadata, AppError>> {
    const cleanMint = mint.trim();

    if (cleanMint === SOL_MINT_ADDRESS) {
      return ok({
        mint: SOL_MINT_ADDRESS,
        decimals: 9,
        tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      });
    }

    if (!decodeSolanaPublicKey(cleanMint).ok) {
      return err(AppError.validation("Invalid Solana mint address."));
    }

    const rpcRes = await this.#rpcUpstream.forwardJsonRpc(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getAccountInfo",
        params: [cleanMint, { encoding: "base64" }],
      }),
    );

    if (!rpcRes.ok) {
      return rpcRes;
    }

    let parsedJson: z.infer<typeof accountInfoReplySchema>;

    try {
      const check = accountInfoReplySchema.safeParse(JSON.parse(rpcRes.value.rawBody));

      if (!check.success) {
        return err(AppError.upstream("Unexpected getAccountInfo response from Solana RPC."));
      }

      parsedJson = check.data;
    } catch {
      return err(AppError.upstream("Invalid JSON returned by Solana RPC."));
    }

    const account = parsedJson.result?.value;

    if (account === null || account === undefined) {
      return err(AppError.validation("Token mint account was not found on Solana."));
    }

    if (account.owner !== SPL_TOKEN_PROGRAM_ID && account.owner !== TOKEN_2022_PROGRAM_ID) {
      return err(AppError.validation("Mint address is not owned by SPL Token or Token-2022."));
    }

    const rawBytes = Buffer.from(account.data[0], "base64");

    if (
      rawBytes.length < SPL_MINT_MIN_BYTES ||
      rawBytes[SPL_MINT_INITIALIZED_OFFSET] !== 1
    ) {
      return err(AppError.validation("Account is not an initialized SPL Token mint."));
    }

    const decimals = rawBytes[SPL_MINT_DECIMALS_OFFSET];

    if (decimals === undefined || decimals > 18) {
      return err(AppError.validation("Unsupported SPL Token decimals."));
    }

    return ok({
      mint: cleanMint,
      decimals,
      tokenProgramId: account.owner,
    });
  }

  async buildUnsignedTransfer(input: {
    readonly fromPublicKey: string;
    readonly recipientPublicKey: string;
    readonly mint: string | null;
    readonly amountDecimal: string;
  }): Promise<Result<PreparedTransferResult, AppError>> {
    const fromKey = decodeSolanaPublicKey(input.fromPublicKey);
    const toKey = decodeSolanaPublicKey(input.recipientPublicKey);

    if (!fromKey.ok || !toKey.ok) {
      return err(AppError.validation("Invalid Solana sender or recipient address."));
    }

    const blockhashResult = await this.#fetchLatestBlockhash();

    if (!blockhashResult.ok) {
      return blockhashResult;
    }

    if (input.mint === null) {
      const lamports = parseDecimalToBaseUnits(input.amountDecimal, 9);

      if (!lamports.ok) {
        return lamports;
      }

      const txResult = buildUnsignedV0TransactionBase64({
        feePayer: input.fromPublicKey,
        recentBlockhash: blockhashResult.value,
        instructions: [
          {
            programId: SYSTEM_PROGRAM_ID,
            accounts: [
              { address: input.fromPublicKey, isWritable: true },
              { address: input.recipientPublicKey, isWritable: true },
            ],
            data: concatBytes([encodeU32LE(SYSTEM_TRANSFER_IX_INDEX), encodeU64LE(lamports.value)]),
          },
        ],
      });

      if (!txResult.ok) {
        return txResult;
      }

      return ok({
        transactionBase64: txResult.value,
        blockhash: blockhashResult.value,
        amountBaseUnits: lamports.value.toString(),
        decimals: 9,
        mint: null,
        createsDestinationAta: false,
      });
    }

    const mintMeta = await this.getMintMetadata(input.mint);

    if (!mintMeta.ok) {
      return mintMeta;
    }

    const baseUnits = parseDecimalToBaseUnits(input.amountDecimal, mintMeta.value.decimals);

    if (!baseUnits.ok) {
      return baseUnits;
    }

    const mintKey = decodeSolanaPublicKey(mintMeta.value.mint);
    const tokenProgramKey = decodeSolanaPublicKey(mintMeta.value.tokenProgramId);
    const ataProgramKey = decodeSolanaPublicKey(ASSOCIATED_TOKEN_PROGRAM_ID);

    if (!mintKey.ok || !tokenProgramKey.ok || !ataProgramKey.ok) {
      return err(AppError.internal("Failed to decode Solana token program identifiers."));
    }

    const sourceAta = deriveSolanaProgramAddress(
      [fromKey.value, tokenProgramKey.value, mintKey.value],
      ataProgramKey.value,
    );

    const destAta = deriveSolanaProgramAddress(
      [toKey.value, tokenProgramKey.value, mintKey.value],
      ataProgramKey.value,
    );

    if (!sourceAta.ok || !destAta.ok) {
      return err(AppError.internal("Unable to derive associated token account addresses."));
    }

    const ataLookup = await this.#checkAtaAccounts(sourceAta.value, destAta.value);

    if (!ataLookup.ok) {
      return ataLookup;
    }

    if (!ataLookup.value.sourceExists) {
      return err(AppError.validation("Sender does not hold an associated token account for this mint."));
    }

    const instructions: RawInstructionSpec[] = [];
    const createsDestinationAta = !ataLookup.value.destinationExists;

    if (createsDestinationAta) {
      instructions.push({
        programId: ASSOCIATED_TOKEN_PROGRAM_ID,
        accounts: [
          { address: input.fromPublicKey, isWritable: true },
          { address: destAta.value, isWritable: true },
          { address: input.recipientPublicKey, isWritable: false },
          { address: mintMeta.value.mint, isWritable: false },
          { address: SYSTEM_PROGRAM_ID, isWritable: false },
          { address: mintMeta.value.tokenProgramId, isWritable: false },
        ],
        data: new Uint8Array([ATA_CREATE_IDEMPOTENT_IX_INDEX]),
      });
    }

    instructions.push({
      programId: mintMeta.value.tokenProgramId,
      accounts: [
        { address: sourceAta.value, isWritable: true },
        { address: mintMeta.value.mint, isWritable: false },
        { address: destAta.value, isWritable: true },
        { address: input.fromPublicKey, isWritable: true },
      ],
      data: concatBytes([
        new Uint8Array([TOKEN_TRANSFER_CHECKED_IX_INDEX]),
        encodeU64LE(baseUnits.value),
        new Uint8Array([mintMeta.value.decimals]),
      ]),
    });

    const txResult = buildUnsignedV0TransactionBase64({
      feePayer: input.fromPublicKey,
      recentBlockhash: blockhashResult.value,
      instructions,
    });

    if (!txResult.ok) {
      return txResult;
    }

    return ok({
      transactionBase64: txResult.value,
      blockhash: blockhashResult.value,
      amountBaseUnits: baseUnits.value.toString(),
      decimals: mintMeta.value.decimals,
      mint: mintMeta.value.mint,
      createsDestinationAta,
    });
  }

  async #fetchLatestBlockhash(): Promise<Result<string, AppError>> {
    const rpcRes = await this.#rpcUpstream.forwardJsonRpc(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestBlockhash",
        params: [{ commitment: "confirmed" }],
      }),
    );

    if (!rpcRes.ok) {
      return rpcRes;
    }

    try {
      const check = latestBlockhashReplySchema.safeParse(JSON.parse(rpcRes.value.rawBody));

      if (!check.success || check.data.result === undefined) {
        return err(AppError.upstream("Solana RPC failed to return a recent blockhash."));
      }

      return ok(check.data.result.value.blockhash);
    } catch {
      return err(AppError.upstream("Invalid blockhash JSON returned by Solana RPC."));
    }
  }

  async #checkAtaAccounts(
    sourceAta: string,
    destinationAta: string,
  ): Promise<
    Result<{ readonly sourceExists: boolean; readonly destinationExists: boolean }, AppError>
  > {
    const rpcRes = await this.#rpcUpstream.forwardJsonRpc(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getMultipleAccounts",
        params: [[sourceAta, destinationAta], { encoding: "base64" }],
      }),
    );

    if (!rpcRes.ok) {
      return rpcRes;
    }

    try {
      const check = multipleAccountsReplySchema.safeParse(JSON.parse(rpcRes.value.rawBody));

      if (!check.success || check.data.result === undefined) {
        return err(AppError.upstream("Solana RPC failed to verify token accounts."));
      }

      const values = check.data.result.value;

      return ok({
        sourceExists: values[0] !== null && values[0] !== undefined,
        destinationExists: values[1] !== null && values[1] !== undefined,
      });
    } catch {
      return err(AppError.upstream("Invalid getMultipleAccounts JSON returned by Solana RPC."));
    }
  }
}
