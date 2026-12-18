import type { ModelMessage } from "ai";

import type {
  OtakuVoiceToolKit,
  VoiceToolExecutionResult,
} from "@/application/ai/otakuVoiceToolKit.ts";
import type { AppError } from "@/shared/errors.ts";
import type { Result } from "@/shared/result.ts";

export interface VoiceConversationContext {
  readonly chatId: string;
  /** Stable per-session lead message (wallet + memory) that keeps the KV-cache prefix intact. */
  readonly contextMessage: ModelMessage;
  readonly toolKit: OtakuVoiceToolKit;
}

export interface VoiceReplyListener {
  onTextDelta(delta: string): void;
  onToolStart(toolName: string): void;
  onToolResult(result: VoiceToolExecutionResult): void;
}

export interface VoiceReplyRequest {
  readonly walletId: string;
  readonly toolKit: OtakuVoiceToolKit;
  readonly messages: readonly ModelMessage[];
  readonly signal: AbortSignal;
  readonly listener: VoiceReplyListener;
}

export interface VoiceReplyOutcome {
  readonly text: string;
  readonly responseMessages: readonly ModelMessage[];
}

export interface VoiceTurnRecord {
  readonly walletId: string;
  readonly chatId: string;
  readonly role: "user" | "assistant";
  readonly content: string;
}

/** What the cascade voice hub needs from the AI layer (STT and TTS live in the hub). */
export interface VoiceConversationEngine {
  startVoiceConversation(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly existingChatId?: string | undefined;
  }): Promise<Result<VoiceConversationContext, AppError>>;
  streamVoiceReply(request: VoiceReplyRequest): Promise<Result<VoiceReplyOutcome, AppError>>;
  describeVoiceAttachment(input: {
    readonly mediaType: string;
    readonly dataUrl: string;
    readonly name?: string | undefined;
  }): Promise<Result<string, AppError>>;
  persistVoiceTurn(record: VoiceTurnRecord): Promise<void>;
}
