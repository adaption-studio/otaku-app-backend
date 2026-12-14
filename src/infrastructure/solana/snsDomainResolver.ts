import { z } from "zod";

import type { SolanaDomainResolver } from "@/domain/portfolio/ports.ts";
import type { SolanaRpcUpstream } from "@/domain/rpc/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { decodeSolanaPublicKey, encodeBase58 } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, none, ok, some, type Option, type Result } from "@/shared/result.ts";

const SNS_PROGRAM_ID = "namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX";

const SOL_TLD_AUTHORITY = "58PwtjSDuFHuUkYjH9BYnnQKHfwo9reZhC2zMJv9JPkx";

const SNS_HASH_PREFIX = "SPL Name Service";

const ED25519_PRIME = (1n << 255n) - 19n;

const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

const accountInfoReplySchema = z.object({
  result: z
    .object({
      value: z
        .object({
          data: z.tuple([z.string(), z.string()]),
        })
        .nullable(),
    })
    .optional(),
});

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let curBase = ((base % modulus) + modulus) % modulus;
  let curExp = exponent;

  while (curExp > 0n) {
    if ((curExp & 1n) === 1n) {
      result = (result * curBase) % modulus;
    }

    curBase = (curBase * curBase) % modulus;
    curExp >>= 1n;
  }

  return result;
}

function isOnEd25519Curve(pointBytes: Uint8Array): boolean {
  if (pointBytes.byteLength !== 32) {
    return false;
  }

  const copy = new Uint8Array(pointBytes);
  const lastByte = copy[31] ?? 0;
  const xSign = (lastByte >> 7) & 1;

  copy[31] = lastByte & 0x7f;

  let y = 0n;

  for (let idx = 0; idx < 32; idx += 1) {
    y |= BigInt(copy[idx] ?? 0) << BigInt(8 * idx);
  }

  if (y >= ED25519_PRIME) {
    return false;
  }

  const y2 = (y * y) % ED25519_PRIME;
  const u = (y2 - 1n + ED25519_PRIME) % ED25519_PRIME;
  const v = ((ED25519_D * y2) % ED25519_PRIME + 1n) % ED25519_PRIME;
  const vInv = modPow(v, ED25519_PRIME - 2n, ED25519_PRIME);
  const x2 = (u * vInv) % ED25519_PRIME;

  if (x2 === 0n) {
    return xSign === 0;
  }

  let x = modPow(x2, (ED25519_PRIME + 3n) / 8n, ED25519_PRIME);

  if ((x * x) % ED25519_PRIME !== x2) {
    const sqrtMinusOne = modPow(2n, (ED25519_PRIME - 1n) / 4n, ED25519_PRIME);

    x = (x * sqrtMinusOne) % ED25519_PRIME;
  }

  if ((x * x) % ED25519_PRIME !== x2) {
    return false;
  }

  return true;
}

function sha256Bytes(chunks: readonly Uint8Array[]): Uint8Array {
  const hasher = new Bun.CryptoHasher("sha256");

  for (const chunk of chunks) {
    hasher.update(chunk);
  }

  return new Uint8Array(hasher.digest());
}

export function deriveSolanaProgramAddress(
  seeds: readonly Uint8Array[],
  programIdBytes: Uint8Array,
): Result<string, AppError> {
  const marker = new TextEncoder().encode("ProgramDerivedAddress");

  for (let bump = 255; bump >= 0; bump -= 1) {
    const candidate = sha256Bytes([...seeds, new Uint8Array([bump]), programIdBytes, marker]);

    if (!isOnEd25519Curve(candidate)) {
      return ok(encodeBase58(candidate));
    }
  }

  return err(AppError.internal("Unable to derive off-curve Solana PDA."));
}

export function deriveSnsNameAccountKey(
  labelWithPrefix: string,
  parentKeyBytes: Uint8Array,
): Result<string, AppError> {
  const programDecoded = decodeSolanaPublicKey(SNS_PROGRAM_ID);

  if (!programDecoded.ok) {
    return programDecoded;
  }

  const hashedName = sha256Bytes([new TextEncoder().encode(`${SNS_HASH_PREFIX}${labelWithPrefix}`)]);
  const zeroClass = new Uint8Array(32);

  return deriveSolanaProgramAddress([hashedName, zeroClass, parentKeyBytes], programDecoded.value);
}

export class OnChainSnsDomainResolver implements SolanaDomainResolver {
  readonly #rpcUpstream: SolanaRpcUpstream;
  readonly #logger: Logger;

  constructor(rpcUpstream: SolanaRpcUpstream, logger: Logger) {
    this.#rpcUpstream = rpcUpstream;
    this.#logger = logger;
  }

  async resolveSolDomain(normalizedDomain: string): Promise<Result<Option<string>, AppError>> {
    const withoutSol = normalizedDomain.replace(/\.sol$/iu, "");
    const parts = withoutSol.split(".").filter((part) => part.length > 0);
    const tldDecoded = decodeSolanaPublicKey(SOL_TLD_AUTHORITY);

    if (!tldDecoded.ok || parts.length === 0 || parts.length > 2) {
      return ok(none());
    }

    let targetNameAccount: string;

    if (parts.length === 1) {
      const rootLabel = parts[0];

      if (rootLabel === undefined) {
        return ok(none());
      }

      const derived = deriveSnsNameAccountKey(rootLabel, tldDecoded.value);

      if (!derived.ok) {
        return derived;
      }

      targetNameAccount = derived.value;
    } else {
      const subLabel = parts[0];
      const parentLabel = parts[1];

      if (subLabel === undefined || parentLabel === undefined) {
        return ok(none());
      }

      const parentAccount = deriveSnsNameAccountKey(parentLabel, tldDecoded.value);

      if (!parentAccount.ok) {
        return parentAccount;
      }

      const parentBytes = decodeSolanaPublicKey(parentAccount.value);

      if (!parentBytes.ok) {
        return parentBytes;
      }

      const subAccount = deriveSnsNameAccountKey(`\0${subLabel}`, parentBytes.value);

      if (!subAccount.ok) {
        return subAccount;
      }

      targetNameAccount = subAccount.value;
    }

    const rpcReply = await this.#rpcUpstream.forwardJsonRpc(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "sns-resolve",
        method: "getAccountInfo",
        params: [targetNameAccount, { encoding: "base64", commitment: "confirmed" }],
      }),
    );

    if (!rpcReply.ok) {
      return rpcReply;
    }

    try {
      const parsed = accountInfoReplySchema.safeParse(JSON.parse(rpcReply.value.rawBody));

      if (!parsed.success || parsed.data.result?.value === null || parsed.data.result?.value === undefined) {
        return ok(none());
      }

      const rawDataBase64 = parsed.data.result.value.data[0];
      const rawBytes = new Uint8Array(Buffer.from(rawDataBase64, "base64"));

      if (rawBytes.byteLength < 64) {
        return ok(none());
      }

      const ownerSlice = rawBytes.slice(32, 64);
      let allZero = true;

      for (const byte of ownerSlice) {
        if (byte !== 0) {
          allZero = false;
          break;
        }
      }

      if (allZero) {
        return ok(none());
      }

      return ok(some(encodeBase58(ownerSlice)));
    } catch (error) {
      this.#logger.error({
        event: "sns.resolve_parse_error",
        detail: `domain=${normalizedDomain} ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return err(AppError.upstream("Unexpected Solana RPC response while resolving .sol domain."));
    }
  }
}
