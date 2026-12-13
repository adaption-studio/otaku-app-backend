import type {
  AvatarObjectStorage,
  AvatarPresignRequest,
  UploadedAvatarMetadata,
} from "@/domain/profile/ports.ts";
import { none, some, type Option } from "@/shared/result.ts";

export class InMemoryAvatarObjectStorage implements AvatarObjectStorage {
  readonly #publicCdnUrl: string;
  readonly #objects = new Map<string, number>();

  constructor(publicCdnUrl = "https://avatars.otakufinance.trade") {
    this.#publicCdnUrl = publicCdnUrl.replace(/\/+$/u, "");
  }

  putSimulatedObject(objectKey: string, sizeBytes: number): void {
    this.#objects.set(objectKey, sizeBytes);
  }

  hasObject(objectKey: string): boolean {
    return this.#objects.has(objectKey);
  }

  presignUploadUrl(request: AvatarPresignRequest): string {
    return `${this.#publicCdnUrl}/${request.objectKey}?X-Amz-Expires=${request.expiresInSeconds}&content-type=${encodeURIComponent(request.contentType)}`;
  }

  async inspectUploadedObject(objectKey: string): Promise<UploadedAvatarMetadata> {
    const sizeBytes = this.#objects.get(objectKey);

    if (sizeBytes === undefined) {
      return { exists: false, sizeBytes: 0 };
    }

    return { exists: true, sizeBytes };
  }

  async deleteObject(objectKey: string): Promise<void> {
    this.#objects.delete(objectKey);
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

    return candidateKey.startsWith(`avatars/${walletId}/`) ? some(candidateKey) : none();
  }
}
