import type {
  CreateStudioTokenInput,
  JupiterStudioGateway,
  PreparedStudioTokenLaunch,
  StudioPoolAddresses,
  SubmittedStudioTokenLaunch,
  SubmitStudioTokenInput,
} from "@/domain/studio/ports.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, type Result } from "@/shared/result.ts";

export interface StudioApplicationDependencies {
  readonly gateway: JupiterStudioGateway;
}

export class StudioApplicationService {
  readonly #gateway: JupiterStudioGateway;

  constructor(deps: StudioApplicationDependencies) {
    this.#gateway = deps.gateway;
  }

  async prepareTokenLaunch(
    input: CreateStudioTokenInput,
  ): Promise<Result<PreparedStudioTokenLaunch, AppError>> {
    if (!decodeSolanaPublicKey(input.creatorPublicKey).ok) {
      return err(AppError.validation("Invalid creator wallet public key."));
    }

    const cleanName = input.tokenName.trim();
    const cleanSymbol = input.tokenSymbol.trim().replace(/^\$+/u, "").toUpperCase();
    const cleanDesc = input.description.trim();

    if (cleanName.length === 0 || cleanSymbol.length === 0 || cleanDesc.length === 0) {
      return err(AppError.validation("Token name, symbol, and description are required."));
    }

    return this.#gateway.prepareTokenLaunch({
      ...input,
      tokenName: cleanName,
      tokenSymbol: cleanSymbol,
      description: cleanDesc,
    });
  }

  async submitSignedTokenLaunch(
    input: SubmitStudioTokenInput,
  ): Promise<Result<SubmittedStudioTokenLaunch, AppError>> {
    if (!decodeSolanaPublicKey(input.ownerPublicKey).ok) {
      return err(AppError.validation("Invalid owner wallet public key."));
    }

    if (input.signedTransactionBase64.trim().length < 32) {
      return err(AppError.validation("Signed transaction must be non-empty base64."));
    }

    return this.#gateway.submitSignedTokenLaunch({
      ...input,
      signedTransactionBase64: input.signedTransactionBase64.trim(),
    });
  }

  async getPoolAddressesByMint(mint: string): Promise<Result<StudioPoolAddresses, AppError>> {
    if (!decodeSolanaPublicKey(mint.trim()).ok) {
      return err(AppError.validation("Invalid Solana token mint address."));
    }

    return this.#gateway.getPoolAddressesByMint(mint.trim());
  }
}
