import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError, TooManyRequestsError } from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import { UserModel } from "../users/user.model.js";
import { AiQuotaCounterModel } from "./ai-quota-counter.model.js";
import {
  AiQuotaService,
  DefaultTierResolver,
  type QuotaTierResolver,
} from "./ai-quota.service.js";
import { AiSettingsModel, type IAiSettings } from "./ai-settings.model.js";
import { AiUsageLogModel } from "./ai-usage-log.model.js";

interface CounterRecord {
  _id: mongoose.Types.ObjectId;
  userId: string;
  feature: string;
  periodKey: string;
  used: number;
  reserved: number;
  updatedAt: Date;
}

function makeDefaultSettings(overrides?: Partial<IAiSettings>): IAiSettings {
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
    updatedAt: new Date(),
    ...overrides,
  } as unknown as IAiSettings;
}

function installInMemoryQuotaCounterStore() {
  const store = new Map<string, CounterRecord>();
  const keyOf = (userId: unknown, feature: unknown, periodKey: unknown) =>
    `${String(userId)}:${String(feature)}:${String(periodKey)}`;

  vi.spyOn(AiQuotaCounterModel, "updateOne").mockImplementation((async (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean }
  ) => {
    const k = keyOf(filter.userId, filter.feature, filter.periodKey);
    const existing = store.get(k);

    if (options?.upsert) {
      // Simulate microtask yield to force parallel callers to race on upsert
      await Promise.resolve();
      const raced = store.get(k);
      if (raced) {
        const err = new Error("E11000 duplicate key error") as Error & { code: number };
        err.code = 11000;
        throw err;
      }
      const setOnInsert = (update.$setOnInsert ?? {}) as Partial<CounterRecord>;
      store.set(k, {
        _id: new mongoose.Types.ObjectId(),
        userId: String(filter.userId),
        feature: String(filter.feature),
        periodKey: String(filter.periodKey),
        used: setOnInsert.used ?? 0,
        reserved: setOnInsert.reserved ?? 0,
        updatedAt: new Date(),
      });
      return { acknowledged: true, modifiedCount: 0, upsertedCount: 1 } as never;
    }

    if (!existing) {
      return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 } as never;
    }

    const reservedFilter = filter.reserved as { $gt?: number } | undefined;
    if (reservedFilter?.$gt !== undefined && !(existing.reserved > reservedFilter.$gt)) {
      return { acknowledged: true, modifiedCount: 0, upsertedCount: 0 } as never;
    }

    const inc = (update.$inc ?? {}) as { used?: number; reserved?: number };
    existing.used += inc.used ?? 0;
    existing.reserved += inc.reserved ?? 0;
    existing.updatedAt = new Date();
    return { acknowledged: true, modifiedCount: 1, upsertedCount: 0 } as never;
  }) as never);

  vi.spyOn(AiQuotaCounterModel, "findOneAndUpdate").mockImplementation((async (
    filter: Record<string, unknown>,
    update: Record<string, unknown>
  ) => {
    const k = keyOf(filter.userId, filter.feature, filter.periodKey);
    const existing = store.get(k);
    if (!existing) return null;

    // Evaluate $expr: { $lt: [{ $add: ["$used", "$reserved"] }, limit] }
    const expr = filter.$expr as { $lt?: [unknown, number] } | undefined;
    if (expr?.$lt) {
      const limit = expr.$lt[1];
      if (!(existing.used + existing.reserved < limit)) {
        return null;
      }
    }

    const inc = (update.$inc ?? {}) as { used?: number; reserved?: number };
    existing.used += inc.used ?? 0;
    existing.reserved += inc.reserved ?? 0;
    existing.updatedAt = new Date();
    return { ...existing } as never;
  }) as never);

  vi.spyOn(AiQuotaCounterModel, "find").mockImplementation(((filter: Record<string, unknown>) => {
    const periodKeys = (filter.periodKey as { $in?: string[] })?.$in ?? [];
    const results = [...store.values()].filter(
      (r) => r.userId === String(filter.userId) && periodKeys.includes(r.periodKey)
    );
    return {
      lean: vi.fn().mockResolvedValue(results),
    } as never;
  }) as never);

  return store;
}

describe("DefaultTierResolver", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves teacher/admin with staff.unlimited=true as STAFF", async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(AiSettingsModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(makeDefaultSettings()),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ _id: userId, role: "teacher", accountTier: "free" }),
      }),
    } as never);

    const resolver = new DefaultTierResolver();
    await expect(resolver.resolve(userId)).resolves.toBe("STAFF");
  });

  it("resolves free student as FREE when ENABLE_PREMIUM_TIERS=true and premium as PRO", async () => {
    const originalFlag = env.ENABLE_PREMIUM_TIERS;
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
    try {
      const settings = makeDefaultSettings();
      vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
        lean: vi.fn().mockResolvedValue(settings),
      } as never);

      const freeId = new mongoose.Types.ObjectId().toString();
      const proId = new mongoose.Types.ObjectId().toString();
      vi.spyOn(UserModel, "findById")
        .mockReturnValueOnce({
          select: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue({ _id: freeId, role: "student", accountTier: "free" }),
          }),
        } as never)
        .mockReturnValueOnce({
          select: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue({ _id: proId, role: "student", accountTier: "premium" }),
          }),
        } as never);

      const resolver = new DefaultTierResolver();
      await expect(resolver.resolve(freeId)).resolves.toBe("FREE");
      await expect(resolver.resolve(proId)).resolves.toBe("PRO");
    } finally {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = originalFlag;
    }
  });

  it("resolves free student as PRO when ENABLE_PREMIUM_TIERS=false", async () => {
    const originalFlag = env.ENABLE_PREMIUM_TIERS;
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = false;
    try {
      const userId = new mongoose.Types.ObjectId().toString();
      vi.spyOn(AiSettingsModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(makeDefaultSettings()),
      } as never);
      vi.spyOn(UserModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue({ _id: userId, role: "student", accountTier: "free" }),
        }),
      } as never);

      const resolver = new DefaultTierResolver();
      await expect(resolver.resolve(userId)).resolves.toBe("PRO");
    } finally {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = originalFlag;
    }
  });

  it("resolves active proTrialEndsAt as PRO, expired trial as FREE, and teacher with staff.unlimited=false as FREE", async () => {
    const originalFlag = env.ENABLE_PREMIUM_TIERS;
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
    try {
      const futureTrial = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const pastTrial = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const settingsUnlimited = makeDefaultSettings();
      const settingsLimitedStaff = makeDefaultSettings({
        quotas: {
          ...makeDefaultSettings().quotas,
          staff: { unlimited: false },
        },
      });

      vi.spyOn(AiSettingsModel, "findById")
        .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(settingsUnlimited) } as never)
        .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(settingsUnlimited) } as never)
        .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(settingsLimitedStaff) } as never);

      vi.spyOn(UserModel, "findById")
        .mockReturnValueOnce({
          select: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue({
              _id: new mongoose.Types.ObjectId(),
              role: "student",
              accountTier: "free",
              proTrialEndsAt: futureTrial,
            }),
          }),
        } as never)
        .mockReturnValueOnce({
          select: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue({
              _id: new mongoose.Types.ObjectId(),
              role: "student",
              accountTier: "free",
              proTrialEndsAt: pastTrial,
            }),
          }),
        } as never)
        .mockReturnValueOnce({
          select: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue({
              _id: new mongoose.Types.ObjectId(),
              role: "teacher",
              accountTier: "free",
            }),
          }),
        } as never);

      const resolver = new DefaultTierResolver();
      await expect(resolver.resolve("u-trial-active")).resolves.toBe("PRO");
      await expect(resolver.resolve("u-trial-expired")).resolves.toBe("FREE");
      await expect(resolver.resolve("u-teacher-limited")).resolves.toBe("FREE");
    } finally {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = originalFlag;
    }
  });

  it("resolves expired proExpiresAt on premium student as FREE and active proExpiresAt as PRO", async () => {
    const originalFlag = env.ENABLE_PREMIUM_TIERS;
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
    try {
      const futurePro = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const pastPro = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const settings = makeDefaultSettings();

      vi.spyOn(AiSettingsModel, "findById")
        .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(settings) } as never)
        .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(settings) } as never);

      const selectActive = vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          role: "student",
          accountTier: "premium",
          proExpiresAt: futurePro,
        }),
      });
      const selectExpired = vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          role: "student",
          accountTier: "premium",
          proExpiresAt: pastPro,
        }),
      });

      vi.spyOn(UserModel, "findById")
        .mockReturnValueOnce({ select: selectActive } as never)
        .mockReturnValueOnce({ select: selectExpired } as never);

      const resolver = new DefaultTierResolver();
      await expect(resolver.resolve("u-pro-active")).resolves.toBe("PRO");
      await expect(resolver.resolve("u-pro-expired")).resolves.toBe("FREE");
      expect(selectActive).toHaveBeenCalledWith("role accountTier proExpiresAt proTrialEndsAt");
    } finally {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = originalFlag;
    }
  });
});

describe("AiQuotaService", () => {
  let store: Map<string, CounterRecord>;
  let settings: IAiSettings;

  beforeEach(() => {
    store = installInMemoryQuotaCounterStore();
    settings = makeDefaultSettings();
    vi.spyOn(AiSettingsModel, "findById").mockImplementation((() => ({
      lean: vi.fn().mockResolvedValue(settings),
    })) as never);
    vi.spyOn(AiUsageLogModel, "aggregate").mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces atomic quota under 10 parallel reserve calls (limit=3 -> 3 succeed, 7 throw AI_QUOTA_EXCEEDED) and commits/releases accurately", async () => {
    settings.quotas.FREE.writing_feedback = { daily: 3, monthly: 20 };
    const tiers: QuotaTierResolver = { resolve: vi.fn().mockResolvedValue("FREE") };
    const service = new AiQuotaService(tiers);
    const userId = new mongoose.Types.ObjectId().toString();
    const now = new Date("2026-12-06T10:00:00.000Z");

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => service.reserve(userId, "writing_feedback", now))
    );

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<{ reservationId: string }> => r.status === "fulfilled"
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");

    expect(fulfilled).toHaveLength(3);
    expect(rejected).toHaveLength(7);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(TooManyRequestsError);
      expect(r.reason.errorCode).toBe("AI_QUOTA_EXCEEDED");
    }

    const daily = store.get(`${userId}:writing_feedback:D:2026-12-06`);
    const monthly = store.get(`${userId}:writing_feedback:M:2026-12`);
    expect(daily?.reserved).toBe(3);
    expect(daily?.used).toBe(0);
    expect(monthly?.reserved).toBe(3);

    await service.commit(fulfilled[0].value.reservationId);
    await service.commit(fulfilled[1].value.reservationId);
    await service.release(fulfilled[2].value.reservationId);

    expect(daily?.used).toBe(2);
    expect(daily?.reserved).toBe(0);
    expect(monthly?.used).toBe(2);
    expect(monthly?.reserved).toBe(0);
  });

  it("rolls back daily reservation when monthly quota is exceeded", async () => {
    settings.quotas.FREE.writing_feedback = { daily: 5, monthly: 1 };
    const tiers: QuotaTierResolver = { resolve: vi.fn().mockResolvedValue("FREE") };
    const service = new AiQuotaService(tiers);
    const userId = new mongoose.Types.ObjectId().toString();
    const now = new Date("2026-12-06T10:00:00.000Z");

    // 1st reservation uses up monthly limit (1)
    await service.reserve(userId, "writing_feedback", now);

    // 2nd reservation passes daily (1 < 5) then hits monthly (1 >= 1) and must roll back daily
    await expect(service.reserve(userId, "writing_feedback", now)).rejects.toMatchObject({
      errorCode: "AI_QUOTA_EXCEEDED",
      statusCode: 429,
    });

    const daily = store.get(`${userId}:writing_feedback:D:2026-12-06`);
    const monthly = store.get(`${userId}:writing_feedback:M:2026-12`);
    expect(daily?.reserved).toBe(1);
    expect(monthly?.reserved).toBe(1);
  });

  it("blocks FREE tier with 429 AI_QUOTA_EXCEEDED when global monthlyBudgetUsd is exceeded while PRO/STAFF continue", async () => {
    settings.monthlyBudgetUsd = 50;
    vi.spyOn(AiUsageLogModel, "aggregate").mockResolvedValue([{ totalCostUsd: 52.5 }]);
    const userId = new mongoose.Types.ObjectId().toString();
    const now = new Date("2026-12-06T10:00:00.000Z");

    const freeService = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("FREE") });
    await expect(freeService.reserve(userId, "writing_feedback", now)).rejects.toMatchObject({
      errorCode: "AI_QUOTA_EXCEEDED",
      statusCode: 429,
    });
    expect(store.get(`${userId}:writing_feedback:D:2026-12-06`)?.reserved ?? 0).toBe(0);

    const proService = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("PRO") });
    const proRes = await proService.reserve(userId, "writing_feedback", now);
    expect(proRes.reservationId).toBeTruthy();

    const staffService = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("STAFF") });
    const staffRes = await staffService.reserve(userId, "writing_feedback", now);
    expect(staffRes.reservationId).toBeTruthy();
  });

  it("blocks FREE tier with 403 PREMIUM_REQUIRED when freeTierPolicy sets pro_only", async () => {
    settings.freeTierPolicy.writingAccess = "pro_only";
    const service = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("FREE") });
    const userId = new mongoose.Types.ObjectId().toString();

    await expect(service.reserve(userId, "writing_feedback")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service.reserve(userId, "writing_feedback")).rejects.toMatchObject({
      errorCode: "PREMIUM_REQUIRED",
    });
  });

  it("uses Asia/Ho_Chi_Minh timezone boundary (23:59 VN vs 00:00 VN) for daily keys and resetAt", async () => {
    const service = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("FREE") });
    const userId = new mongoose.Types.ObjectId().toString();

    // 2026-12-06T16:59:59.000Z === 2026-12-06 23:59:59 VN
    const beforeMidnight = new Date("2026-12-06T16:59:59.000Z");
    // 2026-12-06T17:00:00.000Z === 2026-12-07 00:00:00 VN
    const afterMidnight = new Date("2026-12-06T17:00:00.000Z");

    await service.reserve(userId, "writing_feedback", beforeMidnight);
    await service.reserve(userId, "writing_feedback", afterMidnight);

    expect(store.get(`${userId}:writing_feedback:D:2026-12-06`)?.reserved).toBe(1);
    expect(store.get(`${userId}:writing_feedback:D:2026-12-07`)?.reserved).toBe(1);

    const usage = await service.getUsage(userId, beforeMidnight);
    expect(usage.items.writing_feedback).toEqual({
      tier: "FREE",
      daily: { used: 1, limit: 2 },
      monthly: { used: 2, limit: 20 },
      resetAt: new Date("2026-12-06T17:00:00.000Z"),
    });
  });

  it("rolls over both daily and monthly VN keys across 2026-12-31 23:59:59 VN -> 2027-01-01 00:00:00 VN", async () => {
    const service = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("FREE") });
    const userId = new mongoose.Types.ObjectId().toString();

    await service.reserve(userId, "writing_feedback", new Date("2026-12-31T16:59:59.000Z"));
    await service.reserve(userId, "writing_feedback", new Date("2026-12-31T17:00:00.000Z"));

    expect(store.get(`${userId}:writing_feedback:D:2026-12-31`)?.reserved).toBe(1);
    expect(store.get(`${userId}:writing_feedback:M:2026-12`)?.reserved).toBe(1);
    expect(store.get(`${userId}:writing_feedback:D:2027-01-01`)?.reserved).toBe(1);
    expect(store.get(`${userId}:writing_feedback:M:2027-01`)?.reserved).toBe(1);
  });

  it("rolls back daily reservation if step 2 throws an unexpected DB error", async () => {
    const service = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("FREE") });
    const userId = new mongoose.Types.ObjectId().toString();
    const now = new Date("2026-12-06T10:00:00.000Z");

    const origFindOneAndUpdate = AiQuotaCounterModel.findOneAndUpdate;
    let callCount = 0;
    vi.spyOn(AiQuotaCounterModel, "findOneAndUpdate").mockImplementation(((...args: unknown[]) => {
      callCount += 1;
      if (callCount === 2) {
        return Promise.reject(new Error("Transient Mongo connection reset"));
      }
      return (origFindOneAndUpdate as (...a: unknown[]) => unknown)(...args);
    }) as never);

    await expect(service.reserve(userId, "writing_feedback", now)).rejects.toThrow(
      "Transient Mongo connection reset"
    );
    expect(store.get(`${userId}:writing_feedback:D:2026-12-06`)?.reserved).toBe(0);
  });

  it("keeps double release and double commit idempotent without negative reserved counts", async () => {
    const service = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("FREE") });
    const userId = new mongoose.Types.ObjectId().toString();
    const now = new Date("2026-12-06T10:00:00.000Z");

    const r1 = await service.reserve(userId, "writing_feedback", now);
    await service.release(r1.reservationId);
    await service.release(r1.reservationId);

    const daily = store.get(`${userId}:writing_feedback:D:2026-12-06`);
    const monthly = store.get(`${userId}:writing_feedback:M:2026-12`);
    expect(daily?.reserved).toBe(0);
    expect(monthly?.reserved).toBe(0);

    const r2 = await service.reserve(userId, "writing_feedback", now);
    await service.commit(r2.reservationId);
    await service.commit(r2.reservationId);
    expect(daily?.used).toBe(1);
    expect(daily?.reserved).toBe(0);
    expect(monthly?.used).toBe(1);
    expect(monthly?.reserved).toBe(0);
  });

  it("blocks FREE speaking_feedback on pro_only while allowing PRO/STAFF, and enforces exact monthlyBudgetUsd threshold and 0-limit features", async () => {
    settings.freeTierPolicy.speakingAccess = "pro_only";
    const userId = new mongoose.Types.ObjectId().toString();
    const now = new Date("2026-12-06T10:00:00.000Z");

    const freeService = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("FREE") });
    await expect(freeService.reserve(userId, "speaking_feedback", now)).rejects.toMatchObject({
      errorCode: "PREMIUM_REQUIRED",
      statusCode: 403,
    });

    // PRO & STAFF remain unaffected by freeTierPolicy
    const proService = new AiQuotaService({ resolve: vi.fn().mockResolvedValue("PRO") });
    await expect(proService.reserve(userId, "speaking_feedback", now)).resolves.toMatchObject({
      reservationId: expect.any(String),
    });

    // 0-limit feature (dictionary_ai for FREE) -> 429 AI_QUOTA_EXCEEDED
    await expect(freeService.reserve(userId, "dictionary_ai", now)).rejects.toMatchObject({
      errorCode: "AI_QUOTA_EXCEEDED",
      statusCode: 429,
    });

    // Exact monthlyBudgetUsd boundary (>= blocks FREE)
    settings.monthlyBudgetUsd = 25;
    vi.spyOn(AiUsageLogModel, "aggregate").mockResolvedValueOnce([{ totalCostUsd: 25 }]);
    await expect(freeService.reserve(userId, "writing_feedback", now)).rejects.toMatchObject({
      errorCode: "AI_QUOTA_EXCEEDED",
      statusCode: 429,
    });

    // monthlyBudgetUsd = 0 disables budget cap check
    settings.monthlyBudgetUsd = 0;
    await expect(freeService.reserve(userId, "writing_feedback", now)).resolves.toMatchObject({
      reservationId: expect.any(String),
    });
  });
});
