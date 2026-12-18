/**
 * Voice pipeline ports: streaming speech-to-text and text-to-speech.
 *
 * Audio contract on both ports: signed 16-bit little-endian mono PCM at 16 kHz,
 * which is what the mobile audio engine captures and plays back.
 */

export type SpeechRecognitionEvent =
  | { readonly kind: "ready" }
  | { readonly kind: "speech_started" }
  | { readonly kind: "speech_stopped" }
  | { readonly kind: "partial"; readonly itemId: string; readonly text: string }
  | { readonly kind: "final"; readonly itemId: string; readonly text: string }
  | { readonly kind: "error"; readonly message: string; readonly fatal: boolean }
  | { readonly kind: "closed"; readonly reason: string };

export interface LiveRecognitionSession {
  sendAudio(pcm16: Uint8Array): void;
  close(): void;
}

export interface LiveRecognitionRequest {
  readonly vocabularyPhrases: readonly string[];
  readonly onEvent: (event: SpeechRecognitionEvent) => void;
}

export interface StreamingSpeechRecognizer {
  open(request: LiveRecognitionRequest): LiveRecognitionSession;
}

export interface SpeechSynthesisRequest {
  readonly text: string;
  readonly voice: string;
  readonly signal: AbortSignal;
}

export interface SpeechSynthesizer {
  synthesize(request: SpeechSynthesisRequest): AsyncIterable<Uint8Array>;
}
