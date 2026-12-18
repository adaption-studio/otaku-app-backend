import { z } from "zod";

import { jsonObjectSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";

export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  readonly level: LogLevel;
  readonly event: string;
  readonly requestId?: string | undefined;
  readonly statusCode?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly detail?: string | undefined;
  readonly context?: JsonObject | undefined;
}

export interface Logger {
  info(entry: Omit<LogEntry, "level">): void;
  warn(entry: Omit<LogEntry, "level">): void;
  error(entry: Omit<LogEntry, "level">): void;
}

interface SerializedLogRecord {
  timestamp: string;
  level: LogLevel;
  event: string;
  message: string;
  requestId?: string;
  statusCode?: number;
  durationMs?: number;
  detail?: string;
  context?: JsonObject;
}

const BEARER_REDACTION_PATTERN = /Bearer\s+[A-Za-z0-9._~+/-]+=*/giu;

const BASIC_REDACTION_PATTERN = /Basic\s+[A-Za-z0-9._~+/-]+=*/giu;

const PROTOCOL_TOKEN_PATTERN = /otaku\.[A-Za-z0-9._~+/-]+=*/giu;

const QUERY_SECRET_PATTERN = /([?&](?:[\w-]*api[-_]?key|token|secret)=)[^&\s]+/giu;

const SENSITIVE_KEY_PATTERN = /(?:secret|token|password|authorization|apikey|privatekey|mnemonic|seed)/iu;

const stringScalarSchema = z.string();

export function redactSensitiveText(text: string): string {
  return text
    .replaceAll(BEARER_REDACTION_PATTERN, "Bearer [REDACTED]")
    .replaceAll(BASIC_REDACTION_PATTERN, "Basic [REDACTED]")
    .replaceAll(PROTOCOL_TOKEN_PATTERN, "otaku.[REDACTED]")
    .replaceAll(QUERY_SECRET_PATTERN, "$1[REDACTED]");
}

function redactJsonObject(record: JsonObject, depth: number): JsonObject {
  const sanitized: { [key: string]: JsonValue } = {};

  for (const [key, entryValue] of Object.entries(record)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = "[REDACTED]";
      continue;
    }

    sanitized[key] = redactJsonValue(entryValue, depth + 1);
  }

  return sanitized;
}

function redactJsonValue(value: JsonValue, depth = 0): JsonValue {
  if (depth > 6) {
    return "[MAX_DEPTH]";
  }

  const strCheck = stringScalarSchema.safeParse(value);

  if (strCheck.success) {
    return redactSensitiveText(strCheck.data);
  }

  if (Array.isArray(value)) {
    const items: JsonValue[] = [];

    for (const element of value) {
      items.push(redactJsonValue(element, depth + 1));
    }

    return items;
  }

  const objCheck = jsonObjectSchema.safeParse(value);

  if (objCheck.success) {
    return redactJsonObject(objCheck.data, depth);
  }

  return value;
}

export class StructuredJsonLogger implements Logger {
  readonly #sink: (serializedLine: string) => void;

  constructor(sink: (serializedLine: string) => void = (line) => console.log(line)) {
    this.#sink = sink;
  }

  info(entry: Omit<LogEntry, "level">): void {
    this.#write({ ...entry, level: "info" });
  }

  warn(entry: Omit<LogEntry, "level">): void {
    this.#write({ ...entry, level: "warn" });
  }

  error(entry: Omit<LogEntry, "level">): void {
    this.#write({ ...entry, level: "error" });
  }

  #write(entry: LogEntry): void {
    const redactedDetail = entry.detail !== undefined ? redactSensitiveText(entry.detail) : undefined;

    const record: SerializedLogRecord = {
      timestamp: new Date().toISOString(),
      level: entry.level,
      event: entry.event,
      message: redactedDetail !== undefined ? `${entry.event}: ${redactedDetail}` : entry.event,
    };

    if (entry.requestId !== undefined) {
      record.requestId = entry.requestId;
    }

    if (entry.statusCode !== undefined) {
      record.statusCode = entry.statusCode;
    }

    if (entry.durationMs !== undefined) {
      record.durationMs = entry.durationMs;
    }

    if (redactedDetail !== undefined) {
      record.detail = redactedDetail;
    }

    if (entry.context !== undefined) {
      record.context = redactJsonObject(entry.context, 0);
    }

    this.#sink(JSON.stringify(record));
  }
}
