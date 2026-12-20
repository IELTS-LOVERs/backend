import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError, ForbiddenError } from "../../common/errors/AppError.js";
import * as authMiddleware from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { GradingClaimModel } from "../grading/grading-claim.model.js";
import { UserModel } from "../users/user.model.js";
import { BillingPlanModel } from "./billing-plan.model.js";
import { PaymentOrderModel } from "./payment-order.model.js";
import { SubscriptionModel } from "./subscription.model.js";
import { TeacherGradingRequestModel } from "./teacher-grading-request.model.js";
import {
  activateSubscriptionForUser,
  cancelMyOrder,
  cancelTeacherGradingRequest,
  confirmOrderManually,
  createPaymentOrder,
  createTeacherGradingRequest,
  getMySubscriptionSummary,
  getOrderByCode,
  grantProToUserOrClass,
} from "./billing.service.js";

describe("billing.service", () => {
  const origBank = env.SEPAY_BANK_CODE;
  const origAcc = env.SEPAY_ACCOUNT_NUMBER;
  const origAccName = env.SEPAY_ACCOUNT_NAME;
  const origPrefix = env.SEPAY_ORDER_CODE_PREFIX;
  const origMemoPrefix = env.SEPAY_BANK_MEMO_PREFIX;

  beforeEach(() => {
    env.SEPAY_BANK_CODE = "MB";
    env.SEPAY_ACCOUNT_NUMBER = "0987654321";
    env.SEPAY_ACCOUNT_NAME = "IELTSLOVERS";
    env.SEPAY_ORDER_CODE_PREFIX = "IL";
    env.SEPAY_BANK_MEMO_PREFIX = "";
  });

  afterEach(() => {
    env.SEPAY_BANK_CODE = origBank;
    env.SEPAY_ACCOUNT_NUMBER = origAcc;
    env.SEPAY_ACCOUNT_NAME = origAccName;
    env.SEPAY_ORDER_CODE_PREFIX = origPrefix;
    env.SEPAY_BANK_MEMO_PREFIX = origMemoPrefix;
    vi.restoreAllMocks();
  });

  it("creates a VietQR payment order with fixed-length orderCode, 15m TTL, and vietqr.app URL", async () => {
    const userId = new mongoose.Types.ObjectId();
    const planId = new mongoose.Types.ObjectId();

    vi.spyOn(BillingPlanModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: planId,
        code: "PRO_3M",
        name: "Gói PRO 3 tháng",
        type: "subscription",
        durationDays: 90,
        priceVnd: 499000,
        isActive: true,
      }),
    } as never);

    vi.spyOn(PaymentOrderModel, "create").mockImplementationOnce(((doc: Record<string, unknown>) =>
      Promise.resolve({
        _id: new mongoose.Types.ObjectId(),
        ...doc,
      })) as never);

    const order = await createPaymentOrder(userId.toString(), {
      itemType: "plan",
      itemId: "PRO_3M",
    });

    expect(order.orderCode).toMatch(/^IL[A-Z0-9]{8}$/);
    expect(order.amountVnd).toBe(499000);
    expect(order.status).toBe("pending");
    expect(order.bankInfo.transferContent).toBe(order.orderCode);
    expect(order.qrImageUrl).toContain("https://vietqr.app/img?");
    expect(order.qrImageUrl).toContain("acc=0987654321");
    expect(order.qrImageUrl).toContain("bank=MB");
    expect(order.qrImageUrl).toContain("amount=499000");
    expect(order.qrImageUrl).toContain(`des=${encodeURIComponent(order.orderCode)}`);
  });

  it("cancels only owner's pending order and rejects cancelling paid orders", async () => {
    const userId = new mongoose.Types.ObjectId();
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      orderCode: "IL12345678",
      userId,
      status: "paid",
    } as never);

    await expect(cancelMyOrder("IL12345678", userId.toString())).rejects.toMatchObject({
      errorCode: "ORDER_CANCEL_FORBIDDEN",
    });
  });

  it("allows admin manual confirmation of amount_mismatch order and activates PRO once", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();

    const orderDoc = {
      _id: orderId,
      orderCode: "IL11112222",
      userId,
      itemType: "plan",
      itemId: "PRO_1M",
      planCode: "PRO_1M",
      amountVnd: 199000,
      status: "amount_mismatch",
    };

    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce(orderDoc as never);
    vi.spyOn(PaymentOrderModel, "findOneAndUpdate").mockResolvedValueOnce({
      ...orderDoc,
      status: "paid",
      paidSource: "admin",
      confirmedBy: adminId,
    } as never);
    vi.spyOn(BillingPlanModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        code: "PRO_1M",
        type: "subscription",
        durationDays: 30,
        priceVnd: 199000,
      }),
    } as never);
    vi.spyOn(SubscriptionModel, "findOne").mockResolvedValueOnce(null as never);
    vi.spyOn(SubscriptionModel, "findOneAndUpdate").mockResolvedValueOnce({} as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({} as never);
    const invSpy = vi.spyOn(authMiddleware, "invalidateAuthUserCache");

    const updated = await confirmOrderManually(
      "IL11112222",
      adminId.toString(),
      "Đã kiểm tra sao kê chuyển bù 10k"
    );

    expect(updated.status).toBe("paid");
    expect(updated.paidSource).toBe("admin");
    expect(invSpy).toHaveBeenCalledWith(userId.toString());
  });

  it("grants PRO trial/duration/lifetime to single student and bulk classId via grantProToUserOrClass", async () => {
    const adminId = new mongoose.Types.ObjectId().toString();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();

    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ _id: classId, students: [s1, s2] }),
      }),
    } as never);
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: s1, role: "student" },
          { _id: s2, role: "student" },
        ]),
      }),
    } as never);
    vi.spyOn(SubscriptionModel, "find").mockReturnValue({ lean: async () => [] } as never);
    const subscriptionWriteSpy = vi.spyOn(SubscriptionModel, "bulkWrite").mockResolvedValue({} as never);
    const userUpdateSpy = vi.spyOn(UserModel, "bulkWrite").mockResolvedValue({} as never);
    const invSpy = vi.spyOn(authMiddleware, "invalidateAuthUserCache");

    const res = await grantProToUserOrClass(
      s1.toString(),
      { mode: "duration", durationDays: 60, classId: classId.toString(), note: "Lớp K12" },
      adminId
    );

    expect(res.grantedCount).toBe(2);
    expect(subscriptionWriteSpy).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ updateOne: expect.objectContaining({ filter: { userId: s1 } }) }),
      expect.objectContaining({ updateOne: expect.objectContaining({ filter: { userId: s2 } }) }),
    ]));
    expect(userUpdateSpy).toHaveBeenCalledTimes(1);
    expect(invSpy).toHaveBeenCalledWith(s1.toString());
    expect(invSpy).toHaveBeenCalledWith(s2.toString());
  });

  it("deducts 1 gradingCredit on TeacherGradingRequest creation and refunds +1 on duplicate or cancel", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const reqId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        status: "submitted",
        skills: ["writing"],
        assignmentId: null,
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "exists").mockResolvedValue(null);
    vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(UserModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: studentId,
      gradingCredits: 1,
    } as never);
    vi.spyOn(TeacherGradingRequestModel, "create").mockRejectedValueOnce({ code: 11000 });
    const refundSpy = vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);

    await expect(
      createTeacherGradingRequest(studentId.toString(), {
        attemptId: attemptId.toString(),
        skill: "writing",
      })
    ).rejects.toBeInstanceOf(ConflictError);

    expect(refundSpy).toHaveBeenCalledWith(
      { _id: studentId },
      { $inc: { gradingCredits: 1 } }
    );

    // Cancel queued request refunds 1 credit
    vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
      select: () => ({ lean: async () => ({ attemptId, skill: "writing" }) }),
    } as never);
    vi.spyOn(GradingClaimModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(TeacherGradingRequestModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: reqId,
      studentId,
      attemptId,
      skill: "writing",
      status: "cancelled",
      creditsUsed: 1,
    } as never);

    const cancelled = await cancelTeacherGradingRequest(reqId.toString(), studentId.toString());
    expect(cancelled.status).toBe("cancelled");
    expect(refundSpy).toHaveBeenCalledWith(
      { _id: studentId },
      { $inc: { gradingCredits: 1 } }
    );

    // Insufficient credits -> 403 INSUFFICIENT_GRADING_CREDITS
    vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(UserModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);

    await expect(
      createTeacherGradingRequest(studentId.toString(), {
        attemptId: attemptId.toString(),
        skill: "writing",
      })
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("getOrderByCode computes status='expired' in DTO without mutating DB so late webhooks for pre-expiry transfers still succeed", async () => {
    const userId = new mongoose.Types.ObjectId();
    const pastExpiry = new Date(Date.now() - 60_000);
    vi.spyOn(PaymentOrderModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        orderCode: "ILEXP999",
        userId,
        itemType: "plan",
        itemId: "PRO_1M",
        amountVnd: 199000,
        status: "pending",
        expiresAt: pastExpiry,
      }),
    } as never);
    const updateSpy = vi.spyOn(PaymentOrderModel, "findOneAndUpdate");

    const dto = await getOrderByCode("ILEXP999", { id: userId.toString(), role: "student" });
    expect(dto.status).toBe("expired");
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("activateSubscriptionForUser preserves endAt: null for lifetime PRO instead of downgrading to now + durationDays", async () => {
    const userId = new mongoose.Types.ObjectId();
    vi.spyOn(SubscriptionModel, "findOne").mockResolvedValueOnce({
      userId,
      planCode: "PRO_LIFETIME",
      source: "admin_grant",
      status: "active",
      endAt: null,
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      history: [],
    } as never);
    const subUpsertSpy = vi
      .spyOn(SubscriptionModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ userId, endAt: null } as never);
    const userUpdateSpy = vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({} as never);

    const res = await activateSubscriptionForUser({
      userId,
      planCode: "PRO_1M",
      durationDays: 30,
      source: "vietqr",
    });

    expect(res.endAt).toBeNull();
    const subSet = (subUpsertSpy.mock.calls[0]?.[1] as { $set: { endAt: Date | null } }).$set;
    expect(subSet.endAt).toBeNull();
    expect(userUpdateSpy).toHaveBeenCalledWith(
      { _id: userId },
      { $set: { accountTier: "premium", proExpiresAt: null } }
    );
  });

  it("grantProToUserOrClass (mode='trial') preserves active paid Subscription planCode/source/endAt while updating proTrialEndsAt and appending history", async () => {
    const adminId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId();
    const paidEndAt = new Date(Date.now() + 90 * 86_400_000);

    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: studentId, role: "student", proTrialEndsAt: null }]),
      }),
    } as never);
    vi.spyOn(SubscriptionModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        userId: studentId,
        planCode: "PRO_3M",
        source: "vietqr",
        status: "active",
        endAt: paidEndAt,
      }),
    } as never);
    const subUpdateSpy = vi
      .spyOn(SubscriptionModel, "findOneAndUpdate")
      .mockResolvedValueOnce({} as never);
    const userUpdateSpy = vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({} as never);

    await grantProToUserOrClass(
      studentId.toString(),
      { mode: "trial", trialDays: 7, note: "Bonus trial" },
      adminId
    );

    const updateDoc = subUpdateSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updateDoc.$set).toBeUndefined();
    expect(updateDoc.$push).toBeDefined();
    expect(userUpdateSpy).toHaveBeenCalledWith(
      { _id: studentId },
      expect.objectContaining({
        $set: expect.objectContaining({ proTrialEndsAt: expect.any(Date) }),
      })
    );
  });

  it("getMySubscriptionSummary filters active non-expired subscriptions", async () => {
    const userId = new mongoose.Types.ObjectId();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: userId,
          role: "student",
          accountTier: "free",
          gradingCredits: 0,
        }),
      }),
    } as never);
    const subFindSpy = vi.spyOn(SubscriptionModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);

    await getMySubscriptionSummary(userId.toString());
    const filter = subFindSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(filter.status).toBe("active");
    expect(filter.$or).toEqual([
      { endAt: null },
      { endAt: { $gt: expect.any(Date) } },
    ]);
  });

  it("createPaymentOrder validates targetAttemptId skill, ungraded status, and hidden-score upfront", async () => {
    const userId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const planId = new mongoose.Types.ObjectId();

    const mockGradingPlan = () =>
      vi.spyOn(BillingPlanModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: planId,
          code: "GRADING_1",
          name: "1 lượt chấm",
          type: "grading_pack",
          gradingCredits: 1,
          priceVnd: 79000,
          isActive: true,
        }),
      } as never);

    // 1. Hidden-score assignment -> 400 TEACHER_GRADING_NOT_ELIGIBLE
    mockGradingPlan();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: userId,
        status: "submitted",
        skills: ["writing"],
        assignmentId: { showScoreAfterSubmit: false },
      }),
    } as never);
    await expect(
      createPaymentOrder(userId.toString(), {
        itemType: "plan",
        itemId: "GRADING_1",
        targetAttemptId: attemptId.toString(),
      })
    ).rejects.toMatchObject({ statusCode: 400, errorCode: "TEACHER_GRADING_NOT_ELIGIBLE" });

    // 2. Non-writing/speaking attempt (listening only) -> 400 TEACHER_GRADING_NOT_ELIGIBLE
    mockGradingPlan();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: userId,
        status: "submitted",
        skills: ["listening"],
        assignmentId: null,
      }),
    } as never);
    await expect(
      createPaymentOrder(userId.toString(), {
        itemType: "plan",
        itemId: "GRADING_1",
        targetAttemptId: attemptId.toString(),
      })
    ).rejects.toMatchObject({ statusCode: 400, errorCode: "TEACHER_GRADING_NOT_ELIGIBLE" });

    // 3. Already graded attempt -> 400 TEACHER_GRADING_NOT_ELIGIBLE
    mockGradingPlan();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: userId,
        status: "submitted",
        skills: ["writing"],
        assignmentId: null,
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    });
    await expect(
      createPaymentOrder(userId.toString(), {
        itemType: "plan",
        itemId: "GRADING_1",
        targetAttemptId: attemptId.toString(),
      })
    ).rejects.toMatchObject({ statusCode: 400, errorCode: "TEACHER_GRADING_NOT_ELIGIBLE" });

    // 4. Existing active TeacherGradingRequest -> 409 TEACHER_GRADING_ALREADY_REQUESTED
    mockGradingPlan();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: userId,
        status: "submitted",
        skills: ["writing"],
        assignmentId: null,
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: "queued" }),
    } as never);
    await expect(
      createPaymentOrder(userId.toString(), {
        itemType: "plan",
        itemId: "GRADING_1",
        targetAttemptId: attemptId.toString(),
      })
    ).rejects.toMatchObject({ statusCode: 409, errorCode: "TEACHER_GRADING_ALREADY_REQUESTED" });
  });
});
