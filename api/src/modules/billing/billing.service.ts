import crypto from "node:crypto";
import mongoose, { type AnyBulkWriteOperation, type Types } from "mongoose";
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { logger } from "../../common/utils/logger.js";
import { hasProAccess } from "../../common/utils/pro-access.util.js";
import { isAttemptScoreHiddenForStudent } from "../../common/utils/score-visibility.util.js";
import { env } from "../../config/env.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import type { ICourseEnrollment } from "../courses/course-enrollment.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { GradingClaimModel } from "../grading/grading-claim.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { toVnDateKey, vnDayStartUtc } from "../practice/vn-date.util.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { UserModel } from "../users/user.model.js";
import {
  BillingPlanModel,
  type BillingPlanCode,
  type IBillingPlan,
} from "./billing-plan.model.js";
import {
  PaymentOrderModel,
  type IPaymentOrder,
  type PaymentPaidSource,
} from "./payment-order.model.js";
import { SubscriptionModel, type ISubscription } from "./subscription.model.js";
import {
  ACTIVE_TEACHER_GRADING_STATUSES,
  TeacherGradingRequestModel,
  type TeacherGradingSkill,
} from "./teacher-grading-request.model.js";
import type {
  CreateAdminPlanBody,
  CreatePaymentOrderBody,
  CreateTeacherGradingRequestBody,
  ListAdminOrdersQuery,
  ListMyOrdersQuery,
  UpdateAdminPlanBody,
} from "./billing.validation.js";
import { notifyUser } from "../notifications/notification.service.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const ORDER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ORDER_CODE_RANDOM_LENGTH = 8;

export interface CourseOrderResolution {
  courseId: Types.ObjectId;
  amountVnd: number;
  title: string;
}

export type CourseOrderResolver = (
  itemId: string,
  userId: string
) => Promise<CourseOrderResolution>;

export type CoursePaymentActivator = (params: {
  userId: string;
  courseId: string;
  orderId: Types.ObjectId;
  paidAt: Date;
}) => Promise<void>;

let registeredCourseOrderResolver: CourseOrderResolver | null = null;
let registeredCoursePaymentActivator: CoursePaymentActivator | null = null;

export function registerCourseOrderResolver(resolver: CourseOrderResolver | null): void {
  registeredCourseOrderResolver = resolver;
}

export function registerCoursePaymentActivator(
  activator: CoursePaymentActivator | null
): void {
  registeredCoursePaymentActivator = activator;
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}

function generateFixedOrderCode(): string {
  const prefix = (env.SEPAY_ORDER_CODE_PREFIX || "IL")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  const bytes = crypto.randomBytes(ORDER_CODE_RANDOM_LENGTH);
  let suffix = "";
  for (let i = 0; i < ORDER_CODE_RANDOM_LENGTH; i += 1) {
    suffix += ORDER_CODE_ALPHABET[bytes[i]! % ORDER_CODE_ALPHABET.length];
  }
  return `${prefix || "IL"}${suffix}`;
}

export function buildVietQrImageUrl(params: {
  bankCode: string;
  accountNumber: string;
  amountVnd: number;
  transferContent: string;
}): string {
  const query = new URLSearchParams({
    acc: params.accountNumber,
    bank: params.bankCode,
    amount: String(params.amountVnd),
    des: params.transferContent,
    template: "compact",
  });
  return `https://vietqr.app/img?${query.toString()}`;
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: number }).code === 11000
  );
}

async function resolveCourseOrderFallback(itemId: string): Promise<CourseOrderResolution> {
  const courseModel = mongoose.models.Course;
  if (!courseModel) {
    throw new NotFoundError("Khóa học không tồn tại.");
  }

  const query = OBJECT_ID_REGEX.test(itemId) ? { _id: itemId } : { slug: itemId };
  const course = (await courseModel
    .findOne(query)
    .select("_id title priceVnd status accessModel")
    .lean()) as {
    _id: Types.ObjectId;
    title?: string;
    priceVnd?: number;
    status?: string;
    accessModel?: string;
  } | null;

  if (!course) {
    throw new BadRequestError("COURSE_NOT_FOUND", "Khóa học không tồn tại.");
  }
  if (course.status !== "published") {
    throw new ForbiddenError("COURSE_NOT_PUBLISHED", "Khóa học chưa được xuất bản.");
  }
  if (
    course.accessModel === "pro_included" ||
    typeof course.priceVnd !== "number" ||
    course.priceVnd <= 0
  ) {
    throw new BadRequestError("VALIDATION_ERROR", "Khóa học này không bán lẻ trực tiếp.");
  }

  return {
    courseId: course._id,
    amountVnd: Math.round(course.priceVnd),
    title: course.title ?? "Khóa học IELTS",
  };
}

async function activateCourseFallback(params: {
  userId: string;
  courseId: string;
  orderId: Types.ObjectId;
  paidAt: Date;
}): Promise<void> {
  const courseModel = mongoose.models.Course;
  const enrollmentModel = mongoose.models.CourseEnrollment;
  if (!courseModel || !enrollmentModel) return;

  const course = (await courseModel
    .findById(params.courseId)
    .select("defaultDurationDays")
    .lean()) as { defaultDurationDays?: number | null } | null;

  const expiresAt =
    course?.defaultDurationDays && course.defaultDurationDays > 0
      ? addDays(params.paidAt, course.defaultDurationDays)
      : null;

  const existing = await enrollmentModel
    .findOne({ userId: params.userId, courseId: params.courseId })
    .select("_id status orderId enrolledAt")
    .lean() as Pick<ICourseEnrollment, "status" | "orderId" | "enrolledAt"> | null;
  if (existing?.orderId?.equals(params.orderId) ||
      (existing?.enrolledAt && existing.enrolledAt > params.paidAt)) return;

  await enrollmentModel.findOneAndUpdate(
    { userId: params.userId, courseId: params.courseId },
    {
      $set: {
        status: "active",
        source: "vietqr",
        orderId: params.orderId,
        enrolledAt: params.paidAt,
        expiresAt,
      },
      $setOnInsert: {
        completedLessonsCount: 0,
        progressPct: 0,
      },
    },
    { upsert: true, returnDocument: "after" }
  );

  if (!existing || (existing as { status?: string }).status !== "active") {
    await courseModel.updateOne(
      { _id: params.courseId },
      { $inc: { "stats.enrolledCount": 1 } }
    );
  }
}

export async function listActiveBillingPlans() {
  return BillingPlanModel.find({ isActive: true }).sort({ sortOrder: 1, code: 1 }).lean();
}

export async function createPaymentOrder(
  userId: string,
  body: CreatePaymentOrderBody
): Promise<IPaymentOrder> {
  let amountVnd: number;
  let planId: Types.ObjectId | undefined;
  let planCode: string | undefined;
  let courseId: Types.ObjectId | undefined;
  let targetAttemptId: Types.ObjectId | undefined;
  let targetSkill: TeacherGradingSkill | undefined;
  if (body.targetSkill && (!body.targetAttemptId || body.itemType !== "plan")) {
    throw new BadRequestError("VALIDATION_ERROR", "Cần chọn bài làm khi chỉ định kỹ năng chấm.");
  }

  if (body.itemType === "plan") {
    const normalizedCode = body.itemId.trim().toUpperCase();
    const plan = (await BillingPlanModel.findOne({
      code: normalizedCode as BillingPlanCode,
    }).lean()) as (IBillingPlan & { _id: Types.ObjectId }) | null;

    if (!plan) {
      throw new BadRequestError("BILLING_PLAN_NOT_FOUND", "Gói dịch vụ không tồn tại.");
    }
    if (!plan.isActive) {
      throw new BadRequestError("BILLING_PLAN_INACTIVE", "Gói dịch vụ hiện tạm ngừng bán.");
    }
    if (plan.priceVnd <= 0) {
      throw new BadRequestError("VALIDATION_ERROR", "Giá gói dịch vụ không hợp lệ.");
    }

    amountVnd = Math.round(plan.priceVnd);
    planId = plan._id;
    planCode = plan.code;

    if (body.targetAttemptId) {
      if (plan.type !== "grading_pack") {
        throw new BadRequestError(
          "VALIDATION_ERROR",
          "Chỉ gói lượt chấm giáo viên mới gắn được bài làm."
        );
      }
      const attempt = await AttemptModel.findById(body.targetAttemptId).populate([
        { path: "assignmentId", select: "showScoreAfterSubmit" },
        { path: "examId", select: "purpose" },
      ]);
      if (!attempt) {
        throw new NotFoundError("Bài làm không tồn tại.");
      }
      if (attempt.studentId.toString() !== userId) {
        throw new ForbiddenError(
          "ATTEMPT_NOT_OWNED",
          "Học sinh không có quyền truy cập bài làm này."
        );
      }
      if (attempt.status !== "submitted" && attempt.status !== "expired") {
        throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
      }

      const assignment = attempt.assignmentId as unknown as {
        showScoreAfterSubmit?: boolean;
      } | null;
      if (await isAttemptScoreHiddenForStudent(attempt, assignment)) {
        throw new BadRequestError(
          "TEACHER_GRADING_NOT_ELIGIBLE",
          "Bài tập đang ở chế độ ẩn điểm không hỗ trợ đặt lượt giáo viên chấm lẻ."
        );
      }

      const gradableSkill = await detectGradableSkillForAttempt(attempt, body.targetSkill);
      if (!gradableSkill) {
        throw new BadRequestError(
          "TEACHER_GRADING_NOT_ELIGIBLE",
          "Bài làm này không có phần thi Writing hoặc Speaking."
        );
      }

      const alreadyGraded =
        gradableSkill === "writing"
          ? await WritingReviewModel.exists({ attemptId: attempt._id })
          : await SpeakingEvaluationModel.exists({ attemptId: attempt._id });
      if (alreadyGraded) {
        throw new BadRequestError(
          "TEACHER_GRADING_NOT_ELIGIBLE",
          "Bài làm này đã được giáo viên chấm điểm."
        );
      }

      const existingActive = await TeacherGradingRequestModel.findOne({
        attemptId: attempt._id,
        skill: gradableSkill,
        status: { $in: ACTIVE_TEACHER_GRADING_STATUSES },
      }).lean();
      if (existingActive) {
        throw new ConflictError(
          "TEACHER_GRADING_ALREADY_REQUESTED",
          "Bài làm này đã có yêu cầu giáo viên chấm đang chờ xử lý."
        );
      }

      targetAttemptId = new mongoose.Types.ObjectId(body.targetAttemptId);
      targetSkill = gradableSkill;
    }
  } else {
    const resolved = registeredCourseOrderResolver
      ? await registeredCourseOrderResolver(body.itemId, userId)
      : await resolveCourseOrderFallback(body.itemId);
    amountVnd = resolved.amountVnd;
    courseId = resolved.courseId;
  }

  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + env.BILLING_ORDER_TTL_MINUTES * 60 * 1000
  );
  const memoPrefix = env.SEPAY_BANK_MEMO_PREFIX.trim();

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const orderCode = generateFixedOrderCode();
    const transferContent = memoPrefix ? `${memoPrefix} ${orderCode}` : orderCode;
    const qrImageUrl = buildVietQrImageUrl({
      bankCode: env.SEPAY_BANK_CODE,
      accountNumber: env.SEPAY_ACCOUNT_NUMBER,
      amountVnd,
      transferContent,
    });

    try {
      const order = await PaymentOrderModel.create({
        orderCode,
        userId: new mongoose.Types.ObjectId(userId),
        itemType: body.itemType,
        itemId: planCode ?? body.itemId,
        ...(planId ? { planId } : {}),
        ...(planCode ? { planCode } : {}),
        ...(courseId ? { courseId } : {}),
        ...(targetAttemptId ? { targetAttemptId } : {}),
        ...(targetSkill ? { targetSkill } : {}),
        amountVnd,
        status: "pending",
        qrImageUrl,
        bankInfo: {
          bankCode: env.SEPAY_BANK_CODE,
          accountNumber: env.SEPAY_ACCOUNT_NUMBER,
          accountName: env.SEPAY_ACCOUNT_NAME,
          transferContent,
        },
        expiresAt,
      });

      return order;
    } catch (err) {
      if (isDuplicateKeyError(err) && attempt < 4) {
        continue;
      }
      throw err;
    }
  }

  throw new ConflictError("CONFLICT", "Không thể tạo mã đơn hàng duy nhất. Vui lòng thử lại.");
}

export async function listMyOrders(userId: string, query: ListMyOrdersQuery) {
  const filter: Record<string, unknown> = {
    userId: new mongoose.Types.ObjectId(userId),
  };
  if (query.status) {
    filter.status = query.status;
  }

  const { page, limit } = query;
  const [items, total] = await Promise.all([
    PaymentOrderModel.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    PaymentOrderModel.countDocuments(filter),
  ]);

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function getOrderByCode(
  orderCode: string,
  actor: { id: string; role: string }
) {
  const normalized = orderCode.trim().toUpperCase();
  const order = await PaymentOrderModel.findOne({ orderCode: normalized }).lean();
  if (!order) {
    throw new BadRequestError("ORDER_NOT_FOUND", "Không tìm thấy đơn thanh toán.");
  }

  if (actor.role !== "admin" && order.userId.toString() !== actor.id) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền xem đơn thanh toán này.");
  }

  if (
    order.status === "pending" &&
    order.expiresAt &&
    new Date(order.expiresAt).getTime() <= Date.now()
  ) {
    return { ...order, status: "expired" as const };
  }

  return order;
}

export async function cancelMyOrder(orderCode: string, userId: string) {
  const normalized = orderCode.trim().toUpperCase();
  const order = await PaymentOrderModel.findOne({ orderCode: normalized });
  if (!order) {
    throw new BadRequestError("ORDER_NOT_FOUND", "Không tìm thấy đơn thanh toán.");
  }
  if (order.userId.toString() !== userId) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền hủy đơn thanh toán này.");
  }
  if (order.status !== "pending") {
    throw new BadRequestError(
      "ORDER_CANCEL_FORBIDDEN",
      "Chỉ có thể hủy đơn hàng đang chờ thanh toán."
    );
  }

  const cancelled = await PaymentOrderModel.findOneAndUpdate(
    { _id: order._id, userId: new mongoose.Types.ObjectId(userId), status: "pending" },
    { $set: { status: "cancelled" } },
    { returnDocument: "after" }
  ).lean();

  if (!cancelled) {
    throw new BadRequestError(
      "ORDER_CANCEL_FORBIDDEN",
      "Đơn hàng không còn ở trạng thái chờ thanh toán."
    );
  }
  return cancelled;
}

export async function getMySubscriptionSummary(userId: string) {
  const now = new Date();
  const [user, activeSubscription] = await Promise.all([
    UserModel.findById(userId)
      .select("role accountTier proExpiresAt proTrialEndsAt gradingCredits")
      .lean(),
    SubscriptionModel.findOne({
      userId: new mongoose.Types.ObjectId(userId),
      status: "active",
      $or: [{ endAt: null }, { endAt: { $gt: now } }],
    }).lean(),
  ]);

  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  return {
    hasProAccess: hasProAccess(user),
    accountTier: user.accountTier ?? "free",
    proExpiresAt: user.proExpiresAt ?? null,
    proTrialEndsAt: user.proTrialEndsAt ?? null,
    gradingCredits: typeof user.gradingCredits === "number" ? user.gradingCredits : 0,
    activeSubscription: activeSubscription ?? null,
  };
}

async function detectGradableSkillForAttempt(attempt: {
  skills?: string[];
  resultDetails?: Array<{ skill?: string; groupType?: string }>;
  examId?: Types.ObjectId | unknown;
} | null, preferred?: TeacherGradingSkill): Promise<TeacherGradingSkill | null> {
  const hasSpeaking = Boolean(
    attempt?.skills?.includes("speaking") ||
      attempt?.resultDetails?.some(
        (d) => d.skill === "speaking" || d.groupType?.startsWith("speaking_")
      )
  );
  const hasWriting = Boolean(
    attempt?.skills?.includes("writing") ||
      attempt?.resultDetails?.some(
        (d) => d.skill === "writing" || d.groupType?.startsWith("writing_")
      )
  );

  if (hasWriting || hasSpeaking) {
    if (preferred === "speaking") return hasSpeaking ? preferred : null;
    if (preferred === "writing") return hasWriting ? preferred : null;
    return hasWriting ? "writing" : "speaking";
  }

  if (attempt?.examId) {
    const exam = (await ExamModel.findById(attempt.examId)
      .select("sections.skill")
      .lean()) as { sections?: Array<{ skill?: string }> } | null;
    const examHasSpeaking = Boolean(
      exam?.sections?.some((s) => s.skill === "speaking")
    );
    const examHasWriting = Boolean(
      exam?.sections?.some((s) => s.skill === "writing")
    );
    if (preferred === "speaking") return examHasSpeaking ? preferred : null;
    if (preferred === "writing") return examHasWriting ? preferred : null;
    if (examHasSpeaking && !examHasWriting) return "speaking";
    if (examHasWriting) return "writing";
  }
  return null;
}

async function resolveSkillForAttempt(
  attemptId: Types.ObjectId
): Promise<TeacherGradingSkill> {
  const attempt = await AttemptModel.findById(attemptId)
    .select("skills resultDetails examId")
    .lean();

  return (await detectGradableSkillForAttempt(attempt)) ?? "writing";
}

export async function activateSubscriptionForUser(params: {
  userId: Types.ObjectId | string;
  planCode: string;
  durationDays: number;
  source: "vietqr" | "admin_grant";
  orderId?: Types.ObjectId;
  grantedBy?: Types.ObjectId;
  note?: string;
  now?: Date;
}, retries = 5): Promise<{ endAt: Date | null }> {
  const userObjId =
    typeof params.userId === "string"
      ? new mongoose.Types.ObjectId(params.userId)
      : params.userId;
  const now = params.now ?? new Date();

  const existingSub = await SubscriptionModel.findOne({ userId: userObjId });
  const orderAlreadyGranted = params.orderId && existingSub?.history?.some(
    (entry) => entry.orderId?.toString() === params.orderId?.toString()
  );
  const isExistingLifetime =
    existingSub?.status === "active" && existingSub.endAt === null;

  const existingEnd =
    existingSub?.status === "active" &&
    existingSub.endAt &&
    existingSub.endAt.getTime() > now.getTime()
      ? existingSub.endAt
      : now;
  const newEndAt: Date | null = orderAlreadyGranted && existingSub
    ? existingSub.endAt
    : isExistingLifetime
    ? null
    : addDays(existingEnd, params.durationDays);
  const action =
    params.source === "admin_grant"
      ? "admin_grant"
      : existingSub?.status === "active" &&
          (existingSub.endAt === null || existingSub.endAt.getTime() > now.getTime())
        ? "renewed"
        : "activated";

  if (!orderAlreadyGranted) {
    const granted = await SubscriptionModel.findOneAndUpdate(
    {
      userId: userObjId,
      ...(params.orderId && existingSub?.updatedAt ? { updatedAt: existingSub.updatedAt } : {}),
    },
    {
      $set: {
        planCode: isExistingLifetime ? existingSub.planCode : params.planCode,
        source: isExistingLifetime ? existingSub.source : params.source,
        startedAt: existingSub?.startedAt ?? now,
        endAt: newEndAt,
        status: "active",
      },
      $push: {
        history: {
          action,
          source: params.source,
          planCode: params.planCode,
          ...(params.orderId ? { orderId: params.orderId } : {}),
          ...(params.grantedBy ? { grantedBy: params.grantedBy } : {}),
          daysDelta: params.durationDays,
          ...(params.note ? { note: params.note } : {}),
          at: now,
        },
      },
    },
    { upsert: !params.orderId || !existingSub, returnDocument: "after", setDefaultsOnInsert: true }
    ).catch((error: unknown) => {
      if (params.orderId && isDuplicateKeyError(error)) return null;
      throw error;
    });
    if (!granted && params.orderId) {
      if (retries === 0) throw new Error("Subscription was updated concurrently");
      return activateSubscriptionForUser(params, retries - 1);
    }
  }

  await UserModel.updateOne(
    { _id: userObjId },
    {
      $set: {
        accountTier: "premium",
        proExpiresAt: newEndAt,
      },
    }
  );
  invalidateAuthUserCache(userObjId.toString());

  return { endAt: newEndAt };
}

export async function applyPaidOrderSideEffects(
  order: Pick<
    IPaymentOrder,
    | "_id"
    | "orderCode"
    | "userId"
    | "itemType"
    | "itemId"
    | "planCode"
    | "courseId"
    | "targetAttemptId"
    | "targetSkill"
    | "paidAt"
  >
): Promise<void> {
  const userIdStr = order.userId.toString();
  const paidAt = order.paidAt ?? new Date();

  if (order.itemType === "plan") {
    const planCode = (order.planCode ?? order.itemId).toUpperCase() as BillingPlanCode;
    const plan = await BillingPlanModel.findOne({ code: planCode }).lean();

    if (plan?.type === "grading_pack") {
      const credits = plan.gradingCredits ?? 1;
      const creditUpdate = await UserModel.updateOne(
        { _id: order.userId, creditedGradingOrderIds: { $ne: order._id } },
        {
          $inc: { gradingCredits: credits },
          $addToSet: { creditedGradingOrderIds: order._id },
        }
      );
      invalidateAuthUserCache(userIdStr);

      if (creditUpdate.modifiedCount) void notifyUser({
        userId: order.userId,
        type: "billing_paid",
        title: "Thanh toán lượt chấm bài thành công",
        body: `Đã cộng ${credits} lượt đặt giáo viên chấm vào tài khoản của bạn.`,
        linkUrl: "/student/upgrade",
        metadata: { orderCode: order.orderCode, itemType: "plan", planCode },
      });

      if (order.targetAttemptId) {
        try {
          if (!await TeacherGradingRequestModel.exists({ orderId: order._id })) {
            const skill = order.targetSkill ?? await resolveSkillForAttempt(order.targetAttemptId);
            await createTeacherGradingRequest(
              userIdStr,
              { attemptId: order.targetAttemptId.toString(), skill },
              { source: "order", orderId: order._id }
            );
          }
        } catch (err) {
          if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
          logger.warn("billing.auto_grading_request_skipped", {
            orderCode: order.orderCode,
            attemptId: order.targetAttemptId.toString(),
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    const durationDays = plan?.durationDays ?? 30;
    await activateSubscriptionForUser({
      userId: order.userId,
      planCode,
      durationDays,
      source: "vietqr",
      orderId: order._id,
      now: paidAt,
    });
    void notifyUser({
      userId: order.userId,
      type: "billing_paid",
      title: "Kích hoạt gói PRO thành công",
      body: `Tài khoản của bạn đã được nâng cấp ${plan?.name ?? "PRO"}.`,
      linkUrl: "/student/upgrade",
      metadata: { orderCode: order.orderCode, itemType: "plan", planCode },
    });
    return;
  }

  if (order.itemType === "course" && order.courseId) {
    if (registeredCoursePaymentActivator) {
      await registeredCoursePaymentActivator({
        userId: userIdStr,
        courseId: order.courseId.toString(),
        orderId: order._id,
        paidAt,
      });
    } else {
      await activateCourseFallback({
        userId: userIdStr,
        courseId: order.courseId.toString(),
        orderId: order._id,
        paidAt,
      });
    }
    void notifyUser({
      userId: order.userId,
      type: "billing_paid",
      title: "Mở khóa khóa học thành công",
      body: "Bạn đã thanh toán thành công và có thể vào học khóa học ngay.",
      linkUrl: "/student/courses",
      metadata: {
        orderCode: order.orderCode,
        itemType: "course",
        courseId: order.courseId.toString(),
      },
    });
  }
}

// Older orders have no pending flag and may already have delivered their benefits.
export async function fulfillPaidOrder(order: IPaymentOrder): Promise<void> {
  await applyPaidOrderSideEffects(order);
  if (order.fulfillmentPending) {
    await PaymentOrderModel.updateOne(
      { _id: order._id, status: "paid", fulfillmentPending: true },
      { $unset: { fulfillmentPending: 1 } }
    );
  }
}

export async function confirmOrderManually(
  orderCode: string,
  adminId: string,
  note?: string
): Promise<IPaymentOrder> {
  const normalized = orderCode.trim().toUpperCase();
  const existing = await PaymentOrderModel.findOne({ orderCode: normalized });
  if (!existing) {
    throw new BadRequestError("ORDER_NOT_FOUND", "Không tìm thấy đơn thanh toán.");
  }
  if (existing.status === "paid") {
    if (existing.fulfillmentPending) {
      await fulfillPaidOrder(existing);
      return existing;
    }
    throw new ConflictError("ORDER_ALREADY_PAID", "Đơn hàng này đã được thanh toán.");
  }
  if (existing.status === "cancelled") {
    throw new BadRequestError(
      "ORDER_CANCEL_FORBIDDEN",
      "Không thể xác nhận đơn hàng đã bị hủy."
    );
  }

  const paidAt = new Date();
  const updated = await PaymentOrderModel.findOneAndUpdate(
    {
      _id: existing._id,
      status: { $in: ["pending", "amount_mismatch", "expired"] },
    },
    {
      $set: {
        status: "paid",
        fulfillmentPending: true,
        paidAt,
        paidSource: "admin" satisfies PaymentPaidSource,
        confirmedBy: new mongoose.Types.ObjectId(adminId),
        ...(note ? { note } : {}),
      },
    },
    { returnDocument: "after" }
  );

  if (!updated) {
    throw new ConflictError("ORDER_ALREADY_PAID", "Đơn hàng đã được xử lý trước đó.");
  }

  await fulfillPaidOrder(updated);
  logger.info("billing.admin_order_confirmed", {
    orderCode: updated.orderCode,
    amountVnd: updated.amountVnd,
    confirmedBy: adminId,
  });

  return updated;
}

export async function listAdminBillingPlans() {
  return BillingPlanModel.find({}).sort({ sortOrder: 1, code: 1 }).lean();
}

export async function createAdminBillingPlan(body: CreateAdminPlanBody) {
  const existing = await BillingPlanModel.findOne({ code: body.code }).lean();
  if (existing) {
    throw new ConflictError("CONFLICT", "Mã gói dịch vụ đã tồn tại.");
  }
  return BillingPlanModel.create({
    ...body,
    features: body.features ?? [],
    isActive: body.isActive ?? true,
    sortOrder: body.sortOrder ?? 0,
  });
}

export async function updateAdminBillingPlan(id: string, body: UpdateAdminPlanBody) {
  const setFields: Record<string, unknown> = {};
  const unsetFields: Record<string, 1> = {};

  if (body.name !== undefined) setFields.name = body.name;
  if (body.durationDays !== undefined) setFields.durationDays = body.durationDays;
  if (body.gradingCredits !== undefined) setFields.gradingCredits = body.gradingCredits;
  if (body.priceVnd !== undefined) setFields.priceVnd = body.priceVnd;
  if (body.features !== undefined) setFields.features = body.features;
  if (body.isActive !== undefined) setFields.isActive = body.isActive;
  if (body.sortOrder !== undefined) setFields.sortOrder = body.sortOrder;
  if (body.originalPriceVnd === null) unsetFields.originalPriceVnd = 1;
  else if (body.originalPriceVnd !== undefined) {
    setFields.originalPriceVnd = body.originalPriceVnd;
  }
  if (body.badge === null) unsetFields.badge = 1;
  else if (body.badge !== undefined) setFields.badge = body.badge;

  const updateOp: Record<string, unknown> = {};
  if (Object.keys(setFields).length > 0) updateOp.$set = setFields;
  if (Object.keys(unsetFields).length > 0) updateOp.$unset = unsetFields;

  const updated = await BillingPlanModel.findByIdAndUpdate(id, updateOp, {
    returnDocument: "after",
    runValidators: true,
  }).lean();

  if (!updated) {
    throw new BadRequestError("BILLING_PLAN_NOT_FOUND", "Không tìm thấy gói dịch vụ.");
  }
  return updated;
}

export async function listAdminOrders(query: ListAdminOrdersQuery) {
  const filter: Record<string, unknown> = {};
  if (query.status) filter.status = query.status;
  if (query.itemType) filter.itemType = query.itemType;
  if (query.search && query.search.trim().length > 0) {
    const regex = new RegExp(escapeRegExp(query.search.trim()), "i");
    const matchedUsers = await UserModel.find({
      $or: [{ email: regex }, { fullName: regex }],
    })
      .select("_id")
      .lean();
    const userIds = matchedUsers.map((u) => u._id);
    filter.$or = [
      { orderCode: regex },
      { referenceCode: regex },
      ...(userIds.length > 0 ? [{ userId: { $in: userIds } }] : []),
    ];
  }

  const { page, limit } = query;
  const [items, total] = await Promise.all([
    PaymentOrderModel.find(filter)
      .populate("userId", "fullName email")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    PaymentOrderModel.countDocuments(filter),
  ]);

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function getAdminBillingSummary(now = new Date()) {
  const vnMonthStart = vnDayStartUtc(`${toVnDateKey(now).slice(0, 7)}-01`);

  const [
    totalAgg,
    monthAgg,
    paidOrdersCount,
    pendingOrdersCount,
    amountMismatchCount,
    activeProUsersCount,
  ] = await Promise.all([
    PaymentOrderModel.aggregate<{ total: number }>([
      { $match: { status: "paid" } },
      { $group: { _id: null, total: { $sum: "$amountVnd" } } },
    ]),
    PaymentOrderModel.aggregate<{ total: number }>([
      { $match: { status: "paid", paidAt: { $gte: vnMonthStart } } },
      { $group: { _id: null, total: { $sum: "$amountVnd" } } },
    ]),
    PaymentOrderModel.countDocuments({ status: "paid" }),
    PaymentOrderModel.countDocuments({ status: "pending" }),
    PaymentOrderModel.countDocuments({ status: "amount_mismatch" }),
    UserModel.countDocuments({
      role: "student",
      $or: [
        {
          accountTier: "premium",
          $or: [{ proExpiresAt: null }, { proExpiresAt: { $gt: now } }],
        },
        { proTrialEndsAt: { $gt: now } },
      ],
    }),
  ]);

  return {
    totalRevenueVnd: totalAgg[0]?.total ?? 0,
    monthRevenueVnd: monthAgg[0]?.total ?? 0,
    paidOrdersCount,
    pendingOrdersCount,
    amountMismatchCount,
    activeProUsersCount,
  };
}

export async function grantProToUserOrClass(
  targetUserId: string,
  body: {
    mode: "trial" | "duration" | "lifetime";
    trialDays?: number;
    durationDays?: number;
    classId?: string;
    note?: string;
  },
  adminId: string
): Promise<{ grantedCount: number; userIds: string[]; mode: string }> {
  let targetIds: Types.ObjectId[];

  if (body.classId) {
    const cls = (await ClassModel.findById(body.classId)
      .select("students")
      .lean()) as { students?: Types.ObjectId[] } | null;
    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }
    targetIds = (cls.students ?? []).map(
      (id) => new mongoose.Types.ObjectId(String(id))
    );
    if (targetIds.length === 0) {
      return { grantedCount: 0, userIds: [], mode: body.mode };
    }
  } else {
    if (!OBJECT_ID_REGEX.test(targetUserId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID người dùng không hợp lệ.");
    }
    targetIds = [new mongoose.Types.ObjectId(targetUserId)];
  }

  const users = await UserModel.find({ _id: { $in: targetIds } })
    .select("_id role accountTier proExpiresAt proTrialEndsAt")
    .lean();

  if (!body.classId && users.length === 0) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  const now = new Date();
  const adminObjId = OBJECT_ID_REGEX.test(adminId)
    ? new mongoose.Types.ObjectId(adminId)
    : undefined;

  if (body.classId && users.length) {
    const userIds = users.map((user) => user._id);
    const subscriptions = await SubscriptionModel.find({ userId: { $in: userIds } }).lean();
    const subscriptionsByUser = new Map(subscriptions.map((sub) => [String(sub.userId), sub]));
    const subscriptionWrites: AnyBulkWriteOperation<ISubscription>[] = [];
    const userWrites: Parameters<typeof UserModel.bulkWrite>[0] = [];
    for (const user of users) {
      const previous = subscriptionsByUser.get(String(user._id));
      const active = previous?.status === "active" &&
        (previous.endAt === null || Number(previous.endAt) > Number(now));
      const trial = body.mode === "trial";
      const lifetime = body.mode === "lifetime";
      const days = trial ? body.trialDays ?? 7 : lifetime ? null : body.durationDays ?? 30;
      const planCode = trial ? "PRO_TRIAL" : lifetime ? "PRO_LIFETIME" : "ADMIN_GRANT";
      const source = trial ? "trial" as const : "admin_grant" as const;
      const preserve = active && (trial ? previous.source !== "trial" : !lifetime && previous.endAt === null);
      const base = trial
        ? user.proTrialEndsAt
        : active ? previous.endAt : null;
      const endAt = days === null ? null : addDays(base && base > now ? base : now, days);
      const nextEndAt = preserve ? previous.endAt : endAt;
      const activeFields = preserve ? {} : {
        planCode, source, status: "active" as const, endAt: nextEndAt,
        startedAt: trial || lifetime ? now : previous?.startedAt ?? now,
      };
      subscriptionWrites.push({
        updateOne: {
          filter: { userId: user._id },
          update: {
            $set: activeFields,
            $push: { history: {
              action: trial ? ("trial_grant" as const) : ("admin_grant" as const), source, planCode,
              ...(adminObjId ? { grantedBy: adminObjId } : {}),
              ...(body.note ? { note: body.note } : {}),
              daysDelta: days, at: now,
            } },
          },
          upsert: !preserve,
        },
      });
      userWrites.push({
        updateOne: {
          filter: { _id: user._id },
          update: { $set: trial
            ? { proTrialEndsAt: endAt }
            : { accountTier: "premium", proExpiresAt: nextEndAt } },
        },
      });
    }
    await SubscriptionModel.bulkWrite(subscriptionWrites);
    await UserModel.bulkWrite(userWrites);
    for (const id of userIds) invalidateAuthUserCache(id.toString());
    logger.info("billing.admin_grant_pro", {
      mode: body.mode, grantedCount: userIds.length, grantedBy: adminId, classId: body.classId,
    });
    return { grantedCount: userIds.length, userIds: userIds.map(String), mode: body.mode };
  }

  for (const user of users) {
    const uid = user._id.toString();

    if (body.mode === "trial") {
      const trialDays = body.trialDays ?? 7;
      const baseTrial =
        user.proTrialEndsAt && new Date(user.proTrialEndsAt).getTime() > now.getTime()
          ? new Date(user.proTrialEndsAt)
          : now;
      const newTrialEndsAt = addDays(baseTrial, trialDays);

      const existingSub = await SubscriptionModel.findOne({ userId: user._id }).lean();
      const hasActivePaidSub = Boolean(
        existingSub &&
          existingSub.status === "active" &&
          existingSub.source !== "trial" &&
          (existingSub.endAt === null || new Date(existingSub.endAt).getTime() > now.getTime())
      );

      const trialHistoryEntry = {
        action: "trial_grant" as const,
        source: "trial" as const,
        planCode: "PRO_TRIAL",
        ...(adminObjId ? { grantedBy: adminObjId } : {}),
        daysDelta: trialDays,
        ...(body.note ? { note: body.note } : {}),
        at: now,
      };

      if (hasActivePaidSub) {
        await SubscriptionModel.findOneAndUpdate(
          { userId: user._id },
          {
            $push: {
              history: trialHistoryEntry,
            },
          },
          { returnDocument: "after" }
        );
      } else {
        await SubscriptionModel.findOneAndUpdate(
          { userId: user._id },
          {
            $set: {
              planCode: "PRO_TRIAL",
              source: "trial",
              startedAt: now,
              endAt: newTrialEndsAt,
              status: "active",
            },
            $push: {
              history: trialHistoryEntry,
            },
          },
          { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
        );
      }

      await UserModel.updateOne(
        { _id: user._id },
        { $set: { proTrialEndsAt: newTrialEndsAt } }
      );
      invalidateAuthUserCache(uid);
    } else if (body.mode === "duration") {
      const durationDays = body.durationDays ?? 30;
      await activateSubscriptionForUser({
        userId: user._id,
        planCode: "ADMIN_GRANT",
        durationDays,
        source: "admin_grant",
        grantedBy: adminObjId,
        note: body.note,
        now,
      });
    } else {
      // lifetime
      await SubscriptionModel.findOneAndUpdate(
        { userId: user._id },
        {
          $set: {
            planCode: "PRO_LIFETIME",
            source: "admin_grant",
            startedAt: now,
            endAt: null,
            status: "active",
          },
          $push: {
            history: {
              action: "admin_grant",
              source: "admin_grant",
              planCode: "PRO_LIFETIME",
              ...(adminObjId ? { grantedBy: adminObjId } : {}),
              daysDelta: null,
              ...(body.note ? { note: body.note } : {}),
              at: now,
            },
          },
        },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
      );

      await UserModel.updateOne(
        { _id: user._id },
        { $set: { accountTier: "premium", proExpiresAt: null } }
      );
      invalidateAuthUserCache(uid);
    }
  }

  logger.info("billing.admin_grant_pro", {
    mode: body.mode,
    grantedCount: users.length,
    grantedBy: adminId,
    classId: body.classId,
  });

  return {
    grantedCount: users.length,
    userIds: users.map((u) => u._id.toString()),
    mode: body.mode,
  };
}

export async function createTeacherGradingRequest(
  studentId: string,
  body: CreateTeacherGradingRequestBody,
  opts?: { source?: "credit" | "order"; orderId?: Types.ObjectId }
) {
  const attempt = await AttemptModel.findById(body.attemptId).populate([
    { path: "assignmentId", select: "showScoreAfterSubmit" },
    { path: "examId", select: "purpose" },
  ]);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }
  if (attempt.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "ATTEMPT_NOT_OWNED",
      "Học sinh không có quyền gửi yêu cầu chấm bài này."
    );
  }
  if (attempt.status !== "submitted" && attempt.status !== "expired") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  const assignment = attempt.assignmentId as unknown as {
    showScoreAfterSubmit?: boolean;
  } | null;
  if (await isAttemptScoreHiddenForStudent(attempt, assignment)) {
    throw new BadRequestError(
      "TEACHER_GRADING_NOT_ELIGIBLE",
      "Bài tập đang ở chế độ ẩn điểm không hỗ trợ đặt lượt giáo viên chấm lẻ."
    );
  }

  const hasTargetSkill =
    attempt.skills?.includes(body.skill) ||
    attempt.resultDetails?.some(
      (d) =>
        d.skill === body.skill || d.groupType?.startsWith(`${body.skill}_`)
    );
  if (attempt.skills?.length || attempt.resultDetails?.length) {
    if (!hasTargetSkill) {
      throw new BadRequestError(
        "TEACHER_GRADING_NOT_ELIGIBLE",
        `Bài làm này không có phần thi ${body.skill === "writing" ? "Writing" : "Speaking"}.`
      );
    }
  }

  const alreadyGraded =
    body.skill === "writing"
      ? await WritingReviewModel.exists({ attemptId: attempt._id })
      : await SpeakingEvaluationModel.exists({ attemptId: attempt._id });

  if (alreadyGraded) {
    throw new BadRequestError(
      "TEACHER_GRADING_NOT_ELIGIBLE",
      "Bài làm này đã được giáo viên chấm điểm."
    );
  }

  const existingActive = await TeacherGradingRequestModel.findOne({
    attemptId: attempt._id,
    skill: body.skill,
    status: { $in: ACTIVE_TEACHER_GRADING_STATUSES },
  }).lean();
  if (existingActive) {
    throw new ConflictError(
      "TEACHER_GRADING_ALREADY_REQUESTED",
      "Bài làm này đã có yêu cầu giáo viên chấm đang chờ xử lý."
    );
  }

  const studentObjId = new mongoose.Types.ObjectId(studentId);
  const debitedUser = await UserModel.findOneAndUpdate(
    { _id: studentObjId, gradingCredits: { $gte: 1 } },
    { $inc: { gradingCredits: -1 } },
    { returnDocument: "after" }
  );

  if (!debitedUser) {
    throw new ForbiddenError(
      "INSUFFICIENT_GRADING_CREDITS",
      "Bạn không còn lượt đặt giáo viên chấm. Vui lòng mua thêm lượt."
    );
  }

  try {
    const request = await TeacherGradingRequestModel.create({
      studentId: studentObjId,
      attemptId: attempt._id,
      skill: body.skill,
      status: "queued",
      creditsUsed: 1,
      source: opts?.source ?? "credit",
      ...(opts?.orderId ? { orderId: opts.orderId } : {}),
      ...(body.studentNote ? { studentNote: body.studentNote } : {}),
    });
    invalidateAuthUserCache(studentId);
    return request;
  } catch (err) {
    await UserModel.updateOne(
      { _id: studentObjId },
      { $inc: { gradingCredits: 1 } }
    );
    if (isDuplicateKeyError(err)) {
      throw new ConflictError(
        "TEACHER_GRADING_ALREADY_REQUESTED",
        "Bài làm này đã có yêu cầu giáo viên chấm đang chờ xử lý."
      );
    }
    throw err;
  }
}

export async function listMyTeacherGradingRequests(
  studentId: string,
  attemptId?: string
) {
  const filter: Record<string, unknown> = {
    studentId: new mongoose.Types.ObjectId(studentId),
  };
  if (attemptId) {
    filter.attemptId = new mongoose.Types.ObjectId(attemptId);
  }
  return TeacherGradingRequestModel.find(filter)
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
}

export async function cancelTeacherGradingRequest(
  requestId: string,
  studentId: string
) {
  const studentObjId = new mongoose.Types.ObjectId(studentId);
  const filter = {
    _id: new mongoose.Types.ObjectId(requestId),
    studentId: studentObjId,
    status: { $in: ["pending_assignment", "queued"] as const },
  };
  const request = await TeacherGradingRequestModel.findOne(filter).select("attemptId skill").lean();
  const now = new Date();
  if (request && await GradingClaimModel.exists({
    attemptId: request.attemptId,
    kind: request.skill,
    expiresAt: { $gt: now },
  })) {
    throw new BadRequestError("ORDER_CANCEL_FORBIDDEN", "Giáo viên đang chấm bài này nên yêu cầu chưa thể hủy.");
  }
  const cancelled = await TeacherGradingRequestModel.findOneAndUpdate(
    {
      ...filter,
      $or: [{ gradingClaimExpiresAt: null }, { gradingClaimExpiresAt: { $lte: now } }],
    },
    { $set: { status: "cancelled" } },
    { returnDocument: "after" }
  );

  if (!cancelled) {
    throw new BadRequestError(
      "ORDER_CANCEL_FORBIDDEN",
      "Không tìm thấy yêu cầu đang chờ có thể hủy."
    );
  }

  const refundCredits = cancelled.creditsUsed > 0 ? cancelled.creditsUsed : 1;
  await UserModel.updateOne(
    { _id: studentObjId },
    { $inc: { gradingCredits: refundCredits } }
  );
  invalidateAuthUserCache(studentId);
  return cancelled;
}
