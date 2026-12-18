// Sentences shorter than this are held back so TTS isn't called for fragments like "Sure.".
const MIN_SENTENCE_CHARS = 24;

// Long clauses without terminal punctuation are cut at a comma so audio starts early.
const SOFT_BREAK_CHARS = 160;

const HARD_BREAK_CHARS = 280;

const SENTENCE_END_PATTERN = /[.!?](?=\s)|\n/u;

/**
 * Accumulates streamed model text and releases speakable sentences as soon as
 * they are complete, so text-to-speech can start before the model finishes.
 */
export class SpokenSentenceSplitter {
  #buffer = "";

  push(delta: string): readonly string[] {
    this.#buffer += delta;

    return this.#drainCompleteSentences();
  }

  flush(): readonly string[] {
    const remainder = toSpeakableText(this.#buffer);

    this.#buffer = "";

    return remainder.length > 0 ? [remainder] : [];
  }

  #drainCompleteSentences(): readonly string[] {
    const sentences: string[] = [];
    let boundary = this.#findBoundary();

    while (boundary > 0) {
      const sentence = toSpeakableText(this.#buffer.slice(0, boundary));

      this.#buffer = this.#buffer.slice(boundary);

      if (sentence.length > 0) {
        sentences.push(sentence);
      }

      boundary = this.#findBoundary();
    }

    return sentences;
  }

  #findBoundary(): number {
    const searchFrom = Math.min(MIN_SENTENCE_CHARS, this.#buffer.length);
    const match = SENTENCE_END_PATTERN.exec(this.#buffer.slice(searchFrom));

    if (match !== null) {
      return searchFrom + match.index + 1;
    }

    if (this.#buffer.length >= HARD_BREAK_CHARS) {
      const comma = this.#buffer.lastIndexOf(", ", HARD_BREAK_CHARS);

      return comma >= SOFT_BREAK_CHARS ? comma + 1 : HARD_BREAK_CHARS;
    }

    return 0;
  }
}

/** Strips Markdown so the voice never reads symbols such as `**` or `#` aloud. */
export function toSpeakableText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/https?:\/\/\S+/gu, " ")
    .replace(/[*_`#>|~]+/gu, "")
    .replace(/^\s*[-•]\s+/gmu, "")
    .replace(/\s+/gu, " ")
    .trim();
}
