import { z } from "zod";

import type { SpeechSynthesisRequest, SpeechSynthesizer } from "@/domain/voice/ports.ts";
import { StreamingPcm16Resampler } from "@/infrastructure/audio/pcmResampler.ts";

// Zoom TTS Fast mode only streams `pcm_44100`; the phone plays 16 kHz PCM16.
const ZOOM_TTS_SAMPLE_RATE_HZ = 44_100;

const PLAYBACK_SAMPLE_RATE_HZ = 16_000;

const MAX_TTS_INPUT_CODE_POINTS = 4_000;

const TTS_REQUEST_TIMEOUT_MS = 20_000;

const zoomTtsErrorSchema = z.object({
  reason: z.string().optional(),
  message: z.string().optional(),
});

export interface ZoomTtsSynthesizerConfig {
  readonly apiKey: string;
  readonly ttsUrl: string;
}

export type FetchFunction = (input: string, init: RequestInit) => Promise<Response>;

export class ZoomTtsSynthesizer implements SpeechSynthesizer {
  readonly #config: ZoomTtsSynthesizerConfig;
  readonly #fetch: FetchFunction;

  constructor(config: ZoomTtsSynthesizerConfig, fetchImpl: FetchFunction = fetch) {
    this.#config = config;
    this.#fetch = fetchImpl;
  }

  async *synthesize(request: SpeechSynthesisRequest): AsyncIterable<Uint8Array> {
    const input = Array.from(request.text.trim()).slice(0, MAX_TTS_INPUT_CODE_POINTS).join("");

    if (input.length === 0) {
      return;
    }

    const response = await this.#fetch(this.#config.ttsUrl, {
      method: "POST",
      headers: {
        "x-api-key": this.#config.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ input, voice: request.voice, response_format: "pcm_44100" }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(TTS_REQUEST_TIMEOUT_MS)]),
    });

    if (!response.ok || response.body === null) {
      throw new Error(`Zoom TTS failed with HTTP ${response.status}: ${await readErrorReason(response)}`);
    }

    const resampler = new StreamingPcm16Resampler(ZOOM_TTS_SAMPLE_RATE_HZ, PLAYBACK_SAMPLE_RATE_HZ);

    for await (const chunk of response.body) {
      const resampled = resampler.push(chunk);

      if (resampled.length > 0) {
        yield resampled;
      }
    }
  }
}

async function readErrorReason(response: Response): Promise<string> {
  try {
    const parsed = zoomTtsErrorSchema.safeParse(await response.json());

    return parsed.success ? (parsed.data.reason ?? parsed.data.message ?? "unknown") : "unknown";
  } catch {
    return "unknown";
  }
}
