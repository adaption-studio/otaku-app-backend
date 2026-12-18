export type NewsCategory = "all" | "crypto" | "business" | "world";

export type KolTier = "tier1" | "tier2" | "tier3";

export type KolTierFilter = "all" | KolTier;

export interface CuratedNewsAccount {
  readonly handle: string;
  readonly category: "crypto" | "business" | "world";
}

export interface CuratedKolAccount {
  readonly handle: string;
  readonly name: string;
  readonly tier: KolTier;
  readonly category: string;
}

export const CRYPTO_NEWS_ACCOUNTS: readonly CuratedNewsAccount[] = [
  { handle: "WatcherGuru", category: "crypto" },
  { handle: "Cointelegraph", category: "crypto" },
  { handle: "coindesk", category: "crypto" },
  { handle: "MessariCrypto", category: "crypto" },
  { handle: "TheBlock__", category: "crypto" },
  { handle: "AltcoinDaily", category: "crypto" },
];

export const BUSINESS_NEWS_ACCOUNTS: readonly CuratedNewsAccount[] = [
  { handle: "CNBC", category: "business" },
  { handle: "WSJMarkets", category: "business" },
  { handle: "zerohedge", category: "business" },
  { handle: "Stocktwits", category: "business" },
  { handle: "MarketWatch", category: "business" },
  { handle: "WhaleInsider", category: "business" },
  { handle: "barronsonline", category: "business" },
];

export const WORLD_NEWS_ACCOUNTS: readonly CuratedNewsAccount[] = [
  { handle: "FoxNews", category: "world" },
  { handle: "CNN", category: "world" },
  { handle: "BBCBreaking", category: "world" },
];

export const ALL_CURATED_NEWS_ACCOUNTS: readonly CuratedNewsAccount[] = [
  ...CRYPTO_NEWS_ACCOUNTS,
  ...BUSINESS_NEWS_ACCOUNTS,
  ...WORLD_NEWS_ACCOUNTS,
];

export const SOLANA_KOL_ACCOUNTS: readonly CuratedKolAccount[] = [
  { handle: "toly", name: "Anatoly Yakovenko", tier: "tier1", category: "Founder / Ecosystem" },
  { handle: "mert", name: "Mert Mumtaz", tier: "tier1", category: "Infra / Ecosystem" },
  { handle: "armaniferrante", name: "Armani Ferrante", tier: "tier1", category: "Founder / Backpack" },
  { handle: "WEREMEOW", name: "Meow", tier: "tier1", category: "Jupiter Co-Founder" },
  { handle: "FrankDeGods", name: "Frank", tier: "tier1", category: "NFT Founder" },
  { handle: "blknoiz06", name: "Ansem", tier: "tier1", category: "Top Trader / Memecoins" },
  { handle: "l00mdart", name: "Loomdart", tier: "tier1", category: "Macro / Trader" },
  { handle: "KoroushAK", name: "Koroush", tier: "tier1", category: "Trader / Educator" },
  { handle: "Tradermayne", name: "Trader Mayne", tier: "tier1", category: "Trader" },
  { handle: "AltcoinGordon", name: "Altcoin Gordon", tier: "tier1", category: "Altcoin Trader" },
  { handle: "Cevo", name: "CryptoCevo", tier: "tier2", category: "Trader" },
  { handle: "Trader_Jibon", name: "Trader J", tier: "tier2", category: "Trader" },
  { handle: "Chaseeb_", name: "Chase", tier: "tier2", category: "Trader" },
  { handle: "solbigbrain", name: "BigBrain", tier: "tier2", category: "Solana Commentary" },
  { handle: "kakarot_sol", name: "Kakarot", tier: "tier2", category: "Trader" },
  { handle: "RexyzSol", name: "Rexyz", tier: "tier2", category: "Trader" },
  { handle: "0xBlockBard", name: "BlockBard", tier: "tier2", category: "Trader" },
  { handle: "0x_sabin", name: "Sabin", tier: "tier2", category: "Trader" },
  { handle: "thecoinperspective", name: "The Coin Perspective", tier: "tier2", category: "Macro / Metrics" },
  { handle: "DegenNews", name: "Degen News", tier: "tier2", category: "Ecosystem Coverage" },
  { handle: "memelord_sol", name: "Memelord", tier: "tier3", category: "Memecoin Trader" },
  { handle: "CryptoYodaSol", name: "Crypto Yoda", tier: "tier3", category: "Trader" },
  { handle: "DegenAlpha_", name: "Degen Alpha", tier: "tier3", category: "Alpha Caller" },
  { handle: "TheSolCollector", name: "Sol Collector", tier: "tier3", category: "NFT / Trader" },
  { handle: "WifStaker", name: "WIF Staker", tier: "tier3", category: "Memecoin Trader" },
  { handle: "SolanaWhale", name: "Solana Whale", tier: "tier3", category: "Whale Tracking" },
  { handle: "AlphaHoundSol", name: "Alpha Hound", tier: "tier3", category: "Alpha Caller" },
  { handle: "SolanaSniper", name: "Solana Sniper", tier: "tier3", category: "Sniper / Trader" },
  { handle: "CryptoTony_", name: "Crypto Tony", tier: "tier3", category: "Trader" },
  { handle: "TrendSetterSol", name: "TrendSetter", tier: "tier3", category: "Trader" },
];
