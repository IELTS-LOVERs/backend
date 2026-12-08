import mongoose from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
} from "../../common/errors/AppError.js";
import { assertCanGradeAttempt } from "../../common/utils/attempt-access.util.js";
import { countEssayWords, normalizeEssayText } from "../../common/utils/essay-text.util.js";
import { assertAttemptScoreVisible } from "../../common/utils/score-visibility.util.js";
import { env } from "../../config/env.js";
import { enqueueAiJob } from "../ai-gateway/ai-gateway.service.js";
import { AiJobModel } from "../ai-gateway/ai-job.model.js";
import { aiQuotaService, type FeatureQuotaUsage } from "../ai-gateway/ai-quota.service.js";
import { getAiSettings } from "../ai-gateway/ai-settings.model.js";
import { AttemptModel, type IAttempt } from "../attempts/attempt.model.js";
import { ExamModel } from "../exams/exam.model.js";
import type { TeacherMode } from "../users/user.model.js";
import {
  AiWritingFeedbackModel,
  type IAiWritingFeedback,
} from "./ai-writing-feedback.model.js";

export const MIN_AI_WRITING_WORDS = 20;

export interface AiFeedbackActor {
  id: string;
  role: string;
  teacherMode?: TeacherMode;
}

export interface SerializedAiWritingFeedback {
  id: string;
  attemptId: string;
  studentId: string;
  requestedBy: string;
  status: IAiWritingFeedback["status"];
  tasks: IAiWritingFeedback["tasks"];
  overallWritingScore?: number;
  model?: string;
  promptVersion?: number;
  guidelineVersion?: number;
  usage?: IAiWritingFeedback["usage"];
  runCount: number;
  jobId?: string;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
}

export function serializeAiWritingFeedback(
  doc: IAiWritingFeedback
): SerializedAiWritingFeedback {
  return {
    id: doc._id.toString(),
    attemptId: doc.attemptId.toString(),
    studentId: doc.studentId.toString(),
    requestedBy: doc.requestedBy.toString(),
    status: doc.status,
    tasks: doc.tasks ?? [],
    ...(doc.overallWritingScore !== undefined
      ? { overallWritingScore: doc.overallWritingScore }
      : {}),
    ...(doc.model !== undefined ? { model: doc.model } : {}),
    ...(doc.promptVersion !== undefined ? { promptVersion: doc.promptVersion } : {}),
    ...(doc.guidelineVersion !== undefined
      ? { guidelineVersion: doc.guidelineVersion }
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

async function authorizeWritingFeedbackAccess(
  attemptId: string,
  actor: AiFeedbackActor
): Promise<IAttempt> {
  if (!mongoose.isValidObjectId(attemptId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài làm không hợp lệ.");
  }

  const attempt = await AttemptModel.findById(attemptId).populate([
    { path: "examId", select: "title createdBy purpose" },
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
    await assertCanGradeAttempt(
      attempt,
      { id: actor.id, role: actor.role, teacherMode: actor.teacherMode ?? "full" },
      "writing"
    );
  }

  return attempt;
}

async function extractNormalizedEssays(
  attempt: IAttempt
): Promise<Array<{ task: 1 | 2; normalizedEssay: string; wordCount: number }>> {
  const results = new Map<1 | 2, string>();

  for (const detail of attempt.resultDetails ?? []) {
    const task: 1 | 2 | null =
      detail.groupType === "writing_task_1"
        ? 1
        : detail.groupType === "writing_task_2"
          ? 2
          : null;
    if (task === null || results.has(task)) continue;
    results.set(task, normalizeEssayText(detail.studentAnswer ?? ""));
  }

  if (results.size === 0) {
    const examIdRef = extractRefId(attempt.examId);
    if (examIdRef && mongoose.isValidObjectId(examIdRef)) {
      const exam = (await ExamModel.findById(examIdRef).select("sections").lean()) as {
        sections?: Array<{
          questionGroups?: Array<{
            groupType?: string;
            questions?: Array<{ _id: mongoose.Types.ObjectId }>;
          }>;
        }>;
      } | null;

      for (const section of exam?.sections ?? []) {
        for (const group of section.questionGroups ?? []) {
          const task: 1 | 2 | null =
            group.groupType === "writing_task_1"
              ? 1
              : group.groupType === "writing_task_2"
                ? 2
                : null;
          if (task === null || results.has(task)) continue;
          const firstQ = group.questions?.[0];
          if (!firstQ) continue;
          const ans = (attempt.answers ?? []).find(
            (a) => a.questionId.toString() === firstQ._id.toString()
          );
          results.set(task, normalizeEssayText(ans?.value ?? ""));
        }
      }
    }
  }

  return [...results.entries()]
    .sort(([a], [b]) => a - b)
    .map(([task, normalizedEssay]) => ({
      task,
      normalizedEssay,
      wordCount: countEssayWords(normalizedEssay),
    }));
}

export async function requestWritingFeedback(
  attemptId: string,
  actor: AiFeedbackActor
): Promise<{
  jobId: string;
  status: "queued";
  quota: FeatureQuotaUsage;
}> {
  const attempt = await authorizeWritingFeedbackAccess(attemptId, actor);

  if (!env.AI_FEATURES_ENABLED) {
    throw new ServiceUnavailableError("AI_DISABLED", "Tính năng AI đang tạm tắt.");
  }
  const settings = await getAiSettings();
  if (settings.featureToggles.writing_feedback === false) {
    throw new ServiceUnavailableError(
      "AI_DISABLED",
      "Tính năng AI chấm Writing hiện đang tạm tắt."
    );
  }

  const essays = await extractNormalizedEssays(attempt);
  if (essays.length === 0) {
    throw new BadRequestError("VALIDATION_ERROR", "Bài làm không có nội dung Writing.");
  }

  const totalWords = essays.reduce((sum, item) => sum + item.wordCount, 0);
  if (totalWords < MIN_AI_WRITING_WORDS) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      `Bài viết quá ngắn để chấm AI (tối thiểu ${MIN_AI_WRITING_WORDS} từ).`
    );
  }

  const existing = await AiWritingFeedbackModel.findOne({ attemptId: attempt._id }).lean();
  if (existing) {
    if (existing.status === "queued" || existing.status === "running") {
      throw new ConflictError("AI_JOB_IN_PROGRESS", "Yêu cầu AI đang được xử lý.", {
        jobId: existing.jobId?.toString(),
        status: existing.status,
      });
    }
    if (actor.role === "student" && existing.status === "succeeded") {
      throw new ConflictError("CONFLICT", "Bài viết này đã được AI chấm điểm.");
    }
  }

  const requestedByObjId = new mongoose.Types.ObjectId(actor.id);
  const studentObjId = new mongoose.Types.ObjectId(extractRefId(attempt.studentId));

  // Persist/claim "queued" BEFORE enqueueing the job so a separate worker process
  // always finds the feedback doc and cannot have its status overwritten back to "queued".
  if (existing) {
    const claimed = await AiWritingFeedbackModel.findOneAndUpdate(
      { attemptId: attempt._id, status: { $nin: ["queued", "running"] } },
      {
        $set: {
          studentId: studentObjId,
          requestedBy: requestedByObjId,
          status: "queued",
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
      await AiWritingFeedbackModel.findOneAndUpdate(
        { attemptId: attempt._id, status: { $nin: ["queued", "running"] } },
        {
          $set: {
            studentId: studentObjId,
            requestedBy: requestedByObjId,
            status: "queued",
          },
          $unset: { errorMessage: 1, jobId: 1 },
          $setOnInsert: { runCount: 1, tasks: [] },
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
      type: "writing_feedback",
      feature: "writing_feedback",
      requestedBy: actor.id,
      targetRef: { kind: "attempt", id: attempt._id },
      idempotencyKey: `writing_feedback:${attempt._id.toString()}`,
    });
  } catch (error: unknown) {
    if (existing) {
      await AiWritingFeedbackModel.updateOne(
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
      await AiWritingFeedbackModel.deleteOne({
        attemptId: attempt._id,
        status: "queued",
        jobId: { $exists: false },
      }).catch(() => undefined);
    }
    throw error;
  }

  const jobObjId = new mongoose.Types.ObjectId(job.id);
  // Only attach jobId while still "queued"; if the worker already transitioned the doc
  // to "running" / "succeeded" / "failed", it already set jobId and status must not downgrade.
  await AiWritingFeedbackModel.updateOne(
    { attemptId: attempt._id, status: "queued" },
    { $set: { jobId: jobObjId } }
  );

  const usage = await aiQuotaService.getUsage(actor.id);

  return {
    jobId: job.id,
    status: "queued",
    quota: usage.items.writing_feedback,
  };
}

export async function getWritingFeedback(
  attemptId: string,
  actor: AiFeedbackActor
): Promise<{
  feedback: SerializedAiWritingFeedback | null;
  job?: { id: string; status: string };
}> {
  const attempt = await authorizeWritingFeedbackAccess(attemptId, actor);

  const feedback = await AiWritingFeedbackModel.findOne({ attemptId: attempt._id }).lean();
  if (!feedback) {
    return { feedback: null };
  }

  let jobSummary: { id: string; status: string } | undefined;
  if (feedback.jobId) {
    const jobDoc = await AiJobModel.findById(feedback.jobId).select("_id status").lean();
    if (jobDoc) {
      jobSummary = {
        id: jobDoc._id.toString(),
        status: jobDoc.status,
      };
    }
  }

  return {
    feedback: serializeAiWritingFeedback(feedback as IAiWritingFeedback),
    ...(jobSummary ? { job: jobSummary } : {}),
  };
}
