const MAX_UTTERANCE_CHARS = 4_000;

// Consumed item ids only need to outlive late finals; cap them for long sessions.
const MAX_REMEMBERED_ITEMS = 256;

/**
 * Assembles one spoken user turn from streaming STT partials and finals.
 *
 * Scribe partials carry the *accumulated* text for an item, so each partial replaces
 * the previous one for that item. Finals replace their partial. Once a turn is taken,
 * its items are remembered so a late final for an already-answered item is ignored.
 */
export class UtteranceAssembler {
  readonly #order: string[] = [];
  readonly #textByItem = new Map<string, string>();
  readonly #finalItems = new Set<string>();
  readonly #consumedItems = new Set<string>();

  applyPartial(itemId: string, text: string): void {
    if (this.#consumedItems.has(itemId) || this.#finalItems.has(itemId)) {
      return;
    }

    this.#record(itemId, text);
  }

  applyFinal(itemId: string, text: string): void {
    if (this.#consumedItems.has(itemId)) {
      return;
    }

    this.#record(itemId, text);
    this.#finalItems.add(itemId);
  }

  hasText(): boolean {
    return this.currentText().length > 0;
  }

  hasUnfinalizedItems(): boolean {
    return this.#order.some((itemId) => !this.#finalItems.has(itemId));
  }

  currentText(): string {
    const parts: string[] = [];

    for (const itemId of this.#order) {
      const text = this.#textByItem.get(itemId) ?? "";

      if (text.length > 0) {
        parts.push(text);
      }
    }

    return parts.join(" ").slice(0, MAX_UTTERANCE_CHARS).trim();
  }

  /** Returns the assembled transcript and starts a fresh utterance. */
  take(): string {
    const transcript = this.currentText();

    for (const itemId of this.#order) {
      this.#consumedItems.add(itemId);
    }

    this.#forgetOldestConsumedItems();

    this.#order.length = 0;
    this.#textByItem.clear();
    this.#finalItems.clear();

    return transcript;
  }

  #forgetOldestConsumedItems(): void {
    for (const itemId of this.#consumedItems) {
      if (this.#consumedItems.size <= MAX_REMEMBERED_ITEMS) {
        return;
      }

      this.#consumedItems.delete(itemId);
    }
  }

  #record(itemId: string, text: string): void {
    if (!this.#textByItem.has(itemId)) {
      this.#order.push(itemId);
    }

    this.#textByItem.set(itemId, text.trim());
  }
}
