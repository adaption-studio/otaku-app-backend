import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { AiChatApplicationService } from "@/application/ai/aiChatUseCases.ts";
import { createOtakuToolExecutors } from "@/application/ai/createOtakuAiTools.ts";
import { createOtakuVoiceToolKit } from "@/application/ai/otakuVoiceToolKit.ts";
import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { TokenCleanupApplicationService } from "@/application/cleanup/cleanupUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import {
  assistantTxProposalSchema,
  type AssistantTxProposal,
  type CardLoadingContract,
  type OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import {
  InMemoryAiMemoryRepository,
  InMemoryChatHistoryRepository,
} from "@/infrastructure/memory/inMemoryAiStores.ts";
import {
  InMemoryAccessTokenRevocationStore,
  InMemoryChallengeNonceStore,
  InMemoryWalletAndReferralStore,
} from "@/infrastructure/memory/inMemoryAuthAndReferralRepositories.ts";
import {
  InMemoryIdempotencyStore,
  InMemoryKeyValueCache,
  InMemoryRateLimiter,
  ManualClock,
} from "@/infrastructure/memory/inMemoryStores.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { OnChainSnsDomainResolver } from "@/infrastructure/solana/snsDomainResolver.ts";
import {
  SOL_MINT_ADDRESS,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@/infrastructure/solana/solanaTransferBuilder.ts";
import {
  buildBurnAndCloseTokenAccountTransactions,
  buildCloseEmptyTokenAccountTransactions,
  PACKET_DATA_SIZE,
  SolanaRpcTokenCleanupGateway,
  STANDARD_ATA_RENT_LAMPORTS,
  TOKEN_IX_BURN_CHECKED,
  TOKEN_IX_CLOSE_ACCOUNT,
} from "@/infrastructure/solana/splBurnCloseBuilder.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema } from "@/shared/json.ts";
import { err } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const DUST_MINT_A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

const DUST_MINT_B = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

const FOREIGN_ATA = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

const RECENT_BLOCKHASH = "11111111111111111111111111111111";

function createSignedKeypair() {
  const kp = generateKeyPairSync("ed25519");
  const jwk = kp.publicKey.export({ format: "jwk" });
  const rawPub = Buffer.from(jwk.x ?? "", "base64url");

  return {
    publicKey: encodeBase58(new Uint8Array(rawPub)),
    signMessage(message: string): string {
      const sig = sign(null, Buffer.from(message, "utf8"), kp.privateKey);

      return encodeBase58(new Uint8Array(sig));
    },
  };
}

function makeFakePubkey(seed: number): string {
  const bytes = new Uint8Array(32);

  bytes[0] = (seed & 0x7f) + 1;
  bytes[31] = (seed >> 7) + 2;

  return encodeBase58(bytes);
}

const programIdFilterSchema = z.object({
  programId: z.string(),
});

const rpcRequestSchema = z.object({
  method: z.string(),
  params: z.array(z.union([z.string(), programIdFilterSchema, jsonValueSchema])).optional(),
});

const authChallengeEnvelopeSchema = z.object({
  challenge: z.object({
    nonce: z.string(),
    message: z.string(),
  }),
});

const registerEnvelopeSchema = z.object({ accessToken: z.string() });

const scanEnvelopeSchema = z.object({
  success: z.boolean(),
  emptyAccountCount: z.number(),
  burnableAccountCount: z.number(),
  totalReclaimableSol: z.number(),
  card: z.object({
    type: z.literal("token_cleanup"),
    selectedAccounts: z.array(z.string()),
    accounts: z.array(
      z.object({
        tokenAccount: z.string(),
        isEmpty: z.boolean(),
        canBurn: z.boolean(),
        isFrozen: z.boolean(),
      }),
    ),
  }),
});

const prepareEnvelopeSchema = z.object({
  success: z.boolean(),
  mode: z.enum(["close_empty", "burn_and_close"]),
  totalAccounts: z.number(),
  totalEstimatedReclaimSol: z.number(),
  proposals: z.array(assistantTxProposalSchema),
  card: z.object({
    type: z.literal("token_cleanup"),
    status: z.enum(["select", "ready"]),
  }),
});

describe("SPL Token / Token-2022 Burn & SOL Rent Reclaim", () => {
  test("builds native CloseAccount & BurnChecked v0 transactions within 1,232 bytes and rejects WSOL/non-empty misuse", () => {
    const owner = createSignedKeypair().publicKey;

    const emptyPairs = Array.from({ length: 16 }, (_, idx) => ({
      tokenAccount: makeFakePubkey(idx + 10),
      mint: makeFakePubkey(idx + 100),
      tokenProgramId: idx % 2 === 0 ? SPL_TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID,
      rawAmount: "0",
      decimals: 6,
      rentLamports: STANDARD_ATA_RENT_LAMPORTS,
    }));

    const closeResult = buildCloseEmptyTokenAccountTransactions({
      owner,
      pairs: emptyPairs,
      recentBlockhash: RECENT_BLOCKHASH,
      chunkSize: 12,
    });

    expect(closeResult.ok).toBe(true);

    if (closeResult.ok) {
      expect(closeResult.value.mode).toBe("close_empty");
      expect(closeResult.value.totalAccounts).toBe(16);
      expect(closeResult.value.batches.length).toBeGreaterThanOrEqual(2);

      for (const batch of closeResult.value.batches) {
        expect(batch.wireBytes).toBeLessThanOrEqual(PACKET_DATA_SIZE);
        const bytes = Buffer.from(batch.transactionBase64, "base64");

        // Signer slot count (1) + 64-byte zero signature + v0 header byte 0x80
        expect(bytes[0]).toBe(1);
        expect(bytes[65]).toBe(0x80);
      }
    }

    // close_empty must refuse non-zero balances fail-closed (never silently burns)
    const nonEmptyRejection = buildCloseEmptyTokenAccountTransactions({
      owner,
      pairs: [
        {
          tokenAccount: makeFakePubkey(40),
          mint: DUST_MINT_A,
          tokenProgramId: SPL_TOKEN_PROGRAM_ID,
          rawAmount: "5000",
          decimals: 6,
          rentLamports: STANDARD_ATA_RENT_LAMPORTS,
        },
      ],
      recentBlockhash: RECENT_BLOCKHASH,
    });

    expect(nonEmptyRejection.ok).toBe(false);

    // burn_and_close must refuse Wrapped SOL fail-closed
    const wsolRejection = buildBurnAndCloseTokenAccountTransactions({
      owner,
      pairs: [
        {
          tokenAccount: makeFakePubkey(41),
          mint: SOL_MINT_ADDRESS,
          tokenProgramId: SPL_TOKEN_PROGRAM_ID,
          rawAmount: "100000000",
          decimals: 9,
          rentLamports: STANDARD_ATA_RENT_LAMPORTS,
        },
      ],
      recentBlockhash: RECENT_BLOCKHASH,
    });

    expect(wsolRejection.ok).toBe(false);

    // Valid BurnChecked + CloseAccount batch mixes SPL Token and Token-2022 cleanly
    const burnPairs = Array.from({ length: 8 }, (_, idx) => ({
      tokenAccount: makeFakePubkey(idx + 60),
      mint: idx % 2 === 0 ? BONK_MINT : DUST_MINT_A,
      tokenProgramId: idx % 2 === 0 ? SPL_TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID,
      rawAmount: "420000",
      decimals: 5,
      rentLamports: STANDARD_ATA_RENT_LAMPORTS,
    }));

    const burnResult = buildBurnAndCloseTokenAccountTransactions({
      owner,
      pairs: burnPairs,
      recentBlockhash: RECENT_BLOCKHASH,
      chunkSize: 6,
    });

    expect(burnResult.ok).toBe(true);

    if (burnResult.ok) {
      expect(burnResult.value.mode).toBe("burn_and_close");
      expect(burnResult.value.totalAccounts).toBe(8);
      expect(burnResult.value.batches.length).toBeGreaterThanOrEqual(2);

      const firstBytes = Buffer.from(burnResult.value.batches[0]?.transactionBase64 ?? "", "base64");

      expect(firstBytes.length).toBeLessThanOrEqual(PACKET_DATA_SIZE);
      expect(firstBytes.includes(TOKEN_IX_BURN_CHECKED)).toBe(true);
      expect(firstBytes.includes(TOKEN_IX_CLOSE_ACCOUNT)).toBe(true);
    }
  });

  test("scans SPL & Token-2022 accounts via RPC, enforces JWT owner (blocks IDOR), prepares batch proposals, and wires AI Chat & Voice tools", async () => {
    const wallet = createSignedKeypair();
    const emptyAta = makeFakePubkey(201);
    const dustAta = makeFakePubkey(202);
    const frozenAta = makeFakePubkey(203);
    const wsolAta = makeFakePubkey(204);
    const withheldToken22Ata = makeFakePubkey(205);

    const mockUpstream = Bun.serve({
      port: 0,
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);

        if (req.method === "POST" && url.pathname === "/") {
          const parsed = rpcRequestSchema.safeParse(await req.json());

          if (!parsed.success) {
            return Response.json({ error: "invalid_rpc" }, { status: 400 });
          }

          if (parsed.data.method === "getLatestBlockhash") {
            return Response.json({
              jsonrpc: "2.0",
              id: 1,
              result: {
                context: { slot: 1 },
                value: { blockhash: RECENT_BLOCKHASH, lastValidBlockHeight: 100 },
              },
            });
          }

          if (parsed.data.method === "getTokenAccountsByOwner") {
            const filterParsed = programIdFilterSchema.safeParse(parsed.data.params?.[1]);

            const programId = filterParsed.success ? filterParsed.data.programId : "";

            if (programId === SPL_TOKEN_PROGRAM_ID) {
              return Response.json({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  value: [
                    {
                      pubkey: emptyAta,
                      account: {
                        lamports: STANDARD_ATA_RENT_LAMPORTS,
                        owner: SPL_TOKEN_PROGRAM_ID,
                        data: {
                          parsed: {
                            type: "account",
                            info: {
                              mint: DUST_MINT_B,
                              owner: wallet.publicKey,
                              state: "initialized",
                              tokenAmount: { amount: "0", decimals: 6, uiAmount: 0 },
                            },
                          },
                        },
                      },
                    },
                    {
                      pubkey: dustAta,
                      account: {
                        lamports: STANDARD_ATA_RENT_LAMPORTS,
                        owner: SPL_TOKEN_PROGRAM_ID,
                        data: {
                          parsed: {
                            type: "account",
                            info: {
                              mint: BONK_MINT,
                              owner: wallet.publicKey,
                              state: "initialized",
                              tokenAmount: { amount: "100000", decimals: 5, uiAmount: 1 },
                            },
                          },
                        },
                      },
                    },
                    {
                      pubkey: frozenAta,
                      account: {
                        lamports: STANDARD_ATA_RENT_LAMPORTS,
                        owner: SPL_TOKEN_PROGRAM_ID,
                        data: {
                          parsed: {
                            type: "account",
                            info: {
                              mint: DUST_MINT_A,
                              owner: wallet.publicKey,
                              state: "frozen",
                              tokenAmount: { amount: "50", decimals: 2, uiAmount: 0.5 },
                            },
                          },
                        },
                      },
                    },
                    {
                      pubkey: wsolAta,
                      account: {
                        lamports: STANDARD_ATA_RENT_LAMPORTS,
                        owner: SPL_TOKEN_PROGRAM_ID,
                        data: {
                          parsed: {
                            type: "account",
                            info: {
                              mint: SOL_MINT_ADDRESS,
                              owner: wallet.publicKey,
                              state: "initialized",
                              tokenAmount: { amount: "10000000", decimals: 9, uiAmount: 0.01 },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              });
            }

            if (programId === TOKEN_2022_PROGRAM_ID) {
              return Response.json({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  value: [
                    {
                      pubkey: withheldToken22Ata,
                      account: {
                        lamports: STANDARD_ATA_RENT_LAMPORTS,
                        owner: TOKEN_2022_PROGRAM_ID,
                        data: {
                          parsed: {
                            type: "account",
                            info: {
                              mint: DUST_MINT_A,
                              owner: wallet.publicKey,
                              state: "initialized",
                              tokenAmount: { amount: "0", decimals: 6, uiAmount: 0 },
                              extensions: [
                                {
                                  extension: "transferFeeAmount",
                                  state: { withheldAmount: "50" },
                                },
                              ],
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              });
            }
          }
        }

        return Response.json({ jsonrpc: "2.0", id: 1, result: { value: [] } });
      },
    });

    const baseHref = mockUpstream.url.href.replace(/\/+$/u, "");

    const envResult = parseEnvironment({
      APP_ENV: "test",
      PORT: "0",
      HOST: "127.0.0.1",
      PUBLIC_BASE_URL: "http://127.0.0.1:3000",
      SOLANA_RPC_PRIMARY_URL: baseHref,
      SOLANA_RPC_FALLBACK_URL: baseHref,
      COINGECKO_API_BASE_URL: `${baseHref}/api/v3`,
      COINGECKO_API_KEY: "CG-cleanup-test-key",
      JUPITER_API_BASE_URL: baseHref,
      JUPITER_API_KEY: "jup_test_key",
      PHOENIX_API_BASE_URL: baseHref,
      JWT_ACCESS_SECRET: "a_very_long_test_access_secret_key_for_otaku_32_bytes_plus",
      RPC_TOKEN_SECRET: "a_very_long_test_rpc_token_secret_for_otaku_32_bytes_plus",
      SOLANA_WEBHOOK_SECRET: "a_very_long_test_solana_webhook_secret_32_bytes_minimum",
    });

    expect(envResult.ok).toBe(true);

    if (!envResult.ok) {
      await mockUpstream.stop(true);

      return;
    }

    const config = envResult.value;
    const clock = new ManualClock();
    const logger = new StructuredJsonLogger(() => {});
    const cache = new InMemoryKeyValueCache(clock);
    const rateLimiter = new InMemoryRateLimiter(clock);
    const idempotencyStore = new InMemoryIdempotencyStore(clock);
    const revocationStore = new InMemoryAccessTokenRevocationStore(clock);
    const walletStore = new InMemoryWalletAndReferralStore();

    const accessTokenService = new JwtAccessService(
      {
        secret: config.jwtAccessSecret,
        issuer: config.jwtIssuer,
        audience: config.jwtAudience,
        ttlSeconds: config.accessTokenTtlSeconds,
      },
      clock,
    );

    const rpcUpstream = new HttpSolanaRpcUpstream(config.solanaRpc, logger);

    const authService = new AuthApplicationService({
      policy: {
        siwsDomain: config.siwsDomain,
        publicBaseUrl: config.publicBaseUrl,
        challengeTtlSeconds: config.challengeTtlSeconds,
        refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
      },
      clock,
      nonceStore: new InMemoryChallengeNonceStore(clock),
      revocationStore,
      walletRepository: walletStore,
      signatureVerifier: new WebCryptoEd25519Verifier(),
      accessTokenService,
      tokenMaterial: new CryptoTokenMaterialGenerator(),
      auditSink: { onAuthFailure() {}, onRefreshTokenReuseDetected() {} },
    });

    const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);
    const marketClient = new CoinGeckoAndJupiterMarketClient(config.coingecko, config.jupiter, logger);

    const portfolioService = new PortfolioApplicationService({
      holdingsGateway: heliusClient,
      priceGateway: marketClient,
      nftCollectionGateway: marketClient,
      historyGateway: heliusClient,
      domainResolver: new OnChainSnsDomainResolver(rpcUpstream, logger),
      snapshotRepository: walletStore,
      webhookRegistry: walletStore,
      cache,
      clock,
      logger,
      profileRepository: walletStore,
    });

    const cleanupService = new TokenCleanupApplicationService({
      cleanupGateway: new SolanaRpcTokenCleanupGateway(rpcUpstream),
      portfolioService,
    });

    const marketService = new MarketDiscoveryApplicationService({
      gateway: marketClient,
      cache,
      logger,
      fxRateResolver: portfolioService,
    });

    const tokenIntelligence = new CoinGeckoHeliusTokenIntelligenceClient(
      config.coingecko,
      config.jupiter,
      rpcUpstream,
      logger,
      mockUpstream.url.origin,
    );

    const aiChatService = new AiChatApplicationService({
      modelProvider: {
        async resolveModel() {
          return err(AppError.internal("Model not configured in cleanup test"));
        },
      },
      maxSteps: 4,
      chatRepository: new InMemoryChatHistoryRepository(),
      memoryRepository: new InMemoryAiMemoryRepository(),
      portfolioService,
      marketService,
      tokenIntelligence,
      cleanupService,
      rateLimiter,
      clock,
      logger,
    });

    const apiServer = createApiServer({
      config,
      logger,
      checkReadiness: new CheckReadinessUseCase([]),
      phase1: {
        authService,
        referralService: new ReferralApplicationService({
          referralRepository: walletStore,
          cache,
        }),
        accessTokenService,
        revocationStore,
        rateLimiter,
        idempotencyStore,
      },
      trading: {
        portfolioService,
        cleanupService,
        aiChatService,
      },
    });

    try {
      const chRes = await fetch(new URL("/api/v1/auth/challenge", apiServer.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicKey: wallet.publicKey }),
      });

      const chJson = authChallengeEnvelopeSchema.parse(await chRes.json());

      const regRes = await fetch(new URL("/api/v1/wallet/register", apiServer.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: wallet.publicKey,
          signature: wallet.signMessage(chJson.challenge.message),
          message: chJson.challenge.message,
          nonce: chJson.challenge.nonce,
        }),
      });

      const accessToken = registerEnvelopeSchema.parse(await regRes.json()).accessToken;

      // 1. Scan accounts via HTTP GET
      const scanRes = await fetch(new URL("/api/v1/wallet/cleanup/accounts?mode=all", apiServer.url), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      expect(scanRes.status).toBe(200);
      const scanned = scanEnvelopeSchema.parse(await scanRes.json());

      expect(scanned.emptyAccountCount).toBe(1);
      expect(scanned.burnableAccountCount).toBe(1);
      // Only eligible empty accounts are preselected — never burnable non-zero tokens!
      expect(scanned.card.selectedAccounts).toEqual([emptyAta]);

      // 2. Reject unowned / foreign ATA (OWASP A01 IDOR protection)
      const idorRes = await fetch(new URL("/api/v1/wallet/cleanup/prepare", apiServer.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "cleanup-idor-1",
        },
        body: JSON.stringify({
          mode: "close_empty",
          tokenAccounts: [FOREIGN_ATA],
        }),
      });

      expect(idorRes.status).toBe(400);

      // 3. Prepare burn_and_close for explicit dust token account + idempotent replay check
      const burnBody = JSON.stringify({
        mode: "burn_and_close",
        tokenAccounts: [emptyAta, dustAta],
      });

      const prepRes = await fetch(new URL("/api/v1/wallet/cleanup/prepare", apiServer.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "cleanup-prep-1",
        },
        body: burnBody,
      });

      expect(prepRes.status).toBe(200);
      const prepared = prepareEnvelopeSchema.parse(await prepRes.json());

      expect(prepared.mode).toBe("burn_and_close");
      expect(prepared.totalAccounts).toBe(2);
      expect(prepared.card.status).toBe("ready");
      expect(prepared.proposals.length).toBe(1);
      expect(prepared.proposals[0]?.kind).toBe("token_cleanup");

      // Idempotent conflict check (different payload with same key -> 409)
      const conflictRes = await fetch(new URL("/api/v1/wallet/cleanup/prepare", apiServer.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "cleanup-prep-1",
        },
        body: JSON.stringify({
          mode: "close_empty",
          tokenAccounts: [emptyAta],
        }),
      });

      expect(conflictRes.status).toBe(409);

      // 4. Shared Chat + Voice AI tools emit loading, card, and txProposal
      const loadingEvents: CardLoadingContract[] = [];
      const cards: OtakuCardContract[] = [];
      const proposals: AssistantTxProposal[] = [];

      const executors = createOtakuToolExecutors({
        walletId: "w_cleanup_ai",
        publicKey: wallet.publicKey,
        memoryRepository: new InMemoryAiMemoryRepository(),
        portfolioService,
        marketService,
        tokenIntelligence,
        cleanupService,
        rateLimiter,
        onCardLoading: (ev) => loadingEvents.push(ev),
        onPreliminaryCard: (card) => cards.push(card),
        onTransactionProposal: (prop) => proposals.push(prop),
        clock,
        logger,
      });

      const scanToolOut = await executors.scanWalletTokenAccounts({ mode: "all" });

      expect(scanToolOut.ok).toBe(true);
      expect(loadingEvents[0]?.cardType).toBe("token_cleanup");
      expect(cards[0]?.type).toBe("token_cleanup");

      const prepToolOut = await executors.prepareTokenCleanupTransaction({
        mode: "close_empty",
        tokenAccounts: [emptyAta],
      });

      expect(prepToolOut.ok).toBe(true);
      expect(proposals.length).toBe(1);
      expect(proposals[0]?.kind).toBe("token_cleanup");

      const voiceKit = createOtakuVoiceToolKit({
        walletId: "w_cleanup_voice",
        publicKey: wallet.publicKey,
        memoryRepository: new InMemoryAiMemoryRepository(),
        portfolioService,
        marketService,
        tokenIntelligence,
        cleanupService,
        rateLimiter,
        clock,
        logger,
      });

      expect(voiceKit.definitions.length).toBe(48);

      const voiceScan = await voiceKit.execute(
        "scanWalletTokenAccounts",
        JSON.stringify({ mode: "empty" }),
      );

      expect(voiceScan.ok).toBe(true);

      const voicePrep = await voiceKit.execute(
        "prepareTokenCleanupTransaction",
        JSON.stringify({ mode: "close_empty", tokenAccounts: [emptyAta] }),
      );

      expect(voicePrep.ok).toBe(true);
      expect(voicePrep.txProposal?.kind).toBe("token_cleanup");
    } finally {
      await apiServer.stop(true);
      await mockUpstream.stop(true);
    }
  });
});
