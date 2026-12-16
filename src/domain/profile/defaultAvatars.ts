const LEGACY_SUPABASE_DEFAULT_AVATAR_PATTERN =
  /^https:\/\/mksgmowfilwndzebojup\.supabase\.co\/storage\/v1\/object\/public\/profile\/p([1-6])\.png$/u;

export const DEFAULT_USER_AVATARS: readonly string[] = [
  "https://mobile-app.otakufinance.trade/avatars/default/p1.png",
  "https://mobile-app.otakufinance.trade/avatars/default/p2.png",
  "https://mobile-app.otakufinance.trade/avatars/default/p3.png",
  "https://mobile-app.otakufinance.trade/avatars/default/p4.png",
  "https://mobile-app.otakufinance.trade/avatars/default/p5.png",
  "https://mobile-app.otakufinance.trade/avatars/default/p6.png",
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

export function normalizeAvatarUrl(rawUrl: string | undefined, seed: string): string {
  const trimmed = rawUrl?.trim() ?? "";

  if (trimmed.length === 0) {
    return pickDeterministicDefaultAvatarUrl(seed);
  }

  const legacyMatch = LEGACY_SUPABASE_DEFAULT_AVATAR_PATTERN.exec(trimmed);

  if (legacyMatch !== null) {
    const slot = Number(legacyMatch[1]) - 1;

    return DEFAULT_USER_AVATARS[slot] ?? pickDeterministicDefaultAvatarUrl(seed);
  }

  try {
    const parsed = new URL(trimmed);

    if (parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return pickDeterministicDefaultAvatarUrl(seed);
  }

  return pickDeterministicDefaultAvatarUrl(seed);
}
