import { z } from "zod";

import type {
  AccessTokenRevocationStore,
  ChallengeNonceStore,
  StoredChallenge,
} from "@/domain/auth/ports.ts";
import type { RedisCommandDriver } from "@/infrastructure/redis/redisDriver.ts";
import { none, some, type Option } from "@/shared/result.ts";

const storedChallengeSchema = z.object({
  nonce: z.string().min(16),
  publicKey: z.string().min(32).max(44),
  timestamp: z.number().int().positive(),
  expiresAtIso: z.string().min(1),
  message: z.string().min(1),
});

export class RedisChallengeNonceStore implements ChallengeNonceStore {
  readonly #redis: RedisCommandDriver;

  constructor(redis: RedisCommandDriver) {
    this.#redis = redis;
  }

  async saveChallenge(challenge: StoredChallenge, ttlSeconds: number): Promise<void> {
    await this.#redis.set(
      this.#keyForNonce(challenge.nonce),
      JSON.stringify(challenge),
      "EX",
      Math.max(1, Math.floor(ttlSeconds)),
    );
  }

  async consumeChallenge(nonce: string): Promise<Option<StoredChallenge>> {
    const raw = await this.#redis.getdel(this.#keyForNonce(nonce));

    if (raw === null) {
      return none();
    }

    try {
      const parsed = storedChallengeSchema.safeParse(JSON.parse(raw));

      if (!parsed.success) {
        return none();
      }

      return some(parsed.data);
    } catch {
      return none();
    }
  }

  #keyForNonce(nonce: string): string {
    return `auth:nonce:${nonce}`;
  }
}

export class RedisAccessTokenRevocationStore implements AccessTokenRevocationStore {
  readonly #redis: RedisCommandDriver;

  constructor(redis: RedisCommandDriver) {
    this.#redis = redis;
  }

  async revokeTokenId(tokenId: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) {
      return;
    }

    await this.#redis.set(
      this.#keyForToken(tokenId),
      "1",
      "EX",
      Math.max(1, Math.ceil(ttlSeconds)),
    );
  }

  async isTokenRevoked(tokenId: string): Promise<boolean> {
    return await this.#redis.exists(this.#keyForToken(tokenId));
  }

  #keyForToken(tokenId: string): string {
    return `auth:revoked-jti:${tokenId}`;
  }
}
