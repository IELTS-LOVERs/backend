import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestError } from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import { AiSettingsModel, type IAiSettings } from "./ai-settings.model.js";
import { AiUsageLogModel } from "./ai-usage-log.model.js";
import { OpenRouterClient } from "./openrouter.client.js";
import { alignSentencesToSpeech, analyzeAudioProsody } from "./stt.adapter.js";

function makeSettings(overrides?: Partial<IAiSettings>): IAiSettings {
  return {
    _id: "global",
    models: {
      text: "deepseek/deepseek-chat",
      vision: "google/gemini-3.5-flash",
      audio: "google/gemini-3.5-flash-lite",
      audioFallback: "google/gemini-2.5-flash-lite",
      stt: "google/gemini-3.5-flash-lite",
    },
    quotas: {
      FREE: {
        writing_feedback: { daily: 2, monthly: 20 },
        speaking_feedback: { daily: 2, monthly: 20 },
        dictionary_ai: { daily: 0, monthly: 0 },
        exam_import: { daily: 0, monthly: 0 },
      },
      PRO: {
        writing_feedback: { daily: 10, monthly: 150 },
        speaking_feedback: { daily: 10, monthly: 150 },
        dictionary_ai: { daily: 100, monthly: 1500 },
        exam_import: { daily: 0, monthly: 0 },
      },
      staff: { unlimited: true },
    },
    guidelines: {},
    featureToggles: {
      writing_feedback: true,
      speaking_feedback: true,
      dictionary_ai: true,
      exam_import: true,
    },
    freeTierPolicy: { writingAccess: "limited_free", speakingAccess: "limited_free" },
    updatedAt: new Date(),
    ...overrides,
  } as unknown as IAiSettings;
}

describe("alignSentencesToSpeech", () => {
  it("aligns sentences proportionally across voiced speechActivity windows", () => {
    const segments = alignSentencesToSpeech("Hello there. I live in Hanoi today.", [
      { start: 1.0, end: 3.0 },
      { start: 5.0, end: 9.0 },
    ]);

    expect(segments).toHaveLength(2);
    expect(segments[0].text).toBe("Hello there.");
    expect(segments[1].text).toBe("I live in Hanoi today.");
    expect(segments[0].start).toBeCloseTo(1.0, 2);
    expect(segments[0].end).toBeLessThanOrEqual(segments[1].start + 0.001);
    expect(segments[1].end).toBeCloseTo(9.0, 2);
  });

  it("returns empty array for blank text", () => {
    expect(alignSentencesToSpeech("   ", [{ start: 0, end: 2 }])).toEqual([]);
  });
});

describe("analyzeAudioProsody", () => {
  const originalEnv = {
    AI_FEATURES_ENABLED: env.AI_FEATURES_ENABLED,
    OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
  };

  beforeEach(() => {
    (env as { AI_FEATURES_ENABLED: boolean }).AI_FEATURES_ENABLED = true;
    (env as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY = "sk-or-test-key";
    vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(makeSettings()),
    } as never);
    vi.spyOn(AiSettingsModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);
    vi.spyOn(AiUsageLogModel, "create").mockResolvedValue({} as never);
  });

  afterEach(() => {
    (env as { AI_FEATURES_ENABLED: boolean }).AI_FEATURES_ENABLED = originalEnv.AI_FEATURES_ENABLED;
    (env as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY = originalEnv.OPENROUTER_API_KEY;
    vi.restoreAllMocks();
  });

  it("returns hasNativeTimestamps=true when provider returns valid monotonic segments", async () => {
    const payload = {
      transcript: {
        text: "I enjoy reading books. It relaxes me.",
        segments: [
          { start: 0.2, end: 1.8, text: "I enjoy reading books." },
          { start: 2.0, end: 3.5, text: "It relaxes me." },
        ],
      },
      pronunciationBand: 7.0,
      prosody: {
        intonationVi: "Ngữ điệu tự nhiên",
        stressVi: "Trọng âm khá tốt",
        endingSoundsVi: "Âm cuối rõ",
        rhythmVi: "Nhịp điệu ổn định",
        overallPronunciationVi: "Phát âm dễ nghe",
        audioIssues: [],
      },
    };

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "google/gemini-3.5-flash-lite",
          choices: [{ message: { role: "assistant", content: JSON.stringify(payload) } }],
          usage: { prompt_tokens: 200, completion_tokens: 80, cost: 0.002 },
        }),
        { status: 200 }
      )
    );

    const client = new OpenRouterClient({ fetchFn: fetchMock, sleepFn: async () => {} });
    const result = await analyzeAudioProsody(
      {
        audioBuffer: Buffer.from("fake-webm-bytes"),
        mimeType: "audio/webm;codecs=opus",
        speechActivity: [{ start: 0, end: 4 }],
      },
      { client }
    );

    expect(result.transcript.hasNativeTimestamps).toBe(true);
    expect(result.transcript.segments).toHaveLength(2);
    expect(result.pronunciationBand).toBe(7.0);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    const userContent = body.messages[1].content;
    expect(userContent[1]).toEqual({
      type: "input_audio",
      input_audio: {
        data: Buffer.from("fake-webm-bytes").toString("base64"),
        format: "webm",
      },
    });
  });

  it("falls back to alignSentencesToSpeech with hasNativeTimestamps=false when segments are missing", async () => {
    const payload = {
      transcript: {
        text: "First sentence. Second sentence.",
        segments: [],
      },
      pronunciationBand: 6.5,
      prosody: {
        intonationVi: "Ngữ điệu ổn",
        stressVi: "Trọng âm tạm ổn",
        endingSoundsVi: "Thiếu vài âm cuối",
        rhythmVi: "Hơi đều",
        overallPronunciationVi: "Khá",
        audioIssues: ["missing /s/ ending"],
      },
    };

    const client = new OpenRouterClient({
      fetchFn: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            model: "google/gemini-3.5-flash-lite",
            choices: [{ message: { role: "assistant", content: JSON.stringify(payload) } }],
            usage: { prompt_tokens: 150, completion_tokens: 60 },
          }),
          { status: 200 }
        )
      ),
      sleepFn: async () => {},
    });

    const result = await analyzeAudioProsody(
      {
        audioBuffer: Buffer.from("fake-ogg-bytes"),
        mimeType: "audio/ogg",
        speechActivity: [{ start: 0.5, end: 4.5 }],
      },
      { client }
    );

    expect(result.transcript.hasNativeTimestamps).toBe(false);
    expect(result.transcript.segments).toHaveLength(2);
    expect(result.transcript.segments[0].start).toBeCloseTo(0.5, 2);
    expect(result.transcript.segments[1].end).toBeCloseTo(4.5, 2);
  });

  it("rejects audio larger than 25MB or unsupported format with BadRequestError(RECORDING_INVALID)", async () => {
    await expect(
      analyzeAudioProsody({
        audioBuffer: Buffer.alloc(25 * 1024 * 1024 + 1),
        mimeType: "audio/webm",
      })
    ).rejects.toBeInstanceOf(BadRequestError);

    await expect(
      analyzeAudioProsody({
        audioBuffer: Buffer.from("abc"),
        mimeType: "video/x-msvideo",
      })
    ).rejects.toMatchObject({ errorCode: "RECORDING_INVALID", statusCode: 400 });
  });

  it("retries once with audioFallback when primary model returns 400", async () => {
    const payload = {
      transcript: {
        text: "Hello world.",
        segments: [{ start: 0, end: 1.5, text: "Hello world." }],
      },
      pronunciationBand: 7.0,
      prosody: {
        intonationVi: "Tốt",
        stressVi: "Tốt",
        endingSoundsVi: "Rõ",
        rhythmVi: "Đều",
        overallPronunciationVi: "Ổn",
        audioIssues: [],
      },
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("unsupported audio format", { status: 400 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: "google/gemini-2.5-flash-lite",
            choices: [{ message: { role: "assistant", content: JSON.stringify(payload) } }],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          }),
          { status: 200 }
        )
      );

    const client = new OpenRouterClient({ fetchFn: fetchMock, sleepFn: async () => {} });
    const result = await analyzeAudioProsody(
      { audioBuffer: Buffer.from("audio-bytes"), mimeType: "audio/webm" },
      { client }
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body));
    expect(secondBody.model).toBe("google/gemini-2.5-flash-lite");
    expect(result.model).toBe("google/gemini-2.5-flash-lite");
  });

  it("accepts exact 25MB audio, rejects empty buffer, normalizes audio/mp4 & audio/m4a, and falls back on non-monotonic segments", async () => {
    await expect(
      analyzeAudioProsody({
        audioBuffer: Buffer.alloc(0),
        mimeType: "audio/mp4",
      })
    ).rejects.toMatchObject({ errorCode: "RECORDING_INVALID", statusCode: 400 });

    const payload = {
      transcript: {
        text: "Sentence one. Sentence two.",
        segments: [
          { start: 3.0, end: 4.0, text: "Sentence one." },
          { start: 1.0, end: 2.0, text: "Sentence two." },
        ],
      },
      pronunciationBand: 6.5,
      prosody: {
        intonationVi: "Ổn",
        stressVi: "Ổn",
        endingSoundsVi: "Ổn",
        rhythmVi: "Ổn",
        overallPronunciationVi: "Ổn",
        audioIssues: [],
      },
    };

    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({
          model: "google/gemini-3.5-flash-lite",
          choices: [{ message: { role: "assistant", content: JSON.stringify(payload) } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
        { status: 200 }
      )
    );

    const client = new OpenRouterClient({ fetchFn: fetchMock, sleepFn: async () => {} });

    // Exact 25MB boundary succeeds and normalizes audio/m4a -> "mp4"
    const exact25Mb = await analyzeAudioProsody(
      {
        audioBuffer: Buffer.alloc(25 * 1024 * 1024),
        mimeType: "audio/m4a",
      },
      { client }
    );

    expect(exact25Mb.transcript.hasNativeTimestamps).toBe(false);
    expect(exact25Mb.transcript.segments).toHaveLength(2);
    expect(exact25Mb.transcript.segments[0].start).toBe(0);
    expect(exact25Mb.transcript.segments[0].end).toBeLessThanOrEqual(
      exact25Mb.transcript.segments[1].start
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body.messages[1].content[1].input_audio.format).toBe("mp4");
  });

  it("does not trigger audioFallback on 402 upstream failure", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("no credit", { status: 402 }));
    const client = new OpenRouterClient({ fetchFn: fetchMock, sleepFn: async () => {} });

    await expect(
      analyzeAudioProsody(
        { audioBuffer: Buffer.from("audio-bytes"), mimeType: "audio/mp4" },
        { client }
      )
    ).rejects.toMatchObject({ errorCode: "AI_PROVIDER_UNAVAILABLE", statusCode: 503 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("accepts structured audioIssues objects in SpeakingAudioProsodyOutputSchema", async () => {
    const payload = {
      transcript: {
        text: "I visited the museums yesterday.",
        segments: [{ start: 0.1, end: 2.4, text: "I visited the museums yesterday." }],
      },
      pronunciationBand: 6.5,
      prosody: {
        intonationVi: "Ngữ điệu tự nhiên",
        stressVi: "Trọng âm đúng",
        endingSoundsVi: "Thiếu âm cuối ở danh từ số nhiều",
        rhythmVi: "Nhịp điệu ổn",
        overallPronunciationVi: "Khá rõ ràng",
        audioIssues: [
          {
            quote: "museums",
            startSec: 1.4,
            issueType: "ending_sound",
            explanationVi: "Bị nuốt âm /z/ cuối từ.",
            tipVi: "Phát âm rõ âm /z/ khi đọc danh từ số nhiều.",
          },
        ],
      },
    };

    const client = new OpenRouterClient({
      fetchFn: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            model: "google/gemini-3.5-flash-lite",
            choices: [{ message: { role: "assistant", content: JSON.stringify(payload) } }],
            usage: { prompt_tokens: 120, completion_tokens: 70 },
          }),
          { status: 200 }
        )
      ),
      sleepFn: async () => {},
    });

    const result = await analyzeAudioProsody(
      { audioBuffer: Buffer.from("audio-bytes"), mimeType: "audio/webm" },
      { client }
    );

    expect(result.prosody.audioIssues).toEqual([
      {
        quote: "museums",
        startSec: 1.4,
        issueType: "ending_sound",
        explanationVi: "Bị nuốt âm /z/ cuối từ.",
        tipVi: "Phát âm rõ âm /z/ khi đọc danh từ số nhiều.",
      },
    ]);
  });
});
