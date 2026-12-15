import { z } from "zod";

import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export const ZOOM_VOICE_SUBPROTOCOL = "voice-agent.zoom.v2";

export interface ZoomToolDefinition {
  readonly type: "function";
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonObject;
}

export interface ZoomSessionConfigParams {
  readonly voice: string;
  readonly instructions: string;
  readonly vocabularyPhrases: readonly string[];
  readonly tools: readonly ZoomToolDefinition[];
}

export interface ZoomSessionUpdateFrame {
  readonly type: "session.update";
  readonly session: {
    readonly listen: {
      readonly transcription: {
        readonly language: "en";
        readonly vocabulary?: { readonly phrases: readonly string[] } | undefined;
      };
      readonly format: { readonly type: "pcm16"; readonly rate: 16_000 };
    };
    readonly think: {
      readonly provider: { readonly type: "zoom"; readonly model: "gemma-4" };
      readonly instructions: string;
      readonly response_token_limit: "inf";
      readonly tools: readonly ZoomToolDefinition[];
      readonly tool_choice: "auto";
      readonly reasoning?: { readonly effort: "low" | "medium" | "high" } | undefined;
    };
    readonly speak: {
      readonly format: { readonly type: "pcm16" };
      readonly voice: string;
    };
  };
}

export interface ZoomAudioAppendFrame {
  readonly type: "input_audio_buffer.append";
  readonly audio: string;
}

export interface ZoomTextItemCreateFrame {
  readonly type: "conversation.item.create";
  readonly item: {
    readonly type: "message";
    readonly role: "user";
    readonly content: readonly [{ readonly type: "input_text"; readonly text: string }];
  };
}

export interface ZoomToolOutputItemCreateFrame {
  readonly type: "conversation.item.create";
  readonly item: {
    readonly type: "function_call_output";
    readonly call_id: string;
    readonly output: string;
  };
}

export interface ZoomResponseCreateFrame {
  readonly type: "response.create";
}

export interface ZoomResponseCancelFrame {
  readonly type: "response.cancel";
  readonly response_id: string;
}

export interface ZoomItemTruncateFrame {
  readonly type: "conversation.item.truncate";
  readonly item_id: string;
  readonly content_index: number;
  readonly audio_end_ms: number;
}

export type ZoomClientFrame =
  | ZoomSessionUpdateFrame
  | ZoomAudioAppendFrame
  | ZoomTextItemCreateFrame
  | ZoomToolOutputItemCreateFrame
  | ZoomResponseCreateFrame
  | ZoomResponseCancelFrame
  | ZoomItemTruncateFrame;

export interface ZoomAuthHeaders {
  readonly "x-api-key": string;
}

export function buildZoomAuthHeaders(apiKey: string): ZoomAuthHeaders {
  return { "x-api-key": apiKey.trim() };
}

export function buildInitialZoomSessionUpdate(
  params: ZoomSessionConfigParams,
): ZoomSessionUpdateFrame {
  const phrases = params.vocabularyPhrases.slice(0, 100);

  return {
    type: "session.update",
    session: {
      listen: {
        transcription:
          phrases.length > 0
            ? { language: "en", vocabulary: { phrases } }
            : { language: "en" },
        format: { type: "pcm16", rate: 16_000 },
      },
      think: {
        provider: { type: "zoom", model: "gemma-4" },
        instructions: params.instructions,
        response_token_limit: "inf",
        tools: params.tools,
        tool_choice: "auto",
        reasoning: { effort: "low" },
      },
      speak: {
        format: { type: "pcm16" },
        voice: params.voice,
      },
    },
  };
}

export function buildAudioAppendFrame(audioBase64: string): ZoomAudioAppendFrame {
  return { type: "input_audio_buffer.append", audio: audioBase64 };
}

export function buildTextTurnItemFrame(text: string): ZoomTextItemCreateFrame {
  return {
    type: "conversation.item.create",
    item: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    },
  };
}

export function buildToolOutputItemFrame(
  callId: string,
  output: string,
): ZoomToolOutputItemCreateFrame {
  return {
    type: "conversation.item.create",
    item: {
      type: "function_call_output",
      call_id: callId,
      output,
    },
  };
}

export function buildResponseCreateFrame(): ZoomResponseCreateFrame {
  return { type: "response.create" };
}

export function buildResponseCancelFrame(responseId: string): ZoomResponseCancelFrame {
  return { type: "response.cancel", response_id: responseId };
}

export function buildItemTruncateFrame(
  itemId: string,
  audioEndMs: number,
): ZoomItemTruncateFrame {
  return {
    type: "conversation.item.truncate",
    item_id: itemId,
    content_index: 0,
    audio_end_ms: Math.max(0, Math.trunc(audioEndMs)),
  };
}

const zoomKnownServerEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.created"),
    session: z.object({ id: z.string().optional() }).optional(),
  }),
  z.object({
    type: z.literal("session.updated"),
    session: z.object({ id: z.string().optional() }).optional(),
  }),
  z.object({ type: z.literal("input_audio_buffer.speech_started") }),
  z.object({ type: z.literal("input_audio_buffer.speech_stopped") }),
  z.object({
    type: z.literal("conversation.item.input_audio_transcription.completed"),
    item_id: z.string().optional(),
    transcript: z.string().optional(),
  }),
  z.object({
    type: z.literal("response.created"),
    response: z.object({ id: z.string().optional() }).optional(),
    response_id: z.string().optional(),
  }),
  z.object({
    type: z.literal("response.output_item.added"),
    item: z.object({ id: z.string().optional() }).optional(),
  }),
  z.object({
    type: z.literal("response.output_audio.delta"),
    response_id: z.string().optional(),
    item_id: z.string().optional(),
    delta: z.string().optional(),
  }),
  z.object({
    type: z.literal("response.output_audio.done"),
    response_id: z.string().optional(),
    item_id: z.string().optional(),
  }),
  z.object({
    type: z.literal("response.output_audio_transcript.delta"),
    response_id: z.string().optional(),
    item_id: z.string().optional(),
    delta: z.string().optional(),
  }),
  z.object({
    type: z.literal("response.function_call_arguments.done"),
    response_id: z.string().optional(),
    item_id: z.string().optional(),
    call_id: z.string().optional(),
    name: z.string().optional(),
    arguments: z.string().optional(),
  }),
  z.object({
    type: z.literal("response.done"),
    response: z
      .object({
        id: z.string().optional(),
        status: z.string().optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("error"),
    error: z
      .object({
        type: z.string().optional(),
        message: z.string().optional(),
      })
      .optional(),
  }),
]);

export type ZoomKnownServerEvent = z.infer<typeof zoomKnownServerEventSchema>;

export type ZoomServerEvent =
  | ZoomKnownServerEvent
  | { readonly type: "ignored"; readonly rawType: string };

const typedEnvelopeSchema = z.object({
  type: z.string().min(1),
});

const legacyPayloadEnvelopeSchema = z.object({
  payload: jsonValueSchema,
});

export function parseZoomServerFrame(rawText: string): Result<ZoomServerEvent, AppError> {
  let decoded: JsonValue;

  try {
    const parsedJson = jsonValueSchema.safeParse(JSON.parse(rawText));

    if (!parsedJson.success) {
      return err(AppError.validation("Malformed Zoom WebSocket JSON payload."));
    }

    decoded = parsedJson.data;
  } catch (error) {
    return err(
      AppError.validation(
        `Malformed Zoom WebSocket JSON frame: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }

  const legacyEnvelope = legacyPayloadEnvelopeSchema.safeParse(decoded);
  const candidate: JsonValue = legacyEnvelope.success ? legacyEnvelope.data.payload : decoded;

  const known = zoomKnownServerEventSchema.safeParse(candidate);

  if (known.success) {
    return ok(known.data);
  }

  const unknownEvent = typedEnvelopeSchema.safeParse(candidate);

  if (unknownEvent.success) {
    return ok({ type: "ignored", rawType: unknownEvent.data.type });
  }

  return err(AppError.validation("Zoom WebSocket frame is not a valid typed event."));
}
