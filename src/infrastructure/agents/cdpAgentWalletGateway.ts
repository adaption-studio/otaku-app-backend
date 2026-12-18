import { CdpClient } from "@coinbase/cdp-sdk";
import { z } from "zod";

import type { CdpConfig } from "@/config/environment.ts";
import type { AgentWalletGateway, ProvisionedAgentWallet } from "@/domain/agents/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { decodeBase58 } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const provisionedAccountSchema = z.object({
  address: z.string().trim().min(32).max(44),
});

const signedTxResultSchema = z.object({
  signedTransaction: z.string().trim().min(32).max(32_768),
});

const signedMessageResultSchema = z.object({
  signature: z.string().trim().min(32).max(128),
});

export class CdpAgentWalletGateway implements AgentWalletGateway {
  readonly #config: CdpConfig;
  readonly #logger: Logger;
  #client: CdpClient | undefined = undefined;

  constructor(config: CdpConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger;
  }

  #getClient(): Result<CdpClient, AppError> {
    if (!this.#config.enabled) {
      return err(
        AppError.upstream(
          "Coinbase CDP credentials are not configured for autonomous agent wallets.",
        ),
      );
    }

    if (this.#client === undefined) {
      this.#client = new CdpClient({
        apiKeyId: this.#config.apiKeyId,
        apiKeySecret: this.#config.apiKeySecret,
        walletSecret: this.#config.walletSecret,
      });
    }

    return ok(this.#client);
  }

  async provisionWallet(input: {
    readonly agentId: string;
    readonly ownerPublicKey: string;
    readonly agentName: string;
  }): Promise<Result<ProvisionedAgentWallet, AppError>> {
    const clientResult = this.#getClient();

    if (!clientResult.ok) {
      return clientResult;
    }

    try {
      const account = await clientResult.value.solana.getOrCreateAccount({
        name: `otaku-agent-${input.agentId}`,
      });

      const parsed = provisionedAccountSchema.safeParse(account);

      if (!parsed.success) {
        return err(AppError.upstream("Coinbase CDP returned an invalid Solana wallet account."));
      }

      const decodedBytes = decodeBase58(parsed.data.address);

      if (!decodedBytes.ok || decodedBytes.value.length !== 32) {
        return err(AppError.upstream("Coinbase CDP returned an invalid Solana public key."));
      }

      this.#logger.info({
        event: "agents.cdp_wallet_provisioned",
        detail: `agentId=${input.agentId} owner=${input.ownerPublicKey.slice(0, 6)} wallet=${parsed.data.address.slice(0, 6)}`,
      });

      return ok({
        cdpWalletId: `cdp:${input.agentId}`,
        walletAddress: parsed.data.address,
      });
    } catch (error) {
      this.#logger.error({
        event: "agents.cdp_provision_failed",
        detail: `agentId=${input.agentId} ${error instanceof Error ? error.message : String(error)}`,
      });

      return err(AppError.upstream("Failed to provision autonomous agent wallet with Coinbase CDP."));
    }
  }

  async signTransaction(input: {
    readonly address: string;
    readonly unsignedTransactionBase64: string;
    readonly idempotencyKey: string;
  }): Promise<Result<string, AppError>> {
    const clientResult = this.#getClient();

    if (!clientResult.ok) {
      return clientResult;
    }

    try {
      const signed = await clientResult.value.solana.signTransaction({
        address: input.address,
        transaction: input.unsignedTransactionBase64,
        idempotencyKey: input.idempotencyKey,
      });

      const parsed = signedTxResultSchema.safeParse(signed);

      if (!parsed.success) {
        return err(AppError.upstream("Coinbase CDP returned an empty signed transaction."));
      }

      return ok(parsed.data.signedTransaction);
    } catch (error) {
      this.#logger.error({
        event: "agents.cdp_sign_failed",
        detail: `address=${input.address.slice(0, 6)} ${error instanceof Error ? error.message : String(error)}`,
      });

      return err(AppError.upstream("Coinbase CDP failed to sign the autonomous agent transaction."));
    }
  }

  async signMessage(input: {
    readonly address: string;
    readonly message: string;
    readonly idempotencyKey: string;
  }): Promise<Result<string, AppError>> {
    const clientResult = this.#getClient();

    if (!clientResult.ok) {
      return clientResult;
    }

    try {
      const signed = await clientResult.value.solana.signMessage({
        address: input.address,
        message: input.message,
        idempotencyKey: input.idempotencyKey,
      });

      const parsed = signedMessageResultSchema.safeParse(signed);

      if (!parsed.success) {
        return err(AppError.upstream("Coinbase CDP returned an invalid message signature."));
      }

      return ok(parsed.data.signature);
    } catch (error) {
      this.#logger.error({
        event: "agents.cdp_sign_message_failed",
        detail: `address=${input.address.slice(0, 6)} ${error instanceof Error ? error.message : String(error)}`,
      });

      return err(AppError.upstream("Coinbase CDP failed to sign the agent challenge message."));
    }
  }
}
