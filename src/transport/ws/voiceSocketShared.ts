import { z } from "zod";

import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema, type JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const AUTH_PROTOCOL_PREFIX = "otaku.";

const MAX_CLIENT_VOICE_FRAME_BYTES = 2 * 1024 * 1024;

export const MAX_ATTACHMENT_TEXT_CHARS = 4_000;

export const SOLANA_VOICE_VOCABULARY: readonly string[] = [
  "Otaku",
  "Otaku Sensei",
  "Solana",
  "Seeker",
  "Seed Vault",
  "SOL",
  "USDC",
  "USDT",
  "Jupiter",
  "Phoenix",
  "Helius",
  "CoinGecko",
  "BONK",
  "WIF",
  "JUP",
  "Raydium",
  "Meteora",
  "Orca",
  "Pump.fun",
  "Perps",
  "Prediction market",
];

const clientVoiceCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("audio.append"),
    audioBase64: z.string().min(4).max(120_000),
  }),
  z.object({
    type: z.literal("text.send"),
    text: z.string().trim().min(1).max(4_000),
  }),
  z.object({
    type: z.literal("attachment.add"),
    name: z.string().trim().max(120).optional(),
    mediaType: z.string().trim().min(3).max(80),
    dataUrl: z.string().max(1_500_000).optional(),
    textContent: z.string().max(MAX_ATTACHMENT_TEXT_CHARS).optional(),
  }),
  z.object({
    type: z.literal("interrupt"),
    audioEndMs: z.number().finite().min(0).max(3_600_000).default(0),
  }),
  z.object({
    type: z.literal("vad.speech_start"),
  }),
  z.object({
    type: z.literal("vad.speech_end"),
  }),
  z.object({
    type: z.literal("ping"),
  }),
]);

export type ClientVoiceCommand = z.infer<typeof clientVoiceCommandSchema>;

export interface VoiceSocketData {
  readonly kind: "voice";
  readonly sessionId: string;
  readonly walletId: string;
  readonly walletPublicKey: string;
  readonly requestedChatId: string | undefined;
  readonly voice: string;
}

export interface AuthenticatedVoiceUpgrade {
  readonly data: VoiceSocketData;
  readonly negotiatedProtocol: string | undefined;
}

export interface ClientVoiceSocket {
  send(data: string): number;
  close(code?: number, reason?: string): void;
}

/** Transport contract shared by every voice pipeline mounted on `/api/v1/ai/voice`. */
export interface VoiceSessionHub {
  authenticateUpgrade(
    request: Request,
    requestId: string,
  ): Promise<Result<AuthenticatedVoiceUpgrade, AppError>>;
  handleOpen(ws: ClientVoiceSocket, data: VoiceSocketData): void;
  handleMessage(ws: ClientVoiceSocket, data: VoiceSocketData, rawMessage: string | Buffer): void;
  handleClose(data: VoiceSocketData): void;
  closeAll(): void;
}

export interface VoiceUpgradeAuthenticator {
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly defaultVoice: string;
}

interface ExtractedUpgradeToken {
  readonly token: string | undefined;
  readonly negotiatedProtocol: string | undefined;
}

export function sendClientEvent(ws: ClientVoiceSocket, payload: JsonValue): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Client socket already closing/closed
  }
}

/**
 * Verifies the Bearer JWT (subprotocol `otaku.<jwt>` or Authorization header),
 * rejects revoked tokens, and rate-limits session starts per wallet (OWASP A01/A06/A07).
 */
export async function authenticateVoiceUpgrade(
  auth: VoiceUpgradeAuthenticator,
  request: Request,
  requestId: string,
): Promise<Result<AuthenticatedVoiceUpgrade, AppError>> {
  const extracted = extractUpgradeToken(request);

  if (extracted.token === undefined) {
    logDenied(auth.logger, requestId, "voice_ws_missing_token");

    return err(AppError.unauthorized("Missing voice WebSocket access token."));
  }

  const verified = auth.accessTokenService.verifyAccessToken(extracted.token);

  if (!verified.ok) {
    logDenied(auth.logger, requestId, "voice_ws_invalid_token");

    return err(AppError.unauthorized("Invalid or expired voice WebSocket access token."));
  }

  if (await auth.revocationStore.isTokenRevoked(verified.value.tokenId)) {
    logDenied(auth.logger, requestId, "voice_ws_revoked_token");

    return err(AppError.unauthorized("Voice WebSocket access token has been revoked."));
  }

  const rateDecision = await auth.rateLimiter.consume({
    scopeKey: `ai:voice:${verified.value.walletId}`,
    maxRequests: 15,
    windowSeconds: 60,
  });

  if (!rateDecision.allowed) {
    auth.logger.warn({
      event: "security.rate_limited",
      requestId,
      statusCode: 429,
      detail: `voice_ws_rate_limited walletId=${verified.value.walletId}`,
    });

    return err(AppError.rateLimited("Too many voice sessions started. Please wait a moment."));
  }

  const url = new URL(request.url);

  return ok({
    negotiatedProtocol: extracted.negotiatedProtocol,
    data: {
      kind: "voice",
      sessionId: Bun.randomUUIDv7(),
      walletId: verified.value.walletId,
      walletPublicKey: verified.value.publicKey,
      requestedChatId: url.searchParams.get("chatId") ?? undefined,
      voice: resolveVoice(url.searchParams.get("voice"), auth.defaultVoice),
    },
  });
}

/** Decodes one client frame; returns an error message for invalid or oversized frames. */
export function parseClientVoiceCommand(
  rawMessage: string | Buffer,
): Result<ClientVoiceCommand, string> {
  const text = rawMessage instanceof Uint8Array ? new TextDecoder("utf-8").decode(rawMessage) : rawMessage;

  if (Buffer.byteLength(text, "utf8") > MAX_CLIENT_VOICE_FRAME_BYTES) {
    return err("Voice payload exceeds maximum allowed size.");
  }

  let decoded: JsonValue;

  try {
    const parsedJson = jsonValueSchema.safeParse(JSON.parse(text));

    if (!parsedJson.success) {
      return err("Invalid voice command frame.");
    }

    decoded = parsedJson.data;
  } catch {
    return err("Invalid voice command frame.");
  }

  const command = clientVoiceCommandSchema.safeParse(decoded);

  return command.success ? ok(command.data) : err("Invalid voice command frame.");
}

function resolveVoice(requested: string | null, defaultVoice: string): string {
  const normalized = requested?.trim().toLowerCase();

  return normalized !== undefined && /^[a-z0-9_-]{1,32}$/u.test(normalized) ? normalized : defaultVoice;
}

function logDenied(logger: Logger, requestId: string, detail: string): void {
  logger.warn({ event: "security.access_denied", requestId, statusCode: 401, detail });
}

function extractUpgradeToken(request: Request): ExtractedUpgradeToken {
  const protocolHeader = request.headers.get("sec-websocket-protocol");

  if (protocolHeader !== null) {
    for (const candidate of protocolHeader.split(",")) {
      const trimmed = candidate.trim();

      if (trimmed.startsWith(AUTH_PROTOCOL_PREFIX) && trimmed.length > AUTH_PROTOCOL_PREFIX.length) {
        return { token: trimmed.slice(AUTH_PROTOCOL_PREFIX.length), negotiatedProtocol: trimmed };
      }
    }
  }

  const authHeader = request.headers.get("authorization");

  if (authHeader !== null && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice("Bearer ".length).trim();

    if (token.length > 0) {
      return { token, negotiatedProtocol: undefined };
    }
  }

  return { token: undefined, negotiatedProtocol: undefined };
}
