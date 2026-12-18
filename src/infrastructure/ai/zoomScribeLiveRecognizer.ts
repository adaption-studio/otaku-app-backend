import { z } from "zod";

import type {
  LiveRecognitionRequest,
  LiveRecognitionSession,
  SpeechRecognitionEvent,
  StreamingSpeechRecognizer,
} from "@/domain/voice/ports.ts";

export const ZOOM_SCRIBE_SUBPROTOCOL = "live-asr";

// Scribe Live recommends ~100 ms of 16 kHz PCM16 per binary frame.
const TARGET_FRAME_BYTES = 3_200;

const FRAME_FLUSH_DELAY_MS = 100;

// Audio buffered before `session.updated` is capped at ~10 s so a stalled
// handshake can never grow memory without bound.
const MAX_PENDING_AUDIO_BYTES = 320_000;

const MAX_VOCABULARY_PHRASES = 100;

const scribeServerEventSchema = z.object({
  type: z.string(),
  item_id: z.string().optional(),
  delta: z.string().optional(),
  transcript: z.string().optional(),
  reason: z.string().optional(),
  error: z
    .object({
      code: z.union([z.string(), z.number()]).optional(),
      message: z.string().optional(),
      fatal: z.boolean().optional(),
    })
    .optional(),
});

type ScribeServerEvent = z.infer<typeof scribeServerEventSchema>;

/** `session.update` config documented for Scribe Live mode. */
interface ScribeSessionConfig {
  readonly language: "en-US";
  readonly interim_results: boolean;
  vocabulary?: { readonly phrases: readonly string[] };
}

export interface ScribeUpstreamSocket {
  readonly isOpen: boolean;
  sendText(data: string): void;
  sendBinary(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (rawText: string) => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
  onError(listener: () => void): void;
}

export type ScribeUpstreamSocketFactory = (input: {
  readonly url: string;
  readonly protocols: readonly string[];
  readonly apiKey: string;
}) => ScribeUpstreamSocket;

export interface ZoomScribeLiveConfig {
  readonly apiKey: string;
  readonly scribeWsUrl: string;
}

export class ZoomScribeLiveRecognizer implements StreamingSpeechRecognizer {
  readonly #config: ZoomScribeLiveConfig;
  readonly #createSocket: ScribeUpstreamSocketFactory;

  constructor(config: ZoomScribeLiveConfig, createSocket: ScribeUpstreamSocketFactory = createBunScribeSocket) {
    this.#config = config;
    this.#createSocket = createSocket;
  }

  open(request: LiveRecognitionRequest): LiveRecognitionSession {
    const socket = this.#createSocket({
      url: this.#config.scribeWsUrl,
      protocols: [ZOOM_SCRIBE_SUBPROTOCOL],
      apiKey: this.#config.apiKey,
    });

    return new ScribeLiveSession(socket, request);
  }
}

class ScribeLiveSession implements LiveRecognitionSession {
  readonly #socket: ScribeUpstreamSocket;
  readonly #request: LiveRecognitionRequest;
  readonly #pendingAudio: Uint8Array[] = [];
  #pendingBytes = 0;
  #frameChunks: Uint8Array[] = [];
  #frameBytes = 0;
  #flushTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  #ready = false;
  #closed = false;

  constructor(socket: ScribeUpstreamSocket, request: LiveRecognitionRequest) {
    this.#socket = socket;
    this.#request = request;

    socket.onMessage((rawText) => {
      this.#handleRawMessage(rawText);
    });
    socket.onError(() => {
      this.#emit({ kind: "error", message: "Speech recognition connection error.", fatal: false });
    });
    socket.onClose((_code, reason) => {
      this.#markClosed(reason.length > 0 ? reason : "upstream_closed");
    });
  }

  sendAudio(pcm16: Uint8Array): void {
    if (this.#closed || pcm16.length === 0) {
      return;
    }

    if (!this.#ready) {
      this.#bufferUntilReady(pcm16);

      return;
    }

    this.#appendToFrame(pcm16);
  }

  close(): void {
    if (this.#closed) {
      return;
    }

    this.#flushFrame();

    try {
      this.#socket.sendText(JSON.stringify({ type: "session.close" }));
    } catch {
      // Socket already closing.
    }

    this.#markClosed("client_requested");

    try {
      this.#socket.close(1000, "client_requested");
    } catch {
      // Socket already closed.
    }
  }

  #handleRawMessage(rawText: string): void {
    let decoded: ScribeServerEvent;

    try {
      const parsed = scribeServerEventSchema.safeParse(JSON.parse(rawText));

      if (!parsed.success) {
        return;
      }

      decoded = parsed.data;
    } catch {
      return;
    }

    this.#routeServerEvent(decoded);
  }

  #routeServerEvent(event: ScribeServerEvent): void {
    switch (event.type) {
      case "session.created":
        this.#sendSessionUpdate();

        return;
      case "session.updated":
        this.#ready = true;
        this.#emit({ kind: "ready" });
        this.#drainPendingAudio();

        return;
      case "input_audio_buffer.speech_started":
        this.#emit({ kind: "speech_started" });

        return;
      case "input_audio_buffer.speech_stopped":
        this.#emit({ kind: "speech_stopped" });

        return;
      case "transcription.delta":
        this.#emit({ kind: "partial", itemId: event.item_id ?? "", text: (event.delta ?? "").trim() });

        return;
      case "transcription.completed":
        this.#emit({ kind: "final", itemId: event.item_id ?? "", text: (event.transcript ?? "").trim() });

        return;
      case "error":
        this.#emit({
          kind: "error",
          message: event.error?.message ?? "Speech recognition error.",
          fatal: event.error?.fatal ?? false,
        });

        return;
      case "session.closed":
        this.#markClosed(event.reason ?? "session_closed");

        return;
      default:
        return;
    }
  }

  #sendSessionUpdate(): void {
    const phrases = this.#request.vocabularyPhrases.slice(0, MAX_VOCABULARY_PHRASES);
    const config: ScribeSessionConfig = { language: "en-US", interim_results: true };

    if (phrases.length > 0) {
      config.vocabulary = { phrases };
    }

    this.#socket.sendText(
      JSON.stringify({ type: "session.update", config, audio: { format: "pcm16" } }),
    );
  }

  #bufferUntilReady(pcm16: Uint8Array): void {
    if (this.#pendingBytes + pcm16.length > MAX_PENDING_AUDIO_BYTES) {
      return;
    }

    this.#pendingAudio.push(pcm16);
    this.#pendingBytes += pcm16.length;
  }

  #drainPendingAudio(): void {
    for (const chunk of this.#pendingAudio.splice(0)) {
      this.#appendToFrame(chunk);
    }

    this.#pendingBytes = 0;
  }

  #appendToFrame(pcm16: Uint8Array): void {
    this.#frameChunks.push(pcm16);
    this.#frameBytes += pcm16.length;

    if (this.#frameBytes >= TARGET_FRAME_BYTES) {
      this.#flushFrame();

      return;
    }

    this.#flushTimer ??= setTimeout(() => {
      this.#flushFrame();
    }, FRAME_FLUSH_DELAY_MS);
  }

  #flushFrame(): void {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }

    if (this.#frameBytes === 0 || !this.#socket.isOpen) {
      return;
    }

    const frame = new Uint8Array(this.#frameBytes);
    let offset = 0;

    for (const chunk of this.#frameChunks) {
      frame.set(chunk, offset);
      offset += chunk.length;
    }

    this.#frameChunks = [];
    this.#frameBytes = 0;

    try {
      this.#socket.sendBinary(frame);
    } catch {
      // Socket closed mid-flush; the close handler reports it.
    }
  }

  #markClosed(reason: string): void {
    if (this.#closed) {
      return;
    }

    this.#closed = true;

    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }

    this.#emit({ kind: "closed", reason });
  }

  #emit(event: SpeechRecognitionEvent): void {
    this.#request.onEvent(event);
  }
}

const rawTextSchema = z.string();

function createBunScribeSocket(input: {
  readonly url: string;
  readonly protocols: readonly string[];
  readonly apiKey: string;
}): ScribeUpstreamSocket {
  const socket = new WebSocket(input.url, {
    protocols: [...input.protocols],
    headers: { "x-api-key": input.apiKey },
  });

  return {
    get isOpen(): boolean {
      return socket.readyState === WebSocket.OPEN;
    },
    sendText(data: string): void {
      socket.send(data);
    },
    sendBinary(data: Uint8Array): void {
      socket.send(data);
    },
    close(code?: number, reason?: string): void {
      socket.close(code, reason);
    },
    onMessage(listener: (rawText: string) => void): void {
      socket.addEventListener("message", (event) => {
        const text = rawTextSchema.safeParse(event.data);

        if (text.success) {
          listener(text.data);
        }
      });
    },
    onClose(listener: (code: number, reason: string) => void): void {
      socket.addEventListener("close", (event) => {
        listener(event.code, event.reason);
      });
    },
    onError(listener: () => void): void {
      socket.addEventListener("error", () => {
        listener();
      });
    },
  };
}
