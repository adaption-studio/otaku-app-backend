import { describe, expect, test } from "bun:test";
import { simulateReadableStream, type ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

import { AiChatApplicationService, OTAKU_VOICE_STATIC_INSTRUCTIONS } from "@/application/ai/aiChatUseCases.ts";
import type { OtakuVoiceToolKit, VoiceToolExecutionResult } from "@/application/ai/otakuVoiceToolKit.ts";
import { SpokenSentenceSplitter, toSpeakableText } from "@/application/ai/spokenSentenceSplitter.ts";
import { UtteranceAssembler } from "@/application/ai/utteranceAssembler.ts";
import type {
  VoiceConversationEngine,
  VoiceReplyRequest,
  VoiceTurnRecord,
} from "@/application/ai/voiceConversationEngine.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { parseEnvironment, type ZoomVoiceConfig } from "@/config/environment.ts";
import type {
  LiveRecognitionRequest,
  LiveRecognitionSession,
  SpeechSynthesisRequest,
  SpeechSynthesizer,
  StreamingSpeechRecognizer,
} from "@/domain/voice/ports.ts";
import { StreamingPcm16Resampler } from "@/infrastructure/audio/pcmResampler.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import {
  ZoomScribeLiveRecognizer,
  type ScribeUpstreamSocket,
} from "@/infrastructure/ai/zoomScribeLiveRecognizer.ts";
import { ZoomTtsSynthesizer } from "@/infrastructure/ai/zoomTtsSynthesizer.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import {
  InMemoryAiMemoryRepository,
  InMemoryChatHistoryRepository,
} from "@/infrastructure/memory/inMemoryAiStores.ts";
import {
  InMemoryAccessTokenRevocationStore,
  InMemoryWalletAndReferralStore,
} from "@/infrastructure/memory/inMemoryAuthAndReferralRepositories.ts";
import {
  InMemoryKeyValueCache,
  InMemoryRateLimiter,
  ManualClock,
} from "@/infrastructure/memory/inMemoryStores.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { OnChainSnsDomainResolver } from "@/infrastructure/solana/snsDomainResolver.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { jsonObjectSchema } from "@/shared/json.ts";
import { ok } from "@/shared/result.ts";
import { CascadeVoiceHub } from "@/transport/ws/cascadeVoiceHub.ts";
import type { VoiceSocketData } from "@/transport/ws/voiceSocketShared.ts";

const TEST_API_KEY = "zoom_test_api_key_secret_value";

const PUBLIC_KEY = "8Xot4UHSAMdcjuWaGP4BytFKgu1brmxRGJTjLCp6uHWL";

const WALLET_ID = "01a28026-e716-7000-a9b7-5ca2b3aa3a07";

const voiceConfig: ZoomVoiceConfig = {
  apiKey: TEST_API_KEY,
  wsUrl: "wss://api.zoom.us/v2/ws/aiservices/voice-agent/live",
  scribeWsUrl: "wss://api.zoom.us/v2/aiservices/scribe/live",
  ttsUrl: "https://api.zoom.us/v2/aiservices/tts/synthesize",
  defaultVoice: "jenna",
  pipeline: "cascade",
};

const clientEventSchema = z.looseObject({ type: z.string() });

type ClientEvent = z.infer<typeof clientEventSchema>;

function pcmFromSamples(samples: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);

  samples.forEach((sample, index) => {
    view.setInt16(index * 2, sample, true);
  });

  return bytes;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Condition not met before timeout");
    }

    await Bun.sleep(5);
  }
}

class RecordingClientSocket {
  readonly events: ClientEvent[] = [];
  closedWith: number | undefined = undefined;

  send(data: string): number {
    this.events.push(clientEventSchema.parse(JSON.parse(data)));

    return data.length;
  }

  close(code?: number): void {
    this.closedWith = code;
  }

  ofType(type: string): readonly ClientEvent[] {
    return this.events.filter((event) => event.type === type);
  }
}

class FakeRecognitionSession implements LiveRecognitionSession {
  readonly audio: Uint8Array[] = [];
  closed = false;

  sendAudio(pcm16: Uint8Array): void {
    this.audio.push(pcm16);
  }

  close(): void {
    this.closed = true;
  }
}

class FakeRecognizer implements StreamingSpeechRecognizer {
  readonly sessions: FakeRecognitionSession[] = [];
  request: LiveRecognitionRequest | undefined = undefined;

  open(request: LiveRecognitionRequest): LiveRecognitionSession {
    const session = new FakeRecognitionSession();

    this.request = request;
    this.sessions.push(session);

    return session;
  }
}

class FakeSynthesizer implements SpeechSynthesizer {
  readonly spokenTexts: string[] = [];

  async *synthesize(request: SpeechSynthesisRequest): AsyncIterable<Uint8Array> {
    this.spokenTexts.push(request.text);
    yield new Uint8Array(4_000);
  }
}

const fakeToolKit: OtakuVoiceToolKit = {
  definitions: [
    {
      type: "function",
      name: "getMarketData",
      description: "Live Solana market data.",
      parameters: {
        type: "object",
        properties: { category: { type: "string" } },
        required: ["category"],
      },
    },
  ],
  async execute(toolName: string, rawArgumentsJson: string): Promise<VoiceToolExecutionResult> {
    const args = jsonObjectSchema.parse(JSON.parse(rawArgumentsJson));

    return {
      ok: true,
      toolName,
      outputJson: JSON.stringify({ ok: true, category: args["category"] ?? null }),
      structured: { ok: true },
    };
  },
};

type ReplyScript = (request: VoiceReplyRequest) => Promise<void>;

class FakeVoiceEngine implements VoiceConversationEngine {
  readonly replyRequests: VoiceReplyRequest[] = [];
  readonly persisted: VoiceTurnRecord[] = [];
  script: ReplyScript = async () => {};

  async startVoiceConversation() {
    const contextMessage: ModelMessage = {
      role: "user",
      content: `<wallet_context>${PUBLIC_KEY}</wallet_context>`,
    };

    return ok({
      chatId: "chat-voice-1",
      contextMessage,
      toolKit: fakeToolKit,
    });
  }

  async streamVoiceReply(request: VoiceReplyRequest) {
    this.replyRequests.push({ ...request, messages: [...request.messages] });
    await this.script(request);

    return ok({ text: "SOL is up two percent today. Want the full breakdown?", responseMessages: [] });
  }

  async describeVoiceAttachment() {
    return ok("A SOL price chart trending up.");
  }

  async persistVoiceTurn(record: VoiceTurnRecord): Promise<void> {
    this.persisted.push(record);
  }
}

function createHubHarness() {
  const clock = new ManualClock(Date.parse("2026-12-18T21:00:00.000Z"));
  const engine = new FakeVoiceEngine();
  const recognizer = new FakeRecognizer();
  const synthesizer = new FakeSynthesizer();

  const accessTokenService = new JwtAccessService(
    { secret: "voice-test-secret-with-plenty-of-entropy-123456", issuer: "otaku", audience: "otaku-app", ttlSeconds: 900 },
    clock,
  );

  const hub = new CascadeVoiceHub({
    voiceConfig,
    engine,
    recognizer,
    synthesizer,
    accessTokenService,
    revocationStore: new InMemoryAccessTokenRevocationStore(clock),
    rateLimiter: new InMemoryRateLimiter(clock),
    clock,
    logger: new StructuredJsonLogger(() => {}),
  });

  const data: VoiceSocketData = {
    kind: "voice",
    sessionId: "voice-session-1",
    walletId: WALLET_ID,
    walletPublicKey: PUBLIC_KEY,
    requestedChatId: undefined,
    voice: "jenna",
  };

  return { hub, engine, recognizer, synthesizer, accessTokenService, data, socket: new RecordingClientSocket() };
}

describe("Cascade voice pipeline (Silero VAD + Zoom Scribe + DeepSeek + Zoom TTS)", () => {
  test("StreamingPcm16Resampler converts 44.1 kHz to 16 kHz identically across odd chunk splits", () => {
    const input = pcmFromSamples(Array.from({ length: 4_410 }, (_, i) => Math.round(Math.sin(i / 7) * 12_000)));

    const whole = new StreamingPcm16Resampler(44_100, 16_000).push(input);
    const split = new StreamingPcm16Resampler(44_100, 16_000);
    const pieces = [split.push(input.subarray(0, 1_001)), split.push(input.subarray(1_001, 5_003)), split.push(input.subarray(5_003))];
    const joined = Buffer.concat(pieces);

    expect(whole.length / 2).toBeGreaterThanOrEqual(1_598);
    expect(whole.length / 2).toBeLessThanOrEqual(1_601);
    expect(Buffer.from(joined).equals(Buffer.from(whole))).toBe(true);

    const constant = new StreamingPcm16Resampler(44_100, 16_000).push(
      pcmFromSamples(Array.from({ length: 441 }, () => 1_234)),
    );

    const view = new DataView(constant.buffer, constant.byteOffset, constant.byteLength);

    expect(view.getInt16(0, true)).toBe(1_234);
    expect(view.getInt16(constant.length - 2, true)).toBe(1_234);
  });

  test("SpokenSentenceSplitter releases complete sentences early and strips Markdown for TTS", () => {
    const splitter = new SpokenSentenceSplitter();

    expect(splitter.push("**SOL** is trading at $140 ")).toEqual([]);
    expect(splitter.push("right now. It is up 2% today")).toEqual(["SOL is trading at $140 right now."]);
    expect(splitter.flush()).toEqual(["It is up 2% today"]);
    expect(toSpeakableText("## Top pick\n- [BONK](https://x.com) `mint`")).toBe("Top pick BONK mint");
  });

  test("UtteranceAssembler replaces accumulated partials, prefers finals, and ignores late finals", () => {
    const assembler = new UtteranceAssembler();

    assembler.applyPartial("a", "What is");
    assembler.applyPartial("a", "What is the price of");
    expect(assembler.currentText()).toBe("What is the price of");
    expect(assembler.hasUnfinalizedItems()).toBe(true);

    assembler.applyFinal("a", "What is the price of Solana?");
    expect(assembler.hasUnfinalizedItems()).toBe(false);
    expect(assembler.take()).toBe("What is the price of Solana?");

    assembler.applyFinal("a", "late duplicate");
    expect(assembler.hasText()).toBe(false);
  });

  test("ZoomTtsSynthesizer sends documented request with x-api-key and streams 16 kHz PCM", async () => {
    const recorded: { url: string; init: RequestInit }[] = [];

    const synthesizer = new ZoomTtsSynthesizer(voiceConfig, async (url, init) => {
      recorded.push({ url, init });

      return new Response(new Uint8Array(8_820), {
        status: 200,
        headers: { "content-type": "audio/pcm;rate=44100;bits=16;channels=1" },
      });
    });

    const chunks: Uint8Array[] = [];

    for await (const chunk of synthesizer.synthesize({ text: "Hello Solana", voice: "jenna", signal: new AbortController().signal })) {
      chunks.push(chunk);
    }

    const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);

    expect(recorded[0]?.url).toBe(voiceConfig.ttsUrl);
    expect(new Headers(recorded[0]?.init.headers).get("x-api-key")).toBe(TEST_API_KEY);
    expect(JSON.parse(String(recorded[0]?.init.body))).toEqual({ input: "Hello Solana", voice: "jenna", response_format: "pcm_44100" });
    expect(totalBytes / 2).toBeGreaterThanOrEqual(1_598);
    expect(totalBytes / 2).toBeLessThanOrEqual(1_601);

    const failing = new ZoomTtsSynthesizer(voiceConfig, async () =>
      Response.json({ code: 401, reason: "UNAUTHORIZED" }, { status: 401 }),
    );

    let failure = "";

    try {
      for await (const _chunk of failing.synthesize({ text: "hi", voice: "jenna", signal: new AbortController().signal })) {
        // drain
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }

    expect(failure).toContain("HTTP 401");
    expect(failure).not.toContain(TEST_API_KEY);
  });

  test("ZoomScribeLiveRecognizer configures live-asr session, buffers until ready, frames ~100 ms, and maps events", async () => {
    interface ScribeMessageSink {
      emit?: (raw: string) => void;
    }

    const sentText: string[] = [];
    const sentBinary: Uint8Array[] = [];
    const sink: ScribeMessageSink = {};
    let factoryInput: { url: string; protocols: readonly string[]; apiKey: string } | undefined;

    const socket: ScribeUpstreamSocket = {
      isOpen: true,
      sendText: (data) => sentText.push(data),
      sendBinary: (data) => sentBinary.push(data),
      close: () => {},
      onMessage: (listener) => {
        sink.emit = listener;
      },
      onClose: () => {},
      onError: () => {},
    };

    const recognizer = new ZoomScribeLiveRecognizer(voiceConfig, (input) => {
      factoryInput = input;

      return socket;
    });

    const events: string[] = [];
    const session = recognizer.open({ vocabularyPhrases: ["Solana"], onEvent: (event) => events.push(event.kind === "partial" || event.kind === "final" ? `${event.kind}:${event.text}` : event.kind) });

    session.sendAudio(new Uint8Array(1_024));
    expect(sentBinary.length).toBe(0);

    sink.emit?.(JSON.stringify({ type: "session.created", session_id: "ls_1" }));
    const update = z.object({ type: z.literal("session.update"), config: z.looseObject({ interim_results: z.literal(true) }), audio: z.object({ format: z.literal("pcm16") }) }).parse(JSON.parse(sentText[0] ?? "{}"));

    expect(update.config["vocabulary"]).toEqual({ phrases: ["Solana"] });
    expect(factoryInput?.protocols).toEqual(["live-asr"]);
    expect(factoryInput?.apiKey).toBe(TEST_API_KEY);

    sink.emit?.(JSON.stringify({ type: "session.updated" }));
    session.sendAudio(new Uint8Array(1_024));
    session.sendAudio(new Uint8Array(1_024));
    expect(sentBinary.length).toBe(0);

    session.sendAudio(new Uint8Array(1_024));
    expect(sentBinary[0]?.length).toBe(4_096);

    sink.emit?.(JSON.stringify({ type: "transcription.delta", item_id: "i1", delta: "What is" }));
    sink.emit?.(JSON.stringify({ type: "transcription.completed", item_id: "i1", transcript: "What is SOL?" }));
    expect(events).toEqual(["ready", "partial:What is", "final:What is SOL?"]);

    session.close();
    expect(sentText.at(-1)).toBe(JSON.stringify({ type: "session.close" }));
    expect(events.at(-1)).toBe("closed");
  });

  test("CascadeVoiceHub rejects unauthenticated upgrades (OWASP A01/A07)", async () => {
    const { hub, accessTokenService } = createHubHarness();

    const missing = await hub.authenticateUpgrade(new Request("https://api.otaku.local/api/v1/ai/voice"), "req-1");

    expect(missing.ok).toBe(false);

    const issued = accessTokenService.issueAccessToken({ walletId: WALLET_ID, publicKey: PUBLIC_KEY });

    const granted = await hub.authenticateUpgrade(
      new Request("https://api.otaku.local/api/v1/ai/voice?voice=../../etc", {
        headers: { "sec-websocket-protocol": `otaku.${issued.accessToken}` },
      }),
      "req-2",
    );

    expect(granted.ok).toBe(true);

    if (granted.ok) {
      expect(granted.value.data.walletId).toBe(WALLET_ID);
      expect(granted.value.data.voice).toBe("jenna");
    }
  });

  test("CascadeVoiceHub answers on device VAD end from the Scribe partial and streams ordered TTS audio", async () => {
    const harness = createHubHarness();
    const { hub, engine, recognizer, synthesizer, data, socket } = harness;

    engine.script = async (request) => {
      request.listener.onTextDelta("SOL is up two percent today. ");
      request.listener.onToolStart("getMarketData");
      request.listener.onToolResult(await fakeToolKit.execute("getMarketData", "{\"category\":\"trending\"}"));
      request.listener.onTextDelta("Want the full breakdown?");
    };

    hub.handleOpen(socket, data);
    await waitUntil(() => socket.ofType("session.ready").length === 1);

    hub.handleMessage(socket, data, JSON.stringify({ type: "vad.speech_start" }));
    hub.handleMessage(socket, data, JSON.stringify({ type: "audio.append", audioBase64: Buffer.from(new Uint8Array(1_024)).toString("base64") }));

    expect(recognizer.sessions[0]?.audio[0]?.length).toBe(1_024);
    expect(recognizer.request?.vocabularyPhrases).toContain("Solana");

    recognizer.request?.onEvent({ kind: "partial", itemId: "i1", text: "What is the price of Solana" });
    hub.handleMessage(socket, data, JSON.stringify({ type: "vad.speech_end" }));

    await waitUntil(() => socket.ofType("response.done").length === 1);

    const userMessage = engine.replyRequests[0]?.messages.at(-1);
    const expectedUser: ModelMessage = { role: "user", content: "What is the price of Solana" };

    expect(userMessage).toEqual(expectedUser);
    expect(engine.replyRequests[0]?.messages[0]?.content).toContain("<wallet_context>");
    expect(socket.ofType("transcript.user")[0]?.["text"]).toBe("What is the price of Solana");
    expect(synthesizer.spokenTexts).toEqual(["SOL is up two percent today.", "Want the full breakdown?"]);
    expect(socket.ofType("audio.delta").length).toBe(4);
    expect(socket.ofType("tool.result")[0]?.["name"]).toBe("getMarketData");
    expect(socket.ofType("response.done")[0]?.["status"]).toBe("completed");
    expect(engine.persisted.map((record) => record.role)).toEqual(["user", "assistant"]);

    hub.closeAll();
    expect(recognizer.sessions[0]?.closed).toBe(true);
  });

  test("CascadeVoiceHub barge-in cancels the speaking turn and aborts generation", async () => {
    const { hub, engine, recognizer, data, socket } = createHubHarness();
    let observedSignal: AbortSignal | undefined;

    engine.script = async (request) => {
      observedSignal = request.signal;
      request.listener.onTextDelta("Here is a long answer about Solana validators. ");

      await new Promise<void>((resolve) => {
        request.signal.addEventListener("abort", () => resolve());
      });
    };

    hub.handleOpen(socket, data);
    await waitUntil(() => socket.ofType("session.ready").length === 1);
    hub.handleMessage(socket, data, JSON.stringify({ type: "text.send", text: "Tell me about validators" }));
    await waitUntil(() => observedSignal !== undefined);

    hub.handleMessage(socket, data, JSON.stringify({ type: "vad.speech_start" }));

    expect(observedSignal?.aborted).toBe(true);
    expect(socket.ofType("response.done")[0]?.["status"]).toBe("cancelled");
    expect(recognizer.sessions.length).toBe(0);
  });

  test("CascadeVoiceHub rejects invalid and oversized client frames without crashing", async () => {
    const { hub, data, socket } = createHubHarness();

    hub.handleOpen(socket, data);
    await waitUntil(() => socket.ofType("session.ready").length === 1);

    hub.handleMessage(socket, data, "not json");
    hub.handleMessage(socket, data, JSON.stringify({ type: "audio.append", audioBase64: "a".repeat(120_001) }));

    expect(socket.ofType("error").length).toBe(2);
  });

  test("streamVoiceReply runs DeepSeek with static cached instructions and the hardened voice tool kit", async () => {
    const envRes = parseEnvironment({
      APP_ENV: "test",
      PORT: "0",
      HOST: "127.0.0.1",
      PUBLIC_BASE_URL: "https://api.otaku.local",
      DATABASE_URL: "postgres://otaku:otaku@127.0.0.1:5432/otaku_test",
      REDIS_CACHE_URL: "redis://127.0.0.1:6379/0",
      REDIS_QUEUE_URL: "redis://127.0.0.1:6379/1",
      JWT_ACCESS_SECRET: "test-jwt-secret-with-plenty-of-entropy-1234567890",
      RPC_TOKEN_SECRET: "test-rpc-secret-with-plenty-of-entropy-1234567890",
      SOLANA_WEBHOOK_SECRET: "test-webhook-secret-entropy-1234567890",
      SOLANA_RPC_PRIMARY_URL: "https://mainnet.helius-rpc.com/?api-key=test-key",
      SOLANA_RPC_FALLBACK_URL: "https://mainnet.helius-rpc.com/?api-key=test-key",
    });

    if (!envRes.ok) {
      throw new Error(envRes.error.message);
    }

    const config = envRes.value;
    const clock = new ManualClock(Date.parse("2026-12-18T21:00:00.000Z"));
    const logger = new StructuredJsonLogger(() => {});
    const cache = new InMemoryKeyValueCache(clock);
    const store = new InMemoryWalletAndReferralStore();
    const rpcUpstream = new HttpSolanaRpcUpstream(config.solanaRpc, logger);
    const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);
    const marketClient = new CoinGeckoAndJupiterMarketClient(config.coingecko, config.jupiter, logger);

    const portfolioService = new PortfolioApplicationService({
      holdingsGateway: heliusClient,
      priceGateway: marketClient,
      nftCollectionGateway: marketClient,
      historyGateway: heliusClient,
      domainResolver: new OnChainSnsDomainResolver(rpcUpstream, logger),
      snapshotRepository: store,
      webhookRegistry: store,
      cache,
      clock,
      logger,
      profileRepository: store,
    });

    const systemPrompts: string[] = [];
    let callCount = 0;

    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        callCount += 1;

        for (const message of options.prompt) {
          if (message.role === "system") {
            systemPrompts.push(message.content);
          }
        }

        const usage = {
          inputTokens: { total: 10, noCache: 1, cacheRead: 9, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        };

        if (callCount === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "tool-call", toolCallId: "call-1", toolName: "getMarketData", input: JSON.stringify({ category: "trending" }) },
                { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
              ],
            }),
          };
        }

        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "BONK is trending first. " },
              { type: "text-delta", id: "t1", delta: "Want details?" },
              { type: "text-end", id: "t1" },
              { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
            ],
          }),
        };
      },
    });

    const service = new AiChatApplicationService({
      modelProvider: { resolveModel: async () => ok(model) },
      maxSteps: 4,
      chatRepository: new InMemoryChatHistoryRepository(),
      memoryRepository: new InMemoryAiMemoryRepository(),
      portfolioService,
      marketService: new MarketDiscoveryApplicationService({ gateway: marketClient, cache, logger, fxRateResolver: portfolioService }),
      tokenIntelligence: new CoinGeckoHeliusTokenIntelligenceClient(config.coingecko, config.jupiter, rpcUpstream, logger),
      clock,
      logger,
    });

    const conversation = await service.startVoiceConversation({ walletId: WALLET_ID, publicKey: PUBLIC_KEY });

    expect(conversation.ok).toBe(true);

    if (!conversation.ok) {
      return;
    }

    const deltas: string[] = [];
    const toolEvents: string[] = [];

    const reply = await service.streamVoiceReply({
      walletId: WALLET_ID,
      toolKit: fakeToolKit,
      messages: [conversation.value.contextMessage, { role: "user", content: "What's trending?" }],
      signal: new AbortController().signal,
      listener: {
        onTextDelta: (delta) => deltas.push(delta),
        onToolStart: (name) => toolEvents.push(`start:${name}`),
        onToolResult: (result) => toolEvents.push(`result:${result.toolName}:${String(result.ok)}`),
      },
    });

    expect(reply.ok).toBe(true);

    if (reply.ok) {
      expect(reply.value.text).toBe("BONK is trending first. Want details?");
      expect(reply.value.responseMessages.length).toBeGreaterThanOrEqual(2);
    }

    expect(deltas.join("")).toBe("BONK is trending first. Want details?");
    expect(toolEvents).toEqual(["start:getMarketData", "result:getMarketData:true"]);
    expect(systemPrompts.every((prompt) => prompt === OTAKU_VOICE_STATIC_INSTRUCTIONS)).toBe(true);
    expect(OTAKU_VOICE_STATIC_INSTRUCTIONS).not.toContain(PUBLIC_KEY);
    expect(String(conversation.value.contextMessage.content)).toContain(PUBLIC_KEY);
  });
});
