export interface CuratedDappRecord {
  readonly id: string;
  readonly slug: string;
  readonly domain: string;
  readonly url: string;
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly imageUrl: string;
  readonly icon: string;
  readonly tags: readonly string[];
  readonly isVerified: boolean;
  readonly baseRank: number;
}

export interface RankedDappView {
  readonly id: string;
  readonly slug: string;
  readonly domain: string;
  readonly url: string;
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly imageUrl: string;
  readonly icon: string;
  readonly tags: readonly string[];
  readonly isVerified: boolean;
  readonly rank: number;
  readonly visits: number;
}

export interface DappExploreSection {
  readonly type: "preferred" | "global";
  readonly label: string;
  readonly dapps: readonly RankedDappView[];
}

export interface DappCategorySummary {
  readonly id: string;
  readonly name: string;
  readonly count: number;
}

export interface DappVisitRepository {
  recordVisit(dappSlug: string): Promise<void>;
  listVisitCounts(): Promise<ReadonlyMap<string, number>>;
}
