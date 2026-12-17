import { z } from "zod";

import type { KeyValueCache } from "@/domain/shared/ports.ts";
import type { TriggerSessionRecord, TriggerSessionStore } from "@/domain/trigger/ports.ts";
import { none, some, type Option } from "@/shared/result.ts";

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const KEY_DOMAIN_PREFIX = "otaku:jupiter-trigger-v2:session:v1:";

const sessionRecordSchema = z.object({
  accessToken: z.string().min(10),
  refreshToken: z.string().min(10),
  expiresAtMs: z.number().finite().positive(),
  vaultPubkey: z.string().min(32).max(44),
  publicKey: z.string().min(32).max(44),
});

const encryptedEnvelopeSchema = z.object({
  v: z.literal(1),
  iv: z.string().min(16),
  ct: z.string().min(16),
});

function sessionCacheKey(walletId: string): string {
  return `trigger:v2:session:${walletId}`;
}

function draftCacheKey(walletId: string, requestId: string): string {
  return `trigger:v2:draft:${walletId}:${requestId}`;
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const material = new TextEncoder().encode(`${KEY_DOMAIN_PREFIX}${secret}`);
  const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(material));

  return await crypto.subtle.importKey(
    "raw",
    digest,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Stores per-wallet Jupiter Trigger V2 JWT/refresh tokens in Redis encrypted at rest
 * with AES-256-GCM (random 96-bit IV per write). Drafts are single-use and wallet-scoped.
 */
export class EncryptedTriggerSessionStore implements TriggerSessionStore {
  readonly #cache: KeyValueCache;
  readonly #keyPromise: Promise<CryptoKey>;

  constructor(cache: KeyValueCache, encryptionSecret: string) {
    this.#cache = cache;
    this.#keyPromise = deriveAesKey(encryptionSecret);
  }

  async readSession(walletId: string): Promise<Option<TriggerSessionRecord>> {
    const key = sessionCacheKey(walletId);
    const cached = await this.#cache.readString(key);

    if (!cached.present) {
      return none();
    }

    try {
      const envParsed = encryptedEnvelopeSchema.safeParse(JSON.parse(cached.value));

      if (!envParsed.success) {
        await this.#cache.remove(key);

        return none();
      }

      const ivBytes = Uint8Array.from(Buffer.from(envParsed.data.iv, "base64"));
      const ctBytes = Uint8Array.from(Buffer.from(envParsed.data.ct, "base64"));

      if (ivBytes.byteLength !== 12 || ctBytes.byteLength < 16) {
        await this.#cache.remove(key);

        return none();
      }

      const aesKey = await this.#keyPromise;

      const plaintextBuf = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: ivBytes },
        aesKey,
        ctBytes,
      );

      const decoded = new TextDecoder().decode(plaintextBuf);
      const recordParsed = sessionRecordSchema.safeParse(JSON.parse(decoded));

      if (!recordParsed.success) {
        await this.#cache.remove(key);

        return none();
      }

      return some(recordParsed.data);
    } catch {
      await this.#cache.remove(key);

      return none();
    }
  }

  async writeSession(walletId: string, session: TriggerSessionRecord): Promise<void> {
    const validated = sessionRecordSchema.parse(session);
    const aesKey = await this.#keyPromise;
    const ivBytes = new Uint8Array(12);

    crypto.getRandomValues(ivBytes);
    const plainBytes = Uint8Array.from(new TextEncoder().encode(JSON.stringify(validated)));

    const cipherBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: ivBytes },
      aesKey,
      plainBytes,
    );

    const envelope = JSON.stringify({
      v: 1,
      iv: Buffer.from(ivBytes).toString("base64"),
      ct: Buffer.from(new Uint8Array(cipherBuf)).toString("base64"),
    });

    await this.#cache.writeString({
      key: sessionCacheKey(walletId),
      value: envelope,
      ttlSeconds: SESSION_TTL_SECONDS,
    });
  }

  async clearSession(walletId: string): Promise<void> {
    await this.#cache.remove(sessionCacheKey(walletId));
  }

  async savePendingOrderDraft(input: {
    readonly walletId: string;
    readonly requestId: string;
    readonly draftJson: string;
    readonly ttlSeconds: number;
  }): Promise<void> {
    await this.#cache.writeString({
      key: draftCacheKey(input.walletId, input.requestId),
      value: input.draftJson,
      ttlSeconds: Math.max(60, Math.min(3_600, Math.trunc(input.ttlSeconds))),
    });
  }

  async consumePendingOrderDraft(walletId: string, requestId: string): Promise<Option<string>> {
    const key = draftCacheKey(walletId, requestId);
    const cached = await this.#cache.readString(key);

    if (!cached.present) {
      return none();
    }

    await this.#cache.remove(key);

    return cached;
  }
}
