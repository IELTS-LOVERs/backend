import crypto from "node:crypto";
import type { Server } from "node:http";
import { Readable } from "node:stream";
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
import {
  canGradeAttempt,
  canTeacherViewAttempt,
} from "../common/utils/attempt-access.util.js";
import { invalidateGraderScopeCache } from "../common/utils/grader-scope.util.js";
import { hasProAccess } from "../common/utils/pro-access.util.js";
import { env } from "../config/env.js";
import { minioClient } from "../config/minio.js";
import { AssignmentModel } from "../modules/assignments/assignment.model.js";
import { AttemptModel } from "../modules/attempts/attempt.model.js";
import { signAccessToken } from "../modules/auth/auth.service.js";
import { setGoogleTokenVerifierForTesting } from "../modules/auth/google-oauth.service.js";
import { BillingPlanModel } from "../modules/billing/billing-plan.model.js";
import { PaymentOrderModel } from "../modules/billing/payment-order.model.js";
import { PaymentWebhookEventModel } from "../modules/billing/payment-webhook-event.model.js";
import { SubscriptionModel } from "../modules/billing/subscription.model.js";
import { TeacherGradingRequestModel } from "../modules/billing/teacher-grading-request.model.js";
import { ClassModel } from "../modules/classes/class.model.js";
import { CourseChapterModel } from "../modules/courses/course-chapter.model.js";
import { CourseEnrollmentModel } from "../modules/courses/course-enrollment.model.js";
import { CourseLessonProgressModel } from "../modules/courses/course-lesson-progress.model.js";
import { CourseLessonModel } from "../modules/courses/course-lesson.model.js";
import { CourseModel } from "../modules/courses/course.model.js";
import { ExamModel } from "../modules/exams/exam.model.js";
import { GradingClaimModel } from "../modules/grading/grading-claim.model.js";
import { WritingReviewModel } from "../modules/grading/writing-review.model.js";
import { MediaModel } from "../modules/media/media.model.js";
import { InAppNotificationModel } from "../modules/notifications/notification.model.js";
import { notifyUser } from "../modules/notifications/notification.service.js";
import { SpeakingEvaluationModel } from "../modules/speaking/speaking-evaluation.model.js";
import { UserModel, type IUser, type TeacherMode } from "../modules/users/user.model.js";
import { UserVocabularyModel } from "../modules/vocabulary/user-vocabulary.model.js";
import { VocabularyReviewLogModel } from "../modules/vocabulary/vocabulary-review-log.model.js";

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

function createUserFindByIdStub(user: IUser | null) {
  return (() => {
    const query = {
      select: vi.fn().mockImplementation(() => {
        const res = Promise.resolve(user) as Promise<IUser | null> & {
          lean: () => Promise<IUser | null>;
        };
        res.lean = vi.fn().mockResolvedValue(user);
        return res;
      }),
    };
    return query as never;
  }) as never;
}

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  opts: {
    id?: mongoose.Types.ObjectId;
    accountTier?: "free" | "premium";
    proExpiresAt?: Date | null;
    proTrialEndsAt?: Date | null;
    gradingCredits?: number;
    teacherMode?: TeacherMode;
    canGradeWriting?: boolean;
    canGradeSpeaking?: boolean;
    canGradePaidRequests?: boolean;
    sessionId?: string;
  } = {}
) {
  const id = opts.id ?? new mongoose.Types.ObjectId();
  const sessionId = opts.sessionId ?? `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${id.toString().slice(-4)}@test.local`,
    fullName: `${role} user`,
    role,
    status: "active",
    accountTier: opts.accountTier ?? "free",
    proExpiresAt: opts.proExpiresAt ?? null,
    proTrialEndsAt: opts.proTrialEndsAt ?? null,
    gradingCredits: opts.gradingCredits ?? 0,
    tokenVersion: 0,
    activeSessionId: sessionId,
    ...(role === "teacher"
      ? {
          teacherProfile: {
            mode: opts.teacherMode ?? "full",
            assignedClassIds: [],
            assignedStudentIds: [],
            canGradeWriting: opts.canGradeWriting ?? true,
            canGradeSpeaking: opts.canGradeSpeaking ?? true,
            canGradePaidRequests: opts.canGradePaidRequests ?? false,
          },
        }
      : {}),
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockImplementation(createUserFindByIdStub(user));

  return {
    id,
    sessionId,
    user,
    token: signAccessToken(user, sessionId),
  };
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

describe("Đợt 4 Backend Acceptance Suite (Phases 10 & 11)", () => {
  const origWebhookSecret = env.SEPAY_WEBHOOK_SECRET;
  const origWebhookMode = env.SEPAY_WEBHOOK_AUTH_MODE;
  const origAccountNumber = env.SEPAY_ACCOUNT_NUMBER;
  const origTolerance = env.SEPAY_WEBHOOK_TOLERANCE_SECONDS;
  const origEnablePremium = env.ENABLE_PREMIUM_TIERS;
  const origGoogleClientId = env.GOOGLE_CLIENT_ID;
  const origRequireApproval = env.REQUIRE_ACCOUNT_APPROVAL;

  beforeEach(() => {
    invalidateAuthUserCache();
    invalidateGraderScopeCache();
  });

  afterEach(() => {
    invalidateAuthUserCache();
    invalidateGraderScopeCache();
    env.SEPAY_WEBHOOK_SECRET = origWebhookSecret;
    env.SEPAY_WEBHOOK_AUTH_MODE = origWebhookMode;
    env.SEPAY_ACCOUNT_NUMBER = origAccountNumber;
    env.SEPAY_WEBHOOK_TOLERANCE_SECONDS = origTolerance;
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = origEnablePremium;
    env.GOOGLE_CLIENT_ID = origGoogleClientId;
    (env as { REQUIRE_ACCOUNT_APPROVAL: boolean }).REQUIRE_ACCOUNT_APPROVAL =
      origRequireApproval;
    setGoogleTokenVerifierForTesting(null);
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. SePay Webhook Security & Replay Contract
  // =========================================================================
  describe("1. SePay Webhook Security & Replay Contract (POST /api/billing/webhooks/sepay)", () => {
    const webhookSecret = "sepay-acceptance-secret-32chars!!";

    beforeEach(() => {
      env.SEPAY_WEBHOOK_AUTH_MODE = "hmac";
      env.SEPAY_WEBHOOK_SECRET = webhookSecret;
      env.SEPAY_ACCOUNT_NUMBER = "0987654321";
      env.SEPAY_WEBHOOK_TOLERANCE_SECONDS = 300;
    });

    it("fails closed with 401 WEBHOOK_SIGNATURE_INVALID when SEPAY_WEBHOOK_SECRET is missing", async () => {
      env.SEPAY_WEBHOOK_SECRET = "";
      const rawBody = JSON.stringify({
        id: 1001,
        transferType: "in",
        transferAmount: 199000,
        code: "ILTEST1001",
      });
      const ts = Math.floor(Date.now() / 1000);
      const res = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": signSepayWebhook(rawBody, "any-secret", ts),
        },
        body: rawBody,
      });

      expect(res.status).toBe(401);
      const body = (await res.json()) as {
        success: boolean;
        error: { code: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe("WEBHOOK_SIGNATURE_INVALID");
    });

    it("rejects bad HMAC signature and stale X-SePay-Timestamp (> 300s) with 401 WEBHOOK_SIGNATURE_INVALID", async () => {
      const rawBody = JSON.stringify({
        id: 1002,
        transferType: "in",
        transferAmount: 199000,
        code: "ILTEST1002",
      });
      const freshTs = Math.floor(Date.now() / 1000);

      const badSigRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(freshTs),
          "x-sepay-signature": `sha256=${"f".repeat(64)}`,
        },
        body: rawBody,
      });
      expect(badSigRes.status).toBe(401);
      const badSigBody = (await badSigRes.json()) as { error: { code: string } };
      expect(badSigBody.error.code).toBe("WEBHOOK_SIGNATURE_INVALID");

      const staleTs = freshTs - 301;
      const staleRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(staleTs),
          "x-sepay-signature": signSepayWebhook(rawBody, webhookSecret, staleTs),
        },
        body: rawBody,
      });
      expect(staleRes.status).toBe(401);
      const staleBody = (await staleRes.json()) as { error: { code: string } };
      expect(staleBody.error.code).toBe("WEBHOOK_SIGNATURE_INVALID");
    });

    it("returns 200 { success: false } when payload.code is absent even if payload.content contains the orderCode", async () => {
      const findOrderSpy = vi.spyOn(PaymentOrderModel, "findOne");
      const createEventSpy = vi
        .spyOn(PaymentWebhookEventModel, "create")
        .mockResolvedValueOnce({} as never);
      const updateEventSpy = vi
        .spyOn(PaymentWebhookEventModel, "updateOne")
        .mockResolvedValueOnce({} as never);

      const payload = {
        id: 1003,
        gateway: "MBBank",
        transactionDate: "2026-12-08 15:00:00",
        accountNumber: "0987654321",
        code: null,
        content: "SEVQR ILTEST9999 chuyen khoan mua PRO",
        transferType: "in",
        transferAmount: 199000,
        referenceCode: "FT1003",
      };
      const rawBody = JSON.stringify(payload);
      const ts = Math.floor(Date.now() / 1000);

      const res = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": signSepayWebhook(rawBody, webhookSecret, ts),
        },
        body: rawBody,
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: false });
      expect(findOrderSpy).not.toHaveBeenCalled();
      expect(createEventSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "sepay",
          eventId: "1003",
          verdict: false,
          status: "received",
        })
      );
      expect(updateEventSpy).toHaveBeenCalledWith(
        { provider: "sepay", eventId: "1003", status: "received" },
        expect.objectContaining({
          $set: expect.objectContaining({
            verdict: false,
            status: "unmatched",
          }),
        })
      );
    });

    it("returns 200 { success: false } on wrong accountNumber, expired order vs Asia/Ho_Chi_Minh transactionDate, and amount mismatch", async () => {
      const ts = Math.floor(Date.now() / 1000);

      // (a) Wrong accountNumber
      vi.spyOn(PaymentWebhookEventModel, "create").mockResolvedValueOnce({} as never);
      vi.spyOn(PaymentWebhookEventModel, "updateOne").mockResolvedValueOnce({} as never);
      const wrongAccBody = JSON.stringify({
        id: 1004,
        transactionDate: "2026-12-08 10:00:00",
        accountNumber: "9999999999",
        code: "ILVALID01",
        transferType: "in",
        transferAmount: 199000,
      });
      const wrongAccRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": signSepayWebhook(wrongAccBody, webhookSecret, ts),
        },
        body: wrongAccBody,
      });
      expect(wrongAccRes.status).toBe(200);
      expect(await wrongAccRes.json()).toEqual({ success: false });

      // (b) Expired order vs Asia/Ho_Chi_Minh transactionDate (+07:00)
      // 2026-12-08 10:01:00 +07:00 == 2026-12-08T03:01:00.000Z > expiresAt (03:00:00Z)
      const expiredOrderId = new mongoose.Types.ObjectId();
      vi.spyOn(PaymentWebhookEventModel, "create").mockResolvedValueOnce({} as never);
      vi.spyOn(PaymentWebhookEventModel, "updateOne").mockResolvedValueOnce({} as never);
      vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce({
        _id: expiredOrderId,
        orderCode: "ILEXP0001",
        userId: new mongoose.Types.ObjectId(),
        itemType: "plan",
        itemId: "PRO_1M",
        planCode: "PRO_1M",
        amountVnd: 199000,
        status: "pending",
        expiresAt: new Date("2026-12-08T03:00:00.000Z"),
      } as never);
      const findAndUpdateSpy = vi
        .spyOn(PaymentOrderModel, "findOneAndUpdate")
        .mockResolvedValueOnce(null as never);

      const expiredBody = JSON.stringify({
        id: 1005,
        transactionDate: "2026-12-08 10:01:00",
        accountNumber: "0987654321",
        code: "ILEXP0001",
        transferType: "in",
        transferAmount: 199000,
      });
      const expiredRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": signSepayWebhook(expiredBody, webhookSecret, ts),
        },
        body: expiredBody,
      });
      expect(expiredRes.status).toBe(200);
      expect(await expiredRes.json()).toEqual({ success: false });
      expect(findAndUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: expiredOrderId,
          status: "pending",
          expiresAt: { $gt: new Date("2026-12-08T03:01:00.000Z") },
        }),
        expect.any(Object),
        expect.any(Object)
      );

      // (c) Amount mismatch -> marks order amount_mismatch and returns { success: false }
      const mismatchOrderId = new mongoose.Types.ObjectId();
      vi.spyOn(PaymentWebhookEventModel, "create").mockResolvedValueOnce({} as never);
      const mismatchEventUpdateSpy = vi
        .spyOn(PaymentWebhookEventModel, "updateOne")
        .mockResolvedValueOnce({} as never);
      vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce({
        _id: mismatchOrderId,
        orderCode: "ILMIS0001",
        userId: new mongoose.Types.ObjectId(),
        itemType: "plan",
        itemId: "PRO_1M",
        planCode: "PRO_1M",
        amountVnd: 199000,
        status: "pending",
        expiresAt: new Date("2026-12-08T04:00:00.000Z"),
      } as never);
      const mismatchUpdateSpy = vi
        .spyOn(PaymentOrderModel, "updateOne")
        .mockResolvedValueOnce({ modifiedCount: 1 } as never);

      const mismatchBody = JSON.stringify({
        id: 1006,
        transactionDate: "2026-12-08 10:00:00",
        accountNumber: "0987654321",
        code: "ILMIS0001",
        transferType: "in",
        transferAmount: 150000,
      });
      const mismatchRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": signSepayWebhook(mismatchBody, webhookSecret, ts),
        },
        body: mismatchBody,
      });
      expect(mismatchRes.status).toBe(200);
      expect(await mismatchRes.json()).toEqual({ success: false });
      expect(mismatchUpdateSpy).toHaveBeenCalledWith(
        { _id: mismatchOrderId, status: "pending" },
        expect.objectContaining({
          $set: expect.objectContaining({ status: "amount_mismatch" }),
        })
      );
      expect(mismatchEventUpdateSpy).toHaveBeenCalledWith(
        { provider: "sepay", eventId: "1006", status: "received" },
        expect.objectContaining({
          $set: expect.objectContaining({
            verdict: false,
            error: "amount_mismatch",
          }),
        })
      );
    });

    it("preserves verdict: false on replay of a previously failed event without flipping to true", async () => {
      const ts = Math.floor(Date.now() / 1000);
      const findOrderSpy = vi.spyOn(PaymentOrderModel, "findOne");

      vi.spyOn(PaymentWebhookEventModel, "create").mockRejectedValueOnce({ code: 11000 });
      vi.spyOn(PaymentWebhookEventModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          provider: "sepay",
          eventId: "1007",
          verdict: false,
          status: "unmatched",
          orderCode: "ILFAIL01",
        }),
      } as never);

      const rawBody = JSON.stringify({
        id: 1007,
        transactionDate: "2026-12-08 10:00:00",
        accountNumber: "0987654321",
        code: "ILFAIL01",
        transferType: "in",
        transferAmount: 199000,
      });

      const res = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": signSepayWebhook(rawBody, webhookSecret, ts),
        },
        body: rawBody,
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: false, duplicate: true });
      expect(findOrderSpy).not.toHaveBeenCalled();
    });

    it("activates PRO (Subscription + User) on valid payment and replays payload.id with { success: true, duplicate: true } without double-crediting", async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = new mongoose.Types.ObjectId();
      const ts = Math.floor(Date.now() / 1000);
      const payload = {
        id: 2001,
        gateway: "MBBank",
        transactionDate: "2026-12-08 10:00:00",
        accountNumber: "0987654321",
        code: "ILPRO2001",
        content: "ILPRO2001",
        transferType: "in",
        transferAmount: 199000,
        referenceCode: "FT2001",
      };
      const rawBody = JSON.stringify(payload);
      const sig = signSepayWebhook(rawBody, webhookSecret, ts);

      const orderDoc = {
        _id: orderId,
        orderCode: "ILPRO2001",
        userId,
        itemType: "plan",
        itemId: "PRO_1M",
        planCode: "PRO_1M",
        amountVnd: 199000,
        status: "pending",
        expiresAt: new Date("2026-12-08T03:20:00.000Z"),
      };

      const webhookCreateSpy = vi
        .spyOn(PaymentWebhookEventModel, "create")
        .mockResolvedValueOnce({} as never);
      vi.spyOn(PaymentWebhookEventModel, "updateOne").mockResolvedValueOnce({} as never);
      const webhookFindSpy = vi.spyOn(PaymentWebhookEventModel, "findOne");
      vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce(orderDoc as never);
      const orderUpdateSpy = vi
        .spyOn(PaymentOrderModel, "findOneAndUpdate")
        .mockResolvedValueOnce({
          ...orderDoc,
          status: "paid",
          paidSource: "webhook",
          paidAt: new Date("2026-12-08T03:00:00.000Z"),
        } as never);
      vi.spyOn(BillingPlanModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          code: "PRO_1M",
          name: "PRO 1 tháng",
          type: "subscription",
          durationDays: 30,
          priceVnd: 199000,
        }),
      } as never);
      vi.spyOn(SubscriptionModel, "findOne").mockResolvedValueOnce(null as never);
      const subUpsertSpy = vi
        .spyOn(SubscriptionModel, "findOneAndUpdate")
        .mockResolvedValueOnce({} as never);
      const userUpdateSpy = vi
        .spyOn(UserModel, "updateOne")
        .mockResolvedValueOnce({ modifiedCount: 1 } as never);

      const firstRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sepay-timestamp": String(ts),
          "x-sepay-signature": sig,
        },
        body: rawBody,
      });

      expect(firstRes.status).toBe(200);
      expect(await firstRes.json()).toEqual({ success: true });
      expect(subUpsertSpy).toHaveBeenCalledTimes(1);
      expect(userUpdateSpy).toHaveBeenCalledTimes(1);
      expect(userUpdateSpy).toHaveBeenCalledWith(
        { _id: userId },
        {
          $set: {
            accountTier: "premium",
            proExpiresAt: new Date("2027-01-07T03:00:00.000Z"),
          },
        }
      );

      // Replay of the exact same payload.id
      webhookCreateSpy.mockRejectedValueOnce({ code: 11000 });
      webhookFindSpy.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          provider: "sepay",
          eventId: "2001",
          verdict: true,
          status: "processed",
          orderCode: "ILPRO2001",
        }),
      } as never);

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
      expect(orderUpdateSpy).toHaveBeenCalledTimes(1);
      expect(subUpsertSpy).toHaveBeenCalledTimes(1);
      expect(userUpdateSpy).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 2. PRO Gating & ENABLE_PREMIUM_TIERS Fallback
  // =========================================================================
  describe("2. PRO Gating & ENABLE_PREMIUM_TIERS Fallback", () => {
    it("treats expired proExpiresAt on accountTier='premium' as FREE (hasProAccess === false) across helper & HTTP routes", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
      const expiredAt = new Date(Date.now() - 60_000);
      const { user, token } = mockAuthUser("student", {
        accountTier: "premium",
        proExpiresAt: expiredAt,
        proTrialEndsAt: null,
      });

      expect(hasProAccess(user)).toBe(false);

      vi.spyOn(SubscriptionModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);

      const subRes = await fetch(`${baseUrl}/api/billing/subscription/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(subRes.status).toBe(200);
      const subBody = (await subRes.json()) as {
        success: boolean;
        data: { hasProAccess: boolean; accountTier: string };
      };
      expect(subBody.data.accountTier).toBe("premium");
      expect(subBody.data.hasProAccess).toBe(false);

      const vocabRes = await fetch(`${baseUrl}/api/vocabulary`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ word: "resilient" }),
      });
      expect(vocabRes.status).toBe(403);
      const vocabBody = (await vocabRes.json()) as { error: { code: string } };
      expect(vocabBody.error.code).toBe("PREMIUM_REQUIRED");
    });

    it("grants PRO access to FREE student when ENABLE_PREMIUM_TIERS=false", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = false;
      const { id: studentId, user, token } = mockAuthUser("student", {
        accountTier: "free",
        proExpiresAt: null,
        proTrialEndsAt: null,
      });

      expect(hasProAccess(user)).toBe(true);

      vi.spyOn(SubscriptionModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);

      const subRes = await fetch(`${baseUrl}/api/billing/subscription/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(subRes.status).toBe(200);
      const subBody = (await subRes.json()) as {
        data: { hasProAccess: boolean; accountTier: string };
      };
      expect(subBody.data.accountTier).toBe("free");
      expect(subBody.data.hasProAccess).toBe(true);

      // Free student can also access PRO-gated vocabulary queue when ENABLE_PREMIUM_TIERS=false
      vi.spyOn(UserVocabularyModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as never);
      vi.spyOn(UserVocabularyModel, "countDocuments")
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(0);
      vi.spyOn(VocabularyReviewLogModel, "countDocuments").mockResolvedValueOnce(0);

      const queueRes = await fetch(`${baseUrl}/api/vocabulary/review-queue`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(queueRes.status).toBe(200);
      expect(studentId).toBeTruthy();
    });
  });

  // =========================================================================
  // 3. Paid TeacherGradingRequest & Practice Isolation
  // =========================================================================
  describe("3. Paid TeacherGradingRequest & Practice Isolation", () => {
    it("books paid grading on submitted Practice Speaking attempt and grants access ONLY to eligible paid-request Speaking grader", async () => {
      const studentId = new mongoose.Types.ObjectId();
      const attemptId = new mongoose.Types.ObjectId();
      const examId = new mongoose.Types.ObjectId();
      const reqId = new mongoose.Types.ObjectId();

      const { token: studentToken } = mockAuthUser("student", {
        id: studentId,
        gradingCredits: 2,
      });

      const practiceAttempt = {
        _id: attemptId,
        studentId,
        examId: { _id: examId, createdBy: new mongoose.Types.ObjectId(), kind: "practice" },
        assignmentId: null,
        examKind: "practice",
        scoringMode: "raw",
        status: "submitted",
        skills: ["speaking"],
        scores: {},
        save: vi.fn().mockResolvedValue(undefined),
      };

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(practiceAttempt),
      } as never);
      vi.spyOn(SpeakingEvaluationModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(UserModel, "findOneAndUpdate").mockResolvedValueOnce({
        _id: studentId,
        gradingCredits: 1,
      } as never);
      vi.spyOn(TeacherGradingRequestModel, "create").mockResolvedValueOnce({
        _id: reqId,
        studentId,
        attemptId,
        skill: "speaking",
        status: "queued",
        creditsUsed: 1,
        source: "credit",
      } as never);

      const createRes = await fetch(`${baseUrl}/api/grading-requests`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${studentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          attemptId: attemptId.toString(),
          skill: "speaking",
          studentNote: "Nhờ thầy cô góp ý phát âm Part 2",
        }),
      });
      expect(createRes.status).toBe(201);
      const createBody = (await createRes.json()) as {
        success: boolean;
        data: { skill: string; status: string };
      };
      expect(createBody.success).toBe(true);
      expect(createBody.data.skill).toBe("speaking");
      expect(createBody.data.status).toBe("queued");

      // Grader #1: 0 class students, canGradePaidRequests: true, canGradeSpeaking: true -> ALLOWED
      const eligibleGraderId = new mongoose.Types.ObjectId();
      const deniedGraderId = new mongoose.Types.ObjectId();

      vi.spyOn(UserModel, "findById").mockImplementation(((id: unknown) => {
        const idStr = String(id);
        const profile =
          idStr === eligibleGraderId.toString()
            ? {
                mode: "grader",
                assignedClassIds: [],
                assignedStudentIds: [],
                canGradeWriting: false,
                canGradeSpeaking: true,
                canGradePaidRequests: true,
              }
            : {
                mode: "grader",
                assignedClassIds: [],
                assignedStudentIds: [],
                canGradeWriting: true,
                canGradeSpeaking: false,
                canGradePaidRequests: true,
              };

        const userDoc = {
          _id: new mongoose.Types.ObjectId(idStr),
          email: "grader@test.local",
          role: "teacher",
          status: "active",
          accountTier: "premium",
          tokenVersion: 0,
          activeSessionId: `sess-${idStr}`,
          teacherProfile: profile,
        };
        return {
          select: vi.fn().mockImplementation(() => {
            const p = Promise.resolve(userDoc) as Promise<typeof userDoc> & {
              lean: () => Promise<typeof userDoc>;
            };
            p.lean = vi.fn().mockResolvedValue(userDoc);
            return p;
          }),
        } as never;
      }) as never);

      vi.spyOn(TeacherGradingRequestModel, "findOne").mockImplementation((() => ({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue({
            skill: "speaking",
            assignedTeacherId: undefined,
          }),
        }),
      })) as never);

      expect(
        await canGradeAttempt(
          practiceAttempt,
          { id: eligibleGraderId.toString(), role: "teacher", teacherMode: "grader" },
          "speaking"
        )
      ).toBe(true);
      expect(
        await canTeacherViewAttempt(
          practiceAttempt,
          eligibleGraderId.toString(),
          "teacher",
          "grader",
          "speaking"
        )
      ).toBe(true);

      expect(
        await canGradeAttempt(
          practiceAttempt,
          { id: deniedGraderId.toString(), role: "teacher", teacherMode: "grader" },
          "speaking"
        )
      ).toBe(false);
      expect(
        await canTeacherViewAttempt(
          practiceAttempt,
          deniedGraderId.toString(),
          "teacher",
          "grader",
          "speaking"
        )
      ).toBe(false);

      // Verify end-to-end HTTP grading on Practice Speaking keeps countsTowardBand: false
      const deniedToken = signAccessToken(
        {
          _id: deniedGraderId,
          email: "denied@test.local",
          role: "teacher",
          teacherProfile: { mode: "grader" },
        } as unknown as IUser,
        `sess-${deniedGraderId.toString()}`
      );
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(practiceAttempt),
      } as never);
      const deniedGradeRes = await fetch(`${baseUrl}/api/speaking-evaluations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deniedToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          attemptId: attemptId.toString(),
          criteria: { fc: 7, lr: 7, gra: 6.5, p: 6.5 },
        }),
      });
      expect(deniedGradeRes.status).toBe(403);

      const eligibleToken = signAccessToken(
        {
          _id: eligibleGraderId,
          email: "eligible@test.local",
          role: "teacher",
          teacherProfile: { mode: "grader" },
        } as unknown as IUser,
        `sess-${eligibleGraderId.toString()}`
      );
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(practiceAttempt),
      } as never);
      vi.spyOn(SpeakingEvaluationModel, "exists").mockResolvedValueOnce(null);
      const createEvalSpy = vi
        .spyOn(SpeakingEvaluationModel, "create")
        .mockResolvedValueOnce({
          _id: new mongoose.Types.ObjectId(),
          studentId,
          attemptId,
          examId,
          teacherId: eligibleGraderId,
          overallBand: 7,
          criteria: { fc: 7, lr: 7, gra: 7, p: 7 },
          evaluatedAt: new Date(),
          source: "attempt",
          countsTowardBand: false,
        } as never);
      vi.spyOn(TeacherGradingRequestModel, "updateMany").mockResolvedValueOnce({
        modifiedCount: 1,
      } as never);
      vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);

      const okGradeRes = await fetch(`${baseUrl}/api/speaking-evaluations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${eligibleToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          attemptId: attemptId.toString(),
          criteria: { fc: 7, lr: 7, gra: 7, p: 7 },
        }),
      });
      expect(okGradeRes.status).toBe(201);
      expect(createEvalSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          attemptId,
          countsTowardBand: false,
        })
      );
    });
  });

  // =========================================================================
  // 4. Course LMS Sequential Lock, Secret Stripping & PDF Proxy
  // =========================================================================
  describe("4. Course LMS Sequential Lock, Secret Stripping & PDF Proxy", () => {
    it("GET /api/courses/:slug strips video.sourceUrl/videoId and documents[].mediaId on locked/non-enrolled lessons", async () => {
      const courseId = new mongoose.Types.ObjectId();
      const chapterId = new mongoose.Types.ObjectId();
      const lesson1Id = new mongoose.Types.ObjectId();
      const lesson2Id = new mongoose.Types.ObjectId();
      const doc1Id = new mongoose.Types.ObjectId();
      const doc2Id = new mongoose.Types.ObjectId();
      const secretMediaId1 = new mongoose.Types.ObjectId();
      const secretMediaId2 = new mongoose.Types.ObjectId();

      vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: courseId,
          slug: "ielts-speaking-mastery",
          title: "IELTS Speaking Mastery",
          accessModel: "standalone",
          unlockMode: "free_order",
          status: "published",
          skills: ["speaking"],
          outcomes: ["Band 7.5+"],
          stats: { enrolledCount: 10, lessonCount: 2, totalDurationSec: 900 },
        }),
      } as never);
      vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            { _id: chapterId, courseId, title: "Chương 1", order: 0 },
          ]),
        }),
      } as never);
      vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            {
              _id: lesson1Id,
              courseId,
              chapterId,
              title: "Học thử miễn phí",
              order: 0,
              isFreePreview: true,
              video: {
                provider: "youtube",
                sourceUrl: "https://youtu.be/previewAAA11",
                videoId: "previewAAA11",
                durationSec: 300,
                completionThresholdPct: 80,
              },
              documents: [
                {
                  _id: doc1Id,
                  title: "Slide preview",
                  category: "slide",
                  mediaId: secretMediaId1,
                  pageCount: 5,
                },
              ],
              status: "published",
            },
            {
              _id: lesson2Id,
              courseId,
              chapterId,
              title: "Bài khóa kín",
              order: 1,
              isFreePreview: false,
              video: {
                provider: "youtube",
                sourceUrl: "https://youtu.be/secretVID999",
                videoId: "secretVID999",
                durationSec: 600,
                completionThresholdPct: 80,
              },
              documents: [
                {
                  _id: doc2Id,
                  title: "Tài liệu nội bộ",
                  category: "class_material",
                  mediaId: secretMediaId2,
                  pageCount: 12,
                },
              ],
              status: "published",
            },
          ]),
        }),
      } as never);

      // Free non-enrolled student
      const { token } = mockAuthUser("student", { accountTier: "free" });
      vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      } as never);

      const res = await fetch(`${baseUrl}/api/courses/ielts-speaking-mastery`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const rawText = await res.text();
      expect(rawText).not.toContain("secretVID999");
      expect(rawText).not.toContain(secretMediaId1.toString());
      expect(rawText).not.toContain(secretMediaId2.toString());

      const body = JSON.parse(rawText) as {
        data: {
          hasAccess: boolean;
          chapters: Array<{
            lessons: Array<{
              id: string;
              isLocked: boolean;
              video: { sourceUrl?: string; videoId?: string; provider: string } | null;
              documents: Array<{ id: string; mediaId?: string }>;
            }>;
          }>;
        };
      };
      expect(body.data.hasAccess).toBe(false);
      const lessons = body.data.chapters[0]!.lessons;
      expect(lessons[0]?.isLocked).toBe(false);
      expect(lessons[0]?.video?.sourceUrl).toBe("https://youtu.be/previewAAA11");
      expect(lessons[0]?.documents[0]?.mediaId).toBeUndefined();

      expect(lessons[1]?.isLocked).toBe(true);
      expect(lessons[1]?.video?.provider).toBe("youtube");
      expect(lessons[1]?.video?.sourceUrl).toBeUndefined();
      expect(lessons[1]?.video?.videoId).toBeUndefined();
      expect(lessons[1]?.documents[0]?.mediaId).toBeUndefined();
    });

    it("unlocks lesson 2 in sequential course when lesson 1's practiceExamId was deleted or unpublished (bypassing requirePracticeSubmit)", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
      const courseId = new mongoose.Types.ObjectId();
      const chapterId = new mongoose.Types.ObjectId();
      const lesson1Id = new mongoose.Types.ObjectId();
      const lesson2Id = new mongoose.Types.ObjectId();
      const deletedExamId = new mongoose.Types.ObjectId();
      const { id: studentId, token } = mockAuthUser("student", {
        accountTier: "premium",
        proExpiresAt: new Date(Date.now() + 86_400_000),
      });

      const courseDoc = {
        _id: courseId,
        slug: "seq-course",
        title: "Sequential Course",
        accessModel: "pro_included",
        unlockMode: "sequential",
        status: "published",
      };
      const chapterDocs = [{ _id: chapterId, courseId, title: "Ch 1", order: 0 }];
      const lessonDocs = [
        {
          _id: lesson1Id,
          courseId,
          chapterId,
          title: "Bài 1",
          order: 0,
          isFreePreview: false,
          video: {
            provider: "youtube",
            sourceUrl: "https://youtu.be/lesson1vid0",
            videoId: "lesson1vid0",
            durationSec: 100,
            completionThresholdPct: 80,
          },
          practiceExamId: deletedExamId,
          requirePracticeSubmit: true,
          documents: [],
          status: "published",
        },
        {
          _id: lesson2Id,
          courseId,
          chapterId,
          title: "Bài 2",
          order: 1,
          isFreePreview: false,
          video: {
            provider: "youtube",
            sourceUrl: "https://youtu.be/lesson2vid0",
            videoId: "lesson2vid0",
            durationSec: 120,
            completionThresholdPct: 80,
          },
          documents: [],
          status: "published",
        },
      ];

      vi.spyOn(CourseModel, "findOne").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue(courseDoc),
      })) as never);
      vi.spyOn(CourseChapterModel, "find").mockImplementation((() => ({
        sort: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue(chapterDocs),
        }),
      })) as never);
      vi.spyOn(CourseLessonModel, "find").mockImplementation((() => ({
        sort: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue(lessonDocs),
        }),
      })) as never);
      vi.spyOn(CourseEnrollmentModel, "findOne").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          userId: studentId,
          courseId,
          status: "active",
          source: "pro",
          expiresAt: null,
        }),
      })) as never);
      vi.spyOn(CourseLessonProgressModel, "find").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue([
          {
            _id: new mongoose.Types.ObjectId(),
            userId: studentId,
            courseId,
            lessonId: lesson1Id,
            watchedSec: 90,
            maxWatchedSec: 90,
            videoCompleted: true,
            practiceSubmitted: false,
          },
        ]),
      })) as never);
      vi.spyOn(AttemptModel, "find").mockImplementation((() => ({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue([]),
        }),
      })) as never);

      // Case A: practiceExamId was deleted (ExamModel.find returns [])
      vi.spyOn(ExamModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([]),
        }),
      } as never);

      const deletedExamRes = await fetch(
        `${baseUrl}/api/courses/seq-course/lessons/${lesson2Id.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(deletedExamRes.status).toBe(200);
      const deletedExamBody = (await deletedExamRes.json()) as {
        data: { lesson: { id: string } };
      };
      expect(deletedExamBody.data.lesson.id).toBe(lesson2Id.toString());

      // Case B: practiceExamId exists but was unpublished (status: "draft")
      vi.spyOn(ExamModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            { _id: deletedExamId, title: "Draft Exam", status: "draft" },
          ]),
        }),
      } as never);

      const draftExamRes = await fetch(
        `${baseUrl}/api/courses/seq-course/lessons/${lesson2Id.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(draftExamRes.status).toBe(200);

      // Contrast: when practiceExamId IS published and not submitted -> 403 COURSE_LESSON_LOCKED
      vi.spyOn(ExamModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            { _id: deletedExamId, title: "Published Exam", status: "published" },
          ]),
        }),
      } as never);

      const lockedRes = await fetch(
        `${baseUrl}/api/courses/seq-course/lessons/${lesson2Id.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(lockedRes.status).toBe(403);
      const lockedBody = (await lockedRes.json()) as { error: { code: string } };
      expect(lockedBody.error.code).toBe("COURSE_LESSON_LOCKED");
    });

    it("GET /api/courses/:slug/lessons/:lessonId/pdf/:docId rejects unauthenticated (401) even on isFreePreview=true and streams protected PDF headers for authorized user", async () => {
      const courseId = new mongoose.Types.ObjectId();
      const chapterId = new mongoose.Types.ObjectId();
      const previewLessonId = new mongoose.Types.ObjectId();
      const docId = new mongoose.Types.ObjectId();
      const mediaId = new mongoose.Types.ObjectId();

      // 1. Unauthenticated request on isFreePreview=true -> 401
      const anonRes = await fetch(
        `${baseUrl}/api/courses/ielts-pdf/lessons/${previewLessonId.toString()}/pdf/${docId.toString()}`
      );
      expect(anonRes.status).toBe(401);

      // 2. Authorized user on isFreePreview=true -> 200 inline PDF with strict security headers
      const { token } = mockAuthUser("student", { accountTier: "free" });
      vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: courseId,
          slug: "ielts-pdf",
          title: "IELTS PDF Course",
          accessModel: "standalone",
          unlockMode: "free_order",
          status: "published",
        }),
      } as never);
      vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            { _id: chapterId, courseId, title: "Ch 1", order: 0 },
          ]),
        }),
      } as never);
      vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            {
              _id: previewLessonId,
              courseId,
              chapterId,
              title: "Preview Lesson",
              order: 0,
              isFreePreview: true,
              documents: [
                {
                  _id: docId,
                  title: "Handout 1",
                  category: "class_material",
                  mediaId,
                },
              ],
              status: "published",
            },
          ]),
        }),
      } as never);
      vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      } as never);
      vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue({
            _id: mediaId,
            key: "courses/handout-1.pdf",
            type: "document",
            mimeType: "application/pdf",
            originalName: "handout-1.pdf",
            status: "confirmed",
          }),
        }),
      } as never);
      vi.spyOn(minioClient, "getObject").mockResolvedValueOnce(
        Readable.from([Buffer.from("%PDF-1.4\n%protected-stream\n")]) as never
      );

      const okRes = await fetch(
        `${baseUrl}/api/courses/ielts-pdf/lessons/${previewLessonId.toString()}/pdf/${docId.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("content-type")).toContain("application/pdf");
      expect(okRes.headers.get("content-disposition")).toMatch(/^inline;\s*filename=/i);
      expect(okRes.headers.get("cache-control")).toBe("private, no-store");
      expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
      const pdfBytes = await okRes.text();
      expect(pdfBytes).toContain("%PDF-1.4");
    });
  });

  // =========================================================================
  // 5. Google OAuth Single-Device Lock & Notification Score Privacy
  // =========================================================================
  describe("5. Google OAuth Single-Device Lock & Notification Score Privacy", () => {
    it("POST /api/auth/google on a 2nd session rotates activeSessionId so the 1st session's access token fails with 401 SESSION_REPLACED", async () => {
      env.GOOGLE_CLIENT_ID = "google-client-acceptance.apps.googleusercontent.com";
      (env as { REQUIRE_ACCOUNT_APPROVAL: boolean }).REQUIRE_ACCOUNT_APPROVAL = false;

      const studentId = new mongoose.Types.ObjectId();
      const firstSessionId = "device-1-sid";
      const studentDoc = {
        _id: studentId,
        email: "singledevice@gmail.com",
        fullName: "Single Device Student",
        role: "student",
        status: "active",
        accountTier: "free",
        googleSub: "sub-single-device-1",
        tokenVersion: 0,
        activeSessionId: firstSessionId,
        refreshSessions: [
          {
            sessionId: firstSessionId,
            tokenHash: "hash-device-1",
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
            consumedTokenHashes: [],
          },
        ],
        save: vi.fn().mockResolvedValue(undefined),
      } as unknown as IUser;

      const device1Token = signAccessToken(studentDoc, firstSessionId);

      // Device 1 is initially accepted on protected route
      vi.spyOn(UserModel, "findById").mockImplementation(createUserFindByIdStub(studentDoc));
      vi.spyOn(InAppNotificationModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          skip: vi.fn().mockReturnValueOnce({
            limit: vi.fn().mockReturnValueOnce({
              lean: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      } as never);
      vi.spyOn(InAppNotificationModel, "countDocuments")
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(0);

      const dev1Before = await fetch(`${baseUrl}/api/notifications`, {
        headers: { Authorization: `Bearer ${device1Token}` },
      });
      expect(dev1Before.status).toBe(200);

      // Device 2 logs in via POST /api/auth/google (rotates activeSessionId)
      setGoogleTokenVerifierForTesting(async () => ({
        sub: "sub-single-device-1",
        email: "singledevice@gmail.com",
        emailVerified: true,
        name: "Single Device Student",
      }));
      vi.spyOn(UserModel, "findOne").mockResolvedValueOnce(studentDoc as never);
      vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);

      const googleRes = await fetch(`${baseUrl}/api/auth/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: "valid-google-id-token-device-2" }),
      });
      expect(googleRes.status).toBe(200);
      const googleBody = (await googleRes.json()) as {
        success: boolean;
        data: { sessionReplaced: boolean; accessToken: string };
      };
      expect(googleBody.data.sessionReplaced).toBe(true);
      const decoded2 = jwt.decode(googleBody.data.accessToken) as { sid?: string };
      expect(decoded2.sid).toBeTruthy();
      expect(decoded2.sid).not.toBe(firstSessionId);
      expect(studentDoc.activeSessionId).toBe(decoded2.sid);

      // Device 1's access token is now rejected with 401 SESSION_REPLACED
      const dev1After = await fetch(`${baseUrl}/api/notifications`, {
        headers: { Authorization: `Bearer ${device1Token}` },
      });
      expect(dev1After.status).toBe(401);
      const dev1AfterBody = (await dev1After.json()) as {
        success: boolean;
        error: { code: string };
      };
      expect(dev1AfterBody.success).toBe(false);
      expect(dev1AfterBody.error.code).toBe("SESSION_REPLACED");

      // Device 2's access token succeeds
      vi.spyOn(InAppNotificationModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          skip: vi.fn().mockReturnValueOnce({
            limit: vi.fn().mockReturnValueOnce({
              lean: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      } as never);
      vi.spyOn(InAppNotificationModel, "countDocuments")
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(0);

      const dev2Res = await fetch(`${baseUrl}/api/notifications`, {
        headers: { Authorization: `Bearer ${googleBody.data.accessToken}` },
      });
      expect(dev2Res.status).toBe(200);
    });

    it("emits grading notification with NO numeric score/band in title, body, or metadata when assignment.showScoreAfterSubmit === false", async () => {
      const teacherId = new mongoose.Types.ObjectId();
      const studentId = new mongoose.Types.ObjectId();
      const attemptId = new mongoose.Types.ObjectId();
      const examId = new mongoose.Types.ObjectId();
      const assignmentId = new mongoose.Types.ObjectId();

      const { token: teacherToken } = mockAuthUser("teacher", {
        id: teacherId,
        teacherMode: "full",
      });

      const hiddenScoreAttempt = {
        _id: attemptId,
        studentId,
        examId: { _id: examId, createdBy: teacherId, kind: "mock", purpose: "standard" },
        assignmentId: {
          _id: assignmentId,
          teacherId,
          classId: new mongoose.Types.ObjectId(),
          showScoreAfterSubmit: false,
        },
        examKind: "mock",
        status: "submitted",
        scores: {},
        save: vi.fn().mockResolvedValue(undefined),
      };

      const notifCreateSpy = vi
        .spyOn(InAppNotificationModel, "create")
        .mockResolvedValue({} as never);

      // 1) Writing grading on hidden-score assignment (Band 7.5)
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(hiddenScoreAttempt),
      } as never);
      vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        attemptId,
        overallWritingScore: 7.5,
      } as never);
      vi.spyOn(ClassModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([]),
        }),
      } as never);
      vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([{ _id: assignmentId }]),
        }),
      } as never);
      vi.spyOn(ExamModel, "find")
        .mockReturnValueOnce({
          select: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue([{ _id: examId }]),
          }),
        } as never)
        .mockReturnValueOnce({
          select: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue([{ _id: examId }]),
          }),
        } as never);
      vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([]);
      vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);

      const writingRes = await fetch(`${baseUrl}/api/writing-reviews`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${teacherToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          attemptId: attemptId.toString(),
          task1: { score: 7.0 },
          task2: { score: 8.0 },
          generalFeedback: "Bài làm mạch lạc.",
        }),
      });
      expect(writingRes.status).toBe(201);

      await vi.waitFor(() => {
        expect(notifCreateSpy).toHaveBeenCalledTimes(1);
      });

      const writingNotif = notifCreateSpy.mock.calls[0]?.[0] as unknown as {
        title: string;
        body: string;
        metadata?: Record<string, unknown>;
      };
      expect(writingNotif.title).not.toMatch(/\d/);
      expect(writingNotif.body).not.toMatch(/\d/);
      expect(writingNotif.metadata).toEqual({
        attemptId: attemptId.toString(),
        skill: "writing",
      });
      expect(writingNotif.metadata).not.toHaveProperty("overallWritingScore");

      // 2) Speaking grading on hidden-score assignment (Band 8.0)
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(hiddenScoreAttempt),
      } as never);
      vi.spyOn(SpeakingEvaluationModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(SpeakingEvaluationModel, "create").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        studentId,
        attemptId,
        examId,
        teacherId,
        overallBand: 8.0,
        criteria: { fc: 8, lr: 8, gra: 8, p: 8 },
        evaluatedAt: new Date(),
        source: "attempt",
        countsTowardBand: true,
      } as never);

      const speakingRes = await fetch(`${baseUrl}/api/speaking-evaluations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${teacherToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          attemptId: attemptId.toString(),
          criteria: { fc: 8, lr: 8, gra: 8, p: 8 },
          notes: "Phát âm rõ ràng.",
        }),
      });
      expect(speakingRes.status).toBe(201);

      await vi.waitFor(() => {
        expect(notifCreateSpy).toHaveBeenCalledTimes(2);
      });

      const speakingNotif = notifCreateSpy.mock.calls[1]?.[0] as unknown as {
        title: string;
        body: string;
        metadata?: Record<string, unknown>;
      };
      expect(speakingNotif.title).not.toMatch(/\d/);
      expect(speakingNotif.body).not.toMatch(/\d/);
      expect(speakingNotif.metadata).toEqual({
        attemptId: attemptId.toString(),
        skill: "speaking",
      });
      expect(speakingNotif.metadata).not.toHaveProperty("overallBand");

      // 3) Direct notifyUser persistence check
      await notifyUser({
        userId: studentId,
        type: "grading_done",
        title: "Bài thi đã được chấm",
        body: "Vào xem nhận xét chi tiết từ giáo viên.",
        linkUrl: `/student/results/${attemptId.toString()}`,
        metadata: { attemptId: attemptId.toString(), skill: "writing" },
      });
      expect(notifCreateSpy).toHaveBeenCalledTimes(3);
    });
  });
});
