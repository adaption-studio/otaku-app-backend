import { S3Client } from "bun";

import type { S3StorageConfig } from "@/config/environment.ts";
import type {
  AvatarObjectStorage,
  AvatarPresignRequest,
  UploadedAvatarMetadata,
} from "@/domain/profile/ports.ts";
import { none, some, type Option } from "@/shared/result.ts";

export class CloudflareR2AvatarStorage implements AvatarObjectStorage {
  readonly #client: S3Client;
  readonly #publicCdnUrl: string;

  constructor(config: S3StorageConfig) {
    this.#client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    });
    this.#publicCdnUrl = config.publicCdnUrl.replace(/\/+$/u, "");
  }

  presignUploadUrl(request: AvatarPresignRequest): string {
    return this.#client.presign(request.objectKey, {
      method: "PUT",
      expiresIn: request.expiresInSeconds,
      type: request.contentType,
    });
  }

  async inspectUploadedObject(objectKey: string): Promise<UploadedAvatarMetadata> {
    const exists = await this.#client.exists(objectKey);

    if (!exists) {
      return { exists: false, sizeBytes: 0 };
    }

    const sizeBytes = await this.#client.size(objectKey);

    return { exists: true, sizeBytes };
  }

  async deleteObject(objectKey: string): Promise<void> {
    await this.#client.delete(objectKey);
  }

  buildPublicUrl(objectKey: string): string {
    return `${this.#publicCdnUrl}/${objectKey}`;
  }

  extractOwnedObjectKey(publicUrl: string, walletId: string): Option<string> {
    const prefix = `${this.#publicCdnUrl}/`;

    if (!publicUrl.startsWith(prefix)) {
      return none();
    }

    const candidateKey = publicUrl.slice(prefix.length);
    const ownedPrefix = `avatars/${walletId}/`;

    if (!candidateKey.startsWith(ownedPrefix)) {
      return none();
    }

    return some(candidateKey);
  }
}
