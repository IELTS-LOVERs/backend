import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import {
  assertTeacherOwnsAttempt,
  canTeacherGradeAttempt,
} from "../../common/utils/attempt-access.util.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import {
  calculateOverallBand,
  calculateWritingBand,
} from "../../common/utils/ielts-calculator.js";
import { logger } from "../../common/utils/logger.js";
import { extractMediaId } from "../../common/utils/media.util.js";
import { env } from "../../config/env.js";
import { presignGetObject } from "../../config/minio.js";
import {
  DEFAULT_MEDIA_PRESIGN_TTL_SECONDS,
  getGroupConfigImageId,
} from "../attempts/attempt-candidate.builder.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import type { CandidateMediaItem } from "../attempts/attempt.types.js";
import { refreshAttemptRiskScore } from "../anti-cheat/attempt-risk.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel, type RichDocValue } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import { UserModel } from "../users/user.model.js";
import { touchUserLastActive } from "../users/user-activity.js";
import { WritingReviewModel, type ITaskGrade, type Task1Criteria, type Task2Criteria } from "./writing-review.model.js";
import type { GradeWritingBody } from "./grading.validation.js";

export { assertTeacherOwnsAttempt, canTeacherGradeAttempt };

export interface PendingWritingSubmission {
  attemptId: string;
  studentName: string;
  studentEmail: string;
  examTitle: string;
  submittedAt: Date | null;
  hasSuspiciousActivity: boolean;
}

export interface PendingWritingResult {
  items: PendingWritingSubmission[];
  totalPending: number;
}

export interface GradingWritingTask {
  task: 1 | 2;
  prompt: string;
  promptDoc?: RichDocValue | null;
  instructions?: string | null;
  instructionsDoc?: RichDocValue | null;
  writingTaskType?: string | null;
  media: CandidateMediaItem[];
  studentContent: string;
  wordCount: number;
}

export interface PendingWritingOptions {
  page?: number;
  limit?: number;
  classId?: string;
  examId?: string;
  search?: string;
  suspicious?: "true" | "false";
}

export interface AttemptGradingView {
  attemptId: string;
  student: {
    id: string;
    fullName: string;
  };
  writingTasks: GradingWritingTask[];
  examTitle?: string;
  submittedAt?: Date | null;
  suspicious?: boolean;
  waitingHours?: number;
  slaTier?: "overdue_48h" | "warning_24h" | "normal";
  studentContext?: {
    targetBand: number | null;
    examDate: Date | null;
    className: string | null;
    last3WritingReviews: Array<{
      attemptId: string; examTitle: string; submittedAt: Date | null; overallWritingScore: number;
      task1Criteria?: Task1Criteria; task2Criteria?: Task2Criteria; errorTags?: string[]; generalFeedback?: string;
    }>;
  };
  existingReview?: {
    task1?: ITaskGrade<Task1Criteria>;
    task2?: ITaskGrade<Task2Criteria>;
    errorTags?: string[];
    generalFeedback?: string;
  } | null;
  adjacentPending?: {
    prevId: string | null;
    nextId: string | null;
    remainingCount: number;
  };
}

export interface GradeWritingResult {
  id: string;
  attemptId: string;
  task1Score?: number;
  task2Score?: number;
  overallWritingScore: number;
  attemptOverallBand: number;
  nextPendingAttemptId?: string | null;
}

interface OwnershipExam {
  _id: Types.ObjectId;
  createdBy?: Types.ObjectId;
}


interface PopulatedGradingSection {
  skill?: string;
  instructions?: string;
  instructionsDoc?: RichDocValue | null;
  passageText?: string;
  passageDoc?: RichDocValue | null;
  mediaIds?: unknown[];
  questionGroups?: Array<{
    groupType?: string;
    instructions?: string;
    instructionsDoc?: RichDocValue | null;
    config?: Record<string, unknown>;
    questions?: Array<{
      _id: Types.ObjectId;
      prompt?: string;
      promptDoc?: RichDocValue | null;
      mediaIds?: unknown[];
    }>;
  }>;
}

interface PopulatedGradingExam extends OwnershipExam {
  title?: string;
  sections?: PopulatedGradingSection[];
}

interface PopulatedStudentSummary {
  _id: Types.ObjectId;
  fullName?: string;
  email?: string;
  targetBand?: number;
  examDate?: Date;
}

/** Counts whitespace-separated words; empty/blank strings yield 0. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

interface WritingExamRef {
  _id: Types.ObjectId;
  title?: string;
  createdBy?: Types.ObjectId;
}

function collectUniqueMediaIds(rawIds: Array<unknown>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of rawIds) {
    const id = extractMediaId(raw);
    if (!id || !/^[0-9a-fA-F]{24}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

interface PendingMatchContext {
  matchFilter: Record<string, unknown> | null;
  writingExamMap: Map<string, WritingExamRef>;
}

async function resolvePendingMatchContext(
  teacherId: string,
  role: string,
  options: PendingWritingOptions = {}
): Promise<PendingMatchContext> {
  let classStudentIds: Types.ObjectId[] | undefined;

  if (options.classId) {
    if (!/^[0-9a-fA-F]{24}$/.test(options.classId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID lớp học không hợp lệ.");
    }
    const cls = (await ClassModel.findById(options.classId)
      .select("teacherId students")
      .lean()) as unknown as {
      teacherId: Types.ObjectId;
      students?: Types.ObjectId[];
    } | null;
    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }
    if (role !== "admin" && cls.teacherId.toString() !== teacherId) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Bạn không có quyền xem bài nộp của lớp học này."
      );
    }
    classStudentIds = (cls.students ?? []).map(
      (id) => new mongoose.Types.ObjectId(String(id))
    );
    if (classStudentIds.length === 0) {
      return { matchFilter: null, writingExamMap: new Map() };
    }
  }

  if (options.examId && !/^[0-9a-fA-F]{24}$/.test(options.examId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID đề thi không hợp lệ.");
  }

  const writingExams = (await ExamModel.find({ "sections.skill": "writing" })
    .select("_id title createdBy")
    .lean()) as unknown as WritingExamRef[];

  const writingExamMap = new Map(
    writingExams.map((exam) => [String(exam._id), exam])
  );
  const writingExamObjectIds = writingExams.map((exam) => exam._id);

  if (writingExamObjectIds.length === 0) {
    return { matchFilter: null, writingExamMap };
  }

  const andClauses: Record<string, unknown>[] = [
    { status: { $in: ["submitted", "expired"] } },
  ];

  if (options.examId) {
    if (!writingExamMap.has(options.examId)) {
      return { matchFilter: null, writingExamMap };
    }
    andClauses.push({ examId: new mongoose.Types.ObjectId(options.examId) });
  } else {
    andClauses.push({ examId: { $in: writingExamObjectIds } });
  }

  if (classStudentIds) {
    andClauses.push({ studentId: { $in: classStudentIds } });
  }

  if (role !== "admin") {
    const teacherExamIds = writingExams
      .filter((exam) => String(exam.createdBy) === String(teacherId))
      .map((exam) => exam._id);

    const teacherAssignments = (await AssignmentModel.find({
      teacherId,
      examId: { $in: writingExamObjectIds },
    })
      .select("_id")
      .lean()) as unknown as Array<{ _id: Types.ObjectId }>;
    const teacherAssignmentIds = teacherAssignments.map((a) => a._id);

    const scopeOr: Array<Record<string, unknown>> = [];
    if (teacherExamIds.length > 0) {
      scopeOr.push({ examId: { $in: teacherExamIds } });
    }
    if (teacherAssignmentIds.length > 0) {
      scopeOr.push({ assignmentId: { $in: teacherAssignmentIds } });
    }

    if (scopeOr.length === 0) {
      return { matchFilter: null, writingExamMap };
    }

    andClauses.push({ $or: scopeOr });
  }

  if (options.suspicious === "true") {
    andClauses.push({ suspicious: true });
  } else if (options.suspicious === "false") {
    andClauses.push({ suspicious: { $ne: true } });
  }

  if (options.search && options.search.trim().length > 0) {
    const regex = new RegExp(escapeRegExp(options.search.trim()), "i");
    const matchedUsers = (await UserModel.find({
      $or: [{ fullName: regex }, { email: regex }],
    })
      .select("_id")
      .lean()) as unknown as Array<{ _id: Types.ObjectId }>;
    const userIds = matchedUsers.map((u) => u._id);
    const matchingExamIds = writingExams
      .filter((exam) => regex.test(exam.title ?? ""))
      .map((exam) => exam._id);

    if (userIds.length === 0 && matchingExamIds.length === 0) {
      return { matchFilter: null, writingExamMap };
    }

    andClauses.push({
      $or: [
        ...(userIds.length > 0 ? [{ studentId: { $in: userIds } }] : []),
        ...(matchingExamIds.length > 0 ? [{ examId: { $in: matchingExamIds } }] : []),
      ],
    });
  }

  const matchFilter = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
  return { matchFilter, writingExamMap };
}

async function getPendingWritingQueueIds(
  teacherId: string,
  role: string
): Promise<string[]> {
  const { matchFilter } = await resolvePendingMatchContext(teacherId, role);
  if (!matchFilter) {
    return [];
  }

  const rows = await AttemptModel.aggregate<{ _id: Types.ObjectId }>([
    { $match: matchFilter },
    {
      $lookup: {
        from: WritingReviewModel.collection.name,
        localField: "_id",
        foreignField: "attemptId",
        as: "_reviews",
      },
    },
    { $match: { _reviews: { $size: 0 } } },
    { $sort: { submittedAt: 1, _id: 1 } },
    { $project: { _id: 1 } },
  ]);

  return rows.map((row) => row._id.toString());
}

/**
 * Pending Writing submissions for the grading queue.
 *
 * Uses `$lookup` + `$facet` in `AttemptModel.aggregate` so reviewed attempts are
 * excluded in-database without unbounded `distinct("attemptId")` / `$nin` arrays.
 */
export async function getPendingWritingSubmissions(
  teacherId: string,
  role: string,
  options: PendingWritingOptions = {}
): Promise<PendingWritingResult> {
  const { matchFilter, writingExamMap } = await resolvePendingMatchContext(
    teacherId,
    role,
    options
  );

  if (!matchFilter) {
    return { items: [], totalPending: 0 };
  }

  const itemsPipeline: mongoose.PipelineStage.FacetPipelineStage[] = [
    { $sort: { submittedAt: 1, _id: 1 } },
  ];
  if (options.page !== undefined || options.limit !== undefined) {
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.max(1, options.limit ?? 20);
    itemsPipeline.push({ $skip: (page - 1) * limit }, { $limit: limit });
  }
  itemsPipeline.push(
    {
      $lookup: {
        from: UserModel.collection.name,
        localField: "studentId",
        foreignField: "_id",
        as: "_student",
      },
    },
    {
      $project: {
        _id: 1,
        examId: 1,
        submittedAt: 1,
        suspicious: 1,
        student: { $arrayElemAt: ["$_student", 0] },
      },
    }
  );

  const [aggResult] = await AttemptModel.aggregate<{
    metadata: Array<{ totalPending: number }>;
    items: Array<{
      _id: Types.ObjectId;
      examId: Types.ObjectId;
      submittedAt?: Date | null;
      suspicious?: boolean;
      student?: { fullName?: string; email?: string } | null;
    }>;
  }>([
    { $match: matchFilter },
    {
      $lookup: {
        from: WritingReviewModel.collection.name,
        localField: "_id",
        foreignField: "attemptId",
        as: "_reviews",
      },
    },
    { $match: { _reviews: { $size: 0 } } },
    {
      $facet: {
        metadata: [{ $count: "totalPending" }],
        items: itemsPipeline,
      },
    },
  ]);

  const totalPending = aggResult?.metadata?.[0]?.totalPending ?? 0;
  const items: PendingWritingSubmission[] = (aggResult?.items ?? []).map(
    (attempt) => ({
      attemptId: attempt._id.toString(),
      studentName: attempt.student?.fullName ?? "",
      studentEmail: attempt.student?.email ?? "",
      examTitle: writingExamMap.get(String(attempt.examId))?.title ?? "",
      submittedAt: attempt.submittedAt ?? null,
      hasSuspiciousActivity: Boolean(attempt.suspicious),
    })
  );

  return { items, totalPending };
}

export async function getAttemptForGrading(
  attemptId: string,
  teacherId: string,
  role: string
): Promise<AttemptGradingView> {
  const attempt = await AttemptModel.findById(attemptId)
    .populate([
      { path: "examId", select: "title createdBy" },
      { path: "assignmentId", select: "teacherId classId" },
      { path: "studentId", select: "fullName targetBand examDate" },
    ]);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (attempt.status !== "submitted" && attempt.status !== "expired") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  assertTeacherOwnsAttempt(attempt, teacherId, role);

  const exam = attempt.examId as unknown as PopulatedGradingExam | null;
  const student = attempt.studentId as unknown as PopulatedStudentSummary | null;

  interface TaskDraft {
    task: 1 | 2;
    prompt: string;
    promptDoc?: RichDocValue | null;
    instructions?: string | null;
    instructionsDoc?: RichDocValue | null;
    writingTaskType?: string | null;
    mediaIds: string[];
    hasMediaSnapshot: boolean;
    studentContent: string;
    wordCount: number;
  }

  const tasksByNumber = new Map<1 | 2, TaskDraft>();

  // Preferred path: the snapshot frozen at submit time keeps the prompt and the
  // student's text stable even if the teacher edits the exam afterwards.
  for (const detail of attempt.resultDetails ?? []) {
    const task: 1 | 2 | null =
      detail.groupType === "writing_task_1"
        ? 1
        : detail.groupType === "writing_task_2"
          ? 2
          : null;
    if (task === null || tasksByNumber.has(task)) continue;

    const studentContent = detail.studentAnswer ?? "";
    tasksByNumber.set(task, {
      task,
      prompt: detail.prompt ?? "",
      promptDoc: detail.promptDoc ?? null,
      instructions: detail.instructions ?? null,
      instructionsDoc: detail.instructionsDoc ?? null,
      mediaIds: collectUniqueMediaIds(detail.mediaIds ?? []),
      hasMediaSnapshot: detail.mediaIds !== undefined,
      studentContent,
      wordCount: countWords(studentContent),
    });
  }

  const needsLiveExamFallback =
    tasksByNumber.size === 0 ||
    [...tasksByNumber.values()].some(
      (t) => !t.hasMediaSnapshot || (!t.prompt.trim() && !t.promptDoc)
    );

  // Legacy attempts or attempts missing prompt/media snapshots:
  // enrich from the live exam without overwriting already-frozen student text.
  if (needsLiveExamFallback && exam?._id) {
    const fullExam = (await ExamModel.findById(exam._id)
      .select("sections")
      .lean()) as unknown as PopulatedGradingExam | null;
    for (const section of fullExam?.sections ?? []) {
      const hasGroups =
        Array.isArray(section.questionGroups) && section.questionGroups.length > 0;
      if (!hasGroups) continue;

      const writingGroups = section.questionGroups!.filter(
        (g) => g.groupType === "writing_task_1" || g.groupType === "writing_task_2"
      );
      const singleWritingGroup =
        section.skill === "writing" && writingGroups.length === 1;

      for (const group of section.questionGroups!) {
        const task: 1 | 2 | null =
          group.groupType === "writing_task_1"
            ? 1
            : group.groupType === "writing_task_2"
              ? 2
              : null;
        if (task === null) continue;

        const firstQ = group.questions?.[0];
        if (!firstQ) continue;

        const livePrompt =
          firstQ.prompt?.trim() ||
          section.passageText?.trim() ||
          group.instructions?.trim() ||
          section.instructions?.trim() ||
          "";
        const livePromptDoc =
          firstQ.promptDoc ??
          (!firstQ.prompt?.trim() ? section.passageDoc ?? null : null);
        const rawInstr =
          group.instructions?.trim() || section.instructions?.trim() || "";
        const liveInstructions =
          rawInstr && rawInstr !== livePrompt.trim() ? rawInstr : null;
        const liveInstructionsDoc = liveInstructions
          ? (group.instructions?.trim()
              ? group.instructionsDoc ?? null
              : section.instructionsDoc ?? null)
          : null;
        const liveWritingTaskType =
          typeof group.config?.writingTaskType === "string"
            ? group.config.writingTaskType
            : null;

        const liveMediaIds = collectUniqueMediaIds([
          getGroupConfigImageId(group),
          ...(firstQ.mediaIds ?? []),
          ...(singleWritingGroup ? (section.mediaIds ?? []) : []),
        ]);

        const existing = tasksByNumber.get(task);
        if (!existing) {
          const answer = (attempt.answers ?? []).find(
            (candidate) => candidate.questionId.toString() === firstQ._id.toString()
          );
          const studentContent = answer?.value ?? "";

          tasksByNumber.set(task, {
            task,
            prompt: livePrompt,
            promptDoc: livePromptDoc,
            instructions: liveInstructions,
            instructionsDoc: liveInstructionsDoc,
            writingTaskType: liveWritingTaskType,
            mediaIds: liveMediaIds,
            hasMediaSnapshot: true,
            studentContent,
            wordCount: countWords(studentContent),
          });
        } else {
          if (!existing.prompt.trim() && livePrompt) {
            existing.prompt = livePrompt;
          }
          if (!existing.promptDoc && livePromptDoc) {
            existing.promptDoc = livePromptDoc;
          }
          if (!existing.instructions && liveInstructions) {
            existing.instructions = liveInstructions;
          }
          if (!existing.instructionsDoc && liveInstructionsDoc) {
            existing.instructionsDoc = liveInstructionsDoc;
          }
          if (!existing.writingTaskType && liveWritingTaskType) {
            existing.writingTaskType = liveWritingTaskType;
          }
          if (
            (!existing.hasMediaSnapshot || existing.mediaIds.length === 0) &&
            liveMediaIds.length > 0
          ) {
            existing.mediaIds = liveMediaIds;
          }
        }
      }
    }
  }

  const allMediaIds = collectUniqueMediaIds(
    [...tasksByNumber.values()].flatMap((t) => t.mediaIds)
  );
  const mediaById = new Map<string, CandidateMediaItem>();

  if (allMediaIds.length > 0) {
    const mediaDocs = (await MediaModel.find({
      _id: { $in: allMediaIds.map((id) => new mongoose.Types.ObjectId(id)) },
    })
      .select("key type originalName")
      .lean()) as unknown as Array<{
      _id: Types.ObjectId;
      key?: string;
      type?: "audio" | "image";
      originalName?: string;
    }>;

    await Promise.all(
      mediaDocs.map(async (doc) => {
        if (!doc.key) return;
        const presigned = await presignGetObject(
          doc.key,
          DEFAULT_MEDIA_PRESIGN_TTL_SECONDS
        );
        const id = doc._id.toString();
        mediaById.set(id, {
          id,
          url: presigned ?? `${env.PUBLIC_MEDIA_URL}/${doc.key}`,
          type: doc.type ?? "image",
          originalName: doc.originalName ?? "",
        });
      })
    );
  }

  const writingTasks: GradingWritingTask[] = [...tasksByNumber.values()]
    .sort((a, b) => a.task - b.task)
    .map((draft) => ({
      task: draft.task,
      prompt: draft.prompt,
      promptDoc: draft.promptDoc ?? null,
      instructions: draft.instructions ?? null,
      instructionsDoc: draft.instructionsDoc ?? null,
      writingTaskType: draft.writingTaskType ?? null,
      media: draft.mediaIds
        .map((id) => mediaById.get(id))
        .filter((item): item is CandidateMediaItem => item !== undefined),
      studentContent: draft.studentContent,
      wordCount: draft.wordCount,
    }));

  const assignment = attempt.assignmentId as unknown as { classId?: Types.ObjectId } | null;
  const [existingReviewDoc, pendingIds, studentContext] = await Promise.all([
    WritingReviewModel.findOne({ attemptId: attempt._id }).lean(),
    getPendingWritingQueueIds(teacherId, role),
    student?._id ? getStudentWritingContext(student, attempt._id, assignment?.classId, teacherId, role) : undefined,
  ]);

  const existingReview = existingReviewDoc
    ? {
        ...(existingReviewDoc.task1
          ? {
              task1: {
                score: existingReviewDoc.task1.score,
                ...(existingReviewDoc.task1.criteria ? { criteria: existingReviewDoc.task1.criteria } : {}),
                ...(existingReviewDoc.task1.comment !== undefined
                  ? { comment: existingReviewDoc.task1.comment }
                  : {}),
              },
            }
          : {}),
        ...(existingReviewDoc.task2
          ? {
              task2: {
                score: existingReviewDoc.task2.score,
                ...(existingReviewDoc.task2.criteria ? { criteria: existingReviewDoc.task2.criteria } : {}),
                ...(existingReviewDoc.task2.comment !== undefined
                  ? { comment: existingReviewDoc.task2.comment }
                  : {}),
              },
            }
          : {}),
        ...(existingReviewDoc.errorTags ? { errorTags: existingReviewDoc.errorTags } : {}),
        ...(existingReviewDoc.generalFeedback !== undefined
          ? { generalFeedback: existingReviewDoc.generalFeedback }
          : {}),
      }
    : null;

  const currentIdx = pendingIds.indexOf(attempt._id.toString());
  const waitingHours = attempt.submittedAt
    ? Math.max(0, (Date.now() - +attempt.submittedAt) / 3_600_000) : undefined;
  const adjacentPending =
    currentIdx >= 0
      ? {
          prevId: currentIdx > 0 ? pendingIds[currentIdx - 1] : null,
          nextId: currentIdx < pendingIds.length - 1 ? pendingIds[currentIdx + 1] : null,
          remainingCount: pendingIds.length,
        }
      : {
          prevId: null,
          nextId: pendingIds[0] ?? null,
          remainingCount: pendingIds.length,
        };

  return {
    attemptId: attempt._id.toString(),
    student: {
      id: student?._id?.toString() ?? attempt.studentId?.toString() ?? "",
      fullName: student?.fullName ?? "Tài khoản đã xoá",
    },
    writingTasks,
    examTitle: exam?.title,
    submittedAt: attempt.submittedAt ?? null,
    ...(waitingHours !== undefined ? {
      waitingHours: Math.round(waitingHours * 10) / 10,
      slaTier: waitingHours > 48 ? "overdue_48h" : waitingHours >= 24 ? "warning_24h" : "normal",
    } : {}),
    studentContext,
    suspicious: Boolean(attempt.suspicious),
    existingReview,
    adjacentPending,
  };
}

async function getStudentWritingContext(
  student: PopulatedStudentSummary, attemptId: Types.ObjectId, classId: Types.ObjectId | undefined,
  teacherId: string, role: string
): Promise<NonNullable<AttemptGradingView["studentContext"]>> {
  const [cls, reviews] = await Promise.all([
    ClassModel.findOne({
      ...(classId ? { _id: classId } : { students: student._id, status: { $ne: "archived" } }),
      ...(role === "teacher" ? { teacherId } : {}),
    }).select("name").lean(),
    WritingReviewModel.find({
      studentId: student._id, attemptId: { $ne: attemptId }, ...(role === "teacher" ? { teacherId } : {}),
    }).sort({ updatedAt: -1, _id: -1 }).limit(3).populate({
      path: "attemptId", select: "submittedAt examId", populate: { path: "examId", select: "title" },
    }).lean(),
  ]);
  return {
    targetBand: student.targetBand ?? null,
    examDate: student.examDate ?? null,
    className: cls?.name ?? null,
    last3WritingReviews: reviews.flatMap((review) => {
      const prior = review.attemptId as unknown as { _id: Types.ObjectId; submittedAt?: Date; examId?: { title?: string } } | null;
      return prior ? [{
        attemptId: prior._id.toString(), examTitle: prior.examId?.title ?? "",
        submittedAt: prior.submittedAt ?? null, overallWritingScore: review.overallWritingScore,
        task1Criteria: review.task1?.criteria, task2Criteria: review.task2?.criteria,
        errorTags: review.errorTags, generalFeedback: review.generalFeedback,
      }] : [];
    }),
  };
}

export async function gradeWriting(
  data: GradeWritingBody,
  teacherId: string,
  role: string
): Promise<GradeWritingResult> {
  const attempt = await AttemptModel.findById(data.attemptId)
    .populate([
      { path: "examId", select: "createdBy kind scoringMode durationMinutes" },
      { path: "assignmentId", select: "teacherId" },
    ]);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (attempt.status !== "submitted" && attempt.status !== "expired") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  assertTeacherOwnsAttempt(attempt, teacherId, role);

  const existing = await WritingReviewModel.findOne({ attemptId: attempt._id }).lean();
  const effTask1 = data.task1 ?? existing?.task1;
  const effTask2 = data.task2 ?? existing?.task2;

  let overallWritingScore: number;
  if (effTask1 && effTask2) {
    overallWritingScore = calculateWritingBand(effTask1.score, effTask2.score);
  } else if (effTask1) {
    overallWritingScore = effTask1.score;
  } else if (effTask2) {
    overallWritingScore = effTask2.score;
  } else {
    throw new BadRequestError("VALIDATION_ERROR", "Phải nhập điểm cho ít nhất một Task Writing.");
  }

  const setFields: Record<string, unknown> = {
    studentId: attempt.studentId,
    teacherId: new mongoose.Types.ObjectId(teacherId),
    overallWritingScore,
    gradedBy: new mongoose.Types.ObjectId(teacherId),
    gradedAt: new Date(),
  };

  if (data.generalFeedback !== undefined) {
    setFields.generalFeedback = data.generalFeedback;
  }
  if (data.task1) {
    setFields.task1 = { ...existing?.task1, ...data.task1 };
  }
  if (data.task2) {
    setFields.task2 = { ...existing?.task2, ...data.task2 };
  }
  if (data.errorTags !== undefined) setFields.errorTags = [...new Set(data.errorTags)];

  const review = await WritingReviewModel.findOneAndUpdate(
    { attemptId: attempt._id },
    { $set: setFields },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, runValidators: true }
  );

  if (!review) {
    throw new NotFoundError("Không thể lưu đánh giá Writing.");
  }

  const exam = attempt.examId as unknown as {
    kind?: string;
    scoringMode?: string;
    durationMinutes?: number;
  } | null;
  const isRaw = attempt.examKind === "practice" || attempt.scoringMode === "raw"
    || exam?.kind === "practice" || exam?.scoringMode === "raw";
  if (!isRaw) {
    if (effTask1) attempt.scores.writingTask1Band = effTask1.score;
    if (effTask2) attempt.scores.writingTask2Band = effTask2.score;
    attempt.scores.writingBand = overallWritingScore;
  }
  attempt.scores.overallBand = isRaw ? undefined : calculateOverallBand({
    listening: attempt.scores.listeningBand,
    reading: attempt.scores.readingBand,
    writing: overallWritingScore,
  });
  await attempt.save();
  if (!isRaw) {
    const durationMinutes =
      exam?.durationMinutes ??
      (attempt.startedAt && attempt.expiresAt
        ? Math.max(
            0,
            (new Date(attempt.expiresAt).getTime() - new Date(attempt.startedAt).getTime()) /
              60_000
          )
        : 0);
    await refreshAttemptRiskScore(attempt, durationMinutes);
  }
  void touchUserLastActive(teacherId);

  const pendingIds = await getPendingWritingQueueIds(teacherId, role);
  const nextPendingAttemptId =
    pendingIds.find((id) => id !== attempt._id.toString()) ?? null;

  logger.info("writing.graded", {
    attemptId: attempt._id.toString(),
    teacherId,
    overallWritingScore,
  });

  return {
    id: review._id.toString(),
    attemptId: attempt._id.toString(),
    task1Score: effTask1?.score,
    task2Score: effTask2?.score,
    overallWritingScore,
    attemptOverallBand: attempt.scores.overallBand ?? overallWritingScore,
    nextPendingAttemptId,
  };
}
