import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import {
  assertCanGradeAttempt,
  assertTeacherOwnsAttempt,
  canTeacherGradeAttempt,
} from "../../common/utils/attempt-access.util.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { resolveGraderScope } from "../../common/utils/grader-scope.util.js";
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
import { serializeWritingOutline } from "../attempts/attempt-lifecycle.service.js";
import type {
  CandidateMediaItem,
  WritingOutlineDto,
  WritingTelemetryDto,
} from "../attempts/attempt.types.js";
import { refreshAttemptRiskScore } from "../anti-cheat/attempt-risk.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel, type RichDocValue } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { SpeakingRecordingModel } from "../speaking/speaking-recording.model.js";
import { serializeSpeakingEvaluation } from "../speaking/speaking.routes.js";
import { UserModel, type ITeacherProfile, type TeacherMode } from "../users/user.model.js";
import { touchUserLastActive } from "../users/user-activity.js";
import {
  AiWritingFeedbackModel,
  type IAiWritingTaskFeedback,
} from "../ai-feedback/ai-writing-feedback.model.js";
import { WritingRevisionModel } from "../writing-revisions/writing-revision.model.js";
import { PlacementInvitationModel } from "../placement/placement-invitation.model.js";
import {
  PlacementResultModel,
  upsertEntranceMilestone,
} from "../placement/placement-result.model.js";
import {
  serializeWritingRevision,
  type SerializedWritingRevision,
} from "../writing-revisions/writing-revision.service.js";
import {
  GRADING_CLAIM_TTL_MS,
  GradingClaimModel,
  type GradingClaimKind,
} from "./grading-claim.model.js";
import {
  ACTIVE_TEACHER_GRADING_STATUSES,
  TeacherGradingRequestModel,
} from "../billing/teacher-grading-request.model.js";
import {
  WritingReviewModel,
  type ITaskGrade,
  type Task1Criteria,
  type Task1CriteriaComments,
  type Task2Criteria,
  type Task2CriteriaComments,
} from "./writing-review.model.js";
import type { GradeWritingBody } from "./grading.validation.js";
import { notifyUser } from "../notifications/notification.service.js";

export { assertTeacherOwnsAttempt, canTeacherGradeAttempt };

function isModelMethodAvailable(fn: unknown): boolean {
  return (
    Boolean((fn as { mock?: unknown })?.mock) ||
    (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
  );
}

async function resolveOptionalLeanQuery<T>(
  methodFn: unknown,
  invoke: () => unknown,
  fields?: string
): Promise<T | null> {
  if (!isModelMethodAvailable(methodFn)) {
    return null;
  }
  const queryOrPromise = invoke();
  if (!queryOrPromise) {
    return null;
  }
  if (
    (mongoose.connection.readyState !== 1 || !mongoose.connection.db) &&
    typeof (queryOrPromise as { getQuery?: unknown }).getQuery === "function"
  ) {
    return null;
  }
  if (
    fields !== undefined &&
    typeof (queryOrPromise as { select?: unknown }).select === "function"
  ) {
    const selected = (
      queryOrPromise as { select: (f: string) => unknown }
    ).select(fields);
    if (
      selected &&
      typeof (selected as { lean?: unknown }).lean === "function"
    ) {
      return (await (selected as { lean: () => Promise<T | null> }).lean()) ?? null;
    }
    return (await (selected as Promise<T | null>)) ?? null;
  }
  if (typeof (queryOrPromise as { lean?: unknown }).lean === "function") {
    return (
      (await (queryOrPromise as { lean: () => Promise<T | null> }).lean()) ?? null
    );
  }
  return (await (queryOrPromise as Promise<T | null>)) ?? null;
}

async function resolveOptionalLeanDoc<T>(
  model: {
    findOne: (filter: Record<string, unknown>) => unknown;
  },
  filter: Record<string, unknown>,
  fields: string
): Promise<T | null> {
  return resolveOptionalLeanQuery<T>(
    model.findOne,
    () => model.findOne(filter),
    fields
  );
}

async function resolveTeacherScopeSafe(
  teacherId: string,
  role: string,
  teacherMode?: TeacherMode
) {
  if (role !== "teacher") return null;
  if (teacherMode === "grader" || isModelMethodAvailable(resolveGraderScope)) {
    return resolveGraderScope(teacherId);
  }
  const user = await resolveOptionalLeanQuery<{
    role?: string;
    teacherProfile?: ITeacherProfile;
  }>(
    UserModel.findById,
    () => UserModel.findById(teacherId),
    "role teacherProfile"
  );
  if (!user) return null;
  const profile = user.teacherProfile;
  return {
    mode: (profile?.mode === "grader" ? "grader" : "full") as TeacherMode,
    studentIds: [] as Types.ObjectId[],
    classIds: [] as Types.ObjectId[],
    canGradeWriting: profile?.canGradeWriting ?? true,
    canGradeSpeaking: profile?.canGradeSpeaking ?? true,
    canGradePaidRequests: profile?.canGradePaidRequests ?? false,
  };
}

async function findActivePaidRequestAttemptIds(
  skill: "writing" | "speaking",
  teacherId?: string,
  role?: string
): Promise<Types.ObjectId[]> {
  if (!isModelMethodAvailable(TeacherGradingRequestModel.find)) {
    return [];
  }

  const filter: Record<string, unknown> = {
    skill,
    status: { $in: [...ACTIVE_TEACHER_GRADING_STATUSES] },
  };
  if (role !== "admin" && teacherId) {
    const teacherObjId = mongoose.isValidObjectId(teacherId)
      ? new mongoose.Types.ObjectId(teacherId)
      : teacherId;
    filter.$or = [
      { assignedTeacherId: null },
      { assignedTeacherId: { $exists: false } },
      { assignedTeacherId: teacherObjId },
    ];
  }

  const rows = (await TeacherGradingRequestModel.find(filter)
    .select("attemptId")
    .lean()) as unknown as Array<{ attemptId?: Types.ObjectId | string }>;

  const seen = new Set<string>();
  const result: Types.ObjectId[] = [];
  for (const row of rows) {
    if (!row.attemptId) continue;
    const key = String(row.attemptId);
    if (!seen.has(key) && mongoose.isValidObjectId(key)) {
      seen.add(key);
      result.push(new mongoose.Types.ObjectId(key));
    }
  }
  return result;
}

export interface ActiveGradingClaimSummary {
  teacherId: string;
  teacherName: string;
  claimedAt: Date;
  expiresAt: Date;
}

export interface GradingClaimDto {
  attemptId: string;
  kind: GradingClaimKind;
  teacherId: string;
  teacherName: string;
  claimedAt: Date;
  expiresAt: Date;
}

export interface PendingWritingSubmission {
  attemptId: string;
  studentName: string;
  studentEmail: string;
  examTitle: string;
  submittedAt: Date | null;
  hasSuspiciousActivity: boolean;
  activeClaim?: ActiveGradingClaimSummary | null;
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
  excludeClaimed?: "true" | "false";
}

export interface AiWritingFeedbackSummary {
  status: "queued" | "running" | "succeeded" | "failed";
  overallWritingScore?: number;
  tasks: IAiWritingTaskFeedback[];
  errorMessage?: string;
  runCount: number;
  updatedAt: Date;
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
    task1?: ITaskGrade<Task1Criteria, Task1CriteriaComments>;
    task2?: ITaskGrade<Task2Criteria, Task2CriteriaComments>;
    errorTags?: string[];
    generalFeedback?: string;
  } | null;
  claim?: (GradingClaimDto & { heldByMe: boolean }) | null;
  adjacentPending?: {
    prevId: string | null;
    nextId: string | null;
    remainingCount: number;
  };
  writingOutlines?: WritingOutlineDto[];
  writingTelemetry?: WritingTelemetryDto[];
  revision?: {
    task1?: SerializedWritingRevision;
    task2?: SerializedWritingRevision;
  };
  aiFeedback?: AiWritingFeedbackSummary | null;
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
  options: PendingWritingOptions = {},
  teacherMode?: TeacherMode
): Promise<PendingMatchContext> {
  let classStudentIds: Types.ObjectId[] | undefined;

  const graderScope = await resolveTeacherScopeSafe(teacherId, role, teacherMode);
  const isGrader = graderScope?.mode === "grader";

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
    if (isGrader) {
      const inGraderClasses = graderScope.classIds.some(
        (id) => id.toString() === options.classId
      );
      if (!inGraderClasses) {
        throw new ForbiddenError(
          "FORBIDDEN",
          "Bạn không có quyền xem bài nộp của lớp học này."
        );
      }
    } else if (role !== "admin" && cls.teacherId.toString() !== teacherId) {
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

  if (
    isGrader &&
    (!graderScope.canGradeWriting ||
      (graderScope.studentIds.length === 0 && !graderScope.canGradePaidRequests))
  ) {
    return { matchFilter: null, writingExamMap: new Map() };
  }

  const canIncludePaidWriting =
    role === "teacher" &&
    Boolean(graderScope?.canGradePaidRequests && graderScope?.canGradeWriting);
  const paidWritingAttemptIds = canIncludePaidWriting
    ? await findActivePaidRequestAttemptIds("writing", teacherId, role)
    : [];

  if (
    isGrader &&
    graderScope.studentIds.length === 0 &&
    paidWritingAttemptIds.length === 0
  ) {
    return { matchFilter: null, writingExamMap: new Map() };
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

  if (isGrader) {
    const graderOr: Array<Record<string, unknown>> = [];
    if (graderScope.studentIds.length > 0) {
      graderOr.push({ studentId: { $in: graderScope.studentIds } });
    }
    if (paidWritingAttemptIds.length > 0) {
      graderOr.push({ _id: { $in: paidWritingAttemptIds } });
    }
    andClauses.push(graderOr.length === 1 ? graderOr[0] : { $or: graderOr });
  } else if (role !== "admin") {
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
    if (paidWritingAttemptIds.length > 0) {
      scopeOr.push({ _id: { $in: paidWritingAttemptIds } });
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
  role: string,
  teacherMode?: TeacherMode
): Promise<string[]> {
  const { matchFilter } = await resolvePendingMatchContext(
    teacherId,
    role,
    {},
    teacherMode
  );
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
  options: PendingWritingOptions = {},
  teacherMode?: TeacherMode
): Promise<PendingWritingResult> {
  const { matchFilter, writingExamMap } = await resolvePendingMatchContext(
    teacherId,
    role,
    options,
    teacherMode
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

  const now = new Date();
  const excludeClaimed = options.excludeClaimed === "true";
  const claimStages: mongoose.PipelineStage[] = excludeClaimed
    ? [
        {
          $lookup: {
            from: GradingClaimModel.collection.name,
            let: { aid: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$attemptId", "$$aid"] },
                      { $eq: ["$kind", "writing"] },
                      { $gt: ["$expiresAt", now] },
                    ],
                  },
                },
              },
              { $limit: 1 },
            ],
            as: "_activeClaims",
          },
        },
        { $match: { _activeClaims: { $size: 0 } } },
      ]
    : [];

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
    ...claimStages,
    {
      $facet: {
        metadata: [{ $count: "totalPending" }],
        items: itemsPipeline,
      },
    },
  ]);

  const rawItems = aggResult?.items ?? [];
  const totalPending = aggResult?.metadata?.[0]?.totalPending ?? 0;

  const claimsByAttemptId = new Map<string, ActiveGradingClaimSummary>();
  if (!excludeClaimed && rawItems.length > 0) {
    const activeClaims = (await GradingClaimModel.find({
      attemptId: { $in: rawItems.map((item) => item._id) },
      kind: "writing",
      expiresAt: { $gt: now },
    })
      .select("attemptId teacherId teacherName claimedAt expiresAt")
      .lean()) as unknown as Array<{
      attemptId: Types.ObjectId;
      teacherId: Types.ObjectId;
      teacherName: string;
      claimedAt: Date;
      expiresAt: Date;
    }>;
    for (const c of activeClaims) {
      claimsByAttemptId.set(c.attemptId.toString(), {
        teacherId: c.teacherId.toString(),
        teacherName: c.teacherName,
        claimedAt: c.claimedAt,
        expiresAt: c.expiresAt,
      });
    }
  }

  const items: PendingWritingSubmission[] = rawItems.map((attempt) => ({
    attemptId: attempt._id.toString(),
    studentName: attempt.student?.fullName ?? "",
    studentEmail: attempt.student?.email ?? "",
    examTitle: writingExamMap.get(String(attempt.examId))?.title ?? "",
    submittedAt: attempt.submittedAt ?? null,
    hasSuspiciousActivity: Boolean(attempt.suspicious),
    activeClaim: claimsByAttemptId.get(attempt._id.toString()) ?? null,
  }));

  return { items, totalPending };
}

export async function getAttemptForGrading(
  attemptId: string,
  teacherId: string,
  role: string,
  teacherMode?: TeacherMode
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

  await assertCanGradeAttempt(
    attempt,
    { id: teacherId, role, teacherMode: teacherMode ?? "full" },
    "writing"
  );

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
  const now = new Date();
  const dbReady = mongoose.connection.readyState === 1;
  const [
    existingReviewDoc,
    pendingIds,
    studentContext,
    activeClaimDoc,
    revisionDocs,
    aiFeedbackDoc,
  ] = await Promise.all([
    WritingReviewModel.findOne({ attemptId: attempt._id }).lean(),
    getPendingWritingQueueIds(teacherId, role, teacherMode),
    student?._id
      ? getStudentWritingContext(
          student,
          attempt._id,
          assignment?.classId,
          teacherId,
          role,
          teacherMode
        )
      : undefined,
    GradingClaimModel.findOne({
      attemptId: attempt._id,
      kind: "writing",
      expiresAt: { $gt: now },
    }).lean(),
    dbReady ? WritingRevisionModel.find({ attemptId: attempt._id }).lean() : Promise.resolve([]),
    dbReady
      ? AiWritingFeedbackModel.findOne({ attemptId: attempt._id }).lean()
      : Promise.resolve(null),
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
                ...(existingReviewDoc.task1.criteriaComments
                  ? { criteriaComments: existingReviewDoc.task1.criteriaComments }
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
                ...(existingReviewDoc.task2.criteriaComments
                  ? { criteriaComments: existingReviewDoc.task2.criteriaComments }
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

  const claim = activeClaimDoc
    ? {
        attemptId: activeClaimDoc.attemptId.toString(),
        kind: activeClaimDoc.kind,
        teacherId: activeClaimDoc.teacherId.toString(),
        teacherName: activeClaimDoc.teacherName,
        claimedAt: activeClaimDoc.claimedAt,
        expiresAt: activeClaimDoc.expiresAt,
        heldByMe: activeClaimDoc.teacherId.toString() === teacherId,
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

  const rev1 = revisionDocs.find((r) => r.task === 1);
  const rev2 = revisionDocs.find((r) => r.task === 2);
  const revision = {
    ...(rev1 ? { task1: serializeWritingRevision(rev1) } : {}),
    ...(rev2 ? { task2: serializeWritingRevision(rev2) } : {}),
  };
  const aiFeedback: AiWritingFeedbackSummary | null = aiFeedbackDoc
    ? {
        status: aiFeedbackDoc.status,
        ...(aiFeedbackDoc.overallWritingScore !== undefined
          ? { overallWritingScore: aiFeedbackDoc.overallWritingScore }
          : {}),
        tasks: aiFeedbackDoc.tasks ?? [],
        ...(aiFeedbackDoc.errorMessage !== undefined
          ? { errorMessage: aiFeedbackDoc.errorMessage }
          : {}),
        runCount: aiFeedbackDoc.runCount,
        updatedAt: aiFeedbackDoc.updatedAt,
      }
    : null;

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
    claim,
    adjacentPending,
    writingOutlines: (attempt.writingOutlines ?? []).map(serializeWritingOutline),
    writingTelemetry: (attempt.writingTelemetry ?? []).map((t) => ({
      questionId: t.questionId.toString(),
      activeWritingMs: t.activeWritingMs,
      ...(t.firstInputAt ? { firstInputAt: t.firstInputAt } : {}),
      ...(t.lastInputAt ? { lastInputAt: t.lastInputAt } : {}),
      ...(t.keystrokes !== undefined ? { keystrokes: t.keystrokes } : {}),
      ...(t.blockedPasteCount !== undefined ? { blockedPasteCount: t.blockedPasteCount } : {}),
      ...(t.suspectedInsertCount !== undefined
        ? { suspectedInsertCount: t.suspectedInsertCount }
        : {}),
      ...(t.structuredModeMs !== undefined ? { structuredModeMs: t.structuredModeMs } : {}),
    })),
    revision,
    aiFeedback,
  };
}

async function getStudentWritingContext(
  student: PopulatedStudentSummary,
  attemptId: Types.ObjectId,
  classId: Types.ObjectId | undefined,
  teacherId: string,
  role: string,
  teacherMode?: TeacherMode
): Promise<NonNullable<AttemptGradingView["studentContext"]>> {
  const graderScope = await resolveTeacherScopeSafe(teacherId, role, teacherMode);
  const isGrader = graderScope?.mode === "grader";

  let classPromise: Promise<{ name?: string } | null>;
  if (isGrader) {
    if (graderScope.classIds.length === 0) {
      classPromise = Promise.resolve(null);
    } else {
      const inAssignedClass =
        classId &&
        graderScope.classIds.some((id) => id.toString() === classId.toString());
      const query = inAssignedClass
        ? { _id: classId }
        : {
            _id: { $in: graderScope.classIds },
            students: student._id,
            status: { $ne: "archived" as const },
          };
      classPromise = ClassModel.findOne(query)
        .select("name")
        .lean() as Promise<{ name?: string } | null>;
    }
  } else {
    classPromise = ClassModel.findOne({
      ...(classId ? { _id: classId } : { students: student._id, status: { $ne: "archived" } }),
      ...(role === "teacher" ? { teacherId } : {}),
    })
      .select("name")
      .lean() as Promise<{ name?: string } | null>;
  }

  const [cls, reviews] = await Promise.all([
    classPromise,
    WritingReviewModel.find({
      studentId: student._id,
      attemptId: { $ne: attemptId },
      ...(role === "teacher" && !isGrader ? { teacherId } : {}),
    })
      .sort({ updatedAt: -1, _id: -1 })
      .limit(3)
      .populate({
        path: "attemptId",
        select: "submittedAt examId",
        populate: { path: "examId", select: "title" },
      })
      .lean(),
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
  role: string,
  teacherMode?: TeacherMode
): Promise<GradeWritingResult> {
  const attempt = await AttemptModel.findById(data.attemptId)
    .populate([
      { path: "examId", select: "createdBy kind purpose scoringMode durationMinutes" },
      { path: "assignmentId", select: "teacherId classId showScoreAfterSubmit" },
    ]);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (attempt.status !== "submitted" && attempt.status !== "expired") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  await assertCanGradeAttempt(
    attempt,
    { id: teacherId, role, teacherMode: teacherMode ?? "full" },
    "writing"
  );

  const activeClaim = await GradingClaimModel.findOne({
    attemptId: attempt._id,
    kind: "writing",
    expiresAt: { $gt: new Date() },
  }).lean();
  if (activeClaim && activeClaim.teacherId.toString() !== teacherId) {
    throw new ConflictError(
      "CONFLICT",
      `Bài làm đang được chấm bởi ${activeClaim.teacherName}.`
    );
  }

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
    const mergedCriteriaComments =
      existing?.task1?.criteriaComments || data.task1.criteriaComments
        ? {
            ...(existing?.task1?.criteriaComments ?? {}),
            ...(data.task1.criteriaComments ?? {}),
          }
        : undefined;
    setFields.task1 = {
      ...existing?.task1,
      ...data.task1,
      ...(mergedCriteriaComments ? { criteriaComments: mergedCriteriaComments } : {}),
    };
  }
  if (data.task2) {
    const mergedCriteriaComments =
      existing?.task2?.criteriaComments || data.task2.criteriaComments
        ? {
            ...(existing?.task2?.criteriaComments ?? {}),
            ...(data.task2.criteriaComments ?? {}),
          }
        : undefined;
    setFields.task2 = {
      ...existing?.task2,
      ...data.task2,
      ...(mergedCriteriaComments ? { criteriaComments: mergedCriteriaComments } : {}),
    };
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

  if (isModelMethodAvailable(WritingRevisionModel.updateMany)) {
    await WritingRevisionModel.updateMany(
      { attemptId: attempt._id },
      { $set: { publishedToStudent: true } }
    );
  }

  const exam = attempt.examId as unknown as {
    kind?: string;
    purpose?: string;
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
    speaking: attempt.scores.speakingBand,
  });
  await attempt.save();
  const isPlacement =
    (attempt.examPurpose ?? exam?.purpose ?? "standard") === "placement";
  if (isPlacement) {
    const syncedAt = new Date();
    await Promise.all([
      upsertEntranceMilestone(attempt.studentId, {
        writing: overallWritingScore,
        ...(attempt.submittedAt ? { testDateIfUnset: attempt.submittedAt } : {}),
      }),
      PlacementResultModel.updateOne(
        { attemptId: attempt._id },
        {
          $set: {
            "estimatedBands.writing": overallWritingScore,
            syncedToEntranceMilestoneAt: syncedAt,
          },
        }
      ),
    ]);
  }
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

  if (isModelMethodAvailable(TeacherGradingRequestModel.updateMany)) {
    await TeacherGradingRequestModel.updateMany(
      {
        attemptId: attempt._id,
        skill: "writing",
        status: { $in: [...ACTIVE_TEACHER_GRADING_STATUSES] },
      },
      {
        $set: {
          status: "completed",
          assignedTeacherId: new mongoose.Types.ObjectId(teacherId),
          completedBy: new mongoose.Types.ObjectId(teacherId),
          completedAt: new Date(),
        },
      }
    );
  }

  const pendingIds = await getPendingWritingQueueIds(teacherId, role, teacherMode);
  const nextPendingAttemptId =
    pendingIds.find((id) => id !== attempt._id.toString()) ?? null;

  const assignmentMeta = attempt.assignmentId as unknown as {
    showScoreAfterSubmit?: boolean;
  } | null;
  let hideScore = assignmentMeta?.showScoreAfterSubmit === false;
  if (!hideScore && isPlacement && !attempt.assignmentId) {
    const [placementResult, placementInvitation] = await Promise.all([
      resolveOptionalLeanDoc<{ visibleToStudent?: boolean }>(
        PlacementResultModel,
        { attemptId: attempt._id },
        "visibleToStudent"
      ),
      resolveOptionalLeanDoc<{ showScoreAfterSubmit?: boolean }>(
        PlacementInvitationModel,
        { attemptId: attempt._id },
        "showScoreAfterSubmit"
      ),
    ]);
    if (
      placementResult?.visibleToStudent === false ||
      placementInvitation?.showScoreAfterSubmit === false
    ) {
      hideScore = true;
    }
  }
  void notifyUser({
    userId: attempt.studentId,
    type: "grading_done",
    title: "Giáo viên đã chấm xong bài Writing",
    body: hideScore
      ? "Bài thi của bạn đã được giáo viên chấm xong. Vào xem nhận xét chi tiết."
      : `Bài Writing của bạn đã được giáo viên chấm xong (Band ${overallWritingScore.toFixed(1)}).`,
    linkUrl: `/student/results/${attempt._id.toString()}`,
    metadata: hideScore
      ? { attemptId: attempt._id.toString(), skill: "writing" }
      : { attemptId: attempt._id.toString(), skill: "writing", overallWritingScore },
  });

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

function serializeGradingClaim(doc: {
  attemptId: Types.ObjectId;
  kind: GradingClaimKind;
  teacherId: Types.ObjectId;
  teacherName: string;
  claimedAt: Date;
  expiresAt: Date;
}): GradingClaimDto {
  return {
    attemptId: doc.attemptId.toString(),
    kind: doc.kind,
    teacherId: doc.teacherId.toString(),
    teacherName: doc.teacherName,
    claimedAt: doc.claimedAt,
    expiresAt: doc.expiresAt,
  };
}

export async function acquireOrRefreshClaim(
  attemptId: string,
  kind: GradingClaimKind,
  user: { id: string; role: string; teacherMode?: TeacherMode; forceTakeOver?: boolean }
): Promise<{ claim: GradingClaimDto; heldByMe: boolean }> {
  if (!mongoose.isValidObjectId(attemptId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài làm không hợp lệ.");
  }

  const attempt = await AttemptModel.findById(attemptId).populate([
    { path: "examId", select: "createdBy" },
    { path: "assignmentId", select: "teacherId classId" },
  ]);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (attempt.status !== "submitted" && attempt.status !== "expired") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  await assertCanGradeAttempt(
    attempt,
    { id: user.id, role: user.role, teacherMode: user.teacherMode ?? "full" },
    kind
  );

  const userDoc = (await UserModel.findById(user.id)
    .select("fullName email")
    .lean()) as unknown as { fullName?: string; email?: string } | null;
  const teacherName =
    userDoc?.fullName?.trim() || userDoc?.email?.trim() || "Giáo viên";

  const now = new Date();
  const expiresAt = new Date(now.getTime() + GRADING_CLAIM_TTL_MS);
  const attemptObjId = new mongoose.Types.ObjectId(attemptId);
  const teacherObjId = new mongoose.Types.ObjectId(user.id);
  const finishClaim = async (claim: Parameters<typeof serializeGradingClaim>[0]) => {
    const heldByMe = claim.teacherId.toString() === user.id;
    if (heldByMe && isModelMethodAvailable(TeacherGradingRequestModel.updateMany)) {
      const activeRequests = await TeacherGradingRequestModel.updateMany(
        { attemptId: attemptObjId, skill: kind, status: { $in: ACTIVE_TEACHER_GRADING_STATUSES } },
        { $max: { gradingClaimExpiresAt: claim.expiresAt } }
      );
      if (!activeRequests.matchedCount) {
        try {
          await assertCanGradeAttempt(attempt, user, kind);
        } catch (error) {
          await GradingClaimModel.deleteOne({
            attemptId: attemptObjId, kind, teacherId: teacherObjId, expiresAt: claim.expiresAt,
          });
          throw error;
        }
      }
    }
    return { claim: serializeGradingClaim(claim), heldByMe };
  };

  if (user.forceTakeOver) {
    if (user.role !== "admin") throw new ForbiddenError("FORBIDDEN", "Chỉ quản trị viên mới có thể tiếp quản quyền chấm bài.");
    const claim = await GradingClaimModel.findOneAndUpdate(
      { attemptId: attemptObjId, kind },
      { $set: { teacherId: teacherObjId, teacherName, claimedAt: now, expiresAt } },
      { upsert: true, returnDocument: "after" }
    ).lean();
    if (claim) return finishClaim(claim);
  }

  const ownRefreshed = await GradingClaimModel.findOneAndUpdate(
    {
      attemptId: attemptObjId,
      kind,
      teacherId: teacherObjId,
      expiresAt: { $gt: now },
    },
    { $set: { expiresAt, teacherName } },
    { returnDocument: "after" }
  ).lean();

  if (ownRefreshed) {
    return finishClaim(ownRefreshed);
  }

  const acquiredExpired = await GradingClaimModel.findOneAndUpdate(
    {
      attemptId: attemptObjId,
      kind,
      expiresAt: { $lte: now },
    },
    { $set: { teacherId: teacherObjId, teacherName, claimedAt: now, expiresAt } },
    { returnDocument: "after" }
  ).lean();

  if (acquiredExpired) {
    return finishClaim(acquiredExpired);
  }

  const existingActive = await GradingClaimModel.findOne({
    attemptId: attemptObjId,
    kind,
    expiresAt: { $gt: now },
  }).lean();

  if (existingActive) {
    return finishClaim(existingActive);
  }

  try {
    const created = await GradingClaimModel.create({
      attemptId: attemptObjId,
      kind,
      teacherId: teacherObjId,
      teacherName,
      claimedAt: now,
      expiresAt,
    });
    return finishClaim(created.toObject());
  } catch (err) {
    const mongoCode = (err as { code?: number })?.code;
    if (mongoCode === 11000) {
      const winner = await GradingClaimModel.findOne({
        attemptId: attemptObjId,
        kind,
      }).lean();
      if (winner) {
        return finishClaim(winner);
      }
    }
    throw err;
  }
}

export async function releaseClaim(
  attemptId: string,
  kind: GradingClaimKind,
  user: { id: string; role: string }
): Promise<{ released: true }> {
  if (!mongoose.isValidObjectId(attemptId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài làm không hợp lệ.");
  }

  const existing = await GradingClaimModel.findOne({
    attemptId: new mongoose.Types.ObjectId(attemptId),
    kind,
  }).lean();

  if (!existing || existing.expiresAt <= new Date()) {
    throw new NotFoundError("Không tìm thấy khóa chấm bài.");
  }

  if (existing.teacherId.toString() !== user.id && user.role !== "admin") {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn không có quyền giải phóng khóa chấm bài của giáo viên khác."
    );
  }

  const released = await GradingClaimModel.deleteOne({
    _id: existing._id, expiresAt: existing.expiresAt,
    ...(user.role !== "admin" ? { teacherId: existing.teacherId } : {}),
  });
  if (released.deletedCount && isModelMethodAvailable(TeacherGradingRequestModel.updateMany)) {
    await TeacherGradingRequestModel.updateMany(
      { attemptId, skill: kind, gradingClaimExpiresAt: existing.expiresAt },
      { $unset: { gradingClaimExpiresAt: 1 } }
    );
  }
  return { released: true };
}

export interface PendingSpeakingSubmission {
  attemptId: string;
  studentName: string;
  studentEmail: string;
  examTitle: string;
  submittedAt: Date | null;
  questionCount: number;
  hasSuspiciousActivity: boolean;
  activeClaim?: ActiveGradingClaimSummary | null;
}

export interface PendingSpeakingResult {
  items: PendingSpeakingSubmission[];
  totalPending: number;
}

export interface SpeakingGradingQuestionItem {
  questionId: string;
  questionNumber: number;
  prompt: string;
  promptDoc?: RichDocValue | null;
  cueCard?: string;
  bulletPoints?: string[];
  recording: {
    id: string;
    mediaId: string;
    url: string | null;
    durationMs: number;
    speechActivity: Array<{ start: number; end: number }>;
  } | null;
}

export interface SpeakingAttemptGradingView {
  attemptId: string;
  student: {
    id: string;
    fullName: string;
  };
  examTitle?: string;
  examKind: "mock" | "practice";
  submittedAt?: Date | null;
  parts: Array<{
    part: number;
    title: string;
    questions: SpeakingGradingQuestionItem[];
  }>;
  existingEvaluation: ReturnType<typeof serializeSpeakingEvaluation> | null;
  aiFeedback: Record<string, unknown> | null;
  claim: (GradingClaimDto & { heldByMe: boolean }) | null;
  adjacentPending: {
    prevId: string | null;
    nextId: string | null;
    remainingCount: number;
  };
}

interface SpeakingExamRef {
  _id: Types.ObjectId;
  title?: string;
  kind?: string;
  createdBy?: Types.ObjectId;
  sections?: Array<{
    skill?: string;
    part?: number;
    title?: string;
    questionGroups?: Array<{
      config?: Record<string, unknown>;
      questions?: Array<{
        _id: Types.ObjectId;
        questionNumber?: number;
        prompt?: string;
        promptDoc?: RichDocValue | null;
      }>;
    }>;
  }>;
}

async function resolvePendingSpeakingMatchContext(
  teacherId: string,
  role: string,
  options: PendingWritingOptions = {},
  teacherMode?: TeacherMode
): Promise<{
  matchFilter: Record<string, unknown> | null;
  speakingExamMap: Map<string, SpeakingExamRef>;
}> {
  let classStudentIds: Types.ObjectId[] | undefined;

  const graderScope = await resolveTeacherScopeSafe(teacherId, role, teacherMode);
  const isGrader = graderScope?.mode === "grader";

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
    if (isGrader) {
      const inGraderClasses = graderScope.classIds.some(
        (id) => id.toString() === options.classId
      );
      if (!inGraderClasses) {
        throw new ForbiddenError(
          "FORBIDDEN",
          "Bạn không có quyền xem bài nộp của lớp học này."
        );
      }
    } else if (role !== "admin" && cls.teacherId.toString() !== teacherId) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Bạn không có quyền xem bài nộp của lớp học này."
      );
    }
    classStudentIds = (cls.students ?? []).map(
      (id) => new mongoose.Types.ObjectId(String(id))
    );
    if (classStudentIds.length === 0) {
      return { matchFilter: null, speakingExamMap: new Map() };
    }
  }

  if (
    isGrader &&
    (!graderScope.canGradeSpeaking ||
      (graderScope.studentIds.length === 0 && !graderScope.canGradePaidRequests))
  ) {
    return { matchFilter: null, speakingExamMap: new Map() };
  }

  const canIncludePaidSpeaking =
    role === "admin" ||
    (role === "teacher" &&
      Boolean(graderScope?.canGradePaidRequests && graderScope?.canGradeSpeaking));
  const paidSpeakingAttemptIds = canIncludePaidSpeaking
    ? await findActivePaidRequestAttemptIds("speaking", teacherId, role)
    : [];

  if (
    isGrader &&
    graderScope.studentIds.length === 0 &&
    paidSpeakingAttemptIds.length === 0
  ) {
    return { matchFilter: null, speakingExamMap: new Map() };
  }

  if (options.examId && !/^[0-9a-fA-F]{24}$/.test(options.examId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID đề thi không hợp lệ.");
  }

  const speakingExams = (await ExamModel.find(
    paidSpeakingAttemptIds.length > 0
      ? { "sections.skill": "speaking" }
      : {
          "sections.skill": "speaking",
          $or: [{ kind: "mock" }, { kind: { $exists: false } }],
        }
  )
    .select("_id title kind createdBy sections.skill sections.questionGroups.questions._id")
    .lean()) as unknown as SpeakingExamRef[];

  const speakingExamMap = new Map(
    speakingExams.map((exam) => [String(exam._id), exam])
  );
  const speakingExamObjectIds = speakingExams.map((exam) => exam._id);

  if (speakingExamObjectIds.length === 0) {
    return { matchFilter: null, speakingExamMap };
  }

  const andClauses: Record<string, unknown>[] = [
    { status: { $in: ["submitted", "expired"] } },
    paidSpeakingAttemptIds.length > 0
      ? {
          $or: [
            { examKind: "mock" },
            { examKind: { $exists: false } },
            { _id: { $in: paidSpeakingAttemptIds } },
          ],
        }
      : { $or: [{ examKind: "mock" }, { examKind: { $exists: false } }] },
  ];

  if (options.examId) {
    if (!speakingExamMap.has(options.examId)) {
      return { matchFilter: null, speakingExamMap };
    }
    andClauses.push({ examId: new mongoose.Types.ObjectId(options.examId) });
  } else {
    andClauses.push({ examId: { $in: speakingExamObjectIds } });
  }

  if (classStudentIds) {
    andClauses.push({ studentId: { $in: classStudentIds } });
  }

  if (isGrader) {
    const graderOr: Array<Record<string, unknown>> = [];
    if (graderScope.studentIds.length > 0) {
      graderOr.push({ studentId: { $in: graderScope.studentIds } });
    }
    if (paidSpeakingAttemptIds.length > 0) {
      graderOr.push({ _id: { $in: paidSpeakingAttemptIds } });
    }
    andClauses.push(graderOr.length === 1 ? graderOr[0] : { $or: graderOr });
  } else if (role !== "admin") {
    const teacherExamIds = speakingExams
      .filter((exam) => String(exam.createdBy) === String(teacherId))
      .map((exam) => exam._id);

    const teacherAssignments = (await AssignmentModel.find({
      teacherId,
      examId: { $in: speakingExamObjectIds },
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
    if (paidSpeakingAttemptIds.length > 0) {
      scopeOr.push({ _id: { $in: paidSpeakingAttemptIds } });
    }

    if (scopeOr.length === 0) {
      return { matchFilter: null, speakingExamMap };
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
    const matchingExamIds = speakingExams
      .filter((exam) => regex.test(exam.title ?? ""))
      .map((exam) => exam._id);

    if (userIds.length === 0 && matchingExamIds.length === 0) {
      return { matchFilter: null, speakingExamMap };
    }

    andClauses.push({
      $or: [
        ...(userIds.length > 0 ? [{ studentId: { $in: userIds } }] : []),
        ...(matchingExamIds.length > 0 ? [{ examId: { $in: matchingExamIds } }] : []),
      ],
    });
  }

  const matchFilter = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
  return { matchFilter, speakingExamMap };
}

async function getPendingSpeakingQueueIds(
  teacherId: string,
  role: string,
  teacherMode?: TeacherMode
): Promise<string[]> {
  const { matchFilter } = await resolvePendingSpeakingMatchContext(
    teacherId,
    role,
    {},
    teacherMode
  );
  if (!matchFilter) {
    return [];
  }

  const rows = await AttemptModel.aggregate<{ _id: Types.ObjectId }>([
    { $match: matchFilter },
    {
      $lookup: {
        from: SpeakingEvaluationModel.collection.name,
        localField: "_id",
        foreignField: "attemptId",
        as: "_evaluations",
      },
    },
    { $match: { _evaluations: { $size: 0 } } },
    { $sort: { submittedAt: 1, _id: 1 } },
    { $project: { _id: 1 } },
  ]);

  return rows.map((row) => row._id.toString());
}

export async function getPendingSpeakingSubmissions(
  teacherId: string,
  role: string,
  options: PendingWritingOptions = {},
  teacherMode?: TeacherMode
): Promise<PendingSpeakingResult> {
  const { matchFilter, speakingExamMap } = await resolvePendingSpeakingMatchContext(
    teacherId,
    role,
    options,
    teacherMode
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

  const now = new Date();
  const excludeClaimed = options.excludeClaimed === "true";
  const claimStages: mongoose.PipelineStage[] = excludeClaimed
    ? [
        {
          $lookup: {
            from: GradingClaimModel.collection.name,
            let: { aid: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$attemptId", "$$aid"] },
                      { $eq: ["$kind", "speaking"] },
                      { $gt: ["$expiresAt", now] },
                    ],
                  },
                },
              },
              { $limit: 1 },
            ],
            as: "_activeClaims",
          },
        },
        { $match: { _activeClaims: { $size: 0 } } },
      ]
    : [];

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
        from: SpeakingEvaluationModel.collection.name,
        localField: "_id",
        foreignField: "attemptId",
        as: "_evaluations",
      },
    },
    { $match: { _evaluations: { $size: 0 } } },
    ...claimStages,
    {
      $facet: {
        metadata: [{ $count: "totalPending" }],
        items: itemsPipeline,
      },
    },
  ]);

  const rawItems = aggResult?.items ?? [];
  const totalPending = aggResult?.metadata?.[0]?.totalPending ?? 0;

  const claimsByAttemptId = new Map<string, ActiveGradingClaimSummary>();
  if (!excludeClaimed && rawItems.length > 0) {
    const activeClaims = (await GradingClaimModel.find({
      attemptId: { $in: rawItems.map((item) => item._id) },
      kind: "speaking",
      expiresAt: { $gt: now },
    })
      .select("attemptId teacherId teacherName claimedAt expiresAt")
      .lean()) as unknown as Array<{
      attemptId: Types.ObjectId;
      teacherId: Types.ObjectId;
      teacherName: string;
      claimedAt: Date;
      expiresAt: Date;
    }>;
    for (const c of activeClaims) {
      claimsByAttemptId.set(c.attemptId.toString(), {
        teacherId: c.teacherId.toString(),
        teacherName: c.teacherName,
        claimedAt: c.claimedAt,
        expiresAt: c.expiresAt,
      });
    }
  }

  const items: PendingSpeakingSubmission[] = rawItems.map((attempt) => {
    const exam = speakingExamMap.get(String(attempt.examId));
    const questionCount = (exam?.sections ?? [])
      .filter((s) => s.skill === "speaking")
      .reduce(
        (sum, s) =>
          sum +
          (s.questionGroups ?? []).reduce(
            (gSum, g) => gSum + (g.questions?.length ?? 0),
            0
          ),
        0
      );
    return {
      attemptId: attempt._id.toString(),
      studentName: attempt.student?.fullName ?? "",
      studentEmail: attempt.student?.email ?? "",
      examTitle: exam?.title ?? "",
      submittedAt: attempt.submittedAt ?? null,
      questionCount,
      hasSuspiciousActivity: Boolean(attempt.suspicious),
      activeClaim: claimsByAttemptId.get(attempt._id.toString()) ?? null,
    };
  });

  return { items, totalPending };
}

export async function getSpeakingAttemptForGrading(
  attemptId: string,
  teacherId: string,
  role: string,
  teacherMode?: TeacherMode
): Promise<SpeakingAttemptGradingView> {
  if (!mongoose.isValidObjectId(attemptId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài làm không hợp lệ.");
  }

  const attempt = await AttemptModel.findById(attemptId).populate([
    { path: "examId", select: "title kind createdBy sections" },
    { path: "assignmentId", select: "teacherId classId" },
    { path: "studentId", select: "fullName targetBand examDate" },
  ]);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (attempt.status !== "submitted" && attempt.status !== "expired") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  await assertCanGradeAttempt(
    attempt,
    { id: teacherId, role, teacherMode: teacherMode ?? "full" },
    "speaking"
  );

  const exam = attempt.examId as unknown as SpeakingExamRef | null;
  const student = attempt.studentId as unknown as PopulatedStudentSummary | null;
  const now = new Date();
  const dbReady = mongoose.connection.readyState === 1;

  const [recordings, existingEvaluationDoc, activeClaimDoc, pendingIds, aiFeedbackDoc] =
    await Promise.all([
      SpeakingRecordingModel.find({
        attemptId: attempt._id,
        status: "uploaded",
      })
        .sort({ part: 1, questionId: 1, take: -1 })
        .lean(),
      SpeakingEvaluationModel.findOne({ attemptId: attempt._id }).lean(),
      GradingClaimModel.findOne({
        attemptId: attempt._id,
        kind: "speaking",
        expiresAt: { $gt: now },
      }).lean(),
      getPendingSpeakingQueueIds(teacherId, role, teacherMode),
      dbReady
        ? mongoose.connection
            .collection("aispeakingfeedbacks")
            .findOne({ attemptId: attempt._id })
            .catch(() => null)
        : Promise.resolve(null),
    ]);

  const recByQuestion = new Map<
    string,
    {
      _id: Types.ObjectId;
      mediaId: Types.ObjectId;
      durationMs?: number;
      speechActivity?: Array<{ start: number; end: number }>;
      isSelected?: boolean;
    }
  >();
  for (const rec of recordings) {
    const qId = rec.questionId.toString();
    const prev = recByQuestion.get(qId);
    if (!prev || (!prev.isSelected && rec.isSelected)) {
      recByQuestion.set(qId, rec);
    }
  }

  const mediaIds = [
    ...new Set([...recByQuestion.values()].map((r) => r.mediaId.toString())),
  ];
  const mediaDocs =
    mediaIds.length > 0
      ? ((await MediaModel.find({
          _id: { $in: mediaIds.map((id) => new mongoose.Types.ObjectId(id)) },
        })
          .select("key")
          .lean()) as unknown as Array<{ _id: Types.ObjectId; key?: string }>)
      : [];
  const keyByMediaId = new Map(
    mediaDocs.map((m) => [m._id.toString(), m.key ?? ""])
  );
  const urlByMediaId = new Map<string, string | null>();
  await Promise.all(
    [...keyByMediaId.entries()].map(async ([mId, key]) => {
      urlByMediaId.set(
        mId,
        key ? await presignGetObject(key, DEFAULT_MEDIA_PRESIGN_TTL_SECONDS) : null
      );
    })
  );

  const parts = (exam?.sections ?? [])
    .filter((s) => s.skill === "speaking")
    .sort((a, b) => (a.part ?? 0) - (b.part ?? 0))
    .map((section) => {
      const questions: SpeakingGradingQuestionItem[] = [];
      for (const group of section.questionGroups ?? []) {
        const cueCard =
          typeof group.config?.cueCard === "string"
            ? group.config.cueCard
            : undefined;
        const bulletPoints = Array.isArray(group.config?.bulletPoints)
          ? (group.config.bulletPoints as unknown[]).filter(
              (b): b is string => typeof b === "string"
            )
          : undefined;
        for (const q of group.questions ?? []) {
          const qId = q._id.toString();
          const rec = recByQuestion.get(qId);
          questions.push({
            questionId: qId,
            questionNumber: q.questionNumber ?? questions.length + 1,
            prompt: q.prompt ?? "",
            ...(q.promptDoc ? { promptDoc: q.promptDoc } : {}),
            ...(cueCard ? { cueCard } : {}),
            ...(bulletPoints && bulletPoints.length > 0 ? { bulletPoints } : {}),
            recording: rec
              ? {
                  id: rec._id.toString(),
                  mediaId: rec.mediaId.toString(),
                  url: urlByMediaId.get(rec.mediaId.toString()) ?? null,
                  durationMs: rec.durationMs ?? 0,
                  speechActivity: rec.speechActivity ?? [],
                }
              : null,
          });
        }
      }
      return {
        part: section.part ?? 1,
        title: section.title ?? `Part ${section.part ?? 1}`,
        questions,
      };
    });

  const claim = activeClaimDoc
    ? {
        attemptId: activeClaimDoc.attemptId.toString(),
        kind: activeClaimDoc.kind,
        teacherId: activeClaimDoc.teacherId.toString(),
        teacherName: activeClaimDoc.teacherName,
        claimedAt: activeClaimDoc.claimedAt,
        expiresAt: activeClaimDoc.expiresAt,
        heldByMe: activeClaimDoc.teacherId.toString() === teacherId,
      }
    : null;

  const currentIdx = pendingIds.indexOf(attempt._id.toString());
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
    examTitle: exam?.title,
    examKind: ((attempt.examKind ?? exam?.kind ?? "mock") === "practice"
      ? "practice"
      : "mock") as "mock" | "practice",
    submittedAt: attempt.submittedAt ?? null,
    parts,
    existingEvaluation: existingEvaluationDoc
      ? serializeSpeakingEvaluation(existingEvaluationDoc)
      : null,
    aiFeedback: (aiFeedbackDoc as Record<string, unknown> | null) ?? null,
    claim,
    adjacentPending,
  };
}
