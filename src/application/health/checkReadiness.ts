import type {
  DependencyProbe,
  ProbeReportItem,
  ReadinessReport,
} from "@/domain/health/ports.ts";

export class CheckReadinessUseCase {
  readonly #probes: readonly DependencyProbe[];

  constructor(probes: readonly DependencyProbe[]) {
    this.#probes = probes;
  }

  async execute(): Promise<ReadinessReport> {
    const reports = await Promise.all(
      this.#probes.map(async (probe): Promise<ProbeReportItem> => {
        const startedAt = performance.now();
        const outcome = await probe.checkHealth();

        if (outcome.ok) {
          return {
            name: probe.name,
            healthy: true,
            latencyMs: outcome.value.latencyMs,
          };
        }

        return {
          name: probe.name,
          healthy: false,
          latencyMs: Math.round(performance.now() - startedAt),
          failureReason: outcome.error,
        };
      }),
    );

    const ready = reports.every((report) => report.healthy);

    return {
      ready,
      dependencies: reports,
    };
  }
}
