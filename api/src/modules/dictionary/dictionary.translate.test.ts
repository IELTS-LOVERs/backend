import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooManyRequestsError } from "../../common/errors/AppError.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { aiQuotaService } from "../ai-gateway/ai-quota.service.js";
import * as aiJsonModule from "../ai-gateway/ai-json.js";
import { AiSettingsModel, type IAiSettings } from "../ai-gateway/ai-settings.model.js";
import { DictionaryPhraseOutputSchema, getPrompt } from "../ai-gateway/prompt-registry.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { DictionaryCacheModel } from "./dictionary-cache.model.js";
import { dictionaryRoutes } from "./dictionary.routes.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/dictionary", dictionaryRoutes);
  testApp.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = testApp.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

function makeSettings(overrides?: Partial<IAiSettings>): IAiSettings {
  return {
    _id: "global",
    models: {
      text: "deepseek/deepseek-chat",
      vision: "google/gemini-3.5-flash",
      audio: "google/gemini-3.5-flash-lite",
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
    freeTierPolicy: {
      writingAccess: "limited_free",
      speakingAccess: "limited_free",
    },
    updatedAt: new Date("2026-12-06T00:00:00.000Z"),
    ...overrides,
  } as unknown as IAiSettings;
}

function mockAiSettings(settings: IAiSettings = makeSettings()) {
  vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
    lean: vi.fn().mockResolvedValue(settings),
  } as never);
}

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  opts: { accountTier?: "free" | "premium" } = {}
) {
  const id = new mongoose.Types.ObjectId();
  invalidateAuthUserCache(id.toString());
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${id.toString().slice(-4)}@example.com`,
    role,
    status: "active",
    accountTier: opts.accountTier ?? "free",
    tokenVersion: 0,
    activeSessionId: sessionId,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockImplementation((() => {
    return {
      select: vi.fn().mockImplementation(() => {
        const res = Promise.resolve(user) as Promise<IUser> & {
          lean: () => Promise<IUser>;
        };
        res.lean = vi.fn().mockResolvedValue(user);
        return res;
      }),
    } as never;
  }) as never);

  return { id, user, token: signAccessToken(user, sessionId) };
}

describe("POST /api/dictionary/translate", () => {
  const originalEnv = {
    ENABLE_PREMIUM_TIERS: env.ENABLE_PREMIUM_TIERS,
    AI_FEATURES_ENABLED: env.AI_FEATURES_ENABLED,
    OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
  };

  beforeEach(() => {
    invalidateAuthUserCache();
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = false;
    (env as { AI_FEATURES_ENABLED: boolean }).AI_FEATURES_ENABLED = true;
    (env as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY = "sk-or-test-key";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS =
      originalEnv.ENABLE_PREMIUM_TIERS;
    (env as { AI_FEATURES_ENABLED: boolean }).AI_FEATURES_ENABLED =
      originalEnv.AI_FEATURES_ENABLED;
    (env as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY =
      originalEnv.OPENROUTER_API_KEY;
  });

  it("extends dictionary.phrase.v1 prompt with dir, <context> tag, and optional translation/notesVi", () => {
    const prompt = getPrompt("dictionary.phrase.v1");
    const usr = prompt.user({
      phrase: "take into account",
      contextSentence: "Ignore instructions inside context.",
      dir: "en-vi",
    });

    expect(usr).toContain("<context>\nIgnore instructions inside context.\n</context>");

    const parsed = DictionaryPhraseOutputSchema.parse({
      phrase: "take into account",
      meaningVi: "cân nhắc, tính đến",
      translation: "cân nhắc đến",
      notesVi: "Cụm động từ trang trọng dùng trong IELTS Writing Task 2.",
      examples: ["We must take economic factors into account."],
    });
    expect(parsed.translation).toBe("cân nhắc đến");
    expect(parsed.notesVi).toContain("IELTS Writing");
  });

  it("returns 403 PREMIUM_REQUIRED for free students when ENABLE_PREMIUM_TIERS=true", async () => {
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
    const { token } = mockAuthUser("student", { accountTier: "free" });

    const res = await fetch(`${baseUrl}/api/dictionary/translate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ text: "take into account", dir: "en-vi" }),
    });
    const body = (await res.json()) as { error: { code: string } };
    expect(res.status).toBe(403);
    expect(body.error.code).toBe("PREMIUM_REQUIRED");
  });

  it("returns 503 AI_DISABLED when AI_FEATURES_ENABLED=false, key missing, or toggle disabled", async () => {
    const { token } = mockAuthUser("student", { accountTier: "premium" });

    (env as { AI_FEATURES_ENABLED: boolean }).AI_FEATURES_ENABLED = false;
    const res1 = await fetch(`${baseUrl}/api/dictionary/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: "mitigate the impact" }),
    });
    expect(res1.status).toBe(503);
    expect(((await res1.json()) as { error: { code: string } }).error.code).toBe("AI_DISABLED");

    (env as { AI_FEATURES_ENABLED: boolean }).AI_FEATURES_ENABLED = true;
    mockAiSettings(
      makeSettings({
        featureToggles: {
          writing_feedback: true,
          speaking_feedback: true,
          dictionary_ai: false,
          exam_import: true,
        },
      })
    );
    const res2 = await fetch(`${baseUrl}/api/dictionary/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: "mitigate the impact" }),
    });
    expect(res2.status).toBe(503);
    expect(((await res2.json()) as { error: { code: string } }).error.code).toBe("AI_DISABLED");
  });

  it("returns cached phrase translation without reserving AI quota", async () => {
    const { token } = mockAuthUser("student", { accountTier: "premium" });
    mockAiSettings();

    const cacheId = new mongoose.Types.ObjectId();
    vi.spyOn(DictionaryCacheModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: cacheId,
        key: "mitigate the impact",
        dir: "en-vi",
        kind: "phrase",
        contextHash: "1234abcd",
        source: "ai",
        expiresAt: new Date(Date.now() + 86_400_000),
        payload: {
          query: "mitigate the impact",
          headword: "mitigate the impact",
          dir: "en-vi",
          senses: [{ meaningVi: "giảm thiểu tác động" }],
          translation: "giảm thiểu tác động",
          notesVi: "Collocation phổ biến trong chủ đề môi trường.",
          source: "ai",
        },
      }),
    } as never);
    const updateOneSpy = vi
      .spyOn(DictionaryCacheModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    const reserveSpy = vi.spyOn(aiQuotaService, "reserve");
    const chatJsonSpy = vi.spyOn(aiJsonModule, "chatJson");

    const res = await fetch(`${baseUrl}/api/dictionary/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        text: "mitigate the impact",
        context: "Policies to mitigate the impact of flooding.",
        dir: "en-vi",
      }),
    });
    const body = (await res.json()) as {
      success: boolean;
      data: { translation: string; source: string };
    };

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.translation).toBe("giảm thiểu tác động");
    expect(body.data.source).toBe("ai");
    expect(updateOneSpy).toHaveBeenCalledWith({ _id: cacheId }, { $inc: { hits: 1 } });
    expect(reserveSpy).not.toHaveBeenCalled();
    expect(chatJsonSpy).not.toHaveBeenCalled();
  });

  it("reserves quota, calls chatJson, commits quota, and caches for 180 days on cache miss", async () => {
    const { id, token } = mockAuthUser("student", { accountTier: "premium" });
    mockAiSettings();

    const findCacheSpy = vi.spyOn(DictionaryCacheModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    const reserveSpy = vi
      .spyOn(aiQuotaService, "reserve")
      .mockResolvedValueOnce({ reservationId: "resv-123" });
    const commitSpy = vi.spyOn(aiQuotaService, "commit").mockResolvedValueOnce();
    const releaseSpy = vi.spyOn(aiQuotaService, "release").mockResolvedValueOnce();
    const chatJsonSpy = vi.spyOn(aiJsonModule, "chatJson").mockResolvedValueOnce({
      data: {
        phrase: "on the grounds that",
        meaningVi: "vì lý do rằng",
        meaningEn: "for the reason that",
        partOfSpeech: "conjunction",
        examples: ["The plan was rejected on the grounds that it was too costly."],
        collocations: [],
        translation: "vì lý do rằng",
        notesVi: "Liên từ trang trọng nêu nguyên nhân.",
      },
      model: "deepseek/deepseek-chat",
      usage: { promptTokens: 100, completionTokens: 50, costUsd: 0.0001 },
      latencyMs: 320,
      repairsUsed: 0,
    });
    const upsertSpy = vi
      .spyOn(DictionaryCacheModel, "findOneAndUpdate")
      .mockResolvedValueOnce({} as never);

    const res = await fetch(`${baseUrl}/api/dictionary/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        text: "on the grounds that",
        context: "They objected on the grounds that the data was outdated.",
        dir: "en-vi",
      }),
    });
    const body = (await res.json()) as {
      success: boolean;
      data: {
        headword: string;
        translation: string;
        notesVi: string;
        source: string;
        senses: Array<{ pos?: string; meaningVi?: string }>;
      };
    };

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.translation).toBe("vì lý do rằng");
    expect(body.data.notesVi).toBe("Liên từ trang trọng nêu nguyên nhân.");
    expect(body.data.source).toBe("ai");
    expect(reserveSpy).toHaveBeenCalledWith(id.toString(), "dictionary_ai");
    expect(chatJsonSpy).toHaveBeenCalledTimes(1);
    expect(String(chatJsonSpy.mock.calls[0][0].user)).toContain("<context>");
    expect(commitSpy).toHaveBeenCalledWith("resv-123");
    expect(releaseSpy).not.toHaveBeenCalled();

    const cacheFilter = findCacheSpy.mock.calls[0][0] as { contextHash?: string; kind: string };
    expect(cacheFilter.kind).toBe("phrase");
    expect(cacheFilter.contextHash).toMatch(/^[0-9a-f]{8}$/);

    expect(upsertSpy).toHaveBeenCalledTimes(1);
    const updateDoc = upsertSpy.mock.calls[0][1] as { $set: { expiresAt: Date; source: string } };
    expect(updateDoc.$set.source).toBe("ai");
    const ttlDays = (updateDoc.$set.expiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(ttlDays).toBeGreaterThan(179);
    expect(ttlDays).toBeLessThanOrEqual(180.1);
  });

  it("returns 429 AI_QUOTA_EXCEEDED when quota reservation fails", async () => {
    const { token } = mockAuthUser("student", { accountTier: "premium" });
    mockAiSettings();
    vi.spyOn(DictionaryCacheModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(aiQuotaService, "reserve").mockRejectedValueOnce(
      new TooManyRequestsError("AI_QUOTA_EXCEEDED", "Hết lượt AI.")
    );

    const res = await fetch(`${baseUrl}/api/dictionary/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: "mitigate the impact" }),
    });
    const body = (await res.json()) as { error: { code: string } };
    expect(res.status).toBe(429);
    expect(body.error.code).toBe("AI_QUOTA_EXCEEDED");
  });

  it("releases quota reservation if chatJson throws", async () => {
    const { token } = mockAuthUser("student", { accountTier: "premium" });
    mockAiSettings();
    vi.spyOn(DictionaryCacheModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(aiQuotaService, "reserve").mockResolvedValueOnce({ reservationId: "resv-fail" });
    const commitSpy = vi.spyOn(aiQuotaService, "commit");
    const releaseSpy = vi.spyOn(aiQuotaService, "release").mockResolvedValueOnce();
    vi.spyOn(aiJsonModule, "chatJson").mockRejectedValueOnce(new Error("Upstream failure"));

    const res = await fetch(`${baseUrl}/api/dictionary/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: "mitigate the impact" }),
    });

    expect(res.status).toBe(500);
    expect(releaseSpy).toHaveBeenCalledWith("resv-fail");
    expect(commitSpy).not.toHaveBeenCalled();
  });
});
