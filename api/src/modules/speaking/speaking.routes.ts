import { Router } from "express";
import mongoose, { type Types } from "mongoose";
import { findNonBandSpeakingAttemptIds } from "../attempts/attempt-band.util.js";
import { z } from "zod";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { authenticate, requireUser } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import { assertCanGradeAttempt } from "../../common/utils/attempt-access.util.js";
import {
  calculateOverallBand,
  roundIeltsBand,
} from "../../common/utils/ielts-calculator.js";
import { resolveGraderScope } from "../../common/utils/grader-scope.util.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import { presignGetObject } from "../../config/minio.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { resolveHiddenAssignmentIdSetFromAttempts } from "../attempts/attempt-visibility.util.js";
import { ClassModel } from "../classes/class.model.js";
import { MediaModel } from "../media/media.model.js";
import { UserModel, type TeacherMode } from "../users/user.model.js";
import { touchUserLastActive } from "../users/user-activity.js";
import {
  SpeakingEvaluationModel,
  type SpeakingEvaluation,
  type SpeakingPerQuestionFeedback,
} from "./speaking-evaluation.model.js";
import {
  ACTIVE_TEACHER_GRADING_STATUSES,
  TeacherGradingRequestModel,
} from "../billing/teacher-grading-request.model.js";
import { GradingClaimModel } from "../grading/grading-claim.model.js";
import { PlacementInvitationModel } from "../placement/placement-invitation.model.js";
import {
  PlacementResultModel,
  resolveHiddenPlacementAttemptIdsForStudent,
} from "../placement/placement-result.model.js";
import { notifyUser } from "../notifications/notification.service.js";

const router = Router();

function isModelMethodAvailable(fn: unknown): boolean {
  return (
    Boolean((fn as { mock?: unknown })?.mock) ||
    (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
  );
}

async function resolveOptionalLeanDoc<T>(
  model: {
    findOne: (filter: Record<string, unknown>) => unknown;
  },
  filter: Record<string, unknown>,
  fields: string
): Promise<T | null> {
  if (!isModelMethodAvailable(model.findOne)) {
    return null;
  }
  const queryOrPromise = model.findOne(filter);
  if (!queryOrPromise) {
    return null;
  }
  if (
    (mongoose.connection.readyState !== 1 || !mongoose.connection.db) &&
    typeof (queryOrPromise as { getQuery?: unknown }).getQuery === "function"
  ) {
    return null;
  }
  if (typeof (queryOrPromise as { select?: unknown }).select === "function") {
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
const id = z.string().regex(/^[0-9a-fA-F]{24}$/, "Mã không hợp lệ");
const band = z.number().min(0).max(9).multipleOf(0.5);
const markerSchema = z.object({
  atSec: z.number().min(0).max(600),
  note: z.string().trim().min(1).max(300),
});
const perQuestionItemSchema = z.object({
  questionId: id,
  note: z.string().trim().max(1000).optional(),
  markers: z.array(markerSchema).max(50).optional(),
});
const fields = {
  evaluatedAt: z.iso.datetime().optional(),
  sessionLabel: z.string().trim().max(120).optional(),
  topic: z.string().trim().max(200).optional(),
  criteria: z.object({ fc: band, lr: band, gra: band, p: band }).optional(),
  overallBand: band.optional(),
  notes: z.string().trim().max(2000).optional(),
  nextFocus: z.string().trim().max(500).optional(),
  audioMediaId: id.optional(),
  perQuestion: z.array(perQuestionItemSchema).max(50).optional(),
};
const evaluation = z
  .object({
    ...fields,
    studentId: id.optional(),
    classId: id.optional(),
    attemptId: id.optional(),
  })
  .refine((value) => Boolean(value.attemptId || value.studentId), {
    message: "Cần truyền studentId hoặc attemptId.",
  })
  .refine((value) => value.criteria || value.overallBand !== undefined, {
    message: "Nhập Band Speaking hoặc điểm theo bốn tiêu chí.",
  });
const listQuery = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  classId: id.optional(),
  studentId: id.optional(),
  attemptId: id.optional(),
});
const patch = z.object(fields);
type Actor = { id: string; role: string; teacherMode?: TeacherMode };

export function serializeSpeakingEvaluation(
  row: Omit<
    SpeakingEvaluation,
    "studentId" | "classId" | "teacherId" | "audioMediaId" | "attemptId" | "examId" | "source" | "countsTowardBand" | "perQuestion"
  > & {
    studentId: SpeakingEvaluation["studentId"] | string;
    classId?: SpeakingEvaluation["classId"] | string;
    teacherId: SpeakingEvaluation["teacherId"] | string;
    audioMediaId?: SpeakingEvaluation["audioMediaId"] | string;
    attemptId?: SpeakingEvaluation["attemptId"] | string;
    examId?: SpeakingEvaluation["examId"] | string;
    source?: SpeakingEvaluation["source"];
    countsTowardBand?: boolean;
    perQuestion?: Array<
      Omit<SpeakingPerQuestionFeedback, "questionId"> & {
        questionId: Types.ObjectId | string;
      }
    >;
  }
) {
  return {
    id: row._id.toString(),
    studentId: row.studentId.toString(),
    classId: row.classId?.toString() ?? null,
    teacherId: row.teacherId.toString(),
    ...(row.attemptId ? { attemptId: row.attemptId.toString() } : {}),
    ...(row.examId ? { examId: row.examId.toString() } : {}),
    ...(row.source ? { source: row.source } : {}),
    ...(row.countsTowardBand !== undefined
      ? { countsTowardBand: row.countsTowardBand }
      : {}),
    evaluatedAt: row.evaluatedAt,
    sessionLabel: row.sessionLabel,
    topic: row.topic,
    criteria: row.criteria,
    overallBand: row.overallBand,
    notes: row.notes,
    nextFocus: row.nextFocus,
    audioMediaId: row.audioMediaId?.toString(),
    ...(row.perQuestion
      ? {
          perQuestion: row.perQuestion.map((pq) => ({
            questionId: pq.questionId.toString(),
            ...(pq.note !== undefined ? { note: pq.note } : {}),
            ...(pq.markers ? { markers: pq.markers } : {}),
          })),
        }
      : {}),
  };
}

async function assertCanGradeSpeaking(actor: Actor) {
  if (actor.role !== "teacher" || actor.teacherMode !== "grader") {
    return null;
  }
  const scope = await resolveGraderScope(actor.id);
  if (scope.mode === "grader" && !scope.canGradeSpeaking) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền chấm Speaking.");
  }
  return scope;
}

async function loadClass(actor: Actor, classId: string) {
  const cls = await ClassModel.findById(classId).select("teacherId students").lean();
  if (!cls) throw new NotFoundError("Lớp học không tồn tại.");
  if (actor.role === "teacher" && actor.teacherMode === "grader") {
    const scope = await resolveGraderScope(actor.id);
    const allowed =
      scope.mode === "grader"
        ? scope.classIds.some((cid) => cid.toString() === cls._id.toString())
        : cls.teacherId.toString() === actor.id;
    if (!allowed) {
      throw new ForbiddenError("FORBIDDEN", "Bạn không phụ trách lớp này.");
    }
    return cls;
  }
  if (actor.role !== "admin" && cls.teacherId.toString() !== actor.id) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không phụ trách lớp này.");
  }
  return cls;
}

async function assertAudio(actor: Actor, ids: string[], allowAnyConfirmedOwner = false) {
  if (!ids.length) return;
  const eligible = await MediaModel.countDocuments({
    _id: { $in: ids },
    type: "audio",
    status: "confirmed",
    ...(allowAnyConfirmedOwner || actor.role === "admin"
      ? {}
      : { uploadedBy: actor.id }),
  });
  if (eligible !== ids.length) throw new BadRequestError("VALIDATION_ERROR", "Tệp thu âm không hợp lệ.");
}

function values(data: z.infer<typeof patch>) {
  const { criteria, overallBand, evaluatedAt, perQuestion, ...rest } = data;
  const computed = criteria
    ? roundIeltsBand((criteria.fc + criteria.lr + criteria.gra + criteria.p) / 4)
    : overallBand;
  return {
    ...rest,
    ...(criteria ? { criteria } : {}),
    ...(computed !== undefined ? { overallBand: computed } : {}),
    ...(evaluatedAt ? { evaluatedAt: new Date(evaluatedAt) } : {}),
    ...(perQuestion !== undefined
      ? {
          perQuestion: perQuestion.map((pq) => ({
            questionId: new mongoose.Types.ObjectId(pq.questionId),
            ...(pq.note !== undefined ? { note: pq.note } : {}),
            ...(pq.markers !== undefined ? { markers: pq.markers } : {}),
          })),
        }
      : {}),
  };
}

async function syncAttemptSpeakingBand(
  attempt: InstanceType<typeof AttemptModel> & {
    examId?: unknown;
  },
  overallBand: number
) {
  const exam = attempt.examId as unknown as {
    kind?: string;
    scoringMode?: string;
  } | null;
  const isPractice =
    attempt.examKind === "practice" ||
    attempt.scoringMode === "raw" ||
    exam?.kind === "practice" ||
    exam?.scoringMode === "raw";
  if (isPractice) return;

  attempt.scores = attempt.scores ?? {};
  attempt.scores.speakingBand = overallBand;
  attempt.scores.overallBand = calculateOverallBand({
    listening: attempt.scores.listeningBand,
    reading: attempt.scores.readingBand,
    writing: attempt.scores.writingBand,
    speaking: overallBand,
  });
  await attempt.save();
}

async function list(actor: Actor, query: z.infer<typeof listQuery>) {
  const { classId, studentId, attemptId, page, limit } = query;
  let graderScope: Awaited<ReturnType<typeof resolveGraderScope>> | null = null;
  if (actor.role === "teacher" && actor.teacherMode === "grader") {
    const scope = await resolveGraderScope(actor.id);
    if (scope.mode === "grader") {
      if (!scope.canGradeSpeaking) {
        return {
          items: [],
          pagination: { page, limit, total: 0, totalPages: 1 },
        };
      }
      graderScope = scope;
    }
  }
  if (actor.role !== "student" && classId) await loadClass(actor, classId);
  if (actor.role === "teacher" && !classId && studentId && !(await canStaffViewStudent(actor, studentId))) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không phụ trách học viên này.");
  }

  let hiddenAttemptIds: Types.ObjectId[] = [];
  if (actor.role === "student") {
    const hiddenIdSet = new Set<string>();
    const studentAttempts = (await AttemptModel.find({
      studentId: actor.id,
      assignmentId: { $ne: null },
    })
      .select("_id assignmentId")
      .lean()) as unknown as Array<{
      _id: Types.ObjectId;
      assignmentId?: Types.ObjectId | null;
    }>;
    if (studentAttempts.length > 0) {
      const hiddenAssignmentIds = await resolveHiddenAssignmentIdSetFromAttempts(
        studentAttempts
      );
      for (const a of studentAttempts) {
        if (a.assignmentId && hiddenAssignmentIds.has(a.assignmentId.toString())) {
          hiddenIdSet.add(a._id.toString());
        }
      }
    }
    if (
      isModelMethodAvailable(PlacementResultModel.find) &&
      isModelMethodAvailable(PlacementInvitationModel.find)
    ) {
      const hiddenPlacementIds = await resolveHiddenPlacementAttemptIdsForStudent(
        actor.id
      );
      for (const pid of hiddenPlacementIds) {
        hiddenIdSet.add(pid);
      }
    }
    hiddenAttemptIds = [...hiddenIdSet]
      .filter((hid) => mongoose.isValidObjectId(hid))
      .map((hid) => new mongoose.Types.ObjectId(hid));
  }

  const studentAttemptFilter: Record<string, unknown> =
    attemptId && hiddenAttemptIds.length > 0
      ? {
          $and: [{ attemptId }, { attemptId: { $nin: hiddenAttemptIds } }],
        }
      : attemptId
        ? { attemptId }
        : hiddenAttemptIds.length > 0
          ? { attemptId: { $nin: hiddenAttemptIds } }
          : {};

  const filter: Record<string, unknown> =
    actor.role === "student"
      ? {
          studentId: actor.id,
          ...studentAttemptFilter,
        }
      : {
          ...(classId ? { classId } : {}),
          ...(studentId ? { studentId } : {}),
          ...(attemptId ? { attemptId } : {}),
          ...(actor.role === "teacher" && !classId && !studentId
            ? graderScope
              ? { $or: [{ studentId: { $in: graderScope.studentIds } }, { teacherId: actor.id }] }
              : { teacherId: actor.id }
            : {}),
        };

  const rollingBandFilter: Record<string, unknown> = {
    ...filter,
    countsTowardBand: { $ne: false },
  };
  if (actor.role === "student" && attemptId) {
    // Rolling Speaking Band always summarizes the student's visible history, not a single attempt query
    delete rollingBandFilter.attemptId;
    delete rollingBandFilter.$and;
    if (hiddenAttemptIds.length > 0) {
      rollingBandFilter.attemptId = { $nin: hiddenAttemptIds };
    }
  }
  if (actor.role === "student") {
    const excluded = await findNonBandSpeakingAttemptIds([new mongoose.Types.ObjectId(actor.id)]);
    const excludedIds = [...hiddenAttemptIds, ...excluded];
    if (excludedIds.length) rollingBandFilter.attemptId = { $nin: excludedIds };
  }

  const [rows, total, latest] = await Promise.all([
    SpeakingEvaluationModel.find(filter).sort({ evaluatedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    SpeakingEvaluationModel.countDocuments(filter),
    actor.role === "student"
      ? SpeakingEvaluationModel.find(rollingBandFilter)
          .select("overallBand")
          .sort({ evaluatedAt: -1, _id: -1 })
          .limit(3)
          .lean()
      : [],
  ]);
  const mediaIds = rows.flatMap((row) => row.audioMediaId ? [row.audioMediaId] : []);
  const audios = mediaIds.length ? await MediaModel.find({
    _id: { $in: mediaIds }, type: "audio", status: "confirmed",
  }).select("key").lean() : [];
  const byId = new Map(audios.map((audio) => [audio._id.toString(), audio.key]));
  const items = await Promise.all(rows.map(async (row) => {
    const key = row.audioMediaId && byId.get(row.audioMediaId.toString());
    return { ...serializeSpeakingEvaluation(row), audioUrl: key ? await presignGetObject(key, 900) : null };
  }));
  return {
    items,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    ...(actor.role === "student" ? {
      rollingSpeakingBand: latest.length ? roundIeltsBand(latest.reduce((sum, row) => sum + row.overallBand, 0) / latest.length) : null,
    } : {}),
  };
}

router.get("/me", authenticate, requireRoles("student"), validate(z.object({ query: listQuery })), async (req, res) => {
  sendSuccess(res, await list(requireUser(req), req.query as unknown as z.infer<typeof listQuery>));
});

router.get("/", authenticate, requireRoles("teacher", "admin"), validate(z.object({ query: listQuery })), async (req, res) => {
  sendSuccess(res, await list(requireUser(req), req.query as unknown as z.infer<typeof listQuery>));
});

router.post("/", authenticate, requireRoles("teacher", "admin"), validate(z.object({ body: evaluation })), async (req, res) => {
  const actor = requireUser(req);
  const data = req.body as z.infer<typeof evaluation>;

  if (data.attemptId) {
    const attempt = await AttemptModel.findById(data.attemptId).populate([
      { path: "examId", select: "createdBy kind purpose scoringMode" },
      { path: "assignmentId", select: "teacherId classId showScoreAfterSubmit" },
    ]);
    if (!attempt) {
      throw new NotFoundError("Bài làm không tồn tại.");
    }
    if (attempt.status !== "submitted" && attempt.status !== "expired") {
      throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
    }
    if (data.studentId && data.studentId !== attempt.studentId.toString()) {
      throw new BadRequestError("VALIDATION_ERROR", "studentId không khớp với bài làm.");
    }
    await assertCanGradeAttempt(
      attempt,
      { id: actor.id, role: actor.role, teacherMode: actor.teacherMode ?? "full" },
      "speaking"
    );
    const activeClaim = await resolveOptionalLeanDoc<{
      teacherId: Types.ObjectId;
      teacherName?: string;
    }>(
      GradingClaimModel,
      {
        attemptId: attempt._id,
        kind: "speaking",
        expiresAt: { $gt: new Date() },
      },
      "teacherId teacherName"
    );
    if (activeClaim && activeClaim.teacherId.toString() !== actor.id) {
      throw new ConflictError(
        "GRADING_CLAIMED_BY_OTHER",
        `Bài làm này đang được giáo viên ${activeClaim.teacherName || "khác"} chấm.`
      );
    }
    const assignmentRef = attempt.assignmentId as unknown as {
      classId?: Types.ObjectId;
    } | null;
    let resolvedClassId: Types.ObjectId | string | undefined;
    if (data.classId) {
      await loadClass(actor, data.classId);
      resolvedClassId = data.classId;
    } else if (assignmentRef?.classId) {
      resolvedClassId = assignmentRef.classId;
    }
    if (await SpeakingEvaluationModel.exists({ attemptId: attempt._id })) {
      throw new ConflictError("CONFLICT", "Bài làm này đã được chấm Speaking.");
    }
    await assertAudio(actor, data.audioMediaId ? [data.audioMediaId] : [], true);

    const exam = attempt.examId as unknown as {
      _id?: Types.ObjectId;
      kind?: string;
      purpose?: string;
      scoringMode?: string;
    } | null;
    const isPractice =
      attempt.examKind === "practice" ||
      attempt.scoringMode === "raw" ||
      exam?.kind === "practice" ||
      exam?.scoringMode === "raw";

    const computedValues = values(data);
    let row: SpeakingEvaluation;
    try {
      row = await SpeakingEvaluationModel.create({
        evaluatedAt: new Date(),
        ...computedValues,
        studentId: attempt.studentId,
        attemptId: attempt._id,
        examId: exam?._id ?? attempt.examId,
        ...(resolvedClassId ? { classId: resolvedClassId } : {}),
        teacherId: actor.id,
        source: "attempt",
        countsTowardBand:
          !isPractice && attempt.examPurpose !== "placement" && exam?.purpose !== "placement",
      });
    } catch (err) {
      if ((err as { code?: number })?.code === 11000) {
        throw new ConflictError("CONFLICT", "Bài làm này đã được chấm Speaking.");
      }
      throw err;
    }

    await syncAttemptSpeakingBand(
      attempt as InstanceType<typeof AttemptModel>,
      row.overallBand
    );
    if (
      Boolean((TeacherGradingRequestModel.updateMany as { mock?: unknown })?.mock) ||
      (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
    ) {
      await TeacherGradingRequestModel.updateMany(
        {
          attemptId: attempt._id,
          skill: "speaking",
          status: { $in: [...ACTIVE_TEACHER_GRADING_STATUSES] },
        },
        {
          $set: {
            status: "completed",
            assignedTeacherId: new mongoose.Types.ObjectId(actor.id),
            completedBy: new mongoose.Types.ObjectId(actor.id),
            completedAt: new Date(),
          },
        }
      );
    }
    void touchUserLastActive(actor.id);
    const assignmentMeta = attempt.assignmentId as unknown as {
      showScoreAfterSubmit?: boolean;
    } | null;
    const isPlacement =
      (attempt.examPurpose ?? exam?.purpose ?? "standard") === "placement";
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
      title: "Giáo viên đã chấm xong bài Speaking",
      body: hideScore
        ? "Bài thi của bạn đã được giáo viên chấm xong. Vào xem nhận xét chi tiết."
        : `Bài Speaking của bạn đã được giáo viên chấm xong (Band ${row.overallBand.toFixed(1)}).`,
      linkUrl: `/student/results/${attempt._id.toString()}`,
      metadata: hideScore
        ? { attemptId: attempt._id.toString(), skill: "speaking" }
        : { attemptId: attempt._id.toString(), skill: "speaking", overallBand: row.overallBand },
    });
    sendSuccess(res, serializeSpeakingEvaluation(row), 201);
    return;
  }

  await assertCanGradeSpeaking(actor);
  const studentId = data.studentId!;
  const cls = data.classId ? await loadClass(actor, data.classId) : null;
  const eligible = cls
    ? cls.students.some((sid) => sid.toString() === studentId)
    : await canStaffViewStudent(actor, studentId);
  if (!eligible) throw new ForbiddenError("FORBIDDEN", "Học viên không thuộc phạm vi của bạn.");
  if (!(await UserModel.exists({ _id: studentId, role: "student" }))) throw new NotFoundError("Học viên không tồn tại.");
  await assertAudio(actor, data.audioMediaId ? [data.audioMediaId] : []);
  const row = await SpeakingEvaluationModel.create({
    evaluatedAt: new Date(),
    ...values(data),
    studentId,
    classId: data.classId,
    teacherId: actor.id,
    source: "class_session",
    countsTowardBand: true,
  });
  void touchUserLastActive(actor.id);
  sendSuccess(res, serializeSpeakingEvaluation(row), 201);
});

const batchItem = z
  .object({ ...fields, studentId: id, classId: id.optional() })
  .refine((value) => value.criteria || value.overallBand !== undefined, {
    message: "Nhập Band Speaking hoặc điểm theo bốn tiêu chí.",
  });
const batch = z.object({
  classId: id,
  evaluatedAt: fields.evaluatedAt,
  sessionLabel: fields.sessionLabel,
  items: z.array(batchItem).min(1).max(100),
});
router.post("/batch", authenticate, requireRoles("teacher", "admin"), validate(z.object({ body: batch })), async (req, res) => {
  const actor = requireUser(req);
  await assertCanGradeSpeaking(actor);
  const data = req.body as z.infer<typeof batch>;
  const cls = await loadClass(actor, data.classId);
  const roster = new Set(cls.students.map(String));
  const studentIds = new Set(data.items.map((item) => item.studentId));
  if (studentIds.size !== data.items.length) throw new BadRequestError("VALIDATION_ERROR", "Mỗi học viên chỉ được nhập một lần.");
  if ([...studentIds].some((studentId) => !roster.has(studentId))) {
    throw new ForbiddenError("FORBIDDEN", "Có học viên không thuộc lớp này.");
  }
  await assertAudio(actor, [...new Set(data.items.flatMap((item) => item.audioMediaId ? [item.audioMediaId] : []))]);
  const evaluatedAt = data.evaluatedAt ? new Date(data.evaluatedAt) : new Date();
  const rows = await SpeakingEvaluationModel.insertMany(data.items.map((item) => {
    const record = values(item);
    return {
      ...record, evaluatedAt, sessionLabel: data.sessionLabel ?? item.sessionLabel,
      overallBand: record.overallBand!,
      studentId: item.studentId, classId: data.classId, teacherId: actor.id,
      source: "class_session", countsTowardBand: true,
    };
  }));
  void touchUserLastActive(actor.id);
  sendSuccess(res, { items: rows.map(serializeSpeakingEvaluation) }, 201);
});

const params = z.object({ id });
router.patch("/:id", authenticate, requireRoles("teacher", "admin"), validate(z.object({ params, body: patch })), async (req, res) => {
  const actor = requireUser(req);
  const data = req.body as z.infer<typeof patch>;
  const existing = await SpeakingEvaluationModel.findById(req.params.id);
  if (!existing) throw new NotFoundError("Đánh giá Speaking không tồn tại.");

  if (existing.attemptId) {
    const attempt = await AttemptModel.findById(existing.attemptId).populate([
      { path: "examId", select: "createdBy kind purpose scoringMode" },
      { path: "assignmentId", select: "teacherId classId showScoreAfterSubmit" },
    ]);
    if (!attempt) throw new NotFoundError("Bài làm không tồn tại.");
    await assertCanGradeAttempt(
      attempt,
      { id: actor.id, role: actor.role, teacherMode: actor.teacherMode ?? "full" },
      "speaking"
    );
    const activeClaim = await resolveOptionalLeanDoc<{
      teacherId: Types.ObjectId;
      teacherName?: string;
    }>(
      GradingClaimModel,
      {
        attemptId: attempt._id,
        kind: "speaking",
        expiresAt: { $gt: new Date() },
      },
      "teacherId teacherName"
    );
    if (activeClaim && activeClaim.teacherId.toString() !== actor.id) {
      throw new ConflictError(
        "GRADING_CLAIMED_BY_OTHER",
        `Bài làm này đang được giáo viên ${activeClaim.teacherName || "khác"} chấm.`
      );
    }
    await assertAudio(actor, data.audioMediaId ? [data.audioMediaId] : [], true);
    const updated = await SpeakingEvaluationModel.findByIdAndUpdate(
      existing._id,
      { $set: values(data) },
      { returnDocument: "after", runValidators: true }
    );
    if (!updated) throw new NotFoundError("Đánh giá Speaking không tồn tại.");
    await syncAttemptSpeakingBand(
      attempt as InstanceType<typeof AttemptModel>,
      updated.overallBand
    );
    void touchUserLastActive(actor.id);
    const patchAssignmentMeta = attempt.assignmentId as unknown as {
      showScoreAfterSubmit?: boolean;
    } | null;
    const patchExamMeta = attempt.examId as unknown as { purpose?: string } | null;
    const isPatchPlacement =
      (attempt.examPurpose ?? patchExamMeta?.purpose ?? "standard") === "placement";
    let hidePatchScore = patchAssignmentMeta?.showScoreAfterSubmit === false;
    if (!hidePatchScore && isPatchPlacement && !attempt.assignmentId) {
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
        hidePatchScore = true;
      }
    }
    void notifyUser({
      userId: attempt.studentId,
      type: "grading_done",
      title: "Giáo viên đã cập nhật bài chấm Speaking",
      body: hidePatchScore
        ? "Bài thi của bạn đã được giáo viên cập nhật nhận xét."
        : `Bài Speaking của bạn đã được giáo viên cập nhật điểm (Band ${updated.overallBand.toFixed(1)}).`,
      linkUrl: `/student/results/${attempt._id.toString()}`,
      metadata: hidePatchScore
        ? { attemptId: attempt._id.toString(), skill: "speaking" }
        : { attemptId: attempt._id.toString(), skill: "speaking", overallBand: updated.overallBand },
    });
    sendSuccess(res, serializeSpeakingEvaluation(updated));
    return;
  }

  await assertCanGradeSpeaking(actor);
  await assertAudio(actor, data.audioMediaId ? [data.audioMediaId] : []);
  const row = await SpeakingEvaluationModel.findOneAndUpdate({
    _id: req.params.id, ...(actor.role === "admin" ? {} : { teacherId: actor.id }),
  }, { $set: values(data) }, { returnDocument: "after", runValidators: true });
  if (!row) throw new NotFoundError("Đánh giá Speaking không tồn tại.");
  void touchUserLastActive(actor.id);
  sendSuccess(res, serializeSpeakingEvaluation(row));
});

router.delete("/:id", authenticate, requireRoles("teacher", "admin"), validate(z.object({ params })), async (req, res) => {
  const actor = requireUser(req);
  await assertCanGradeSpeaking(actor);
  const existing = await SpeakingEvaluationModel.findById(req.params.id).lean();
  if (!existing) throw new NotFoundError("Đánh giá Speaking không tồn tại.");
  if (existing.source === "attempt") {
    throw new ConflictError("CONFLICT", "Không thể xóa đánh giá Speaking gắn với bài làm.");
  }
  if (actor.role !== "admin" && existing.teacherId.toString() !== actor.id) {
    throw new NotFoundError("Đánh giá Speaking không tồn tại.");
  }
  await SpeakingEvaluationModel.deleteOne({ _id: existing._id });
  sendSuccess(res, { message: "Đã xóa đánh giá Speaking." });
});

export { router as speakingRoutes };
