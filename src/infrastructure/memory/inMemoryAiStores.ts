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
import type { JsonObject, JsonValue } from "@/shared/json.ts";
import { none, some, type Option } from "@/shared/result.ts";

export class InMemoryChatHistoryRepository implements ChatHistoryRepository {
  readonly #sessions = new Map<string, ChatSessionRecord>();
  readonly #messagesByChat = new Map<string, ChatMessageRecord[]>();

  async createSession(input: {
    readonly id: string;
    readonly walletId: string;
    readonly title: string;
    readonly now: Date;
  }): Promise<ChatSessionRecord> {
    const record: ChatSessionRecord = {
      id: input.id,
      walletId: input.walletId,
      title: input.title,
      createdAt: input.now,
      updatedAt: input.now,
    };

    this.#sessions.set(record.id, record);
    this.#messagesByChat.set(record.id, []);

    return record;
  }

  async listSessions(input: {
    readonly walletId: string;
    readonly limit: number;
    readonly beforeUpdatedAt?: Date | undefined;
  }): Promise<ChatSessionsPage> {
    const matching: ChatSessionRecord[] = [];

    for (const session of this.#sessions.values()) {
      if (session.walletId !== input.walletId) {
        continue;
      }

      if (
        input.beforeUpdatedAt !== undefined &&
        session.updatedAt.getTime() >= input.beforeUpdatedAt.getTime()
      ) {
        continue;
      }

      matching.push(session);
    }

    matching.sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime());

    const hasMore = matching.length > input.limit;
    const sessions = matching.slice(0, input.limit);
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
    const session = this.#sessions.get(input.chatId);

    if (session === undefined || session.walletId !== input.walletId) {
      return none();
    }

    const all = this.#messagesByChat.get(input.chatId) ?? [];
    const filtered: ChatMessageRecord[] = [];

    for (const msg of all) {
      if (
        input.beforeCreatedAt !== undefined &&
        msg.createdAt.getTime() >= input.beforeCreatedAt.getTime()
      ) {
        continue;
      }

      filtered.push(msg);
    }

    const hasMore = filtered.length > input.limit;
    const slice = filtered.slice(Math.max(0, filtered.length - input.limit));
    const oldest = slice[0];

    return some({
      session,
      messages: slice,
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
    const session = this.#sessions.get(input.chatId);

    if (session === undefined || session.walletId !== input.walletId) {
      return none();
    }

    const list = this.#messagesByChat.get(input.chatId) ?? [];
    const outcomes: SyncedChatMessageOutcome[] = [];

    for (const msg of input.messages) {
      const existingIdx = list.findIndex((item) => item.localId === msg.localId);

      if (existingIdx >= 0) {
        const existing = list[existingIdx];

        if (existing !== undefined) {
          list[existingIdx] = {
            ...existing,
            contentText: msg.contentText,
            contentParts: msg.contentParts,
          };
          outcomes.push({
            localId: existing.localId,
            serverId: existing.id,
            createdAt: existing.createdAt,
          });
        }
      } else {
        const serverId = Bun.randomUUIDv7();

        list.push({
          id: serverId,
          chatId: input.chatId,
          localId: msg.localId,
          role: msg.role,
          contentText: msg.contentText,
          contentParts: msg.contentParts,
          createdAt: input.now,
        });
        outcomes.push({
          localId: msg.localId,
          serverId,
          createdAt: input.now,
        });
      }
    }

    this.#messagesByChat.set(input.chatId, list);
    this.#sessions.set(input.chatId, { ...session, updatedAt: input.now });

    return some(outcomes);
  }

  async updateSessionTitle(
    walletId: string,
    chatId: string,
    title: string,
    now: Date,
  ): Promise<void> {
    const session = this.#sessions.get(chatId);

    if (session === undefined || session.walletId !== walletId) {
      return;
    }

    this.#sessions.set(chatId, { ...session, title, updatedAt: now });
  }

  async deleteSession(walletId: string, chatId: string): Promise<boolean> {
    const session = this.#sessions.get(chatId);

    if (session === undefined || session.walletId !== walletId) {
      return false;
    }

    this.#sessions.delete(chatId);
    this.#messagesByChat.delete(chatId);

    return true;
  }

  async searchMessages(input: {
    readonly walletId: string;
    readonly query: string;
    readonly limit: number;
  }): Promise<readonly ChatSearchHitRecord[]> {
    const needle = input.query.trim().toLowerCase();

    if (needle.length === 0) {
      return [];
    }

    const hits: ChatSearchHitRecord[] = [];

    for (const session of this.#sessions.values()) {
      if (session.walletId !== input.walletId) {
        continue;
      }

      const list = this.#messagesByChat.get(session.id) ?? [];

      for (const msg of list) {
        if (!msg.contentText.toLowerCase().includes(needle)) {
          continue;
        }

        hits.push({
          chatId: session.id,
          chatTitle: session.title,
          messageId: msg.id,
          role: msg.role,
          contentText: msg.contentText.slice(0, 400),
          createdAt: msg.createdAt,
        });
      }
    }

    hits.sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());

    return hits.slice(0, Math.max(1, Math.min(25, Math.trunc(input.limit))));
  }
}

export class InMemoryAiMemoryRepository implements AiMemoryRepository {
  readonly #store = new Map<string, Map<string, JsonValue>>();

  async getAll(walletId: string): Promise<JsonObject> {
    const map = this.#store.get(walletId);

    return map === undefined ? {} : Object.fromEntries(map);
  }

  async setKey(walletId: string, key: string, value: JsonValue): Promise<void> {
    let map = this.#store.get(walletId);

    if (map === undefined) {
      map = new Map<string, JsonValue>();
      this.#store.set(walletId, map);
    }

    map.set(key, value);
  }

  async deleteKey(walletId: string, key: string): Promise<boolean> {
    const map = this.#store.get(walletId);

    return map === undefined ? false : map.delete(key);
  }

  async clearAll(walletId: string): Promise<void> {
    this.#store.delete(walletId);
  }
}
