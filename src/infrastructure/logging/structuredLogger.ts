export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  readonly level: LogLevel;
  readonly event: string;
  readonly requestId?: string | undefined;
  readonly statusCode?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly detail?: string | undefined;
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
}

const BEARER_REDACTION_PATTERN = /Bearer\s+[A-Za-z0-9._~+/-]+=*/giu;

const BASIC_REDACTION_PATTERN = /Basic\s+[A-Za-z0-9._~+/-]+=*/giu;

const PROTOCOL_TOKEN_PATTERN = /otaku\.[A-Za-z0-9._~+/-]+=*/giu;

const QUERY_SECRET_PATTERN = /([?&](?:[\w-]*api[-_]?key|token|secret)=)[^&\s]+/giu;

export function redactSensitiveText(text: string): string {
  return text
    .replaceAll(BEARER_REDACTION_PATTERN, "Bearer [REDACTED]")
    .replaceAll(BASIC_REDACTION_PATTERN, "Basic [REDACTED]")
    .replaceAll(PROTOCOL_TOKEN_PATTERN, "otaku.[REDACTED]")
    .replaceAll(QUERY_SECRET_PATTERN, "$1[REDACTED]");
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

    this.#sink(JSON.stringify(record));
  }
}
