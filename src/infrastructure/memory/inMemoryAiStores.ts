import type {
  AgentMemoryGraphRepository,
  AiMemoryRepository,
  ChatHistoryPage,
  ChatHistoryRepository,
  ChatMessageRecord,
  ChatSearchHitRecord,
  ChatSessionRecord,
  ChatSessionsPage,
  RecalledMemoryFact,
  RecordMemoryEpisodeInput,
  SyncChatMessageInput,
  SyncedChatMessageOutcome,
} from "@/domain/ai/ports.ts";
import { AppError } from "@/shared/errors.ts";
import type { JsonObject, JsonValue } from "@/shared/json.ts";
import { none, ok, some, type Option, type Result } from "@/shared/result.ts";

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

interface StoredGraphFact {
  readonly id: string;
  readonly walletId: string;
  readonly slot: string;
  readonly text: string;
  readonly aboutNames: readonly string[];
  readonly learnedFrom: string;
  readonly recordedAt: Date;
  readonly validFrom: Date;
  readonly embedding: readonly number[] | null;
  closedAt: Date | null;
  validTo: Date | null;
  readonly supersededIds: string[];
}

function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) {
    return 0;
  }

  let dot = 0;
  let normL = 0;
  let normR = 0;

  for (let i = 0; i < left.length; i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    dot += a * b;
    normL += a * a;
    normR += b * b;
  }

  const denom = Math.sqrt(normL) * Math.sqrt(normR);

  return denom > 0 ? dot / denom : 0;
}

export class InMemoryAgentMemoryGraphRepository implements AgentMemoryGraphRepository {
  readonly #entitiesByScopedKey = new Map<string, { readonly name: string }>();
  readonly #facts: StoredGraphFact[] = [];

  async ensureSchema(): Promise<Result<true, AppError>> {
    return ok(true);
  }

  async recordEpisodeAndFacts(input: RecordMemoryEpisodeInput): Promise<Result<number, AppError>> {
    for (const ent of input.entities) {
      const cleanKey = `${input.walletId}:${ent.key.trim().toLowerCase()}`;
      this.#entitiesByScopedKey.set(cleanKey, { name: ent.name.trim() });
    }

    let persisted = 0;

    for (const draft of input.facts) {
      const cleanSlot = draft.slot.trim().toLowerCase();

      const fullSlot = cleanSlot.startsWith(`${input.walletId}/`)
        ? cleanSlot
        : `${input.walletId}/${cleanSlot}`;

      const supersededIds: string[] = [];

      for (const existing of this.#facts) {
        if (
          existing.walletId === input.walletId &&
          existing.slot === fullSlot &&
          existing.closedAt === null
        ) {
          existing.closedAt = input.occurredAt;
          existing.validTo = draft.validFrom;
          supersededIds.push(existing.id);
        }
      }

      const aboutNames: string[] = [];

      for (const aboutKey of draft.aboutKeys) {
        const match = this.#entitiesByScopedKey.get(`${input.walletId}:${aboutKey.trim().toLowerCase()}`);
        aboutNames.push(match?.name ?? aboutKey.trim());
      }

      this.#facts.push({
        id: draft.id,
        walletId: input.walletId,
        slot: fullSlot,
        text: draft.text.trim(),
        aboutNames,
        learnedFrom: input.kind,
        recordedAt: input.occurredAt,
        validFrom: draft.validFrom,
        embedding: draft.embedding,
        closedAt: null,
        validTo: null,
        supersededIds,
      });

      persisted += 1;
    }

    return ok(persisted);
  }

  async closeSlot(input: {
    readonly walletId: string;
    readonly slot: string;
    readonly closedAt: Date;
  }): Promise<Result<boolean, AppError>> {
    const cleanSlot = input.slot.trim().toLowerCase();

    const fullSlot = cleanSlot.startsWith(`${input.walletId}/`)
      ? cleanSlot
      : `${input.walletId}/${cleanSlot}`;

    let closed = false;

    for (const fact of this.#facts) {
      if (fact.walletId === input.walletId && fact.slot === fullSlot && fact.closedAt === null) {
        fact.closedAt = input.closedAt;
        fact.validTo = input.closedAt;
        closed = true;
      }
    }

    return ok(closed);
  }

  async recall(input: {
    readonly walletId: string;
    readonly queryVector: readonly number[] | null;
    readonly queryText: string;
    readonly limit: number;
  }): Promise<Result<readonly RecalledMemoryFact[], AppError>> {
    const factById = new Map<string, StoredGraphFact>();

    for (const f of this.#facts) {
      factById.set(f.id, f);
    }

    const candidates: Array<{ readonly fact: StoredGraphFact; readonly score: number }> = [];

    for (const fact of this.#facts) {
      if (fact.walletId !== input.walletId || fact.closedAt !== null) {
        continue;
      }

      const score =
        input.queryVector !== null && fact.embedding !== null
          ? Number(cosineSimilarity(input.queryVector, fact.embedding).toFixed(4))
          : 1;

      candidates.push({ fact, score });
    }

    candidates.sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }

      return right.fact.recordedAt.getTime() - left.fact.recordedAt.getTime();
    });

    const slice = candidates.slice(0, Math.max(1, Math.min(12, Math.trunc(input.limit))));
    const recalled: RecalledMemoryFact[] = [];

    for (const entry of slice) {
      const replaced: string[] = [];

      for (const oldId of entry.fact.supersededIds) {
        const prev = factById.get(oldId);

        if (prev !== undefined) {
          replaced.push(prev.text);
        }
      }

      recalled.push({
        id: entry.fact.id,
        text: entry.fact.text,
        slot: entry.fact.slot,
        score: entry.score,
        about: entry.fact.aboutNames,
        learnedFrom: entry.fact.learnedFrom,
        recordedAt: entry.fact.recordedAt.toISOString(),
        replaced,
      });
    }

    return ok(recalled);
  }

  async clearWalletMemory(walletId: string): Promise<Result<number, AppError>> {
    let removed = 0;

    for (let i = this.#facts.length - 1; i >= 0; i -= 1) {
      if (this.#facts[i]?.walletId === walletId) {
        this.#facts.splice(i, 1);
        removed += 1;
      }
    }

    for (const key of this.#entitiesByScopedKey.keys()) {
      if (key.startsWith(`${walletId}:`)) {
        this.#entitiesByScopedKey.delete(key);
      }
    }

    return ok(removed);
  }

  async pruneStaleMemories(input: {
    readonly maxActiveFactsPerWallet: number;
    readonly maxClosedAgeDays: number;
    readonly now: Date;
  }): Promise<Result<number, AppError>> {
    const cutoffMs = input.now.getTime() - input.maxClosedAgeDays * 86_400_000;
    let pruned = 0;

    for (let i = this.#facts.length - 1; i >= 0; i -= 1) {
      const fact = this.#facts[i];

      if (fact !== undefined && fact.closedAt !== null && fact.closedAt.getTime() < cutoffMs) {
        this.#facts.splice(i, 1);
        pruned += 1;
      }
    }

    const activeByWallet = new Map<string, StoredGraphFact[]>();

    for (const fact of this.#facts) {
      if (fact.closedAt !== null) {
        continue;
      }

      const list = activeByWallet.get(fact.walletId) ?? [];
      list.push(fact);
      activeByWallet.set(fact.walletId, list);
    }

    const excessIds = new Set<string>();

    for (const list of activeByWallet.values()) {
      if (list.length <= input.maxActiveFactsPerWallet) {
        continue;
      }

      list.sort((left, right) => right.recordedAt.getTime() - left.recordedAt.getTime());

      for (let i = input.maxActiveFactsPerWallet; i < list.length; i += 1) {
        const excess = list[i];

        if (excess !== undefined) {
          excessIds.add(excess.id);
        }
      }
    }

    if (excessIds.size > 0) {
      for (let i = this.#facts.length - 1; i >= 0; i -= 1) {
        const fact = this.#facts[i];

        if (fact !== undefined && excessIds.has(fact.id)) {
          this.#facts.splice(i, 1);
          pruned += 1;
        }
      }
    }

    return ok(pruned);
  }
}
