import type { SpeechSynthesizer } from "@/domain/voice/ports.ts";

// ~100 ms of 16 kHz PCM16 per client `audio.delta` frame.
const PLAYBACK_FRAME_BYTES = 3_200;

// Bounds TTS cost if the model rambles.
const MAX_SENTENCES_PER_TURN = 12;

export interface TurnSpeechQueueOptions {
  readonly synthesizer: SpeechSynthesizer;
  readonly voice: string;
  readonly signal: AbortSignal;
  readonly onAudioFrame: (pcm16: Uint8Array) => void;
  readonly onSynthesisError: (error: Error) => void;
}

/**
 * Synthesizes sentences eagerly (in parallel, as soon as each one is ready) but
 * releases their audio strictly in order, so playback never has gaps between
 * sentences and never plays them out of order.
 */
export class TurnSpeechQueue {
  readonly #options: TurnSpeechQueueOptions;
  #playback: Promise<void> = Promise.resolve();
  #sentenceCount = 0;

  constructor(options: TurnSpeechQueueOptions) {
    this.#options = options;
  }

  enqueue(sentence: string): void {
    if (this.#options.signal.aborted || this.#sentenceCount >= MAX_SENTENCES_PER_TURN) {
      return;
    }

    this.#sentenceCount += 1;

    const prefetched = new PrefetchedSynthesis(this.#options, sentence);

    this.#playback = this.#playback.then(() => this.#emitInOrder(prefetched));
  }

  /** Resolves once every queued sentence has been sent (or the turn was aborted). */
  drained(): Promise<void> {
    return this.#playback;
  }

  async #emitInOrder(prefetched: PrefetchedSynthesis): Promise<void> {
    const framer = new PcmFramer(this.#options.onAudioFrame);

    for await (const chunk of prefetched.chunks()) {
      if (this.#options.signal.aborted) {
        return;
      }

      framer.push(chunk);
    }

    if (!this.#options.signal.aborted) {
      framer.flush();
    }
  }
}

/** Starts one TTS request immediately and buffers its audio until it is its turn to play. */
class PrefetchedSynthesis {
  readonly #buffered: Uint8Array[] = [];
  #done = false;
  #wake: (() => void) | undefined = undefined;

  constructor(options: TurnSpeechQueueOptions, sentence: string) {
    void this.#collect(options, sentence);
  }

  async *chunks(): AsyncIterable<Uint8Array> {
    while (true) {
      const next = this.#buffered.shift();

      if (next !== undefined) {
        yield next;
        continue;
      }

      if (this.#done) {
        return;
      }

      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }

  async #collect(options: TurnSpeechQueueOptions, sentence: string): Promise<void> {
    try {
      const stream = options.synthesizer.synthesize({
        text: sentence,
        voice: options.voice,
        signal: options.signal,
      });

      for await (const chunk of stream) {
        this.#buffered.push(chunk);
        this.#notify();
      }
    } catch (error) {
      if (!options.signal.aborted) {
        options.onSynthesisError(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      this.#done = true;
      this.#notify();
    }
  }

  #notify(): void {
    const wake = this.#wake;

    this.#wake = undefined;
    wake?.();
  }
}

class PcmFramer {
  readonly #onFrame: (pcm16: Uint8Array) => void;
  #pending = new Uint8Array(0);

  constructor(onFrame: (pcm16: Uint8Array) => void) {
    this.#onFrame = onFrame;
  }

  push(chunk: Uint8Array): void {
    const merged = new Uint8Array(this.#pending.length + chunk.length);

    merged.set(this.#pending, 0);
    merged.set(chunk, this.#pending.length);

    let offset = 0;

    while (merged.length - offset >= PLAYBACK_FRAME_BYTES) {
      this.#onFrame(merged.slice(offset, offset + PLAYBACK_FRAME_BYTES));
      offset += PLAYBACK_FRAME_BYTES;
    }

    this.#pending = merged.slice(offset);
  }

  flush(): void {
    if (this.#pending.length > 0) {
      this.#onFrame(this.#pending);
      this.#pending = new Uint8Array(0);
    }
  }
}
