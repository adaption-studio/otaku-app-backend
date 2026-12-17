import { z } from "zod";

import type { YieldXyzConfig } from "@/config/environment.ts";
import type {
  EnterYieldCommand,
  ExitYieldCommand,
  ListSolanaYieldsQuery,
  ManageYieldCommand,
  SolanaYieldBalancePosition,
  SolanaYieldOpportunity,
  SolanaYieldPendingAction,
  SolanaYieldToken,
  SolanaYieldValidator,
  YieldActionPrepared,
  YieldMechanicsType,
  YieldSubmittedHashResult,
  YieldTransactionStep,
  YieldXyzGateway,
} from "@/domain/yield/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema, type JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const UPSTREAM_TIMEOUT_MS = 12_000;

const MIN_SOLANA_TX_BYTES = 32;

const MAX_SOLANA_TX_BYTES = 12_288;

const HEX_PATTERN = /^[0-9a-fA-F]+$/u;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

const rawTokenSchema = z.object({
  symbol: z.string().default("SOL"),
  name: z.string().default("Solana"),
  address: z.string().default(""),
  decimals: z.number().int().min(0).max(18).default(9),
  logoURI: z.string().nullable().optional(),
  network: z.string().default("solana"),
});

const rawRewardRateSchema = z.object({
  total: z.union([z.number(), z.string()]).default(0),
  rateType: z.string().default("APY"),
});

const rawYieldDtoSchema = z.object({
  id: z.string().min(1),
  network: z.string().default("solana"),
  providerId: z.string().default("yield"),
  token: rawTokenSchema.nullable().optional(),
  tokens: z.array(rawTokenSchema).optional(),
  inputTokens: z.array(rawTokenSchema).optional(),
  outputToken: rawTokenSchema.nullable().optional(),
  rewardRate: rawRewardRateSchema.nullable().optional(),
  statistics: z
    .object({
      tvlUsd: z.union([z.string(), z.number()]).nullable().optional(),
      tvl: z.union([z.string(), z.number()]).nullable().optional(),
    })
    .nullable()
    .optional(),
  status: z
    .object({
      enter: z.boolean().default(true),
      exit: z.boolean().default(true),
    })
    .nullable()
    .optional(),
  metadata: z
    .object({
      name: z.string().default(""),
      logoURI: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      underMaintenance: z.boolean().optional(),
      deprecated: z.boolean().optional(),
    })
    .nullable()
    .optional(),
  mechanics: z
    .object({
      type: z.string().default("staking"),
      requiresValidatorSelection: z.boolean().optional(),
      rewardSchedule: z.string().default("epoch"),
      rewardClaiming: z.string().default("auto"),
      cooldownPeriod: z.object({ seconds: z.number().nullable().optional() }).nullable().optional(),
      warmupPeriod: z.object({ seconds: z.number().nullable().optional() }).nullable().optional(),
    })
    .nullable()
    .optional(),
});

const rawYieldListSchema = z.object({
  items: z.array(rawYieldDtoSchema).default([]),
});

const rawValidatorDtoSchema = z.object({
  address: z.string().min(1),
  name: z.string().default(""),
  logoURI: z.string().nullable().optional(),
  rewardRate: rawRewardRateSchema.nullable().optional(),
  commission: z.union([z.number(), z.string()]).nullable().optional(),
  tvlUsd: z.union([z.string(), z.number()]).nullable().optional(),
  preferred: z.boolean().optional(),
  minimumStake: z.union([z.string(), z.number()]).nullable().optional(),
});

const rawValidatorListSchema = z.object({
  items: z.array(rawValidatorDtoSchema).default([]),
});

const rawPendingActionSchema = z.object({
  intent: z.string().default(""),
  type: z.string().min(1),
  passthrough: z.string().min(1),
  amount: z.union([z.string(), z.number()]).nullable().optional(),
});

const rawBalanceDtoSchema = z.object({
  address: z.string().default(""),
  type: z.string().default("active"),
  amount: z.union([z.string(), z.number()]).default("0"),
  amountUsd: z.union([z.string(), z.number()]).nullable().optional(),
  isEarning: z.boolean().optional(),
  date: z.string().nullable().optional(),
  token: rawTokenSchema.nullable().optional(),
  validator: z
    .object({
      address: z.string().optional(),
      name: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  pendingActions: z.array(rawPendingActionSchema).default([]),
});

const rawAggregateBalancesSchema = z.object({
  items: z
    .array(
      z.object({
        yieldId: z.string().min(1),
        balances: z.array(rawBalanceDtoSchema).default([]),
        rewardRate: rawRewardRateSchema.nullable().optional(),
      }),
    )
    .default([]),
});

const rawTransactionDtoSchema = z.object({
  id: z.string().min(1),
  title: z.string().default("Sign Transaction"),
  description: z.string().nullable().optional(),
  network: z.string().default("solana"),
  status: z.string().default("WAITING_FOR_SIGNATURE"),
  type: z.string().default("TRANSACTION"),
  hash: z.string().nullable().optional(),
  unsignedTransaction: z.string().nullable().optional(),
  stepIndex: z.number().int().min(0).default(0),
  error: z.string().nullable().optional(),
});

const rawActionDtoSchema = z.object({
  id: z.string().min(1),
  type: z.string().default("ENTER"),
  yieldId: z.string().min(1),
  address: z.string().default(""),
  amount: z.union([z.string(), z.number()]).nullable().optional(),
  amountUsd: z.union([z.string(), z.number()]).nullable().optional(),
  transactions: z.array(rawTransactionDtoSchema).default([]),
});

const upstreamErrorSchema = z.object({
  message: z.string().optional(),
  error: z.string().optional(),
  detail: z.string().optional(),
});

function parseFiniteNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    return null;
  }

  return parsed;
}

function normalizeRewardRatePct(rawTotal: string | number | undefined): number {
  const num = parseFiniteNumber(rawTotal) ?? 0;

  // Yield.xyz Earn returns rewardRate.total as decimal ratio (e.g. 0.072 = 7.2%).
  if (Math.abs(num) <= 2) {
    return Number((num * 100).toFixed(4));
  }

  return Number(num.toFixed(4));
}

function normalizeCommissionPct(rawCommission: string | number | null | undefined): number | null {
  const num = parseFiniteNumber(rawCommission);

  if (num === null) {
    return null;
  }

  if (num >= 0 && num <= 1) {
    return Number((num * 100).toFixed(2));
  }

  return Number(num.toFixed(2));
}

function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  const trimmed = raw.trim();

  if (!trimmed.startsWith("https://")) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);

    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function normalizeMechanicsType(rawType: string): YieldMechanicsType {
  switch (rawType.trim().toLowerCase()) {
    case "staking":
      return "staking";
    case "restaking":
      return "restaking";
    case "lending":
      return "lending";
    case "vault":
      return "vault";
    case "liquid-staking":
    case "liquid_staking":
      return "liquid-staking";
    default:
      return "other";
  }
}

function mapToken(raw: z.infer<typeof rawTokenSchema> | null | undefined): SolanaYieldToken | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  return {
    symbol: raw.symbol,
    name: raw.name,
    address: raw.address,
    decimals: raw.decimals,
    logoUri: safeHttpsUrl(raw.logoURI),
    network: raw.network,
  };
}

function mapYieldDto(raw: z.infer<typeof rawYieldDtoSchema>): SolanaYieldOpportunity {
  const inputTokenRaw = raw.inputTokens?.[0] ?? raw.token ?? raw.tokens?.[0] ?? null;
  const tvlRaw = raw.statistics?.tvlUsd ?? raw.statistics?.tvl ?? null;

  return {
    id: raw.id,
    name: raw.metadata?.name || raw.id,
    providerId: raw.providerId,
    network: raw.network,
    mechanicsType: normalizeMechanicsType(raw.mechanics?.type ?? "staking"),
    apyPct: normalizeRewardRatePct(raw.rewardRate?.total),
    rateType: raw.rewardRate?.rateType ?? "APY",
    tvlUsd: parseFiniteNumber(tvlRaw),
    canEnter: raw.status?.enter ?? true,
    canExit: raw.status?.exit ?? true,
    requiresValidatorSelection: raw.mechanics?.requiresValidatorSelection ?? false,
    rewardSchedule: raw.mechanics?.rewardSchedule ?? "epoch",
    rewardClaiming: raw.mechanics?.rewardClaiming ?? "auto",
    cooldownSeconds: raw.mechanics?.cooldownPeriod?.seconds ?? null,
    warmupSeconds: raw.mechanics?.warmupPeriod?.seconds ?? null,
    logoUri: safeHttpsUrl(raw.metadata?.logoURI),
    description: raw.metadata?.description ?? null,
    inputToken: mapToken(inputTokenRaw),
    outputToken: mapToken(raw.outputToken),
  };
}

export function normalizeSolanaUnsignedTxToBase64(raw: string): Result<string, AppError> {
  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return err(AppError.upstream("Yield.xyz returned an empty Solana unsigned transaction."));
  }

  let bytes: Buffer;

  if (HEX_PATTERN.test(trimmed) && trimmed.length % 2 === 0) {
    bytes = Buffer.from(trimmed, "hex");
  } else if (BASE64_PATTERN.test(trimmed)) {
    bytes = Buffer.from(trimmed, "base64");
  } else {
    return err(AppError.upstream("Yield.xyz returned an unrecognized Solana transaction encoding."));
  }

  if (bytes.byteLength < MIN_SOLANA_TX_BYTES || bytes.byteLength > MAX_SOLANA_TX_BYTES) {
    return err(
      AppError.upstream("Yield.xyz Solana transaction payload exceeded allowed security bounds."),
    );
  }

  return ok(bytes.toString("base64"));
}

function mapActionDto(raw: z.infer<typeof rawActionDtoSchema>): Result<YieldActionPrepared, AppError> {
  const sortedRawSteps = [...raw.transactions].sort((a, b) => a.stepIndex - b.stepIndex);
  const steps: YieldTransactionStep[] = [];

  for (const step of sortedRawSteps) {
    if (step.status.toUpperCase() === "SKIPPED") {
      continue;
    }

    const unsigned = step.unsignedTransaction?.trim() ?? "";

    if (unsigned.length === 0) {
      continue;
    }

    const normalized = normalizeSolanaUnsignedTxToBase64(unsigned);

    if (!normalized.ok) {
      return normalized;
    }

    steps.push({
      id: step.id,
      title: step.title,
      description: step.description ?? null,
      type: step.type,
      status: step.status,
      stepIndex: step.stepIndex,
      unsignedTransactionBase64: normalized.value,
    });
  }

  if (steps.length === 0) {
    return err(AppError.upstream("Yield.xyz returned no signable Solana transactions for this action."));
  }

  return ok({
    actionId: raw.id,
    actionType: raw.type,
    yieldId: raw.yieldId,
    address: raw.address,
    amount: raw.amount !== null && raw.amount !== undefined ? String(raw.amount) : null,
    amountUsd: parseFiniteNumber(raw.amountUsd),
    transactions: steps,
  });
}

function buildSanitizedUpstreamError(status: number, bodyText: string): AppError {
  try {
    const rawParsed = upstreamErrorSchema.safeParse(JSON.parse(bodyText));

    if (rawParsed.success) {
      const msg = rawParsed.data.message ?? rawParsed.data.error ?? rawParsed.data.detail;

      if (msg !== undefined && msg.trim().length > 0) {
        return AppError.upstream(`Yield provider rejected request (${status}): ${msg.trim().slice(0, 180)}`);
      }
    }
  } catch {
    // Non-JSON upstream error body; fall through to generic message.
  }

  return AppError.upstream(`Yield provider returned HTTP ${status}.`);
}

function normalizeUpstreamFilterType(rawType: string): string {
  const clean = rawType.trim().toLowerCase();

  return clean === "liquid-staking" ? "liquid_staking" : clean;
}

export type YieldFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class HttpYieldXyzGateway implements YieldXyzGateway {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #logger: Logger;
  readonly #fetchFn: YieldFetchFn;

  constructor(config: YieldXyzConfig, logger: Logger, fetchFn: YieldFetchFn = fetch) {
    this.#baseUrl = config.apiBaseUrl.replace(/\/+$/u, "");
    this.#apiKey = config.apiKey.trim();
    this.#logger = logger;
    this.#fetchFn = fetchFn;
  }

  async listSolanaYields(
    query: ListSolanaYieldsQuery,
  ): Promise<Result<readonly SolanaYieldOpportunity[], AppError>> {
    const search = new URLSearchParams({ network: "solana" });
    search.set("limit", String(query.limit ?? 20));

    if (query.offset !== undefined && query.offset > 0) {
      search.set("offset", String(query.offset));
    }

    if (query.type !== undefined && query.type.trim().length > 0) {
      search.set("type", normalizeUpstreamFilterType(query.type));
    }

    if (query.token !== undefined && query.token.trim().length > 0) {
      search.set("token", query.token.trim());
    }

    const res = await this.#requestJson(`/v1/yields?${search.toString()}`, { method: "GET" });

    if (!res.ok) {
      return res;
    }

    const parsed = rawYieldListSchema.safeParse(res.value);

    if (!parsed.success) {
      return err(AppError.upstream("Unexpected response from Yield.xyz yields endpoint."));
    }

    const mapped: SolanaYieldOpportunity[] = [];

    for (const item of parsed.data.items) {
      if (item.metadata?.deprecated === true || item.metadata?.underMaintenance === true) {
        continue;
      }

      if (item.network !== "solana") {
        continue;
      }

      mapped.push(mapYieldDto(item));
    }

    return ok(mapped);
  }

  async getYieldById(yieldId: string): Promise<Result<SolanaYieldOpportunity, AppError>> {
    const res = await this.#requestJson(`/v1/yields/${encodeURIComponent(yieldId)}`, {
      method: "GET",
    });

    if (!res.ok) {
      return res;
    }

    const parsed = rawYieldDtoSchema.safeParse(res.value);

    if (!parsed.success) {
      return err(AppError.upstream("Unexpected response from Yield.xyz yield detail endpoint."));
    }

    return ok(mapYieldDto(parsed.data));
  }

  async listValidators(
    yieldId: string,
    limit: number,
  ): Promise<Result<readonly SolanaYieldValidator[], AppError>> {
    const search = new URLSearchParams({
      limit: String(limit),
      preferred: "true",
    });

    const res = await this.#requestJson(
      `/v1/yields/${encodeURIComponent(yieldId)}/validators?${search.toString()}`,
      { method: "GET" },
    );

    if (!res.ok) {
      return res;
    }

    const parsed = rawValidatorListSchema.safeParse(res.value);

    if (!parsed.success) {
      return err(AppError.upstream("Unexpected response from Yield.xyz validators endpoint."));
    }

    const mapped: SolanaYieldValidator[] = [];

    for (const row of parsed.data.items) {
      mapped.push({
        address: row.address,
        name: row.name.trim().length > 0 ? row.name.trim() : `${row.address.slice(0, 6)}...`,
        logoUri: safeHttpsUrl(row.logoURI),
        apyPct: row.rewardRate !== null && row.rewardRate !== undefined
          ? normalizeRewardRatePct(row.rewardRate.total)
          : null,
        commissionPct: normalizeCommissionPct(row.commission),
        tvlUsd: parseFiniteNumber(row.tvlUsd),
        preferred: row.preferred ?? false,
        minimumStake:
          row.minimumStake !== null && row.minimumStake !== undefined
            ? String(row.minimumStake)
            : null,
      });
    }

    return ok(mapped);
  }

  async getSolanaBalances(
    address: string,
    yieldId?: string | undefined,
  ): Promise<Result<readonly SolanaYieldBalancePosition[], AppError>> {
    const singleQuery =
      yieldId !== undefined && yieldId.trim().length > 0
        ? { address, network: "solana", yieldId: yieldId.trim() }
        : { address, network: "solana" };

    const res = await this.#requestJson("/v1/yields/balances", {
      method: "POST",
      body: JSON.stringify({ queries: [singleQuery] }),
    });

    if (!res.ok) {
      return res;
    }

    const parsed = rawAggregateBalancesSchema.safeParse(res.value);

    if (!parsed.success) {
      return err(AppError.upstream("Unexpected response from Yield.xyz balances endpoint."));
    }

    const positions: SolanaYieldBalancePosition[] = [];

    for (const group of parsed.data.items) {
      const groupApy =
        group.rewardRate !== null && group.rewardRate !== undefined
          ? normalizeRewardRatePct(group.rewardRate.total)
          : null;

      for (const bal of group.balances) {
        const pendingActions: SolanaYieldPendingAction[] = [];

        for (const pending of bal.pendingActions) {
          pendingActions.push({
            intent: pending.intent,
            type: pending.type,
            passthrough: pending.passthrough,
            amount:
              pending.amount !== null && pending.amount !== undefined
                ? String(pending.amount)
                : null,
          });
        }

        const amountNum = Number(bal.amount);

        if ((!Number.isFinite(amountNum) || amountNum <= 0) && pendingActions.length === 0) {
          continue;
        }

        positions.push({
          yieldId: group.yieldId,
          yieldName: group.yieldId,
          providerId: "yield",
          balanceType: bal.type,
          amount: String(bal.amount),
          amountUsd: parseFiniteNumber(bal.amountUsd),
          apyPct: groupApy,
          isEarning: bal.isEarning ?? bal.type === "active",
          availableDate: bal.date ?? null,
          tokenSymbol: bal.token?.symbol ?? "SOL",
          tokenName: bal.token?.name ?? "Solana",
          tokenAddress: bal.token?.address ?? null,
          tokenLogoUri: safeHttpsUrl(bal.token?.logoURI),
          validatorAddress: bal.validator?.address ?? null,
          validatorName: bal.validator?.name ?? null,
          pendingActions,
        });
      }
    }

    return ok(positions);
  }

  async enterYield(command: EnterYieldCommand): Promise<Result<YieldActionPrepared, AppError>> {
    const argsBody =
      command.validatorAddress !== undefined
        ? { amount: command.amount, validatorAddress: command.validatorAddress }
        : { amount: command.amount };

    const res = await this.#requestJson("/v1/actions/enter", {
      method: "POST",
      body: JSON.stringify({
        yieldId: command.yieldId,
        address: command.address,
        arguments: argsBody,
      }),
    });

    if (!res.ok) {
      return res;
    }

    const parsed = rawActionDtoSchema.safeParse(res.value);

    if (!parsed.success) {
      return err(AppError.upstream("Unexpected response from Yield.xyz enter action endpoint."));
    }

    return mapActionDto(parsed.data);
  }

  async exitYield(command: ExitYieldCommand): Promise<Result<YieldActionPrepared, AppError>> {
    interface ExitArgsPayload {
      amount?: string;
      validatorAddress?: string;
      useInstantExecution?: boolean;
    }

    const argsBody: ExitArgsPayload = {};

    if (command.amount !== undefined) {
      argsBody.amount = command.amount;
    }

    if (command.validatorAddress !== undefined) {
      argsBody.validatorAddress = command.validatorAddress;
    }

    if (command.useInstantExecution === true) {
      argsBody.useInstantExecution = true;
    }

    const res = await this.#requestJson("/v1/actions/exit", {
      method: "POST",
      body: JSON.stringify({
        yieldId: command.yieldId,
        address: command.address,
        arguments: argsBody,
      }),
    });

    if (!res.ok) {
      return res;
    }

    const parsed = rawActionDtoSchema.safeParse(res.value);

    if (!parsed.success) {
      return err(AppError.upstream("Unexpected response from Yield.xyz exit action endpoint."));
    }

    return mapActionDto(parsed.data);
  }

  async manageYield(command: ManageYieldCommand): Promise<Result<YieldActionPrepared, AppError>> {
    const bodyPayload =
      command.amount !== undefined
        ? {
            yieldId: command.yieldId,
            address: command.address,
            action: command.action,
            passthrough: command.passthrough,
            arguments: { amount: command.amount },
          }
        : {
            yieldId: command.yieldId,
            address: command.address,
            action: command.action,
            passthrough: command.passthrough,
          };

    const res = await this.#requestJson("/v1/actions/manage", {
      method: "POST",
      body: JSON.stringify(bodyPayload),
    });

    if (!res.ok) {
      return res;
    }

    const parsed = rawActionDtoSchema.safeParse(res.value);

    if (!parsed.success) {
      return err(AppError.upstream("Unexpected response from Yield.xyz manage action endpoint."));
    }

    return mapActionDto(parsed.data);
  }

  async submitTransactionHash(
    transactionId: string,
    hash: string,
  ): Promise<Result<YieldSubmittedHashResult, AppError>> {
    const res = await this.#requestJson(
      `/v1/transactions/${encodeURIComponent(transactionId)}/submit-hash`,
      {
        method: "PUT",
        body: JSON.stringify({ hash }),
      },
    );

    if (!res.ok) {
      return res;
    }

    const parsed = rawTransactionDtoSchema.safeParse(res.value);

    if (!parsed.success) {
      return err(AppError.upstream("Unexpected response from Yield.xyz submit-hash endpoint."));
    }

    return ok({
      transactionId: parsed.data.id,
      status: parsed.data.status,
      hash: parsed.data.hash ?? hash,
    });
  }

  async #requestJson(pathAndQuery: string, init: RequestInit): Promise<Result<JsonValue, AppError>> {
    if (this.#apiKey.length === 0) {
      return err(
        AppError.upstream("Yield.xyz staking and earn integration is not configured on this server."),
      );
    }

    const targetUrl = new URL(pathAndQuery, `${this.#baseUrl}/`);

    if (targetUrl.origin !== new URL(this.#baseUrl).origin) {
      return err(AppError.validation("Invalid Yield.xyz upstream URL target."));
    }

    try {
      const response = await this.#fetchFn(targetUrl.toString(), {
        ...init,
        headers: {
          "content-type": "application/json",
          "x-api-key": this.#apiKey,
        },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      const rawText = await response.text();

      if (!response.ok) {
        this.#logger.warn({
          event: "yield_xyz.upstream_error",
          statusCode: response.status,
          detail: `path=${pathAndQuery.split("?")[0] ?? pathAndQuery}`,
        });

        return err(buildSanitizedUpstreamError(response.status, rawText));
      }

      const parsedJson = jsonValueSchema.safeParse(JSON.parse(rawText));

      if (!parsedJson.success) {
        return err(AppError.upstream("Yield.xyz returned an invalid JSON payload."));
      }

      return ok(parsedJson.data);
    } catch (error) {
      this.#logger.warn({
        event: "yield_xyz.request_failed",
        detail: error instanceof Error ? error.message : String(error),
      });

      return err(AppError.upstream("Yield.xyz upstream request failed or timed out."));
    }
  }
}
