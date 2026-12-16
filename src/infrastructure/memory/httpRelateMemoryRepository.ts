import { z } from "zod";

import type { RelateMemoryConfig } from "@/config/environment.ts";
import type {
  AgentMemoryGraphRepository,
  RecalledMemoryFact,
  RecordMemoryEpisodeInput,
} from "@/domain/ai/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const READ_TIMEOUT_MS = 4_000;

const WRITE_TIMEOUT_MS = 8_000;

const MAX_EPISODE_TEXT_CHARS = 400;

const MAX_FACT_TEXT_CHARS = 320;

const querySuccessSchema = z.object({
  data: z.object({
    fields: z.array(z.string()),
    values: z.array(z.array(jsonValueSchema)),
  }),
});

const queryErrorEnvelopeSchema = z.object({
  errors: z
    .array(
      z.object({
        code: z.string().optional(),
        message: z.string().optional(),
      }),
    )
    .optional(),
});

const stringListSchema = z.array(z.string());

function scopeKey(walletId: string, rawKey: string): string {
  return `${walletId}:${rawKey.trim().toLowerCase()}`;
}

function scopeSlot(walletId: string, rawSlot: string): string {
  const clean = rawSlot.trim().toLowerCase();

  return clean.startsWith(`${walletId}/`) ? clean : `${walletId}/${clean}`;
}

function toStringOrFallback(val: JsonValue | undefined, fallback = ""): string {
  const parsed = z.string().safeParse(val);

  return parsed.success ? parsed.data : fallback;
}

function toNumberOrZero(val: JsonValue | undefined): number {
  const parsed = z.number().safeParse(val);

  return parsed.success && Number.isFinite(parsed.data) ? parsed.data : 0;
}

function toStringArray(val: JsonValue | undefined): readonly string[] {
  const parsed = stringListSchema.safeParse(val);

  return parsed.success ? parsed.data : [];
}

function mapRelateRowsToFacts(
  fields: readonly string[],
  values: readonly (readonly JsonValue[])[],
): RecalledMemoryFact[] {
  const fieldIndex = new Map<string, number>();

  for (let i = 0; i < fields.length; i += 1) {
    const name = fields[i];

    if (name !== undefined) {
      fieldIndex.set(name, i);
    }
  }

  const col = (row: readonly JsonValue[], name: string): JsonValue | undefined => {
    const idx = fieldIndex.get(name);

    return idx === undefined ? undefined : row[idx];
  };

  const results: RecalledMemoryFact[] = [];

  for (const row of values) {
    const text = toStringOrFallback(col(row, "memory")).trim();

    if (text.length === 0) {
      continue;
    }

    results.push({
      id: toStringOrFallback(col(row, "id")),
      text,
      slot: toStringOrFallback(col(row, "slot")),
      score: toNumberOrZero(col(row, "score")),
      about: toStringArray(col(row, "about")),
      learnedFrom: toStringOrFallback(col(row, "learnedFrom"), "message"),
      recordedAt: toStringOrFallback(col(row, "recordedAt")),
      replaced: toStringArray(col(row, "replaced")),
    });
  }

  return results;
}

export class HttpRelateMemoryRepository implements AgentMemoryGraphRepository {
  readonly #config: RelateMemoryConfig;
  readonly #logger: Logger;
  readonly #queryUrl: string;
  readonly #authHeader: string | undefined;
  #schemaInitialized = false;
  #schemaPromise: Promise<Result<true, AppError>> | undefined = undefined;

  constructor(config: RelateMemoryConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger;
    this.#queryUrl = `${config.httpUrl}/db/${encodeURIComponent(config.database)}/query/v2`;
    this.#authHeader =
      config.auth.length > 0
        ? `Basic ${Buffer.from(config.auth, "utf8").toString("base64")}`
        : undefined;
  }

  async ensureSchema(): Promise<Result<true, AppError>> {
    if (this.#schemaInitialized) {
      return ok(true);
    }

    if (this.#schemaPromise !== undefined) {
      return await this.#schemaPromise;
    }

    const runner = async (): Promise<Result<true, AppError>> => {
      const statements: readonly string[] = [
        "CREATE CONSTRAINT entity_key IF NOT EXISTS FOR (e:Entity) REQUIRE e.key IS UNIQUE",
        "CREATE CONSTRAINT episode_id IF NOT EXISTS FOR (ep:Episode) REQUIRE ep.id IS UNIQUE",
        "CREATE CONSTRAINT fact_id IF NOT EXISTS FOR (f:Fact) REQUIRE f.id IS UNIQUE",
        "CREATE INDEX fact_slot IF NOT EXISTS FOR (f:Fact) ON (f.slot)",
        `CREATE VECTOR INDEX fact_embedding IF NOT EXISTS FOR (f:Fact) ON (f.embedding) WITH [f.walletId, f.closedAt] OPTIONS {indexConfig: {\`vector.dimensions\`: ${this.#config.embeddingDimensions}, \`vector.similarity_function\`: 'cosine'}}`,
      ];

      for (const statement of statements) {
        const res = await this.#executeStatement(statement, {}, WRITE_TIMEOUT_MS);

        if (!res.ok) {
          return res;
        }
      }

      this.#schemaInitialized = true;

      return ok(true);
    };

    const promise = runner().finally(() => {
      this.#schemaPromise = undefined;
    });

    this.#schemaPromise = promise;

    return await promise;
  }

  async recordEpisodeAndFacts(input: RecordMemoryEpisodeInput): Promise<Result<number, AppError>> {
    const schemaCheck = await this.ensureSchema();

    if (!schemaCheck.ok) {
      return schemaCheck;
    }

    const entityRows: JsonObject[] = [];

    for (const entity of input.entities) {
      const cleanKey = entity.key.trim().toLowerCase();

      if (cleanKey.length === 0) {
        continue;
      }

      entityRows.push({
        key: scopeKey(input.walletId, cleanKey),
        name: entity.name.trim().slice(0, 80),
        entityType: entity.entityType.trim().slice(0, 40),
      });
    }

    const episodeStatement = [
      "CREATE (ep:Episode {id: $episodeId, walletId: $walletId, session: $sessionId, kind: $kind, at: datetime($occurredAt), text: $text})",
      "WITH ep",
      "UNWIND $entities AS ent",
      "MERGE (n:Entity {key: ent.key})",
      "SET n.walletId = $walletId, n.name = ent.name, n.entityType = ent.entityType",
      "CREATE (ep)-[:MENTIONS]->(n)",
      "RETURN ep.id AS id",
    ].join(" ");

    const episodeRes = await this.#executeStatement(
      episodeStatement,
      {
        episodeId: input.episodeId,
        walletId: input.walletId,
        sessionId: input.sessionId,
        kind: input.kind,
        occurredAt: input.occurredAt.toISOString(),
        text: input.text.trim().slice(0, MAX_EPISODE_TEXT_CHARS),
        entities: entityRows,
      },
      WRITE_TIMEOUT_MS,
    );

    if (!episodeRes.ok) {
      return episodeRes;
    }

    let persistedFacts = 0;

    for (const fact of input.facts) {
      const scopedSlot = scopeSlot(input.walletId, fact.slot);
      const validAboutKeys: string[] = [];

      for (const rawAbout of fact.aboutKeys) {
        const cleanAbout = rawAbout.trim().toLowerCase();

        if (cleanAbout.length > 0) {
          validAboutKeys.push(scopeKey(input.walletId, cleanAbout));
        }
      }

      const validEmbedding =
        fact.embedding !== null && fact.embedding.length === this.#config.embeddingDimensions
          ? [...fact.embedding]
          : null;

      const writeFactStatement = [
        "MATCH (ep:Episode {id: $episodeId, walletId: $walletId})",
        validEmbedding !== null
          ? `CREATE (new:Fact {id: $factId, walletId: $walletId, slot: $slot, text: $text, validFrom: datetime($validFrom), recordedAt: ep.at, closedAt: NULL, embedding: vector($embedding, ${this.#config.embeddingDimensions}, FLOAT32)})-[:FROM]->(ep)`
          : "CREATE (new:Fact {id: $factId, walletId: $walletId, slot: $slot, text: $text, validFrom: datetime($validFrom), recordedAt: ep.at, closedAt: NULL})-[:FROM]->(ep)",
        "WITH new, ep",
        "OPTIONAL MATCH (old:Fact {walletId: $walletId, slot: $slot})",
        "WHERE old <> new AND old.closedAt IS NULL",
        "SET old.validTo = new.validFrom, old.closedAt = ep.at",
        "WITH new, collect(old) AS oldFacts",
        "FOREACH (prev IN oldFacts | CREATE (new)-[:SUPERSEDES]->(prev))",
        "WITH new",
        "UNWIND $aboutKeys AS aboutKey",
        "MATCH (e:Entity {key: aboutKey, walletId: $walletId})",
        "CREATE (new)-[:ABOUT]->(e)",
        "RETURN new.id AS id",
      ].join(" ");

      const baseParams = {
        episodeId: input.episodeId,
        walletId: input.walletId,
        factId: fact.id,
        slot: scopedSlot,
        text: fact.text.trim().slice(0, MAX_FACT_TEXT_CHARS),
        validFrom: fact.validFrom.toISOString(),
        aboutKeys: validAboutKeys,
      };

      const params: JsonObject =
        validEmbedding !== null
          ? { ...baseParams, embedding: [...validEmbedding] }
          : baseParams;

      const factRes = await this.#executeStatement(writeFactStatement, params, WRITE_TIMEOUT_MS);

      if (factRes.ok) {
        persistedFacts += 1;
      }
    }

    return ok(persistedFacts);
  }

  async closeSlot(input: {
    readonly walletId: string;
    readonly slot: string;
    readonly closedAt: Date;
  }): Promise<Result<boolean, AppError>> {
    const schemaCheck = await this.ensureSchema();

    if (!schemaCheck.ok) {
      return schemaCheck;
    }

    const scopedSlot = scopeSlot(input.walletId, input.slot);

    const statement = [
      "MATCH (f:Fact {walletId: $walletId, slot: $slot})",
      "WHERE f.closedAt IS NULL",
      "SET f.closedAt = datetime($closedAt), f.validTo = datetime($closedAt)",
      "RETURN count(f) AS closedCount",
    ].join(" ");

    const res = await this.#executeStatement(
      statement,
      {
        walletId: input.walletId,
        slot: scopedSlot,
        closedAt: input.closedAt.toISOString(),
      },
      WRITE_TIMEOUT_MS,
    );

    if (!res.ok) {
      return res;
    }

    const countVal = res.value.values[0]?.[0];

    return ok(toNumberOrZero(countVal) > 0);
  }

  async recall(input: {
    readonly walletId: string;
    readonly queryVector: readonly number[] | null;
    readonly queryText: string;
    readonly limit: number;
  }): Promise<Result<readonly RecalledMemoryFact[], AppError>> {
    const schemaCheck = await this.ensureSchema();

    if (!schemaCheck.ok) {
      return schemaCheck;
    }

    const boundedLimit = Math.max(1, Math.min(12, Math.trunc(input.limit)));

    if (
      input.queryVector !== null &&
      input.queryVector.length === this.#config.embeddingDimensions
    ) {
      const vectorStatement = [
        "MATCH (f:Fact)",
        "SEARCH f IN (VECTOR INDEX fact_embedding FOR $vector WHERE f.walletId = $walletId AND f.closedAt IS NULL LIMIT $k) SCORE AS score",
        "MATCH (f)-[:FROM]->(ep:Episode)",
        "RETURN f.id AS id, f.text AS memory, f.slot AS slot, round(score, 4) AS score,",
        "COLLECT { MATCH (f)-[:ABOUT]->(e:Entity) RETURN e.name ORDER BY e.name } AS about,",
        "ep.kind AS learnedFrom, toString(f.recordedAt) AS recordedAt,",
        "COLLECT { MATCH (f)-[:SUPERSEDES]->(old:Fact) RETURN old.text } AS replaced",
        "ORDER BY score DESC",
      ].join(" ");

      const vectorRes = await this.#executeStatement(
        vectorStatement,
        {
          walletId: input.walletId,
          vector: [...input.queryVector],
          k: boundedLimit,
        },
        READ_TIMEOUT_MS,
      );

      if (vectorRes.ok && vectorRes.value.values.length > 0) {
        return ok(mapRelateRowsToFacts(vectorRes.value.fields, vectorRes.value.values));
      }
    }

    const fallbackStatement = [
      "MATCH (f:Fact {walletId: $walletId})-[:FROM]->(ep:Episode)",
      "WHERE f.closedAt IS NULL",
      "RETURN f.id AS id, f.text AS memory, f.slot AS slot, 1.0 AS score,",
      "COLLECT { MATCH (f)-[:ABOUT]->(e:Entity) RETURN e.name ORDER BY e.name } AS about,",
      "ep.kind AS learnedFrom, toString(f.recordedAt) AS recordedAt,",
      "COLLECT { MATCH (f)-[:SUPERSEDES]->(old:Fact) RETURN old.text } AS replaced",
      "ORDER BY f.recordedAt DESC",
      "LIMIT $k",
    ].join(" ");

    const fallbackRes = await this.#executeStatement(
      fallbackStatement,
      {
        walletId: input.walletId,
        k: boundedLimit,
      },
      READ_TIMEOUT_MS,
    );

    if (!fallbackRes.ok) {
      return fallbackRes;
    }

    return ok(mapRelateRowsToFacts(fallbackRes.value.fields, fallbackRes.value.values));
  }

  async clearWalletMemory(walletId: string): Promise<Result<number, AppError>> {
    const schemaCheck = await this.ensureSchema();

    if (!schemaCheck.ok) {
      return schemaCheck;
    }

    const statement = [
      "MATCH (n {walletId: $walletId})",
      "DETACH DELETE n",
      "RETURN count(n) AS deletedCount",
    ].join(" ");

    const res = await this.#executeStatement(statement, { walletId }, WRITE_TIMEOUT_MS);

    if (!res.ok) {
      return res;
    }

    return ok(toNumberOrZero(res.value.values[0]?.[0]));
  }

  async pruneStaleMemories(input: {
    readonly maxActiveFactsPerWallet: number;
    readonly maxClosedAgeDays: number;
    readonly now: Date;
  }): Promise<Result<number, AppError>> {
    const schemaCheck = await this.ensureSchema();

    if (!schemaCheck.ok) {
      return schemaCheck;
    }

    const cutoffMs = input.now.getTime() - input.maxClosedAgeDays * 86_400_000;
    const cutoffIso = new Date(cutoffMs).toISOString();

    const pruneClosedStatement = [
      "MATCH (f:Fact)",
      "WHERE f.closedAt IS NOT NULL AND f.closedAt < datetime($cutoffIso)",
      "DETACH DELETE f",
      "RETURN count(f) AS prunedCount",
    ].join(" ");

    const pruneRes = await this.#executeStatement(
      pruneClosedStatement,
      { cutoffIso },
      WRITE_TIMEOUT_MS,
    );

    if (!pruneRes.ok) {
      return pruneRes;
    }

    return ok(toNumberOrZero(pruneRes.value.values[0]?.[0]));
  }

  async #executeStatement(
    statement: string,
    parameters: JsonObject,
    timeoutMs: number,
  ): Promise<Result<z.infer<typeof querySuccessSchema>["data"], AppError>> {
    const headers = new Headers({
      "Content-Type": "application/json",
      Accept: "application/json",
    });

    if (this.#authHeader !== undefined) {
      headers.set("Authorization", this.#authHeader);
    }

    try {
      const response = await fetch(this.#queryUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ statement, parameters }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const bodyJson = jsonValueSchema.safeParse(await response.json());

      if (!response.ok) {
        const errEnv = bodyJson.success ? queryErrorEnvelopeSchema.safeParse(bodyJson.data) : undefined;
        const firstErr = errEnv?.success ? errEnv.data.errors?.[0] : undefined;

        this.#logger.warn({
          event: "relate.query_http_error",
          statusCode: response.status,
          detail: firstErr?.code ?? "unknown_relate_error",
        });

        return err(
          AppError.upstream(
            firstErr?.message ?? `RelateDB returned HTTP ${response.status}.`,
          ),
        );
      }

      if (!bodyJson.success) {
        return err(AppError.upstream("RelateDB returned invalid JSON."));
      }

      const parsed = querySuccessSchema.safeParse(bodyJson.data);

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected RelateDB Query API v2 response envelope."));
      }

      return ok(parsed.data.data);
    } catch (error) {
      this.#logger.warn({
        event: "relate.query_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("RelateDB request timed out or failed."));
    }
  }
}
