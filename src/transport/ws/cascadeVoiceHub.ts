import type { ModelMessage } from "ai";

import type { OtakuVoiceToolKit, VoiceToolExecutionResult } from "@/application/ai/otakuVoiceToolKit.ts";
import { SpokenSentenceSplitter } from "@/application/ai/spokenSentenceSplitter.ts";
import { UtteranceAssembler } from "@/application/ai/utteranceAssembler.ts";
import type { VoiceConversationEngine } from "@/application/ai/voiceConversationEngine.ts";
import type { ZoomVoiceConfig } from "@/config/environment.ts";
import type { AccessTokenRevocationStore, AccessTokenService } from "@/domain/auth/ports.ts";
import type { Clock, RateLimiter } from "@/domain/shared/ports.ts";
import type {
  LiveRecognitionSession,
  SpeechRecognitionEvent,
  SpeechSynthesizer,
  StreamingSpeechRecognizer,
} from "@/domain/voice/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema } from "@/shared/json.ts";
import { err, type Result } from "@/shared/result.ts";
import { TurnSpeechQueue } from "@/transport/ws/turnSpeechQueue.ts";
import {
  authenticateVoiceUpgrade,
  MAX_ATTACHMENT_TEXT_CHARS,
  parseClientVoiceCommand,
  sendClientEvent,
  SOLANA_VOICE_VOCABULARY,
  type AuthenticatedVoiceUpgrade,
  type ClientVoiceCommand,
  type ClientVoiceSocket,
  type VoiceSessionHub,
  type VoiceSocketData,
} from "@/transport/ws/voiceSocketShared.ts";

// After a Scribe final (without a device VAD signal) wait briefly for a continuation.
const FINAL_SETTLE_MS = 250;

// After on-device Silero reports end of speech, wait this long for the Scribe final,
// then answer from the latest partial (Scribe's own endpointing lags ~1 s).
const DEVICE_END_GRACE_MS = 300;

// History is trimmed from the front (after the lead context message) beyond this.
const MAX_HISTORY_MESSAGES = 48;

const MAX_TURNS_PER_MINUTE = 30;

export interface CascadeVoiceHubDependencies {
  readonly voiceConfig: ZoomVoiceConfig;
  readonly engine: VoiceConversationEngine;
  readonly recognizer: StreamingSpeechRecognizer;
  readonly synthesizer: SpeechSynthesizer;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly clock: Clock;
  readonly logger: Logger;
}

interface ActiveVoiceTurn {
  readonly responseId: string;
  readonly controller: AbortController;
  readonly startedAtMs: number;
  spokenText: string;
  firstAudioAtMs: number | undefined;
}

interface CascadeVoiceSession {
  readonly sessionId: string;
  readonly walletId: string;
  readonly clientWs: ClientVoiceSocket;
  readonly voice: string;
  readonly chatId: string;
  readonly toolKit: OtakuVoiceToolKit;
  readonly history: ModelMessage[];
  readonly utterance: UtteranceAssembler;
  recognition: LiveRecognitionSession | undefined;
  endpointTimer: ReturnType<typeof setTimeout> | undefined;
  activeTurn: ActiveVoiceTurn | undefined;
  deviceVadSupported: boolean;
  deviceVadSpeaking: boolean;
  closed: boolean;
}

type TurnOrigin = "speech" | "typed" | "attachment";

/**
 * Cascaded voice pipeline: on-device Silero VAD gates the mic, Zoom Scribe Live
 * transcribes, DeepSeek (shared 99% KV-cached prompt + voice tool kit) answers,
 * and Zoom TTS speaks each sentence as soon as it is generated.
 */
export class CascadeVoiceHub implements VoiceSessionHub {
  readonly #deps: CascadeVoiceHubDependencies;
  readonly #sessions = new Map<string, CascadeVoiceSession>();

  constructor(deps: CascadeVoiceHubDependencies) {
    this.#deps = deps;
  }

  async authenticateUpgrade(
    request: Request,
    requestId: string,
  ): Promise<Result<AuthenticatedVoiceUpgrade, AppError>> {
    if (this.#deps.voiceConfig.apiKey.length === 0) {
      return err(AppError.upstream("Voice assistant is not configured on the server."));
    }

    return authenticateVoiceUpgrade(
      {
        accessTokenService: this.#deps.accessTokenService,
        revocationStore: this.#deps.revocationStore,
        rateLimiter: this.#deps.rateLimiter,
        logger: this.#deps.logger,
        defaultVoice: this.#deps.voiceConfig.defaultVoice,
      },
      request,
      requestId,
    );
  }

  handleOpen(ws: ClientVoiceSocket, data: VoiceSocketData): void {
    void this.#initializeSession(ws, data);
  }

  handleMessage(ws: ClientVoiceSocket, data: VoiceSocketData, rawMessage: string | Buffer): void {
    const parsed = parseClientVoiceCommand(rawMessage);

    if (!parsed.ok) {
      sendClientEvent(ws, { type: "error", message: parsed.error, fatal: false });

      return;
    }

    if (parsed.value.type === "ping") {
      sendClientEvent(ws, { type: "pong", ts: this.#deps.clock.nowMs() });

      return;
    }

    const session = this.#sessions.get(data.sessionId);

    if (session !== undefined && !session.closed) {
      this.#routeCommand(session, parsed.value);
    }
  }

  handleClose(data: VoiceSocketData): void {
    const session = this.#sessions.get(data.sessionId);

    if (session !== undefined) {
      this.#disposeSession(session);
    }
  }

  closeAll(): void {
    for (const session of this.#sessions.values()) {
      this.#disposeSession(session);
    }
  }

  async #initializeSession(ws: ClientVoiceSocket, data: VoiceSocketData): Promise<void> {
    const context = await this.#deps.engine.startVoiceConversation({
      walletId: data.walletId,
      publicKey: data.walletPublicKey,
      existingChatId: data.requestedChatId,
    });

    if (!context.ok) {
      sendClientEvent(ws, { type: "error", message: context.error.message, fatal: true });
      ws.close(1011, "Voice initialization failed");

      return;
    }

    const session: CascadeVoiceSession = {
      sessionId: data.sessionId,
      walletId: data.walletId,
      clientWs: ws,
      voice: data.voice,
      chatId: context.value.chatId,
      toolKit: context.value.toolKit,
      history: [context.value.contextMessage],
      utterance: new UtteranceAssembler(),
      recognition: undefined,
      endpointTimer: undefined,
      activeTurn: undefined,
      deviceVadSupported: false,
      deviceVadSpeaking: false,
      closed: false,
    };

    this.#sessions.set(session.sessionId, session);
    sendClientEvent(ws, { type: "session.ready", chatId: session.chatId, voice: session.voice });
  }

  #routeCommand(session: CascadeVoiceSession, command: ClientVoiceCommand): void {
    switch (command.type) {
      case "audio.append":
        this.#forwardAudio(session, command.audioBase64);

        return;
      case "vad.speech_start":
        this.#handleDeviceSpeechStart(session);

        return;
      case "vad.speech_end":
        this.#handleDeviceSpeechEnd(session);

        return;
      case "interrupt":
        this.#cancelActiveTurn(session, "interrupted");

        return;
      case "text.send":
        void this.#runTurn(session, command.text, "typed");

        return;
      case "attachment.add":
        void this.#handleAttachment(session, command);

        return;
      case "ping":
        return;
    }
  }

  #forwardAudio(session: CascadeVoiceSession, audioBase64: string): void {
    const pcm16 = Buffer.from(audioBase64, "base64");

    if (pcm16.length === 0) {
      return;
    }

    this.#ensureRecognition(session).sendAudio(new Uint8Array(pcm16));
  }

  #ensureRecognition(session: CascadeVoiceSession): LiveRecognitionSession {
    if (session.recognition !== undefined) {
      return session.recognition;
    }

    // Opened lazily and reopened after Scribe's 30 s idle timeout; audio sent while
    // the handshake completes is buffered by the recognizer.
    const recognition = this.#deps.recognizer.open({
      vocabularyPhrases: SOLANA_VOICE_VOCABULARY,
      onEvent: (event) => {
        this.#routeRecognitionEvent(session, recognition, event);
      },
    });

    session.recognition = recognition;

    return recognition;
  }

  #routeRecognitionEvent(
    session: CascadeVoiceSession,
    source: LiveRecognitionSession,
    event: SpeechRecognitionEvent,
  ): void {
    if (session.closed) {
      return;
    }

    switch (event.kind) {
      case "speech_started":
        this.#handleRecognizerSpeechStart(session);

        return;
      case "speech_stopped":
        sendClientEvent(session.clientWs, { type: "speech.stopped" });

        return;
      case "partial":
        session.utterance.applyPartial(event.itemId, event.text);
        sendClientEvent(session.clientWs, { type: "transcript.user.delta", text: session.utterance.currentText() });

        return;
      case "final":
        this.#handleFinalTranscript(session, event.itemId, event.text);

        return;
      case "error":
        this.#deps.logger.warn({ event: "ai.voice_stt_error", detail: `sessionId=${session.sessionId} fatal=${String(event.fatal)}` });

        if (event.fatal) {
          this.#dropRecognition(session, source);
        }

        return;
      case "closed":
        this.#dropRecognition(session, source);

        return;
      case "ready":
        return;
    }
  }

  #handleRecognizerSpeechStart(session: CascadeVoiceSession): void {
    sendClientEvent(session.clientWs, { type: "speech.started" });

    if (!session.deviceVadSupported) {
      this.#clearEndpointTimer(session);
      this.#cancelActiveTurn(session, "barge_in");
    }
  }

  #handleDeviceSpeechStart(session: CascadeVoiceSession): void {
    session.deviceVadSupported = true;
    session.deviceVadSpeaking = true;
    this.#clearEndpointTimer(session);
    this.#cancelActiveTurn(session, "barge_in");
  }

  #handleDeviceSpeechEnd(session: CascadeVoiceSession): void {
    session.deviceVadSupported = true;
    session.deviceVadSpeaking = false;

    if (session.utterance.hasText() && !session.utterance.hasUnfinalizedItems()) {
      this.#commitUtterance(session);

      return;
    }

    this.#scheduleCommit(session, DEVICE_END_GRACE_MS);
  }

  #handleFinalTranscript(session: CascadeVoiceSession, itemId: string, text: string): void {
    session.utterance.applyFinal(itemId, text);

    if (session.deviceVadSupported && session.deviceVadSpeaking) {
      return;
    }

    if (session.deviceVadSupported && !session.utterance.hasUnfinalizedItems()) {
      this.#commitUtterance(session);

      return;
    }

    this.#scheduleCommit(session, FINAL_SETTLE_MS);
  }

  #scheduleCommit(session: CascadeVoiceSession, delayMs: number): void {
    this.#clearEndpointTimer(session);
    session.endpointTimer = setTimeout(() => {
      session.endpointTimer = undefined;
      this.#commitUtterance(session);
    }, delayMs);
  }

  #commitUtterance(session: CascadeVoiceSession): void {
    this.#clearEndpointTimer(session);

    const transcript = session.utterance.take();

    if (transcript.length > 0) {
      void this.#runTurn(session, transcript, "speech");
    }
  }

  async #runTurn(session: CascadeVoiceSession, userText: string, origin: TurnOrigin): Promise<void> {
    this.#cancelActiveTurn(session, "superseded");

    const allowed = await this.#deps.rateLimiter.consume({
      scopeKey: `ai:voice_turn:${session.walletId}`,
      maxRequests: MAX_TURNS_PER_MINUTE,
      windowSeconds: 60,
    });

    if (!allowed.allowed) {
      this.#deps.logger.warn({ event: "security.rate_limited", statusCode: 429, detail: `voice_turn walletId=${session.walletId}` });
      sendClientEvent(session.clientWs, { type: "error", message: "You're speaking very fast — give me a second.", fatal: false });

      return;
    }

    if (session.closed) {
      return;
    }

    const turn: ActiveVoiceTurn = {
      responseId: Bun.randomUUIDv7(),
      controller: new AbortController(),
      startedAtMs: this.#deps.clock.nowMs(),
      spokenText: "",
      firstAudioAtMs: undefined,
    };

    session.activeTurn = turn;
    this.#announceUserTurn(session, userText, origin);
    session.history.push({ role: "user", content: userText });
    trimHistory(session.history);
    sendClientEvent(session.clientWs, { type: "response.started", responseId: turn.responseId });

    await this.#generateAndSpeak(session, turn);
  }

  #announceUserTurn(session: CascadeVoiceSession, userText: string, origin: TurnOrigin): void {
    if (origin === "speech") {
      sendClientEvent(session.clientWs, { type: "transcript.user", text: userText });
    }

    void this.#deps.engine.persistVoiceTurn({
      walletId: session.walletId,
      chatId: session.chatId,
      role: "user",
      content: userText,
    });
  }

  async #generateAndSpeak(session: CascadeVoiceSession, turn: ActiveVoiceTurn): Promise<void> {
    const splitter = new SpokenSentenceSplitter();
    const speech = this.#createSpeechQueue(session, turn);

    const outcome = await this.#deps.engine.streamVoiceReply({
      walletId: session.walletId,
      toolKit: session.toolKit,
      messages: session.history,
      signal: turn.controller.signal,
      listener: {
        onTextDelta: (delta) => {
          turn.spokenText += delta;
          sendClientEvent(session.clientWs, { type: "transcript.agent.delta", delta });

          for (const sentence of splitter.push(delta)) {
            speech.enqueue(sentence);
          }
        },
        onToolStart: (toolName) => {
          sendClientEvent(session.clientWs, { type: "tool.start", name: toolName });
          sendClientEvent(session.clientWs, { type: "card.loading", toolName, status: "loading" });
        },
        onToolResult: (result) => {
          this.#forwardToolResult(session, result);
        },
      },
    });

    for (const sentence of splitter.flush()) {
      speech.enqueue(sentence);
    }

    await speech.drained();

    if (turn.controller.signal.aborted || session.activeTurn !== turn) {
      return;
    }

    session.activeTurn = undefined;

    if (!outcome.ok) {
      sendClientEvent(session.clientWs, { type: "error", message: outcome.error.message, fatal: false });
      sendClientEvent(session.clientWs, { type: "response.done", status: "failed", transcript: "" });

      return;
    }

    session.history.push(...outcome.value.responseMessages);
    trimHistory(session.history);
    this.#completeTurn(session, turn, outcome.value.text);
  }

  #createSpeechQueue(session: CascadeVoiceSession, turn: ActiveVoiceTurn): TurnSpeechQueue {
    return new TurnSpeechQueue({
      synthesizer: this.#deps.synthesizer,
      voice: session.voice,
      signal: turn.controller.signal,
      onAudioFrame: (pcm16) => {
        turn.firstAudioAtMs ??= this.#deps.clock.nowMs();
        sendClientEvent(session.clientWs, {
          type: "audio.delta",
          itemId: turn.responseId,
          deltaBase64: Buffer.from(pcm16).toString("base64"),
        });
      },
      onSynthesisError: (error) => {
        this.#deps.logger.warn({ event: "ai.voice_tts_failed", detail: error.message });
      },
    });
  }

  #completeTurn(session: CascadeVoiceSession, turn: ActiveVoiceTurn, text: string): void {
    sendClientEvent(session.clientWs, { type: "audio.done", itemId: turn.responseId });
    sendClientEvent(session.clientWs, { type: "response.done", status: "completed", transcript: text });

    const firstAudioMs = turn.firstAudioAtMs === undefined ? -1 : turn.firstAudioAtMs - turn.startedAtMs;

    this.#deps.logger.info({
      event: "ai.voice_turn_completed",
      durationMs: this.#deps.clock.nowMs() - turn.startedAtMs,
      detail: `sessionId=${session.sessionId} firstAudioMs=${String(firstAudioMs)}`,
    });

    if (text.length > 0) {
      void this.#deps.engine.persistVoiceTurn({
        walletId: session.walletId,
        chatId: session.chatId,
        role: "assistant",
        content: text,
      });
    }
  }

  #forwardToolResult(session: CascadeVoiceSession, result: VoiceToolExecutionResult): void {
    const proposals = result.txProposals !== undefined && result.txProposals.length > 0
      ? result.txProposals
      : result.txProposal !== undefined
        ? [result.txProposal]
        : [];

    for (const proposal of proposals) {
      const parsedProposal = jsonValueSchema.safeParse(JSON.parse(JSON.stringify(proposal)));

      if (parsedProposal.success) {
        sendClientEvent(session.clientWs, { type: "tx.proposal", proposal: parsedProposal.data });
      }
    }

    sendClientEvent(session.clientWs, {
      type: "tool.result",
      name: result.toolName,
      ok: result.ok,
      structured: result.structured,
    });
  }

  async #handleAttachment(
    session: CascadeVoiceSession,
    attachment: Extract<ClientVoiceCommand, { type: "attachment.add" }>,
  ): Promise<void> {
    const label = attachment.name ?? "attachment";

    if (attachment.mediaType.startsWith("image/") && attachment.dataUrl !== undefined) {
      sendClientEvent(session.clientWs, { type: "tool.start", name: "analyzeAttachment" });

      const vision = await this.#deps.engine.describeVoiceAttachment({
        mediaType: attachment.mediaType,
        dataUrl: attachment.dataUrl,
        name: label,
      });

      const contextText = vision.ok
        ? `[User attached image "${label}"]: ${vision.value}`
        : `[User attached image "${label}" that could not be visually inspected.]`;

      await this.#runTurn(session, contextText, "attachment");

      return;
    }

    const textContent = attachment.textContent?.trim() ?? "";

    const contextText = textContent.length > 0
      ? `[User attached file "${label}"]: ${textContent.slice(0, MAX_ATTACHMENT_TEXT_CHARS)}`
      : `[User attached file "${label}" (${attachment.mediaType}).]`;

    await this.#runTurn(session, contextText, "attachment");
  }

  #cancelActiveTurn(session: CascadeVoiceSession, reason: string): void {
    const turn = session.activeTurn;

    if (turn === undefined) {
      return;
    }

    session.activeTurn = undefined;
    turn.controller.abort();

    if (turn.spokenText.trim().length > 0) {
      session.history.push({ role: "assistant", content: turn.spokenText.trim() });
    }

    sendClientEvent(session.clientWs, { type: "response.done", status: "cancelled", transcript: turn.spokenText.trim() });
    this.#deps.logger.info({ event: "ai.voice_turn_cancelled", detail: `sessionId=${session.sessionId} reason=${reason}` });
  }

  #dropRecognition(session: CascadeVoiceSession, source: LiveRecognitionSession): void {
    if (session.recognition === source) {
      session.recognition = undefined;
    }
  }

  #clearEndpointTimer(session: CascadeVoiceSession): void {
    if (session.endpointTimer !== undefined) {
      clearTimeout(session.endpointTimer);
      session.endpointTimer = undefined;
    }
  }

  #disposeSession(session: CascadeVoiceSession): void {
    if (session.closed) {
      return;
    }

    session.closed = true;
    this.#sessions.delete(session.sessionId);
    this.#clearEndpointTimer(session);
    session.activeTurn?.controller.abort();
    session.activeTurn = undefined;
    session.recognition?.close();
    session.recognition = undefined;
  }
}

/** Drops the oldest turns after the lead context message, never orphaning tool results. */
function trimHistory(history: ModelMessage[]): void {
  if (history.length <= MAX_HISTORY_MESSAGES) {
    return;
  }

  history.splice(1, history.length - MAX_HISTORY_MESSAGES);

  while (history.length > 1 && history[1]?.role !== "user") {
    history.splice(1, 1);
  }
}
