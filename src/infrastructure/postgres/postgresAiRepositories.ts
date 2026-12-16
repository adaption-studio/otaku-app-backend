import type { SQL } from "bun";
import { z } from "zod";

import type {
  AiMemoryRepository,
  ChatHistoryPage,
  ChatHistoryRepository,
  ChatMessageRecord,
  ChatSearchHitRecord,
  ChatSessionRecord,
  ChatSessionsPage,
  SyncChatMessageInput,
  SyncedChatMessageOutcome,
} from "@/domain/ai/ports.ts";
import { jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";
import { none, some, type Option } from "@/shared/result.ts";

const sessionRowSchema = z.object({
  id: z.string(),
  wallet_id: z.string(),
  title: z.string(),
  created_at: z.union([z.date(), z.string()]),
  updated_at: z.union([z.date(), z.string()]),
});

const messageRowSchema = z.object({
  id: z.string(),
  chat_id: z.string(),
  local_id: z.string(),
  role: z.enum(["user", "assistant", "system"]),
  content_text: z.string(),
  content_parts: z.union([z.string(), z.array(jsonValueSchema)]),
  created_at: z.union([z.date(), z.string()]),
});

const memoryRowSchema = z.object({
  memory_key: z.string(),
  memory_value: jsonValueSchema,
});

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function mapSessionRow(row: z.infer<typeof sessionRowSchema>): ChatSessionRecord {
  return {
    id: row.id,
    walletId: row.wallet_id,
    title: row.title,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function parseContentParts(raw: string | readonly JsonValue[]): readonly JsonValue[] {
  const stringCheck = z.string().safeParse(raw);

  if (!stringCheck.success) {
    const arrayCheck = z.array(jsonValueSchema).safeParse(raw);

    return arrayCheck.success ? arrayCheck.data : [];
  }

  try {
    const parsed = z.array(jsonValueSchema).safeParse(JSON.parse(stringCheck.data));

    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export class PostgresChatHistoryRepository implements ChatHistoryRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async createSession(input: {
    readonly id: string;
    readonly walletId: string;
    readonly title: string;
    readonly now: Date;
  }): Promise<ChatSessionRecord> {
    const sql = this.#sql;

    const rows = await sql`
      insert into ai_chat_sessions (id, wallet_id, title, created_at, updated_at)
      values (${input.id}, ${input.walletId}, ${input.title}, ${input.now}, ${input.now})
      returning id, wallet_id, title, created_at, updated_at
    `;

    const parsed = z.array(sessionRowSchema).min(1).parse(rows);
    const first = parsed[0];

    if (first === undefined) {
      throw new Error("Failed to insert ai_chat_sessions row.");
    }

    return mapSessionRow(first);
  }

  async listSessions(input: {
    readonly walletId: string;
    readonly limit: number;
    readonly beforeUpdatedAt?: Date | undefined;
  }): Promise<ChatSessionsPage> {
    const sql = this.#sql;
    const fetchLimit = input.limit + 1;

    const rows = input.beforeUpdatedAt !== undefined
      ? await sql`
          select id, wallet_id, title, created_at, updated_at
          from ai_chat_sessions
          where wallet_id = ${input.walletId}
            and updated_at < ${input.beforeUpdatedAt}
          order by updated_at desc
          limit ${fetchLimit}
        `
      : await sql`
          select id, wallet_id, title, created_at, updated_at
          from ai_chat_sessions
          where wallet_id = ${input.walletId}
          order by updated_at desc
          limit ${fetchLimit}
        `;

    const parsed = z.array(sessionRowSchema).parse(rows);
    const hasMore = parsed.length > input.limit;
    const slice = parsed.slice(0, input.limit);
    const sessions: ChatSessionRecord[] = [];

    for (const row of slice) {
      sessions.push(mapSessionRow(row));
    }

    const last = sessions[sessions.length - 1];

    return {
      sessions,
      nextCursor: hasMore && last !== undefined ? some(last.updatedAt.toISOString()) : none(),
      hasMore,
    };
  }

  async getSessionHistory(input: {
    readonly walletId: string;
    readonly chatId: string;
    readonly limit: number;
    readonly beforeCreatedAt?: Date | undefined;
  }): Promise<Option<ChatHistoryPage>> {
    const sql = this.#sql;

    const sessionRows = await sql`
      select id, wallet_id, title, created_at, updated_at
      from ai_chat_sessions
      where id = ${input.chatId}
        and wallet_id = ${input.walletId}
      limit 1
    `;

    const parsedSessions = z.array(sessionRowSchema).parse(sessionRows);
    const sessionRow = parsedSessions[0];

    if (sessionRow === undefined) {
      return none();
    }

    const fetchLimit = input.limit + 1;

    const msgRows = input.beforeCreatedAt !== undefined
      ? await sql`
          select id, chat_id, local_id, role, content_text, content_parts, created_at
          from ai_chat_messages
          where chat_id = ${input.chatId}
            and wallet_id = ${input.walletId}
            and created_at < ${input.beforeCreatedAt}
          order by created_at desc
          limit ${fetchLimit}
        `
      : await sql`
          select id, chat_id, local_id, role, content_text, content_parts, created_at
          from ai_chat_messages
          where chat_id = ${input.chatId}
            and wallet_id = ${input.walletId}
          order by created_at desc
          limit ${fetchLimit}
        `;

    const parsedMsgs = z.array(messageRowSchema).parse(msgRows);
    const hasMore = parsedMsgs.length > input.limit;
    const pageSlice = parsedMsgs.slice(0, input.limit).reverse();
    const messages: ChatMessageRecord[] = [];

    for (const row of pageSlice) {
      messages.push({
        id: row.id,
        chatId: row.chat_id,
        localId: row.local_id,
        role: row.role,
        contentText: row.content_text,
        contentParts: parseContentParts(row.content_parts),
        createdAt: toDate(row.created_at),
      });
    }

    const oldest = messages[0];

    return some({
      session: mapSessionRow(sessionRow),
      messages,
      nextCursor: hasMore && oldest !== undefined ? some(oldest.createdAt.toISOString()) : none(),
      hasMore,
    });
  }

  async syncMessages(input: {
    readonly walletId: string;
    readonly chatId: string;
    readonly messages: readonly SyncChatMessageInput[];
    readonly now: Date;
  }): Promise<Option<readonly SyncedChatMessageOutcome[]>> {
    const sql = this.#sql;

    const sessionRows = await sql`
      select id from ai_chat_sessions
      where id = ${input.chatId}
        and wallet_id = ${input.walletId}
      limit 1
    `;

    if (z.array(z.object({ id: z.string() })).parse(sessionRows).length === 0) {
      return none();
    }

    const outcomes: SyncedChatMessageOutcome[] = [];

    await sql.begin(async (tx) => {
      for (const msg of input.messages) {
        const serverId = Bun.randomUUIDv7();
        const partsJson = JSON.stringify(msg.contentParts);

        const inserted = await tx`
          insert into ai_chat_messages (
            id, chat_id, wallet_id, local_id, role, content_text, content_parts, created_at
          )
          values (
            ${serverId},
            ${input.chatId},
            ${input.walletId},
            ${msg.localId},
            ${msg.role},
            ${msg.contentText},
            ${partsJson}::jsonb,
            ${input.now}
          )
          on conflict (chat_id, local_id) do update set
            content_text = excluded.content_text,
            content_parts = excluded.content_parts
          returning id, local_id, created_at
        `;

        const row = z
          .array(
            z.object({
              id: z.string(),
              local_id: z.string(),
              created_at: z.union([z.date(), z.string()]),
            }),
          )
          .min(1)
          .parse(inserted)[0];

        if (row !== undefined) {
          outcomes.push({
            localId: row.local_id,
            serverId: row.id,
            createdAt: toDate(row.created_at),
          });
        }
      }

      await tx`
        update ai_chat_sessions
        set updated_at = ${input.now}
        where id = ${input.chatId}
          and wallet_id = ${input.walletId}
      `;
    });

    return some(outcomes);
  }

  async updateSessionTitle(
    walletId: string,
    chatId: string,
    title: string,
    now: Date,
  ): Promise<void> {
    const sql = this.#sql;

    await sql`
      update ai_chat_sessions
      set title = ${title}, updated_at = ${now}
      where id = ${chatId}
        and wallet_id = ${walletId}
    `;
  }

  async deleteSession(walletId: string, chatId: string): Promise<boolean> {
    const sql = this.#sql;

    const rows = await sql`
      delete from ai_chat_sessions
      where id = ${chatId}
        and wallet_id = ${walletId}
      returning id
    `;

    return z.array(z.object({ id: z.string() })).parse(rows).length > 0;
  }

  async searchMessages(input: {
    readonly walletId: string;
    readonly query: string;
    readonly limit: number;
  }): Promise<readonly ChatSearchHitRecord[]> {
    const sql = this.#sql;
    const escaped = input.query.trim().replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");

    if (escaped.length === 0) {
      return [];
    }

    const pattern = `%${escaped}%`;
    const boundedLimit = Math.max(1, Math.min(25, Math.trunc(input.limit)));

    const rows = await sql`
      select
        m.id as message_id,
        m.chat_id,
        s.title as chat_title,
        m.role,
        m.content_text,
        m.created_at
      from ai_chat_messages m
      inner join ai_chat_sessions s
        on s.id = m.chat_id
        and s.wallet_id = m.wallet_id
      where m.wallet_id = ${input.walletId}
        and m.content_text ilike ${pattern} escape '\\'
      order by m.created_at desc
      limit ${boundedLimit}
    `;

    const parsed = z
      .array(
        z.object({
          message_id: z.string(),
          chat_id: z.string(),
          chat_title: z.string(),
          role: z.enum(["user", "assistant", "system"]),
          content_text: z.string(),
          created_at: z.union([z.date(), z.string()]),
        }),
      )
      .parse(rows);

    const hits: ChatSearchHitRecord[] = [];

    for (const row of parsed) {
      hits.push({
        chatId: row.chat_id,
        chatTitle: row.chat_title,
        messageId: row.message_id,
        role: row.role,
        contentText: row.content_text.slice(0, 400),
        createdAt: toDate(row.created_at),
      });
    }

    return hits;
  }
}

export class PostgresAiMemoryRepository implements AiMemoryRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async getAll(walletId: string): Promise<JsonObject> {
    const sql = this.#sql;

    const rows = await sql`
      select memory_key, memory_value
      from ai_user_memory
      where wallet_id = ${walletId}
      order by memory_key asc
    `;

    const parsed = z.array(memoryRowSchema).parse(rows);
    const entries: [string, JsonValue][] = [];

    for (const row of parsed) {
      entries.push([row.memory_key, row.memory_value]);
    }

    return Object.fromEntries(entries);
  }

  async setKey(walletId: string, key: string, value: JsonValue, now: Date): Promise<void> {
    const sql = this.#sql;
    const serialized = JSON.stringify(value);

    await sql`
      insert into ai_user_memory (wallet_id, memory_key, memory_value, updated_at)
      values (${walletId}, ${key}, ${serialized}::jsonb, ${now})
      on conflict (wallet_id, memory_key) do update set
        memory_value = excluded.memory_value,
        updated_at = excluded.updated_at
    `;
  }

  async deleteKey(walletId: string, key: string): Promise<boolean> {
    const sql = this.#sql;

    const rows = await sql`
      delete from ai_user_memory
      where wallet_id = ${walletId}
        and memory_key = ${key}
      returning memory_key
    `;

    return z.array(z.object({ memory_key: z.string() })).parse(rows).length > 0;
  }

  async clearAll(walletId: string): Promise<void> {
    const sql = this.#sql;

    await sql`
      delete from ai_user_memory
      where wallet_id = ${walletId}
    `;
  }
}
