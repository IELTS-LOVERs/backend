import crypto from "node:crypto";
import type { Server } from "node:http";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { app } from "../app.js";
import { invalidateAuthUserCache } from "../common/middlewares/auth.middleware.js";
import { env } from "../config/env.js";
import { AiJobModel, type IAiJob } from "../modules/ai-gateway/ai-job.model.js";
import { AiWritingFeedbackModel } from "../modules/ai-feedback/ai-writing-feedback.model.js";
import { AiJobWorker } from "../modules/ai-gateway/ai-job.worker.js";
import { AiQuotaCounterModel } from "../modules/ai-gateway/ai-quota-counter.model.js";
import { AiQuotaService } from "../modules/ai-gateway/ai-quota.service.js";
import {
  AiSettingsModel,
  buildDefaultAiSettings,
  type IAiSettings,
} from "../modules/ai-gateway/ai-settings.model.js";
import { signAccessToken } from "../modules/auth/auth.service.js";
import { setGoogleTokenVerifierForTesting } from "../modules/auth/google-oauth.service.js";
import { BillingPlanModel } from "../modules/billing/billing-plan.model.js";
import { PaymentOrderModel } from "../modules/billing/payment-order.model.js";
import { PaymentWebhookEventModel } from "../modules/billing/payment-webhook-event.model.js";
import { SubscriptionModel } from "../modules/billing/subscription.model.js";
import { CourseChapterModel } from "../modules/courses/course-chapter.model.js";
import { CourseEnrollmentModel } from "../modules/courses/course-enrollment.model.js";
import { CourseLessonProgressModel } from "../modules/courses/course-lesson-progress.model.js";
import { CourseLessonModel } from "../modules/courses/course-lesson.model.js";
import { CourseModel } from "../modules/courses/course.model.js";
import { DictionaryCacheModel } from "../modules/dictionary/dictionary-cache.model.js";
import { DictionaryLexiconModel } from "../modules/dictionary/dictionary-lexicon.model.js";
import { InAppNotificationModel } from "../modules/notifications/notification.model.js";
import { UserModel, type IUser } from "../modules/users/user.model.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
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

function createUserFindByIdStub(
  resolver: (id: string) => IUser | null
): typeof UserModel.findById {
  return ((id: unknown) => {
    const doc = resolver(String(id));
    const query = {
      select: vi.fn().mockImplementation(() => {
        const res = Promise.resolve(doc) as Promise<IUser | null> & {
          lean: () => Promise<IUser | null>;
        };
        res.lean = vi.fn().mockResolvedValue(doc);
        return res;
      }),
    };
    return query as never;
  }) as never;
}

function signSepayWebhook(rawBody: string, secret: string, tsSec: number): string {
  return (
    "sha256=" +
    crypto
      .createHmac("sha256", secret)
      .update(`${tsSec}.${rawBody}`)
      .digest("hex")
  );
}

function createInMemoryAiCounterStore() {
  const counters = new Map<string, { userId: unknown; feature: string; periodKey: string; used: number; reserved: number }>();

  const keyOf = (filter: { userId: unknown; feature: string; periodKey: string }) =>
    `${String(filter.userId)}:${filter.feature}:${filter.periodKey}`;

  vi.spyOn(AiQuotaCounterModel, "updateOne").mockImplementation((async (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean }
  ) => {
    const k = keyOf(filter as { userId: unknown; feature: string; periodKey: string });
    let doc = counters.get(k);

    if (!doc && options?.upsert) {
      const onInsert = (update.$setOnInsert ?? {}) as { used?: number; reserved?: number };
      doc = {
        userId: filter.userId,
        feature: String(filter.feature),
        periodKey: String(filter.periodKey),
        used: onInsert.used ?? 0,
        reserved: onInsert.reserved ?? 0,
      };
      counters.set(k, doc);
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1 } as never;
    }

    if (!doc) {
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0 } as never;
    }

    const reservedGt = (filter.reserved as { $gt?: number } | undefined)?.$gt;
    if (reservedGt !== undefined && !(doc.reserved > reservedGt)) {
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0 } as never;
    }

    const inc = (update.$inc ?? {}) as { used?: number; reserved?: number };
    doc.used += inc.used ?? 0;
    doc.reserved += inc.reserved ?? 0;
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1 } as never;
  }) as never);

  vi.spyOn(AiQuotaCounterModel, "findOneAndUpdate").mockImplementation((async (
    filter: Record<string, unknown>,
    update: Record<string, unknown>
  ) => {
    const k = keyOf(filter as { userId: unknown; feature: string; periodKey: string });
    const doc = counters.get(k);
    if (!doc) return null;

    const expr = filter.$expr as { $lt?: [unknown, number] } | undefined;
    const limit = expr?.$lt?.[1];
    if (typeof limit === "number" && doc.used + doc.reserved >= limit) {
      return null;
    }

    const inc = (update.$inc ?? {}) as { used?: number; reserved?: number };
    doc.used += inc.used ?? 0;
    doc.reserved += inc.reserved ?? 0;
    return { ...doc } as never;
  }) as never);

  vi.spyOn(AiQuotaCounterModel, "find").mockImplementation(((filter: Record<string, unknown>) => {
    const uid = String(filter.userId);
    const periodKeys = ((filter.periodKey as { $in?: string[] })?.$in ?? []);
    const matched = [...counters.values()].filter(
      (c) => String(c.userId) === uid && periodKeys.includes(c.periodKey)
    );
    return {
      lean: vi.fn().mockResolvedValue(matched),
    } as never;
  }) as never);

  return counters;
}

describe("Đợt 4 Backend Concurrency & Load Probes (Phase 12 Hardening)", () => {
  const origEnablePremium = env.ENABLE_PREMIUM_TIERS;
  const origWebhookSecret = env.SEPAY_WEBHOOK_SECRET;
  const origWebhookMode = env.SEPAY_WEBHOOK_AUTH_MODE;
  const origAccountNumber = env.SEPAY_ACCOUNT_NUMBER;
  const origTolerance = env.SEPAY_WEBHOOK_TOLERANCE_SECONDS;
  const origGoogleClientId = env.GOOGLE_CLIENT_ID;
  const origRequireApproval = env.REQUIRE_ACCOUNT_APPROVAL;
  const origSingleDeviceRoles = [...env.SINGLE_DEVICE_ROLES];

  beforeEach(() => {
    invalidateAuthUserCache();
  });

  afterEach(() => {
    invalidateAuthUserCache();
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = origEnablePremium;
    env.SEPAY_WEBHOOK_SECRET = origWebhookSecret;
    env.SEPAY_WEBHOOK_AUTH_MODE = origWebhookMode;
    env.SEPAY_ACCOUNT_NUMBER = origAccountNumber;
    env.SEPAY_WEBHOOK_TOLERANCE_SECONDS = origTolerance;
    env.GOOGLE_CLIENT_ID = origGoogleClientId;
    (env as { REQUIRE_ACCOUNT_APPROVAL: boolean }).REQUIRE_ACCOUNT_APPROVAL =
      origRequireApproval;
    (env as { SINGLE_DEVICE_ROLES: string[] }).SINGLE_DEVICE_ROLES = [
      ...origSingleDeviceRoles,
    ];
    setGoogleTokenVerifierForTesting(null);
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. 50 Parallel AI Jobs Load Probe
  // =========================================================================
  describe("1. 50 Parallel AI Jobs Load Probe (AiJobWorker + AiQuotaService)", () => {
    it("enforces atomic quota reservations across 50 parallel calls and drains 50 jobs with zero leaked reservations", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
      const counters = createInMemoryAiCounterStore();
      const userId = new mongoose.Types.ObjectId();

      const settings: IAiSettings = {
        ...buildDefaultAiSettings(),
        updatedAt: new Date(),
      };
      settings.quotas.PRO.writing_feedback = { daily: 40, monthly: 40 };
      settings.quotas.FREE.writing_feedback = { daily: 2, monthly: 20 };

      vi.spyOn(AiSettingsModel, "findById").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue(settings),
      })) as never);

      const proUser = {
        _id: userId,
        role: "student",
        accountTier: "premium",
        proExpiresAt: new Date(Date.now() + 86_400_000),
        proTrialEndsAt: null,
      } as unknown as IUser;
      vi.spyOn(UserModel, "findById").mockImplementation(
        createUserFindByIdStub(() => proUser)
      );

      const quotaService = new AiQuotaService();
      const fixedNow = new Date("2026-12-08T05:00:00.000Z");

      // Phase A: Fire 50 concurrent reserve() calls against daily/monthly limit = 40
      const reserveResults = await Promise.allSettled(
        Array.from({ length: 50 }, () =>
          quotaService.reserve(userId.toString(), "writing_feedback", fixedNow)
        )
      );

      const fulfilledReserves = reserveResults.filter(
        (r): r is PromiseFulfilledResult<{ reservationId: string }> =>
          r.status === "fulfilled"
      );
      const rejectedReserves = reserveResults.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected"
      );

      expect(fulfilledReserves).toHaveLength(40);
      expect(rejectedReserves).toHaveLength(10);
      for (const rej of rejectedReserves) {
        expect(rej.reason).toMatchObject({
          statusCode: 429,
          errorCode: "AI_QUOTA_EXCEEDED",
        });
      }

      // Phase B: Enqueue 50 jobs (40 with real reservations + 10 extra to ensure 50 worker jobs processed)
      // 30 succeed (commit), 10 fail permanently (release), 10 succeed without reservation (staff-style/extra)
      const jobs = new Map<string, IAiJob>();
      for (let i = 0; i < 50; i += 1) {
        const jobId = new mongoose.Types.ObjectId();
        const shouldFail = i >= 30 && i < 40;
        jobs.set(jobId.toString(), {
          _id: jobId,
          type: "writing_feedback",
          status: "queued",
          requestedBy: userId,
          targetRef: { kind: "attempt", id: new mongoose.Types.ObjectId() },
          idempotencyKey: `probe-job-${i}`,
          quotaReservationId:
            i < 40 ? fulfilledReserves[i]!.value.reservationId : undefined,
          attempts: 0,
          runAfter: new Date(Date.now() - 1000),
          payload: { shouldFail, idx: i },
          progress: 0,
          createdAt: new Date(Date.now() + i),
          updatedAt: new Date(),
        } as unknown as IAiJob);
      }

      vi.spyOn(AiJobModel, "findOneAndUpdate").mockImplementation((async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>
      ) => {
        // Claim next job query uses $or
        if (Array.isArray(filter.$or)) {
          const candidate = [...jobs.values()]
            .filter((j) => j.status === "queued")
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
          if (!candidate) return null;
          const setFields = (update.$set ?? {}) as Partial<IAiJob>;
          const incFields = (update.$inc ?? {}) as { attempts?: number };
          candidate.status = setFields.status ?? "running";
          candidate.lockedUntil = setFields.lockedUntil;
          candidate.startedAt = setFields.startedAt;
          candidate.attempts += incFields.attempts ?? 0;
          return { ...candidate } as never;
        }

        // Transition running -> succeeded | failed | queued | lease renewal
        const idStr = String(filter._id);
        const doc = jobs.get(idStr);
        if (
          !doc ||
          (filter.status && doc.status !== filter.status) ||
          (filter.attempts !== undefined && doc.attempts !== filter.attempts)
        ) {
          return null;
        }
        const lockedUntilGte = (filter.lockedUntil as { $gte?: Date } | undefined)?.$gte;
        if (
          lockedUntilGte &&
          (!doc.lockedUntil || doc.lockedUntil.getTime() < lockedUntilGte.getTime())
        ) {
          return null;
        }
        const setFields = (update.$set ?? {}) as Partial<IAiJob>;
        Object.assign(doc, setFields);
        const maxFields = (update.$max ?? {}) as { lockedUntil?: Date };
        if (maxFields.lockedUntil) {
          doc.lockedUntil =
            !doc.lockedUntil || maxFields.lockedUntil.getTime() > doc.lockedUntil.getTime()
              ? maxFields.lockedUntil
              : doc.lockedUntil;
        }
        if ((update.$unset as Record<string, unknown> | undefined)?.lockedUntil) {
          doc.lockedUntil = undefined;
        }
        return { ...doc } as never;
      }) as never);

      vi.spyOn(AiWritingFeedbackModel, "updateOne").mockResolvedValue({
        acknowledged: true,
        matchedCount: 1,
        modifiedCount: 1,
      } as never);

      vi.spyOn(InAppNotificationModel, "create").mockResolvedValue({} as never);

      const worker = new AiJobWorker({
        quotaService,
        concurrency: 10,
        maxAttempts: 2,
      });

      let handledCount = 0;
      worker.registerHandler("writing_feedback", async (job) => {
        handledCount += 1;
        await new Promise((r) => setTimeout(r, 2));
        if (job.payload?.shouldFail) {
          const err = new Error("Invalid essay payload");
          Object.assign(err, { errorCode: "VALIDATION_ERROR", statusCode: 400 });
          throw Object.assign(
            new (await import("../common/errors/AppError.js")).BadRequestError(
              "VALIDATION_ERROR",
              "Invalid essay payload"
            )
          );
        }
        return { collection: "aiwritingfeedbacks", id: new mongoose.Types.ObjectId() };
      });

      let totalClaimed = 0;
      while (true) {
        const started = await worker.tick();
        if (started === 0) break;
        totalClaimed += started;
      }
      await worker.stop();

      expect(totalClaimed).toBe(50);
      expect(handledCount).toBe(50);

      const allJobs = [...jobs.values()];
      expect(allJobs.filter((j) => j.status === "succeeded")).toHaveLength(40);
      expect(allJobs.filter((j) => j.status === "failed")).toHaveLength(10);

      // Zero leaked reservations & exact committed count = 30
      for (const counter of counters.values()) {
        expect(counter.reserved).toBe(0);
        expect(counter.used).toBe(30);
      }

      // The 10 failed jobs released their reservations, so 10 new reserves must succeed!
      const postReleaseReserves = await Promise.allSettled(
        Array.from({ length: 12 }, () =>
          quotaService.reserve(userId.toString(), "writing_feedback", fixedNow)
        )
      );
      expect(postReleaseReserves.filter((r) => r.status === "fulfilled")).toHaveLength(10);
      expect(postReleaseReserves.filter((r) => r.status === "rejected")).toHaveLength(2);
    });
  });

  // =========================================================================
  // 2. 120 req/min Dictionary Load Probe
  // =========================================================================
  describe("2. 120 req/min Dictionary Load Probe (HTTP + Caching + PRO + Rate Limit)", () => {
    it("handles 120 rapid PRO dictionary lookups with cache hit/miss and rate-limits the 121st request (429)", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;

      const proId = new mongoose.Types.ObjectId();
      const proSid = `sid-dict-pro-${proId.toString()}`;
      const proUser = {
        _id: proId,
        email: "dict-pro@test.local",
        role: "student",
        status: "active",
        accountTier: "premium",
        proExpiresAt: new Date(Date.now() + 86_400_000),
        tokenVersion: 0,
        activeSessionId: proSid,
      } as unknown as IUser;
      const proToken = signAccessToken(proUser, proSid);

      const freeId = new mongoose.Types.ObjectId();
      const freeSid = `sid-dict-free-${freeId.toString()}`;
      const freeUser = {
        _id: freeId,
        email: "dict-free@test.local",
        role: "student",
        status: "active",
        accountTier: "free",
        proExpiresAt: null,
        proTrialEndsAt: null,
        tokenVersion: 0,
        activeSessionId: freeSid,
      } as unknown as IUser;
      const freeToken = signAccessToken(freeUser, freeSid);

      vi.spyOn(UserModel, "findById").mockImplementation(
        createUserFindByIdStub((id) => (id === proId.toString() ? proUser : freeUser))
      );

      // In-memory cache + lexicon stub (offline-safe: no external dictionaryapi.dev call needed)
      const dictCache = new Map<
        string,
        { _id: mongoose.Types.ObjectId; payload: Record<string, unknown>; hits: number; expiresAt: Date }
      >();

      vi.spyOn(DictionaryCacheModel, "findOne").mockImplementation(((filter: Record<string, unknown>) => {
        const cacheKey = `${filter.dir}:${filter.key}:${filter.kind}`;
        const hit = dictCache.get(cacheKey) ?? null;
        return {
          lean: vi.fn().mockResolvedValue(hit),
        } as never;
      }) as never);

      vi.spyOn(DictionaryCacheModel, "updateOne").mockImplementation((() =>
        Promise.resolve({ modifiedCount: 1 })
      ) as never);

      // Warm cache via lexicon -> 0 external network calls
      vi.spyOn(DictionaryLexiconModel, "findOne").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue({
          key: "resilient",
          dir: "en-vi",
          headword: "resilient",
          ipa: { uk: "/rɪˈzɪl.i.ənt/", us: "/rɪˈzɪl.jənt/" },
          senses: [{ pos: "adjective", meaningVi: "kiên cường, bền bỉ" }],
          synonyms: ["hardy"],
          antonyms: ["fragile"],
          source: { name: "IELTSLOVERs Lexicon", license: "Internal" },
        }),
      })) as never);

      // Seed cache on first call or simulate cached response
      dictCache.set("en-vi:resilient:word", {
        _id: new mongoose.Types.ObjectId(),
        payload: {
          found: true,
          query: "resilient",
          headword: "resilient",
          dir: "en-vi",
          ipa: { uk: "/rɪˈzɪl.i.ənt/" },
          senses: [{ pos: "adjective", meaningVi: "kiên cường" }],
          source: "lexicon",
        },
        hits: 1,
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      // FREE student on isolated forwarded IP is blocked with 403 PREMIUM_REQUIRED
      const freeRes = await fetch(`${baseUrl}/api/dictionary/lookup?q=resilient&dir=en-vi`, {
        headers: {
          Authorization: `Bearer ${freeToken}`,
          "X-Forwarded-For": "198.51.100.10",
        },
      });
      expect(freeRes.status).toBe(403);
      const freeBody = (await freeRes.json()) as { error: { code: string } };
      expect(freeBody.error.code).toBe("PREMIUM_REQUIRED");

      // 120 rapid PRO requests on dedicated forwarded IP -> all 120 succeed (HTTP 200)
      const loadIp = "198.51.100.20";
      const statuses: number[] = [];
      for (let batch = 0; batch < 12; batch += 1) {
        const batchResponses = await Promise.all(
          Array.from({ length: 10 }, () =>
            fetch(`${baseUrl}/api/dictionary/lookup?q=resilient&dir=en-vi`, {
              headers: {
                Authorization: `Bearer ${proToken}`,
                "X-Forwarded-For": loadIp,
              },
            })
          )
        );
        for (const r of batchResponses) {
          statuses.push(r.status);
        }
      }

      expect(statuses).toHaveLength(120);
      expect(statuses.every((s) => s === 200)).toBe(true);

      // 121st request within same 60s window hits rate limiter -> 429 TOO_MANY_REQUESTS
      const overLimitRes = await fetch(
        `${baseUrl}/api/dictionary/lookup?q=resilient&dir=en-vi`,
        {
          headers: {
            Authorization: `Bearer ${proToken}`,
            "X-Forwarded-For": loadIp,
          },
        }
      );
      expect(overLimitRes.status).toBe(429);
      const overBody = (await overLimitRes.json()) as { error: { code: string } };
      expect(overBody.error.code).toBe("TOO_MANY_REQUESTS");
    });
  });

  // =========================================================================
  // 3. Parallel SePay Duplicate & Replay Webhooks
  // =========================================================================
  describe("3. Parallel SePay Duplicate & Replay Webhooks", () => {
    const webhookSecret = "sepay-concurrency-secret-32chars!";

    beforeEach(() => {
      env.SEPAY_WEBHOOK_AUTH_MODE = "hmac";
      env.SEPAY_WEBHOOK_SECRET = webhookSecret;
      env.SEPAY_ACCOUNT_NUMBER = "0987654321";
      env.SEPAY_WEBHOOK_TOLERANCE_SECONDS = 300;
    });

    function setupInMemoryBillingStore(initialOrder: {
      _id: mongoose.Types.ObjectId;
      orderCode: string;
      userId: mongoose.Types.ObjectId;
      itemType: "plan";
      itemId: "PRO_1M";
      planCode: "PRO_1M";
      amountVnd: number;
      status: "pending" | "paid" | "amount_mismatch";
      expiresAt: Date;
      paidAt?: Date;
      fulfillmentPending?: boolean;
      paidSource?: string;
      sepayTransactionId?: string;
      referenceCode?: string;
    }) {
      const orderState = { ...initialOrder };
      const webhookEvents = new Map<string, Record<string, unknown>>();
      let sideEffectCount = 0;

      vi.spyOn(PaymentWebhookEventModel, "findOne").mockImplementation(((filter: Record<string, unknown>) => {
        const key = `${filter.provider}:${filter.eventId}`;
        const found = webhookEvents.get(key) ?? null;
        return {
          lean: vi.fn().mockResolvedValue(found),
        } as never;
      }) as never);

      vi.spyOn(PaymentWebhookEventModel, "create").mockImplementation((async (
        doc: Record<string, unknown>
      ) => {
        const key = `${doc.provider}:${doc.eventId}`;
        if (webhookEvents.has(key)) {
          throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
        }
        webhookEvents.set(key, { ...doc });
        return doc as never;
      }) as never);

      vi.spyOn(PaymentWebhookEventModel, "updateOne").mockImplementation((async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>
      ) => {
        const key = `${filter.provider}:${filter.eventId}`;
        const existing = webhookEvents.get(key);
        if (!existing) {
          return { acknowledged: true, matchedCount: 0, modifiedCount: 0 } as never;
        }
        const setFields = (update.$set ?? {}) as Record<string, unknown>;
        Object.assign(existing, setFields);
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1 } as never;
      }) as never);

      vi.spyOn(PaymentOrderModel, "findOne").mockImplementation((async (
        filter: Record<string, unknown>
      ) => {
        if (filter.orderCode === orderState.orderCode) {
          return { ...orderState } as never;
        }
        return null;
      }) as never);

      vi.spyOn(PaymentOrderModel, "findOneAndUpdate").mockImplementation((async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>
      ) => {
        // Atomic CAS check on status === "pending" && expiresAt > txDate && amountVnd
        const expGt = (filter.expiresAt as { $gt?: Date } | undefined)?.$gt;
        if (
          String(filter._id) !== String(orderState._id) ||
          orderState.status !== filter.status ||
          orderState.amountVnd !== filter.amountVnd ||
          (expGt && orderState.expiresAt.getTime() <= expGt.getTime())
        ) {
          return null;
        }
        const setFields = (update.$set ?? {}) as Partial<typeof orderState>;
        Object.assign(orderState, setFields);
        return { ...orderState } as never;
      }) as never);

      vi.spyOn(PaymentOrderModel, "updateOne").mockImplementation((async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>
      ) => {
        if (
          (filter._id && String(filter._id) !== String(orderState._id)) ||
          (filter.status && orderState.status !== filter.status) ||
          (filter.fulfillmentPending !== undefined &&
            Boolean(orderState.fulfillmentPending) !== Boolean(filter.fulfillmentPending))
        ) {
          return { acknowledged: true, matchedCount: 0, modifiedCount: 0 } as never;
        }
        const setFields = (update.$set ?? {}) as Partial<typeof orderState>;
        Object.assign(orderState, setFields);
        const unsetFields = (update.$unset ?? {}) as Record<string, unknown>;
        if ("fulfillmentPending" in unsetFields) {
          delete orderState.fulfillmentPending;
        }
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1 } as never;
      }) as never);

      vi.spyOn(PaymentOrderModel, "findById").mockImplementation(((id: unknown) => {
        const doc = String(id) === String(orderState._id) ? { ...orderState } : null;
        const promise = Promise.resolve(doc) as Promise<typeof doc> & {
          lean: () => Promise<typeof doc>;
        };
        promise.lean = vi.fn().mockResolvedValue(doc);
        return promise as never;
      }) as never);

      vi.spyOn(BillingPlanModel, "findOne").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue({
          code: "PRO_1M",
          name: "PRO 1 tháng",
          type: "subscription",
          durationDays: 30,
          priceVnd: 199000,
        }),
      })) as never);

      vi.spyOn(SubscriptionModel, "findOne").mockResolvedValue(null as never);
      vi.spyOn(SubscriptionModel, "findOneAndUpdate").mockImplementation((async () => {
        // Yield across microtasks to expose any race during side effects
        await new Promise((r) => setTimeout(r, 5));
        sideEffectCount += 1;
        return {} as never;
      }) as never);
      vi.spyOn(UserModel, "findOneAndUpdate").mockResolvedValue(null);
      vi.spyOn(UserModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);
      vi.spyOn(InAppNotificationModel, "create").mockResolvedValue({} as never);

      return {
        orderState,
        webhookEvents,
        getSideEffectCount: () => sideEffectCount,
      };
    }

    it("handles Promise.all of 10 identical payload.id webhooks with 1 activation, 1 side effect, and consistent replay verdict", async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = new mongoose.Types.ObjectId();
      const store = setupInMemoryBillingStore({
        _id: orderId,
        orderCode: "ILRACE0001",
        userId,
        itemType: "plan",
        itemId: "PRO_1M",
        planCode: "PRO_1M",
        amountVnd: 199000,
        status: "pending",
        expiresAt: new Date("2026-12-08T04:00:00.000Z"),
      });

      const ts = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        id: 77001,
        gateway: "MBBank",
        transactionDate: "2026-12-08 10:00:00",
        accountNumber: "0987654321",
        code: "ILRACE0001",
        content: "ILRACE0001",
        transferType: "in",
        transferAmount: 199000,
        referenceCode: "FT77001",
      });
      const sig = signSepayWebhook(rawBody, webhookSecret, ts);

      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-sepay-timestamp": String(ts),
              "x-sepay-signature": sig,
            },
            body: rawBody,
          })
        )
      );

      expect(responses.every((r) => r.status === 200)).toBe(true);
      const bodies = (await Promise.all(responses.map((r) => r.json()))) as Array<{
        success: boolean;
        duplicate?: boolean;
      }>;

      expect(bodies.every((b) => b.success === true)).toBe(true);
      expect(bodies.filter((b) => !b.duplicate)).toHaveLength(1);
      expect(bodies.filter((b) => b.duplicate === true)).toHaveLength(9);
      expect(store.orderState.status).toBe("paid");
      expect(store.getSideEffectCount()).toBe(1);
      expect(store.webhookEvents.get("sepay:77001")).toMatchObject({
        status: "processed",
        verdict: true,
        orderCode: "ILRACE0001",
      });

      // Subsequent sequential replay hits 11000 on create -> finds processed row -> returns { success: true, duplicate: true }
      const replayRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": sig,
        },
        body: rawBody,
      });
      expect(replayRes.status).toBe(200);
      expect(await replayRes.json()).toEqual({ success: true, duplicate: true });
      expect(store.getSideEffectCount()).toBe(1);
    });

    it("handles Promise.all of 5 competing distinct payload.ids against 1 pending order: only 1 activates, others return success:false and preserve verdict:false on replay", async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = new mongoose.Types.ObjectId();
      const store = setupInMemoryBillingStore({
        _id: orderId,
        orderCode: "ILCOMP0001",
        userId,
        itemType: "plan",
        itemId: "PRO_1M",
        planCode: "PRO_1M",
        amountVnd: 199000,
        status: "pending",
        expiresAt: new Date("2026-12-08T04:00:00.000Z"),
      });

      const ts = Math.floor(Date.now() / 1000);
      const payloads = [88001, 88002, 88003, 88004, 88005].map((id) => {
        const rawBody = JSON.stringify({
          id,
          gateway: "MBBank",
          transactionDate: "2026-12-08 10:00:00",
          accountNumber: "0987654321",
          code: "ILCOMP0001",
          content: "ILCOMP0001",
          transferType: "in",
          transferAmount: 199000,
          referenceCode: `FT${id}`,
        });
        return {
          id,
          rawBody,
          sig: signSepayWebhook(rawBody, webhookSecret, ts),
        };
      });

      const responses = await Promise.all(
        payloads.map((p) =>
          fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-sepay-timestamp": String(ts),
              "x-sepay-signature": p.sig,
            },
            body: p.rawBody,
          })
        )
      );

      expect(responses.every((r) => r.status === 200)).toBe(true);
      const results = (await Promise.all(responses.map((r) => r.json()))) as Array<{
        success: boolean;
        duplicate?: boolean;
      }>;

      expect(results.filter((r) => r.success === true)).toHaveLength(1);
      expect(results.filter((r) => r.success === false)).toHaveLength(4);
      expect(store.getSideEffectCount()).toBe(1);
      expect(store.orderState.status).toBe("paid");

      // Replaying any losing payload.id preserves its stored initial verdict: false
      const loserIdx = results.findIndex((r) => r.success === false);
      const loser = payloads[loserIdx]!;
      expect(store.webhookEvents.get(`sepay:${loser.id}`)).toMatchObject({
        status: "unmatched",
        verdict: false,
      });
      const loserReplayRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": loser.sig,
        },
        body: loser.rawBody,
      });
      expect(loserReplayRes.status).toBe(200);
      expect(await loserReplayRes.json()).toEqual({ success: false, duplicate: true });
    });

    it("re-drives an existing event stuck in status='received' on 11000 duplicate-key and transitions it to processed", async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = new mongoose.Types.ObjectId();
      const store = setupInMemoryBillingStore({
        _id: orderId,
        orderCode: "ILSTUCK01",
        userId,
        itemType: "plan",
        itemId: "PRO_1M",
        planCode: "PRO_1M",
        amountVnd: 199000,
        status: "pending",
        expiresAt: new Date("2026-12-08T04:00:00.000Z"),
      });

      // Pre-seed a stuck "received" row (simulating crash after insert-first before updateOne)
      store.webhookEvents.set("sepay:99001", {
        provider: "sepay",
        eventId: "99001",
        status: "received",
        verdict: false,
      });

      const ts = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        id: 99001,
        gateway: "MBBank",
        transactionDate: "2026-12-08 10:00:00",
        accountNumber: "0987654321",
        code: "ILSTUCK01",
        content: "ILSTUCK01",
        transferType: "in",
        transferAmount: 199000,
        referenceCode: "FT99001",
      });
      const sig = signSepayWebhook(rawBody, webhookSecret, ts);

      const redriveRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": sig,
        },
        body: rawBody,
      });

      expect(redriveRes.status).toBe(200);
      expect(await redriveRes.json()).toEqual({ success: true });
      expect(store.orderState.status).toBe("paid");
      expect(store.getSideEffectCount()).toBe(1);
      expect(store.webhookEvents.get("sepay:99001")).toMatchObject({
        status: "processed",
        verdict: true,
        orderCode: "ILSTUCK01",
      });

      // Next delivery hits 11000 and sees status !== "received" -> returns { success: true, duplicate: true }
      const replayRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": sig,
        },
        body: rawBody,
      });
      expect(replayRes.status).toBe(200);
      expect(await replayRes.json()).toEqual({ success: true, duplicate: true });
      expect(store.getSideEffectCount()).toBe(1);
    });
  });

  // =========================================================================
  // 4. Parallel POST /api/auth/google Linking Race
  // =========================================================================
  describe("4. Parallel POST /api/auth/google Linking Race & Single-Device Enforcement", () => {
    it("handles concurrent Google logins linking same email/sub with zero duplicate crash and consistent activeSessionId", async () => {
      env.GOOGLE_CLIENT_ID = "google-concurrency-client.apps.googleusercontent.com";
      (env as { REQUIRE_ACCOUNT_APPROVAL: boolean }).REQUIRE_ACCOUNT_APPROVAL = false;
      (env as { SINGLE_DEVICE_ROLES: string[] }).SINGLE_DEVICE_ROLES = ["student"];

      const userId = new mongoose.Types.ObjectId();
      const storedUser = {
        _id: userId,
        email: "race-student@gmail.com",
        passwordHash: "hashed-pw",
        fullName: "Race Student",
        role: "student" as const,
        status: "active" as const,
        accountTier: "free" as const,
        googleSub: undefined as string | undefined,
        tokenVersion: 0,
        refreshSessions: [] as Array<{
          sessionId?: string;
          tokenHash: string;
          createdAt: Date;
          expiresAt: Date;
          consumedTokenHashes: Array<{ tokenHash: string; rotatedAt: Date }>;
        }>,
        activeSessionId: undefined as string | undefined,
      };

      const cloneDoc = () => {
        const snapshot = {
          ...storedUser,
          refreshSessions: [...storedUser.refreshSessions],
          save: vi.fn().mockImplementation(async () => {
            await new Promise((r) => setTimeout(r, 2));
            storedUser.refreshSessions = [...snapshot.refreshSessions];
            storedUser.activeSessionId = snapshot.activeSessionId;
            if (snapshot.googleSub) {
              storedUser.googleSub = snapshot.googleSub;
            }
            return snapshot;
          }),
        };
        return snapshot;
      };

      setGoogleTokenVerifierForTesting(async () => ({
        sub: "google-sub-race-999",
        email: "race-student@gmail.com",
        emailVerified: true,
        name: "Race Student",
      }));

      vi.spyOn(UserModel, "findOne").mockImplementation((async (
        filter: Record<string, unknown>
      ) => {
        if (filter.googleSub && storedUser.googleSub === filter.googleSub) {
          return cloneDoc() as never;
        }
        if (filter.email && storedUser.email === filter.email) {
          return cloneDoc() as never;
        }
        return null;
      }) as never);

      let linkAttemptCount = 0;
      vi.spyOn(UserModel, "findOneAndUpdate").mockImplementation((async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>
      ) => {
        if (String(filter._id) !== String(storedUser._id)) {
          return null;
        }
        const setFields = (update.$set ?? {}) as { googleSub?: string };
        if (setFields.googleSub) {
          linkAttemptCount += 1;
          if (filter.$or && storedUser.googleSub) {
            return null;
          }
          storedUser.googleSub = setFields.googleSub;
          return cloneDoc() as never;
        }
        return cloneDoc() as never;
      }) as never);

      vi.spyOn(UserModel, "findById").mockImplementation(((id: unknown) => {
        const doc = String(id) === userId.toString() ? cloneDoc() : null;
        const promise = Promise.resolve(doc) as Promise<typeof doc> & {
          select: ReturnType<typeof vi.fn>;
          lean: ReturnType<typeof vi.fn>;
        };
        promise.select = vi.fn().mockReturnValue(promise);
        promise.lean = vi.fn().mockResolvedValue(doc);
        return promise as never;
      }) as never);

      vi.spyOn(UserModel, "updateOne").mockResolvedValue({
        matchedCount: 1,
        modifiedCount: 1,
      } as never);

      // Fire 2 concurrent POST /api/auth/google requests linking same email/sub
      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/auth/google`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: "valid-google-token-concurrent-1" }),
        }),
        fetch(`${baseUrl}/api/auth/google`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: "valid-google-token-concurrent-2" }),
        }),
      ]);

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      expect(linkAttemptCount).toBeGreaterThanOrEqual(1);
      expect(storedUser.googleSub).toBe("google-sub-race-999");

      const body1 = (await res1.json()) as { data: { accessToken: string } };
      const body2 = (await res2.json()) as { data: { accessToken: string } };
      const sid1 = (jwt.decode(body1.data.accessToken) as { sid: string }).sid;
      const sid2 = (jwt.decode(body2.data.accessToken) as { sid: string }).sid;

      expect(sid1).toBeTruthy();
      expect(sid2).toBeTruthy();
      expect(sid1).not.toBe(sid2);
      expect(storedUser.activeSessionId).toBeTruthy();
      expect([sid1, sid2]).toContain(storedUser.activeSessionId);

      // Verify single-device enforcement against /api/notifications:
      // only the token matching storedUser.activeSessionId succeeds; the other gets 401 SESSION_REPLACED
      vi.spyOn(UserModel, "findById").mockImplementation(
        createUserFindByIdStub(() => cloneDoc() as unknown as IUser)
      );
      vi.spyOn(InAppNotificationModel, "find").mockReturnValue({
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              lean: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      } as never);
      vi.spyOn(InAppNotificationModel, "countDocuments").mockResolvedValue(0);

      const winnerToken =
        storedUser.activeSessionId === sid1
          ? body1.data.accessToken
          : body2.data.accessToken;
      const loserToken =
        storedUser.activeSessionId === sid1
          ? body2.data.accessToken
          : body1.data.accessToken;

      const [winnerCheck, loserCheck] = await Promise.all([
        fetch(`${baseUrl}/api/notifications`, {
          headers: { Authorization: `Bearer ${winnerToken}` },
        }),
        fetch(`${baseUrl}/api/notifications`, {
          headers: { Authorization: `Bearer ${loserToken}` },
        }),
      ]);

      expect(winnerCheck.status).toBe(200);
      expect(loserCheck.status).toBe(401);
      const loserCheckBody = (await loserCheck.json()) as { error: { code: string } };
      expect(loserCheckBody.error.code).toBe("SESSION_REPLACED");
    });

    it("handles concurrent Google registration race on brand-new user when UserModel.create throws 11000", async () => {
      env.GOOGLE_CLIENT_ID = "google-concurrency-client.apps.googleusercontent.com";
      (env as { REQUIRE_ACCOUNT_APPROVAL: boolean }).REQUIRE_ACCOUNT_APPROVAL = false;
      (env as { SINGLE_DEVICE_ROLES: string[] }).SINGLE_DEVICE_ROLES = ["student"];

      const userId = new mongoose.Types.ObjectId();
      let createdUser: {
        _id: mongoose.Types.ObjectId;
        email: string;
        passwordHash: string;
        fullName: string;
        role: "student";
        status: "active";
        accountTier: "free";
        googleSub: string;
        tokenVersion: number;
        refreshSessions: Array<{
          sessionId?: string;
          tokenHash: string;
          createdAt: Date;
          expiresAt: Date;
          consumedTokenHashes: Array<{ tokenHash: string; rotatedAt: Date }>;
        }>;
        activeSessionId?: string;
      } | null = null;

      const makeInstance = () => {
        const doc = {
          ...createdUser!,
          refreshSessions: [...createdUser!.refreshSessions],
          save: vi.fn().mockImplementation(async () => {
            createdUser!.refreshSessions = [...doc.refreshSessions];
            createdUser!.activeSessionId = doc.activeSessionId;
            return doc;
          }),
        };
        return doc;
      };

      setGoogleTokenVerifierForTesting(async () => ({
        sub: "google-sub-brand-new-1",
        email: "new-google@gmail.com",
        emailVerified: true,
        name: "Brand New",
      }));

      vi.spyOn(UserModel, "findOne").mockImplementation((async () => {
        return createdUser ? (makeInstance() as never) : null;
      }) as never);

      vi.spyOn(UserModel, "create").mockImplementation((async (data: Record<string, unknown>) => {
        await new Promise((r) => setTimeout(r, 5));
        if (createdUser) {
          throw Object.assign(new Error("E11000 duplicate email"), { code: 11000 });
        }
        createdUser = {
          _id: userId,
          email: String(data.email),
          passwordHash: String(data.passwordHash),
          fullName: String(data.fullName),
          role: "student",
          status: "active",
          accountTier: "free",
          googleSub: String(data.googleSub),
          tokenVersion: 0,
          refreshSessions: [],
        };
        return makeInstance() as never;
      }) as never);

      vi.spyOn(UserModel, "findOneAndUpdate").mockResolvedValue(null);
      vi.spyOn(UserModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);

      const [r1, r2] = await Promise.all([
        fetch(`${baseUrl}/api/auth/google`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: "valid-new-google-token-1" }),
        }),
        fetch(`${baseUrl}/api/auth/google`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: "valid-new-google-token-2" }),
        }),
      ]);

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(createdUser).not.toBeNull();
      expect(createdUser!.activeSessionId).toBeTruthy();
    });
  });

  // =========================================================================
  // 5. Parallel Course Enrollment & Progress Updates
  // =========================================================================
  describe("5. Parallel Course Enrollment & Monotonic Progress Updates", () => {
    it("allows only 1 enrollment to succeed (201) and increment enrolledCount once across 5 concurrent POST /enroll calls", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
      const courseId = new mongoose.Types.ObjectId();
      const studentId = new mongoose.Types.ObjectId();
      const sid = `sid-enroll-${studentId.toString()}`;
      const studentUser = {
        _id: studentId,
        email: "enroll-pro@test.local",
        role: "student",
        status: "active",
        accountTier: "premium",
        proExpiresAt: new Date(Date.now() + 86_400_000),
        tokenVersion: 0,
        activeSessionId: sid,
      } as unknown as IUser;
      const token = signAccessToken(studentUser, sid);

      vi.spyOn(UserModel, "findById").mockImplementation(
        createUserFindByIdStub(() => studentUser)
      );

      let enrolledCount = 10;
      let enrollmentDoc: Record<string, unknown> | null = null;

      vi.spyOn(CourseModel, "findOne").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue({
          _id: courseId,
          slug: "concurrent-course",
          title: "Concurrent Course",
          accessModel: "pro_included",
          unlockMode: "free_order",
          defaultDurationDays: 180,
          status: "published",
        }),
      })) as never);

      vi.spyOn(CourseModel, "updateOne").mockImplementation((async (
        _filter: unknown,
        update: Record<string, unknown>
      ) => {
        const inc = (update.$inc ?? {}) as { "stats.enrolledCount"?: number };
        enrolledCount += inc["stats.enrolledCount"] ?? 0;
        return { modifiedCount: 1 } as never;
      }) as never);

      vi.spyOn(CourseEnrollmentModel, "findOne").mockImplementation((() => ({
        lean: vi.fn().mockImplementation(async () => enrollmentDoc),
      })) as never);

      vi.spyOn(CourseEnrollmentModel, "create").mockImplementation((async (
        payload: Record<string, unknown>
      ) => {
        await new Promise((r) => setTimeout(r, 5));
        if (enrollmentDoc) {
          throw Object.assign(new Error("E11000 duplicate enrollment"), { code: 11000 });
        }
        enrollmentDoc = {
          _id: new mongoose.Types.ObjectId(),
          ...payload,
        };
        return enrollmentDoc as never;
      }) as never);

      vi.spyOn(InAppNotificationModel, "create").mockResolvedValue({} as never);

      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${baseUrl}/api/courses/concurrent-course/enroll`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          })
        )
      );

      const statuses = responses.map((r) => r.status);
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 409)).toHaveLength(4);
      expect(enrolledCount).toBe(11);
    });

    it("monotonically preserves maxWatchedSec, videoCompleted, and progressPct under concurrent out-of-order PATCH /progress calls", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
      const courseId = new mongoose.Types.ObjectId();
      const chapterId = new mongoose.Types.ObjectId();
      const lesson1Id = new mongoose.Types.ObjectId();
      const lesson2Id = new mongoose.Types.ObjectId();
      const studentId = new mongoose.Types.ObjectId();
      const sid = `sid-prog-${studentId.toString()}`;
      const studentUser = {
        _id: studentId,
        email: "prog-pro@test.local",
        role: "student",
        status: "active",
        accountTier: "premium",
        proExpiresAt: new Date(Date.now() + 86_400_000),
        tokenVersion: 0,
        activeSessionId: sid,
      } as unknown as IUser;
      const token = signAccessToken(studentUser, sid);

      vi.spyOn(UserModel, "findById").mockImplementation(
        createUserFindByIdStub(() => studentUser)
      );

      vi.spyOn(CourseModel, "findOne").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue({
          _id: courseId,
          slug: "progress-course",
          title: "Progress Course",
          accessModel: "pro_included",
          unlockMode: "sequential",
          status: "published",
        }),
      })) as never);

      vi.spyOn(CourseChapterModel, "find").mockImplementation((() => ({
        sort: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue([
            { _id: chapterId, courseId, title: "Ch 1", order: 0 },
          ]),
        }),
      })) as never);

      vi.spyOn(CourseLessonModel, "find").mockImplementation((() => ({
        sort: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue([
            {
              _id: lesson1Id,
              courseId,
              chapterId,
              title: "Lesson 1",
              order: 0,
              isFreePreview: false,
              video: {
                provider: "youtube",
                sourceUrl: "https://youtu.be/progVid111",
                videoId: "progVid111",
                durationSec: 300,
                completionThresholdPct: 80,
              },
              documents: [],
              status: "published",
            },
            {
              _id: lesson2Id,
              courseId,
              chapterId,
              title: "Lesson 2",
              order: 1,
              isFreePreview: false,
              documents: [],
              status: "published",
            },
          ]),
        }),
      })) as never);

      const enrollmentDoc = {
        _id: new mongoose.Types.ObjectId(),
        userId: studentId,
        courseId,
        status: "active",
        source: "pro",
        expiresAt: null as Date | null,
        completedLessonsCount: 0,
        progressPct: 0,
        lastLessonId: undefined as mongoose.Types.ObjectId | undefined,
        lastAccessedAt: undefined as Date | undefined,
      };

      let progressDoc: {
        _id: mongoose.Types.ObjectId;
        userId: mongoose.Types.ObjectId;
        courseId: mongoose.Types.ObjectId;
        lessonId: mongoose.Types.ObjectId;
        watchedSec: number;
        maxWatchedSec: number;
        videoCompleted: boolean;
        practiceSubmitted: boolean;
        completedAt: Date | null;
      } | null = null;

      vi.spyOn(CourseEnrollmentModel, "findOne").mockImplementation((() => ({
        lean: vi.fn().mockImplementation(async () => ({ ...enrollmentDoc })),
      })) as never);

      vi.spyOn(CourseLessonProgressModel, "find").mockImplementation((() => ({
        lean: vi.fn().mockImplementation(async () => (progressDoc ? [{ ...progressDoc }] : [])),
      })) as never);

      vi.spyOn(CourseLessonProgressModel, "findOne").mockImplementation((() => ({
        lean: vi.fn().mockImplementation(async () => {
          // Slight yield so concurrent callers read stale snapshot before writes settle
          await new Promise((r) => setTimeout(r, 5));
          return progressDoc ? { ...progressDoc } : null;
        }),
      })) as never);

      vi.spyOn(CourseLessonProgressModel, "findOneAndUpdate").mockImplementation((async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>
      ) => {
        const setFields = (update.$set ?? {}) as Record<string, unknown>;
        const maxFields = (update.$max ?? {}) as { maxWatchedSec?: number };
        const onInsert = (update.$setOnInsert ?? {}) as Record<string, unknown>;

        if (!progressDoc) {
          progressDoc = {
            _id: new mongoose.Types.ObjectId(),
            userId: filter.userId as mongoose.Types.ObjectId,
            courseId: setFields.courseId as mongoose.Types.ObjectId,
            lessonId: filter.lessonId as mongoose.Types.ObjectId,
            watchedSec: Number(setFields.watchedSec ?? 0),
            maxWatchedSec: Number(maxFields.maxWatchedSec ?? setFields.maxWatchedSec ?? 0),
            videoCompleted: Boolean(setFields.videoCompleted ?? onInsert.videoCompleted ?? false),
            practiceSubmitted: Boolean(
              setFields.practiceSubmitted ?? onInsert.practiceSubmitted ?? false
            ),
            completedAt: (setFields.completedAt as Date | null | undefined) ?? null,
          };
        } else {
          if (setFields.watchedSec !== undefined) {
            progressDoc.watchedSec = Number(setFields.watchedSec);
          }
          if (maxFields.maxWatchedSec !== undefined) {
            progressDoc.maxWatchedSec = Math.max(
              progressDoc.maxWatchedSec,
              Number(maxFields.maxWatchedSec)
            );
          } else if (setFields.maxWatchedSec !== undefined) {
            progressDoc.maxWatchedSec = Number(setFields.maxWatchedSec);
          }
          if (setFields.videoCompleted !== undefined) {
            progressDoc.videoCompleted = Boolean(setFields.videoCompleted);
          }
          if (setFields.practiceSubmitted !== undefined) {
            progressDoc.practiceSubmitted = Boolean(setFields.practiceSubmitted);
          }
          if (setFields.completedAt !== undefined) {
            progressDoc.completedAt = setFields.completedAt as Date;
          }
        }
        return { ...progressDoc } as never;
      }) as never);

      vi.spyOn(CourseLessonProgressModel, "countDocuments").mockImplementation((async () => {
        return progressDoc?.completedAt ? 1 : 0;
      }) as never);

      vi.spyOn(CourseEnrollmentModel, "findOneAndUpdate").mockImplementation((async (
        _filter: Record<string, unknown>,
        update: Record<string, unknown>
      ) => {
        const setFields = (update.$set ?? {}) as Record<string, unknown>;
        const maxFields = (update.$max ?? {}) as {
          completedLessonsCount?: number;
          progressPct?: number;
        };
        if (setFields.lastLessonId) {
          enrollmentDoc.lastLessonId = setFields.lastLessonId as mongoose.Types.ObjectId;
        }
        if (setFields.lastAccessedAt) {
          enrollmentDoc.lastAccessedAt = setFields.lastAccessedAt as Date;
        }
        if (maxFields.completedLessonsCount !== undefined) {
          enrollmentDoc.completedLessonsCount = Math.max(
            enrollmentDoc.completedLessonsCount,
            maxFields.completedLessonsCount
          );
        } else if (setFields.completedLessonsCount !== undefined) {
          enrollmentDoc.completedLessonsCount = Number(setFields.completedLessonsCount);
        }
        if (maxFields.progressPct !== undefined) {
          enrollmentDoc.progressPct = Math.max(
            enrollmentDoc.progressPct,
            maxFields.progressPct
          );
        } else if (setFields.progressPct !== undefined) {
          enrollmentDoc.progressPct = Number(setFields.progressPct);
        }
        return { ...enrollmentDoc } as never;
      }) as never);

      // Concurrent out-of-order progress updates:
      // 250s >= 80% of 300s (240s) -> completes lesson 1 (50% of 2-lesson course).
      // Slower/smaller updates (45s, 90s, 120s) must NOT overwrite maxWatchedSec, videoCompleted, or progressPct!
      const watchedSeq = [180, 45, 250, 90, 120];
      const patchResponses = await Promise.all(
        watchedSeq.map((sec) =>
          fetch(`${baseUrl}/api/courses/progress-course/lessons/${lesson1Id.toString()}/progress`, {
            method: "PATCH",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ watchedSec: sec }),
          })
        )
      );

      expect(patchResponses.every((r) => r.status === 200)).toBe(true);
      expect(progressDoc).not.toBeNull();
      expect(progressDoc!.maxWatchedSec).toBe(250);
      expect(progressDoc!.videoCompleted).toBe(true);
      expect(progressDoc!.completedAt).not.toBeNull();
      expect(enrollmentDoc.completedLessonsCount).toBe(1);
      expect(enrollmentDoc.progressPct).toBe(50);
    });
  });

  // =========================================================================
  // 6. Parallel AiQuotaService.reserve with proExpiresAt Boundary
  // =========================================================================
  describe("6. Parallel AiQuotaService.reserve with proExpiresAt Boundary", () => {
    it("enforces expired vs active proExpiresAt boundary consistently under concurrent reserve() calls", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
      const counters = createInMemoryAiCounterStore();

      const boundaryTime = new Date("2026-12-08T06:00:00.000Z");
      const activeProUserId = new mongoose.Types.ObjectId();
      const expiredProUserId = new mongoose.Types.ObjectId();

      const settings: IAiSettings = {
        ...buildDefaultAiSettings(),
        updatedAt: new Date(),
      };
      settings.freeTierPolicy.writingAccess = "limited_free";
      settings.quotas.FREE.writing_feedback = { daily: 1, monthly: 10 };
      settings.quotas.PRO.writing_feedback = { daily: 5, monthly: 50 };

      vi.spyOn(AiSettingsModel, "findById").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue(settings),
      })) as never);

      // Active PRO expires 1 minute in the future; Expired PRO expired 1 minute ago
      const activeUser = {
        _id: activeProUserId,
        role: "student",
        accountTier: "premium",
        proExpiresAt: new Date(Date.now() + 60_000),
        proTrialEndsAt: null,
      } as unknown as IUser;
      const expiredUser = {
        _id: expiredProUserId,
        role: "student",
        accountTier: "premium",
        proExpiresAt: new Date(Date.now() - 60_000),
        proTrialEndsAt: null,
      } as unknown as IUser;

      vi.spyOn(UserModel, "findById").mockImplementation(
        createUserFindByIdStub((id) =>
          id === activeProUserId.toString() ? activeUser : expiredUser
        )
      );

      const quotaService = new AiQuotaService();

      // Run 8 concurrent reserves for active PRO (limit 5) & 8 concurrent reserves for expired PRO (limit 1)
      const [activeResults, expiredResults] = await Promise.all([
        Promise.allSettled(
          Array.from({ length: 8 }, () =>
            quotaService.reserve(activeProUserId.toString(), "writing_feedback", boundaryTime)
          )
        ),
        Promise.allSettled(
          Array.from({ length: 8 }, () =>
            quotaService.reserve(expiredProUserId.toString(), "writing_feedback", boundaryTime)
          )
        ),
      ]);

      expect(activeResults.filter((r) => r.status === "fulfilled")).toHaveLength(5);
      expect(activeResults.filter((r) => r.status === "rejected")).toHaveLength(3);

      expect(expiredResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(expiredResults.filter((r) => r.status === "rejected")).toHaveLength(7);

      // Also verify pro_only policy rejects expired accountTier="premium" under concurrency with 403 PREMIUM_REQUIRED
      settings.freeTierPolicy.writingAccess = "pro_only";
      const proOnlyExpiredResults = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          quotaService.reserve(expiredProUserId.toString(), "writing_feedback", boundaryTime)
        )
      );
      expect(proOnlyExpiredResults.every((r) => r.status === "rejected")).toBe(true);
      for (const r of proOnlyExpiredResults) {
        if (r.status === "rejected") {
          expect(r.reason).toMatchObject({
            statusCode: 403,
            errorCode: "PREMIUM_REQUIRED",
          });
        }
      }

      // Check counters did not exceed limits
      const activeDaily = counters.get(
        `${activeProUserId.toString()}:writing_feedback:D:2026-12-08`
      );
      const expiredDaily = counters.get(
        `${expiredProUserId.toString()}:writing_feedback:D:2026-12-08`
      );
      expect(activeDaily?.reserved).toBe(5);
      expect(expiredDaily?.reserved).toBe(1);
    });
  });
});
