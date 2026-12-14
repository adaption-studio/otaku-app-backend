export const DEFAULT_USER_AVATARS: readonly string[] = [
  "https://mksgmowfilwndzebojup.supabase.co/storage/v1/object/public/profile/p1.png",
  "https://mksgmowfilwndzebojup.supabase.co/storage/v1/object/public/profile/p2.png",
  "https://mksgmowfilwndzebojup.supabase.co/storage/v1/object/public/profile/p3.png",
  "https://mksgmowfilwndzebojup.supabase.co/storage/v1/object/public/profile/p4.png",
  "https://mksgmowfilwndzebojup.supabase.co/storage/v1/object/public/profile/p5.png",
  "https://mksgmowfilwndzebojup.supabase.co/storage/v1/object/public/profile/p6.png",
];

export function pickDefaultAvatarUrl(): string {
  const bytes = new Uint8Array(1);

  crypto.getRandomValues(bytes);
  const index = (bytes[0] ?? 0) % DEFAULT_USER_AVATARS.length;

  return DEFAULT_USER_AVATARS[index] ?? DEFAULT_USER_AVATARS[0] ?? "";
}

export function pickDeterministicDefaultAvatarUrl(seed: string): string {
  let hash = 0;

  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }

  const index = hash % DEFAULT_USER_AVATARS.length;

  return DEFAULT_USER_AVATARS[index] ?? DEFAULT_USER_AVATARS[0] ?? "";
}
