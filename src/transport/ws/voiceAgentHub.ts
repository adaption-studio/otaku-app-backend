import { z } from "zod";

import type { AiChatApplicationService } from "@/application/ai/aiChatUseCases.ts";
import type { OtakuVoiceToolKit } from "@/application/ai/otakuVoiceToolKit.ts";
import type { ZoomVoiceConfig } from "@/config/environment.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { Clock, RateLimiter } from "@/domain/shared/ports.ts";
import {
  buildAudioAppendFrame,
  buildInitialZoomSessionUpdate,
  buildItemTruncateFrame,
  buildResponseCancelFrame,
  buildResponseCreateFrame,
  buildTextTurnItemFrame,
  buildToolOutputItemFrame,
  buildZoomAuthHeaders,
  parseZoomServerFrame,
  ZOOM_VOICE_SUBPROTOCOL,
  type ZoomAuthHeaders,
  type ZoomClientFrame,
  type ZoomServerEvent,
} from "@/infrastructure/ai/zoomVoiceProtocol.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema, type JsonValue } from "@/shared/json.ts";
import { err, type Result } from "@/shared/result.ts";
import {
  authenticateVoiceUpgrade,
  MAX_ATTACHMENT_TEXT_CHARS,
  parseClientVoiceCommand,
  sendClientEvent,
  SOLANA_VOICE_VOCABULARY,
  type AuthenticatedVoiceUpgrade,
  type ClientVoiceSocket,
  type VoiceSessionHub,
  type VoiceSocketData,
} from "@/transport/ws/voiceSocketShared.ts";

export type { ClientVoiceSocket, VoiceSocketData } from "@/transport/ws/voiceSocketShared.ts";

export interface UpstreamZoomSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (rawText: string) => void): void;
  onError(listener: () => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
}

export type UpstreamZoomSocketFactory = (input: {
  readonly url: string;
  readonly protocols: readonly string[];
  readonly headers: ZoomAuthHeaders;
}) => UpstreamZoomSocket;

export interface VoiceAgentHubDependencies {
  readonly voiceConfig: ZoomVoiceConfig;
  readonly aiChatService: AiChatApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly createUpstreamSocket?: UpstreamZoomSocketFactory | undefined;
}

interface LiveVoiceProxySession {
  readonly sessionId: string;
  readonly walletId: string;
  readonly publicKey: string;
  readonly clientWs: ClientVoiceSocket;
  readonly upstream: UpstreamZoomSocket;
  readonly toolKit: OtakuVoiceToolKit;
  readonly chatId: string;
  readonly voice: string;
  readonly instructions: string;
  ready: boolean;
  responseActive: boolean;
  activeResponseId: string;
  activeAudioItemId: string;
  activeAgentTranscript: string;
  readonly pendingCallIds: Set<string>;
  awaitingToolFollowUp: boolean;
  queuedResponseCreate: boolean;
  closed: boolean;
}

function defaultUpstreamSocketFactory(input: {
  readonly url: string;
  readonly protocols: readonly string[];
  readonly headers: ZoomAuthHeaders;
}): UpstreamZoomSocket {
  const socket = new WebSocket(input.url, {
    protocols: [...input.protocols],
    headers: { "x-api-key": input.headers["x-api-key"] },
  });

  return {
    get readyState(): number {
      return socket.readyState;
    },
    send(data: string): void {
      socket.send(data);
    },
    close(code?: number, reason?: string): void {
      socket.close(code, reason);
    },
    onMessage(listener: (rawText: string) => void): void {
      socket.addEventListener("message", (event) => {
        const parsedText = rawTextSchema.safeParse(event.data);

        if (parsedText.success) {
          listener(parsedText.data);
        }
      });
    },
    onError(listener: () => void): void {
      socket.addEventListener("error", () => {
        listener();
      });
    },
    onClose(listener: (code: number, reason: string) => void): void {
      socket.addEventListener("close", (event) => {
        listener(event.code, event.reason);
      });
    },
  };
}

function sendZoomFrame(session: LiveVoiceProxySession, frame: ZoomClientFrame): boolean {
  if (session.closed || session.upstream.readyState !== WebSocket.OPEN) {
    return false;
  }

  try {
    session.upstream.send(JSON.stringify(frame));

    return true;
  } catch {
    return false;
  }
}

function flushQueuedResponseCreate(session: LiveVoiceProxySession): void {
  if (session.responseActive || session.pendingCallIds.size > 0) {
    return;
  }

  if (!session.awaitingToolFollowUp && !session.queuedResponseCreate) {
    return;
  }

  session.awaitingToolFollowUp = false;
  session.queuedResponseCreate = false;
  sendZoomFrame(session, buildResponseCreateFrame());
}

const rawTextSchema = z.string();

export class VoiceAgentHub implements VoiceSessionHub {
  readonly #voiceConfig: ZoomVoiceConfig;
  readonly #aiChatService: AiChatApplicationService;
  readonly #accessTokenService: AccessTokenService;
  readonly #revocationStore: AccessTokenRevocationStore;
  readonly #rateLimiter: RateLimiter;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #createUpstreamSocket: UpstreamZoomSocketFactory;
  readonly #sessions = new Map<string, LiveVoiceProxySession>();

  constructor(deps: VoiceAgentHubDependencies) {
    this.#voiceConfig = deps.voiceConfig;
    this.#aiChatService = deps.aiChatService;
    this.#accessTokenService = deps.accessTokenService;
    this.#revocationStore = deps.revocationStore;
    this.#rateLimiter = deps.rateLimiter;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#createUpstreamSocket = deps.createUpstreamSocket ?? defaultUpstreamSocketFactory;
  }

  async authenticateUpgrade(
    request: Request,
    requestId: string,
  ): Promise<Result<AuthenticatedVoiceUpgrade, AppError>> {
    if (this.#voiceConfig.apiKey.length === 0) {
      return err(
        AppError.upstream("Live speech-to-speech voice agent is not configured on the server."),
      );
    }

    return authenticateVoiceUpgrade(
      {
        accessTokenService: this.#accessTokenService,
        revocationStore: this.#revocationStore,
        rateLimiter: this.#rateLimiter,
        logger: this.#logger,
        defaultVoice: this.#voiceConfig.defaultVoice,
      },
      request,
      requestId,
    );
  }

  handleOpen(ws: ClientVoiceSocket, data: VoiceSocketData): void {
    void this.#initializeSession(ws, data);
  }

  handleMessage(
    ws: ClientVoiceSocket,
    data: VoiceSocketData,
    rawMessage: string | Buffer,
  ): void {
    const parsed = parseClientVoiceCommand(rawMessage);

    if (!parsed.ok) {
      sendClientEvent(ws, { type: "error", message: parsed.error, fatal: false });

      return;
    }

    const command = parsed.value;

    if (command.type === "ping") {
      sendClientEvent(ws, { type: "pong", ts: this.#clock.nowMs() });

      return;
    }

    const session = this.#sessions.get(data.sessionId);

    if (session === undefined || session.closed) {
      return;
    }

    if (command.type === "audio.append") {
      if (session.ready) {
        sendZoomFrame(session, buildAudioAppendFrame(command.audioBase64));
      }

      return;
    }

    if (command.type === "interrupt") {
      if (session.responseActive && session.activeResponseId.length > 0) {
        sendZoomFrame(session, buildResponseCancelFrame(session.activeResponseId));
      }

      if (session.activeAudioItemId.length > 0 && command.audioEndMs > 0) {
        sendZoomFrame(
          session,
          buildItemTruncateFrame(session.activeAudioItemId, command.audioEndMs),
        );
      }

      return;
    }

    if (command.type === "text.send") {
      if (!session.ready) {
        return;
      }

      const sent = sendZoomFrame(session, buildTextTurnItemFrame(command.text));

      if (sent) {
        void this.#persistTurn(session, "user", command.text);

        if (session.responseActive || session.pendingCallIds.size > 0) {
          session.queuedResponseCreate = true;
        } else {
          sendZoomFrame(session, buildResponseCreateFrame());
        }
      }

      return;
    }

    if (command.type === "attachment.add") {
      void this.#handleAttachment(session, command);
    }
  }

  handleClose(data: VoiceSocketData): void {
    const session = this.#sessions.get(data.sessionId);

    if (session === undefined) {
      return;
    }

    session.closed = true;
    this.#sessions.delete(data.sessionId);

    try {
      session.upstream.close(1000, "Client disconnected");
    } catch {
      // Upstream already closed
    }
  }

  closeAll(): void {
    for (const [sessionId, session] of this.#sessions) {
      session.closed = true;
      this.#sessions.delete(sessionId);

      try {
        session.upstream.close(1001, "Server shutting down");
      } catch {
        // Ignore
      }
    }
  }

  async #initializeSession(ws: ClientVoiceSocket, data: VoiceSocketData): Promise<void> {
    const contextResult = await this.#aiChatService.createVoiceSessionContext({
      walletId: data.walletId,
      publicKey: data.walletPublicKey,
      existingChatId: data.requestedChatId,
    });

    if (!contextResult.ok) {
      sendClientEvent(ws, {
        type: "error",
        message: contextResult.error.message,
        fatal: true,
      });
      ws.close(1011, "Voice initialization failed");

      return;
    }

    let upstream: UpstreamZoomSocket;

    try {
      upstream = this.#createUpstreamSocket({
        url: this.#voiceConfig.wsUrl,
        protocols: [ZOOM_VOICE_SUBPROTOCOL],
        headers: buildZoomAuthHeaders(this.#voiceConfig.apiKey),
      });
    } catch (error) {
      this.#logger.error({
        event: "ai.voice_upstream_connect_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
      sendClientEvent(ws, {
        type: "error",
        message: "Could not connect to Zoom Voice Agent.",
        fatal: true,
      });
      ws.close(1011, "Upstream unavailable");

      return;
    }

    const session: LiveVoiceProxySession = {
      sessionId: data.sessionId,
      walletId: data.walletId,
      publicKey: data.walletPublicKey,
      clientWs: ws,
      upstream,
      toolKit: contextResult.value.toolKit,
      chatId: contextResult.value.chatId,
      voice: data.voice,
      instructions: contextResult.value.instructions,
      ready: false,
      responseActive: false,
      activeResponseId: "",
      activeAudioItemId: "",
      activeAgentTranscript: "",
      pendingCallIds: new Set(),
      awaitingToolFollowUp: false,
      queuedResponseCreate: false,
      closed: false,
    };

    this.#sessions.set(session.sessionId, session);

    upstream.onMessage((rawText) => {
      const frameResult = parseZoomServerFrame(rawText);

      if (!frameResult.ok) {
        this.#logger.warn({
          event: "ai.voice_invalid_upstream_frame",
          detail: frameResult.error.message,
        });

        return;
      }

      this.#routeZoomEvent(session, frameResult.value);
    });

    upstream.onError(() => {
      if (session.closed) {
        return;
      }

      this.#logger.error({
        event: "ai.voice_upstream_error",
        detail: `sessionId=${session.sessionId}`,
      });
      sendClientEvent(session.clientWs, {
        type: "error",
        message: "Voice connection encountered an upstream error.",
        fatal: !session.ready,
      });
    });

    upstream.onClose((code, reason) => {
      if (session.closed) {
        return;
      }

      session.closed = true;
      this.#sessions.delete(session.sessionId);
      sendClientEvent(session.clientWs, {
        type: "session.closed",
        code,
        reason,
      });
      session.clientWs.close(1000, "Upstream closed");
    });
  }

  #routeZoomEvent(session: LiveVoiceProxySession, event: ZoomServerEvent): void {
    switch (event.type) {
      case "session.created":
        sendZoomFrame(
          session,
          buildInitialZoomSessionUpdate({
            voice: session.voice,
            instructions: session.instructions,
            vocabularyPhrases: SOLANA_VOICE_VOCABULARY,
            tools: session.toolKit.definitions,
          }),
        );

        return;

      case "session.updated":
        if (!session.ready) {
          session.ready = true;
          sendClientEvent(session.clientWs, {
            type: "session.ready",
            chatId: session.chatId,
            voice: session.voice,
          });
        }

        flushQueuedResponseCreate(session);

        return;

      case "input_audio_buffer.speech_started":
        sendClientEvent(session.clientWs, { type: "speech.started" });

        return;

      case "input_audio_buffer.speech_stopped":
        sendClientEvent(session.clientWs, { type: "speech.stopped" });

        return;

      case "conversation.item.input_audio_transcription.completed": {
        const transcript = (event.transcript ?? "").trim();

        if (transcript.length > 0) {
          sendClientEvent(session.clientWs, {
            type: "transcript.user",
            text: transcript,
          });
          void this.#persistTurn(session, "user", transcript);
        }

        return;
      }

      case "response.created": {
        const responseId = event.response?.id ?? event.response_id ?? "";
        session.responseActive = true;
        session.activeResponseId = responseId;
        session.activeAgentTranscript = "";
        sendClientEvent(session.clientWs, {
          type: "response.started",
          responseId,
        });

        return;
      }

      case "response.output_item.added": {
        const itemId = event.item?.id ?? "";

        if (itemId.length > 0) {
          session.activeAudioItemId = itemId;
        }

        return;
      }

      case "response.output_audio.delta": {
        const itemId = event.item_id ?? session.activeAudioItemId;

        if (itemId.length > 0) {
          session.activeAudioItemId = itemId;
        }

        const deltaBase64 = event.delta ?? "";

        if (deltaBase64.length > 0) {
          sendClientEvent(session.clientWs, {
            type: "audio.delta",
            itemId,
            deltaBase64,
          });
        }

        return;
      }

      case "response.output_audio.done":
        sendClientEvent(session.clientWs, {
          type: "audio.done",
          itemId: event.item_id ?? session.activeAudioItemId,
        });

        return;

      case "response.output_audio_transcript.delta": {
        const delta = event.delta ?? "";

        if (delta.length > 0) {
          session.activeAgentTranscript += delta;
          sendClientEvent(session.clientWs, {
            type: "transcript.agent.delta",
            delta,
          });
        }

        return;
      }

      case "response.function_call_arguments.done": {
        const callId = event.call_id ?? "";
        const toolName = event.name ?? "";

        if (callId.length > 0 && toolName.length > 0) {
          session.pendingCallIds.add(callId);
          session.awaitingToolFollowUp = true;
          sendClientEvent(session.clientWs, {
            type: "tool.start",
            name: toolName,
          });
          sendClientEvent(session.clientWs, {
            type: "card.loading",
            toolName,
            status: "loading",
          });
          void this.#executeSharedVoiceTool(session, callId, toolName, event.arguments ?? "{}");
        }

        return;
      }

      case "response.done": {
        const status = event.response?.status ?? "completed";
        const finalTranscript = session.activeAgentTranscript.trim();
        session.responseActive = false;

        sendClientEvent(session.clientWs, {
          type: "response.done",
          status,
          transcript: finalTranscript,
        });

        if (finalTranscript.length > 0) {
          void this.#persistTurn(session, "assistant", finalTranscript);
        }

        flushQueuedResponseCreate(session);

        return;
      }

      case "error": {
        const message = event.error?.message ?? "Zoom Voice Agent error";
        this.#logger.warn({
          event: "ai.voice_upstream_event_error",
          detail: `type=${event.error?.type ?? "unknown"}`,
        });
        sendClientEvent(session.clientWs, {
          type: "error",
          message,
          fatal: false,
        });

        return;
      }

      case "ignored":
        return;
    }
  }

  async #executeSharedVoiceTool(
    session: LiveVoiceProxySession,
    callId: string,
    toolName: string,
    argumentsJson: string,
  ): Promise<void> {
    const outcome = await session.toolKit.execute(toolName, argumentsJson);

    if (session.closed) {
      return;
    }

    session.pendingCallIds.delete(callId);

    const proposalsToSend =
      outcome.txProposals !== undefined && outcome.txProposals.length > 0
        ? outcome.txProposals
        : outcome.txProposal !== undefined
          ? [outcome.txProposal]
          : [];

    for (const proposalItem of proposalsToSend) {
      const sanitizedJson: JsonValue = JSON.parse(JSON.stringify(proposalItem));
      const parsedProposal = jsonValueSchema.safeParse(sanitizedJson);

      if (parsedProposal.success) {
        sendClientEvent(session.clientWs, {
          type: "tx.proposal",
          proposal: parsedProposal.data,
        });
      }
    }

    sendClientEvent(session.clientWs, {
      type: "tool.result",
      name: outcome.toolName,
      ok: outcome.ok,
      structured: outcome.structured,
    });

    sendZoomFrame(session, buildToolOutputItemFrame(callId, outcome.outputJson));
    flushQueuedResponseCreate(session);
  }

  async #handleAttachment(
    session: LiveVoiceProxySession,
    attachment: {
      readonly name?: string | undefined;
      readonly mediaType: string;
      readonly dataUrl?: string | undefined;
      readonly textContent?: string | undefined;
    },
  ): Promise<void> {
    if (!session.ready) {
      return;
    }

    const label = attachment.name ?? "attachment";
    let contextText = "";

    if (attachment.mediaType.startsWith("image/") && attachment.dataUrl !== undefined) {
      sendClientEvent(session.clientWs, {
        type: "tool.start",
        name: "analyzeAttachment",
      });

      const visionResult = await this.#aiChatService.describeVoiceAttachment({
        mediaType: attachment.mediaType,
        dataUrl: attachment.dataUrl,
        name: label,
      });

      contextText = visionResult.ok
        ? `[User attached image "${label}"]: ${visionResult.value}`
        : `[User attached image "${label}" that could not be visually inspected.]`;
    } else if (attachment.textContent !== undefined && attachment.textContent.trim().length > 0) {
      contextText = `[User attached file "${label}"]: ${attachment.textContent.trim().slice(0, MAX_ATTACHMENT_TEXT_CHARS)}`;
    } else {
      contextText = `[User attached file "${label}" (${attachment.mediaType}).]`;
    }

    if (session.closed) {
      return;
    }

    sendZoomFrame(session, buildTextTurnItemFrame(contextText));
    void this.#persistTurn(session, "user", contextText);

    if (session.responseActive || session.pendingCallIds.size > 0) {
      session.queuedResponseCreate = true;
    } else {
      sendZoomFrame(session, buildResponseCreateFrame());
    }
  }

  async #persistTurn(
    session: LiveVoiceProxySession,
    role: "user" | "assistant",
    content: string,
  ): Promise<void> {
    try {
      await this.#aiChatService.syncChatMessages({
        walletId: session.walletId,
        chatId: session.chatId,
        messages: [
          {
            localId: Bun.randomUUIDv7(),
            role,
            contentText: content,
            contentParts: [{ type: "text", text: content }],
          },
        ],
      });
    } catch (error) {
      this.#logger.warn({
        event: "ai.voice_history_sync_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
