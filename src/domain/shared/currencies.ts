import { none, some, type Option } from "@/shared/result.ts";

export type DisplayCurrencyCode =
  | "USD"
  | "SOL"
  | "EUR"
  | "GBP"
  | "JPY"
  | "NGN"
  | "INR"
  | "BRL"
  | "VND"
  | "PHP"
  | "PKR";

export interface DisplayCurrencySpec {
  readonly code: DisplayCurrencyCode;
  readonly symbol: string;
  readonly coingeckoKey: string;
  readonly fractionDigits: number;
}

export const SUPPORTED_DISPLAY_CURRENCIES: readonly DisplayCurrencySpec[] = [
  { code: "USD", symbol: "$", coingeckoKey: "usd", fractionDigits: 2 },
  { code: "SOL", symbol: "◎", coingeckoKey: "sol", fractionDigits: 4 },
  { code: "EUR", symbol: "€", coingeckoKey: "eur", fractionDigits: 2 },
  { code: "GBP", symbol: "£", coingeckoKey: "gbp", fractionDigits: 2 },
  { code: "JPY", symbol: "¥", coingeckoKey: "jpy", fractionDigits: 0 },
  { code: "NGN", symbol: "₦", coingeckoKey: "ngn", fractionDigits: 2 },
  { code: "INR", symbol: "₹", coingeckoKey: "inr", fractionDigits: 2 },
  { code: "BRL", symbol: "R$", coingeckoKey: "brl", fractionDigits: 2 },
  { code: "VND", symbol: "₫", coingeckoKey: "vnd", fractionDigits: 0 },
  { code: "PHP", symbol: "₱", coingeckoKey: "php", fractionDigits: 2 },
  { code: "PKR", symbol: "₨", coingeckoKey: "pkr", fractionDigits: 2 },
];

export const FIAT_COINGECKO_VS_CURRENCIES = "usd,eur,gbp,jpy,ngn,inr,brl,vnd,php,pkr";

const SPEC_BY_CODE = new Map<string, DisplayCurrencySpec>(
  SUPPORTED_DISPLAY_CURRENCIES.map((spec) => [spec.code, spec]),
);

export function isSupportedDisplayCurrency(raw: string): boolean {
  return SPEC_BY_CODE.has(raw.trim().toUpperCase());
}

export function parseDisplayCurrencyCode(raw: string): Option<DisplayCurrencyCode> {
  const spec = SPEC_BY_CODE.get(raw.trim().toUpperCase());

  return spec !== undefined ? some(spec.code) : none();
}

export function resolveDisplayCurrencySpec(raw: string | undefined): DisplayCurrencySpec {
  const fallback = SUPPORTED_DISPLAY_CURRENCIES[0];

  if (fallback === undefined) {
    throw new Error("SUPPORTED_DISPLAY_CURRENCIES must not be empty.");
  }

  if (raw === undefined) {
    return fallback;
  }

  return SPEC_BY_CODE.get(raw.trim().toUpperCase()) ?? fallback;
}

export function formatCurrencyAmount(amount: number, spec: DisplayCurrencySpec): string {
  const safe = Number.isFinite(amount) ? amount : 0;

  return `${spec.symbol}${safe.toFixed(spec.fractionDigits)}`;
}

export function roundCurrencyAmount(amount: number, spec: DisplayCurrencySpec): number {
  const safe = Number.isFinite(amount) ? amount : 0;

  return Number(safe.toFixed(spec.fractionDigits));
}
