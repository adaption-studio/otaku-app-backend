import type { Result } from "@/shared/result.ts";

export interface ProbeMeasurement {
  readonly latencyMs: number;
}

export interface DependencyProbe {
  readonly name: string;
  checkHealth(): Promise<Result<ProbeMeasurement, string>>;
}

export interface ProbeReportItem {
  readonly name: string;
  readonly healthy: boolean;
  readonly latencyMs: number;
  readonly failureReason?: string;
}

export interface ReadinessReport {
  readonly ready: boolean;
  readonly dependencies: readonly ProbeReportItem[];
}
