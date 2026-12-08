import mongoose from "mongoose";
import { z } from "zod";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
} from "../../common/errors/AppError.js";
import { canGradeAttempt } from "../../common/utils/attempt-access.util.js";
import { hasProAccess } from "../../common/utils/pro-access.util.js";
import { assertAttemptScoreVisible } from "../../common/utils/score-visibility.util.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { env } from "../../config/env.js";
import { enqueueAiJob } from "../ai-gateway/ai-gateway.service.js";
import { AiJobModel } from "../ai-gateway/ai-job.model.js";
import { aiQuotaService, type FeatureQuotaUsage } from "../ai-gateway/ai-quota.service.js";
import { getAiSettings } from "../ai-gateway/ai-settings.model.js";
import { AttemptModel, type IAttempt } from "../attempts/attempt.model.js";
import { SpeakingRecordingModel } from "../speaking/speaking-recording.model.js";
import { LATE_CONFIRM_GRACE_MS } from "../speaking/speaking-recording.service.js";
import { UserModel, type TeacherMode } from "../users/user.model.js";
import {
  AiSpeakingFeedbackModel,
  type IAiSpeakingFeedback,
} from "./ai-speaking-feedback.model.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = z.string().regex(OBJECT_ID_REGEX, "ID không hợp lệ.");

export const RequestSpeakingFeedbackSchema = z.object({
  body: z.object({
    attemptId: objectIdSchema,
    force: z.boolean().optional(),
  }),
});

export const GetSpeakingFeedbackSchema = z.object({
  params: z.object({
    attemptId: objectIdSchema,
  }),
});

export type RequestSpeakingFeedbackBody = z.infer<
  typeof RequestSpeakingFeedbackSchema
>["body"];
export type GetSpeakingFeedbackParams = z.infer<
  typeof GetSpeakingFeedbackSchema
>["params"];

export interface SpeakingFeedbackActor {
  id: string;
  role: string;
  teacherMode?: TeacherMode;
}

export interface SerializedAiSpeakingFeedback {
  id: string;
  attemptId: string;
  studentId: string;
  examId: string;
  requestedBy: string;
  status: IAiSpeakingFeedback["status"];
  promptVersion: string;
  guidelineVersion?: number;
  model?: string;
  audioModel?: string;
  sttModel?: string;
  perQuestion: IAiSpeakingFeedback["perQuestion"];
  criteria?: IAiSpeakingFeedback["criteria"];
  criteriaComments?: IAiSpeakingFeedback["criteriaComments"];
  overallBand?: number;
  overallCommentVi?: string;
  usage?: IAiSpeakingFeedback["usage"];
  runCount: number;
  jobId?: string;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
}

const LATE_PENDING_WINDOW_MS =
  typeof LATE_CONFIRM_GRACE_MS === "number" && Number.isFinite(LATE_CONFIRM_GRACE_MS)
    ? LATE_CONFIRM_GRACE_MS
    : 10 * 60 * 1000;

export function serializeAiSpeakingFeedback(
  doc: IAiSpeakingFeedback
): SerializedAiSpeakingFeedback {
  return {
    id: doc._id.toString(),
    attemptId: doc.attemptId.toString(),
    studentId: doc.studentId.toString(),
    examId: doc.examId.toString(),
    requestedBy: doc.requestedBy.toString(),
    status: doc.status,
    promptVersion: doc.promptVersion,
    ...(doc.guidelineVersion !== undefined
      ? { guidelineVersion: doc.guidelineVersion }
      : {}),
    ...(doc.model !== undefined ? { model: doc.model } : {}),
    ...(doc.audioModel !== undefined ? { audioModel: doc.audioModel } : {}),
    ...(doc.sttModel !== undefined ? { sttModel: doc.sttModel } : {}),
    perQuestion: doc.perQuestion ?? [],
    ...(doc.criteria !== undefined ? { criteria: doc.criteria } : {}),
    ...(doc.criteriaComments !== undefined
      ? { criteriaComments: doc.criteriaComments }
      : {}),
    ...(doc.overallBand !== undefined ? { overallBand: doc.overallBand } : {}),
    ...(doc.overallCommentVi !== undefined
      ? { overallCommentVi: doc.overallCommentVi }
      : {}),
    ...(doc.usage !== undefined ? { usage: doc.usage } : {}),
    runCount: doc.runCount,
    ...(doc.jobId ? { jobId: doc.jobId.toString() } : {}),
    ...(doc.errorMessage !== undefined ? { errorMessage: doc.errorMessage } : {}),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function extractRefId(ref: unknown): string {
  if (!ref) return "";
  if (typeof ref === "object" && "_id" in ref) {
    const id = (ref as { _id?: unknown })._id;
    return id ? String(id) : "";
  }
  return String(ref);
}

function hasSpeakingSection(attempt: IAttempt): boolean {
  if (attempt.skills?.includes("speaking")) return true;
  if (
    attempt.resultDetails?.some(
      (d) => d.skill === "speaking" || d.groupType?.startsWith("speaking_")
    )
  ) {
    return true;
  }
  const examObj = attempt.examId as unknown as {
    sections?: Array<{ skill?: string }>;
  } | null;
  return Boolean(examObj?.sections?.some((s) => s.skill === "speaking"));
}

async function authorizeSpeakingFeedbackAccess(
  attemptId: string,
  actor: SpeakingFeedbackActor
): Promise<IAttempt> {
  if (!mongoose.isValidObjectId(attemptId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài làm không hợp lệ.");
  }

  const attempt = await AttemptModel.findById(attemptId).populate([
    { path: "examId", select: "title createdBy purpose sections.skill" },
    { path: "assignmentId", select: "teacherId classId showScoreAfterSubmit" },
  ]);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (attempt.status === "in_progress") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  const studentOwnerId = extractRefId(attempt.studentId);

  if (actor.role === "student") {
    if (studentOwnerId !== actor.id) {
      throw new ForbiddenError(
        "ATTEMPT_NOT_OWNED",
        "Học sinh không có quyền truy cập bài làm này."
      );
    }
    await assertAttemptScoreVisible(attempt, actor);
  } else {
    const actorUser = {
      id: actor.id,
      role: actor.role,
      teacherMode: actor.teacherMode ?? ("full" as const),
    };
    const allowed =
      (await canGradeAttempt(attempt, actorUser, "speaking")) ||
      (actorUser.teacherMode !== "grader" &&
        (await canStaffViewStudent(actorUser, studentOwnerId)));

    if (!allowed) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Người dùng không đủ quyền thực hiện hành động."
      );
    }
  }

  return attempt;
}

export async function requestSpeakingFeedback(
  input: { attemptId: string; force?: boolean },
  actor: SpeakingFeedbackActor
): Promise<{
  jobId: string;
  status: "queued";
  quota: FeatureQuotaUsage;
}> {
  const attempt = await authorizeSpeakingFeedbackAccess(input.attemptId, actor);

  if (!hasSpeakingSection(attempt)) {
    throw new BadRequestError("VALIDATION_ERROR", "Bài làm không có phần thi Speaking.");
  }

  if (!env.AI_FEATURES_ENABLED) {
    throw new ServiceUnavailableError("AI_DISABLED", "Tính năng AI đang tạm tắt.");
  }

  const settings = await getAiSettings();
  if (settings.featureToggles.speaking_feedback === false) {
    throw new ServiceUnavailableError(
      "AI_DISABLED",
      "Tính năng AI chấm Speaking hiện đang tạm tắt."
    );
  }

  if (
    actor.role === "student" &&
    settings.freeTierPolicy.speakingAccess === "pro_only"
  ) {
    const user = (await UserModel.findById(actor.id)
      .select("role accountTier proExpiresAt proTrialEndsAt")
      .lean()) as {
      role?: string;
      accountTier?: string;
      proExpiresAt?: Date;
      proTrialEndsAt?: Date;
    } | null;
    if (!hasProAccess(user)) {
      throw new ForbiddenError(
        "PREMIUM_REQUIRED",
        "Tính năng AI Speaking chỉ dành cho tài khoản PRO."
      );
    }
  }

  const submittedAtMs = attempt.submittedAt
    ? new Date(attempt.submittedAt).getTime()
    : 0;
  const withinPendingWindow =
    submittedAtMs > 0 && Date.now() <= submittedAtMs + LATE_PENDING_WINDOW_MS;

  if (!input.force && withinPendingWindow) {
    const hasPending = await SpeakingRecordingModel.exists({
      attemptId: attempt._id,
      status: "pending",
    });
    if (hasPending) {
      throw new ConflictError(
        "RECORDING_INVALID",
        "Còn bản thu âm đang tải lên (trong cửa sổ 10 phút sau nộp). Vui lòng chờ hoàn tất hoặc xác nhận tiếp tục."
      );
    }
  }

  const uploadedCount = await SpeakingRecordingModel.countDocuments({
    attemptId: attempt._id,
    isSelected: true,
    status: "uploaded",
  });
  if (uploadedCount === 0) {
    throw new BadRequestError(
      "RECORDING_INVALID",
      "Bài làm chưa có bản thu âm Speaking hợp lệ để chấm AI."
    );
  }

  const existing = await AiSpeakingFeedbackModel.findOne({
    attemptId: attempt._id,
  }).lean();
  if (existing) {
    if (existing.status === "queued" || existing.status === "running") {
      throw new ConflictError("AI_JOB_IN_PROGRESS", "Yêu cầu AI đang được xử lý.", {
        jobId: existing.jobId?.toString(),
        status: existing.status,
      });
    }
    if (actor.role === "student" && existing.status === "succeeded") {
      throw new ConflictError("CONFLICT", "Bài nói này đã được AI chấm điểm.");
    }
  }

  const requestedByObjId = new mongoose.Types.ObjectId(actor.id);
  const studentObjId = new mongoose.Types.ObjectId(extractRefId(attempt.studentId));
  const examObjId = new mongoose.Types.ObjectId(extractRefId(attempt.examId));

  if (existing) {
    const claimed = await AiSpeakingFeedbackModel.findOneAndUpdate(
      { attemptId: attempt._id, status: { $nin: ["queued", "running"] } },
      {
        $set: {
          studentId: studentObjId,
          examId: examObjId,
          requestedBy: requestedByObjId,
          status: "queued",
          promptVersion: "speaking.feedback.v2",
        },
        $unset: { errorMessage: 1, jobId: 1 },
        $inc: { runCount: 1 },
      },
      { returnDocument: "after" }
    );
    if (!claimed) {
      throw new ConflictError("AI_JOB_IN_PROGRESS", "Yêu cầu AI đang được xử lý.");
    }
  } else {
    try {
      await AiSpeakingFeedbackModel.findOneAndUpdate(
        { attemptId: attempt._id, status: { $nin: ["queued", "running"] } },
        {
          $set: {
            studentId: studentObjId,
            examId: examObjId,
            requestedBy: requestedByObjId,
            status: "queued",
            promptVersion: "speaking.feedback.v2",
          },
          $unset: { errorMessage: 1, jobId: 1 },
          $setOnInsert: { runCount: 1, perQuestion: [] },
        },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
      );
    } catch (error: unknown) {
      const code = (error as { code?: number })?.code;
      if (code === 11000) {
        throw new ConflictError("AI_JOB_IN_PROGRESS", "Yêu cầu AI đang được xử lý.");
      }
      throw error;
    }
  }

  let job: Awaited<ReturnType<typeof enqueueAiJob>>;
  try {
    job = await enqueueAiJob({
      type: "speaking_feedback",
      feature: "speaking_feedback",
      requestedBy: actor.id,
      targetRef: { kind: "attempt", id: attempt._id },
      idempotencyKey: `speaking_feedback:${attempt._id.toString()}`,
    });
  } catch (error: unknown) {
    if (existing) {
      await AiSpeakingFeedbackModel.updateOne(
        {
          attemptId: attempt._id,
          status: "queued",
          jobId: { $exists: false },
        },
        {
          $set: {
            status: existing.status,
            requestedBy: existing.requestedBy,
            runCount: existing.runCount,
            ...(existing.jobId ? { jobId: existing.jobId } : {}),
            ...(existing.errorMessage !== undefined
              ? { errorMessage: existing.errorMessage }
              : {}),
          },
          ...(existing.jobId ? {} : { $unset: { jobId: 1 } }),
        }
      ).catch(() => undefined);
    } else {
      await AiSpeakingFeedbackModel.deleteOne({
        attemptId: attempt._id,
        status: "queued",
        jobId: { $exists: false },
      }).catch(() => undefined);
    }
    throw error;
  }

  const jobObjId = new mongoose.Types.ObjectId(job.id);
  await AiSpeakingFeedbackModel.updateOne(
    { attemptId: attempt._id, status: "queued" },
    { $set: { jobId: jobObjId } }
  );

  const usage = await aiQuotaService.getUsage(actor.id);

  return {
    jobId: job.id,
    status: "queued",
    quota: usage.items.speaking_feedback,
  };
}

export async function getSpeakingFeedback(
  attemptId: string,
  actor: SpeakingFeedbackActor
): Promise<{
  feedback: SerializedAiSpeakingFeedback | null;
  job?: { id: string; status: string };
}> {
  const attempt = await authorizeSpeakingFeedbackAccess(attemptId, actor);

  const feedback = await AiSpeakingFeedbackModel.findOne({
    attemptId: attempt._id,
  }).lean();
  if (!feedback) {
    return { feedback: null };
  }

  let jobSummary: { id: string; status: string } | undefined;
  if (feedback.jobId) {
    const jobDoc = await AiJobModel.findById(feedback.jobId)
      .select("_id status")
      .lean();
    if (jobDoc) {
      jobSummary = {
        id: jobDoc._id.toString(),
        status: jobDoc.status,
      };
    }
  }

  return {
    feedback: serializeAiSpeakingFeedback(feedback as IAiSpeakingFeedback),
    ...(jobSummary ? { job: jobSummary } : {}),
  };
}
