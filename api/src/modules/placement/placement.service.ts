import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { invalidateGraderScopeCache } from "../../common/utils/grader-scope.util.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { startAttempt } from "../attempts/attempt-lifecycle.service.js";
import { AttemptModel, type AttemptStatus } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { collectExamSkills } from "../exams/exam.mapper.js";
import { ExamModel } from "../exams/exam.model.js";
import { toVnDateKey } from "../practice/vn-date.util.js";
import type { SkillType } from "../questions/question.model.js";
import {
  UserModel,
  type IMilestoneTestEntry,
  type TeacherMode,
} from "../users/user.model.js";
import {
  PlacementInvitationModel,
  type IPlacementInvitation,
  type PlacementInvitationStatus,
} from "./placement-invitation.model.js";
import {
  PlacementResultModel,
  resolveHiddenPlacementAttemptIdsForStudent,
  type IPlacementEstimatedBands,
  type IPlacementGroupTypeStat,
  type IPlacementResult,
} from "./placement-result.model.js";

export { resolveHiddenPlacementAttemptIdsForStudent };
import type {
  CreatePlacementInvitationsBody,
  ListPlacementInvitationsQuery,
  StartPlacementBody,
  UpdatePlacementInvitationBody,
} from "./placement.validation.js";

export interface PlacementResultDto {
  id: string;
  userId: string;
  attemptId: string;
  examId: string;
  invitationId: string | null;
  groupTypeStats: IPlacementGroupTypeStat[];
  weakGroupTypes: string[];
  estimatedBands: IPlacementEstimatedBands;
  syncedToEntranceMilestoneAt: Date | null;
  visibleToStudent: boolean;
  createdAt: Date;
}

export interface CurrentPlacementResponse {
  invitation: {
    id: string;
    status: "assigned" | "in_progress";
    attemptId: string | null;
    intakeCompletedAt: Date | null;
    showScoreAfterSubmit: boolean;
    exam: {
      id: string;
      title: string;
      durationMinutes: number;
      skills: SkillType[];
    };
    targetClassName?: string;
  } | null;
  intakeDefaults: {
    fullName: string;
    classLevelLabel: string | null;
    phone: string | null;
    parentPhone: string | null;
    targetBand: number | null;
    examDate: string | null;
  };
  latestResult: PlacementResultDto | null;
}

export interface PlacementInvitationDto {
  id: string;
  studentId: string;
  examId: string;
  targetClassId: string | null;
  assignedBy: string;
  status: PlacementInvitationStatus;
  intakeCompletedAt: Date | null;
  attemptId: string | null;
  showScoreAfterSubmit: boolean;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function serializePlacementResult(
  doc: Pick<
    IPlacementResult,
    | "_id"
    | "userId"
    | "attemptId"
    | "examId"
    | "invitationId"
    | "groupTypeStats"
    | "weakGroupTypes"
    | "estimatedBands"
    | "syncedToEntranceMilestoneAt"
    | "visibleToStudent"
    | "createdAt"
  >
): PlacementResultDto {
  return {
    id: doc._id.toString(),
    userId: doc.userId.toString(),
    attemptId: doc.attemptId.toString(),
    examId: doc.examId.toString(),
    invitationId: doc.invitationId ? doc.invitationId.toString() : null,
    groupTypeStats: doc.groupTypeStats ?? [],
    weakGroupTypes: doc.weakGroupTypes ?? [],
    estimatedBands: doc.estimatedBands ?? {},
    syncedToEntranceMilestoneAt: doc.syncedToEntranceMilestoneAt ?? null,
    visibleToStudent: doc.visibleToStudent ?? true,
    createdAt: doc.createdAt,
  };
}

function serializeInvitation(doc: {
  _id: Types.ObjectId;
  studentId: Types.ObjectId;
  examId: Types.ObjectId;
  targetClassId?: Types.ObjectId;
  assignedBy: Types.ObjectId;
  status: PlacementInvitationStatus;
  intakeCompletedAt?: Date;
  attemptId?: Types.ObjectId;
  showScoreAfterSubmit?: boolean;
  note?: string;
  createdAt: Date;
  updatedAt: Date;
}): PlacementInvitationDto {
  return {
    id: doc._id.toString(),
    studentId: doc.studentId.toString(),
    examId: doc.examId.toString(),
    targetClassId: doc.targetClassId ? doc.targetClassId.toString() : null,
    assignedBy: doc.assignedBy.toString(),
    status: doc.status,
    intakeCompletedAt: doc.intakeCompletedAt ?? null,
    attemptId: doc.attemptId ? doc.attemptId.toString() : null,
    showScoreAfterSubmit: doc.showScoreAfterSubmit ?? true,
    note: doc.note ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export async function getCurrentPlacement(
  studentId: string
): Promise<CurrentPlacementResponse> {
  const studentObjId = new mongoose.Types.ObjectId(studentId);

  const [activeInv, userDoc, latestResultDoc] = await Promise.all([
    PlacementInvitationModel.findOne({
      studentId: studentObjId,
      status: { $in: ["assigned", "in_progress"] },
    })
      .populate("examId", "title durationMinutes sections.skill")
      .populate("targetClassId", "name")
      .lean(),
    UserModel.findById(studentObjId)
      .select("fullName classLevelLabel phone parentPhone targetBand examDate")
      .lean(),
    PlacementResultModel.findOne({ userId: studentObjId })
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const populatedExam = activeInv?.examId as unknown as {
    _id?: Types.ObjectId;
    title?: string;
    durationMinutes?: number;
    sections?: Array<{ skill?: string }>;
  } | null;
  const populatedClass = activeInv?.targetClassId as unknown as {
    _id?: Types.ObjectId;
    name?: string;
  } | null;

  const invitation: CurrentPlacementResponse["invitation"] =
    activeInv && populatedExam?._id
      ? {
          id: activeInv._id.toString(),
          status: activeInv.status as "assigned" | "in_progress",
          attemptId: activeInv.attemptId ? activeInv.attemptId.toString() : null,
          intakeCompletedAt: activeInv.intakeCompletedAt ?? null,
          showScoreAfterSubmit: activeInv.showScoreAfterSubmit ?? true,
          exam: {
            id: populatedExam._id.toString(),
            title: populatedExam.title ?? "",
            durationMinutes: populatedExam.durationMinutes ?? 60,
            skills: collectExamSkills(populatedExam.sections),
          },
          ...(populatedClass?.name
            ? { targetClassName: populatedClass.name }
            : {}),
        }
      : null;

  const intakeDefaults: CurrentPlacementResponse["intakeDefaults"] = {
    fullName: userDoc?.fullName ?? "",
    classLevelLabel: userDoc?.classLevelLabel ?? null,
    phone: userDoc?.phone ?? null,
    parentPhone: userDoc?.parentPhone ?? null,
    targetBand: userDoc?.targetBand ?? null,
    examDate: userDoc?.examDate ? toVnDateKey(userDoc.examDate) : null,
  };

  const latestResult =
    latestResultDoc && latestResultDoc.visibleToStudent !== false
      ? serializePlacementResult(latestResultDoc)
      : null;

  return {
    invitation,
    intakeDefaults,
    latestResult,
  };
}

export async function startPlacement(
  studentId: string,
  input: StartPlacementBody
): Promise<{
  attemptId: string;
  examId: string;
  startedAt: Date;
  expiresAt: Date;
  remainingSeconds: number;
  status: AttemptStatus;
}> {
  const studentObjId = new mongoose.Types.ObjectId(studentId);
  const invitation = await PlacementInvitationModel.findOne({
    studentId: studentObjId,
    status: { $in: ["assigned", "in_progress"] },
  });

  if (!invitation) {
    const completed = await PlacementInvitationModel.exists({
      studentId: studentObjId,
      status: "completed",
    });
    if (completed) {
      throw new ConflictError(
        "PLACEMENT_ALREADY_COMPLETED",
        "Bạn đã hoàn thành bài kiểm tra đầu vào. Vui lòng liên hệ giáo viên nếu cần mở lại lượt làm bài."
      );
    }
    throw new ForbiddenError(
      "FORBIDDEN",
      "Tài khoản chưa được cấp quyền làm bài kiểm tra đầu vào."
    );
  }

  const userUpdate: Record<string, unknown> = {
    fullName: input.fullName.trim(),
    classLevelLabel: input.classLevelLabel.trim(),
    parentPhone: input.parentPhone.trim(),
    targetBand: input.targetBand,
    examDate: new Date(`${input.examDate}T00:00:00.000Z`),
  };
  if (input.phone !== undefined && input.phone !== null) {
    const trimmedPhone = input.phone.trim();
    if (trimmedPhone.length > 0) {
      userUpdate.phone = trimmedPhone;
    }
  }

  await UserModel.updateOne({ _id: studentObjId }, { $set: userUpdate });
  invalidateAuthUserCache(studentId);

  await PlacementInvitationModel.updateOne(
    { _id: invitation._id },
    { $set: { intakeCompletedAt: new Date() } }
  );

  const started = await startAttempt(
    studentId,
    invitation.examId.toString(),
    undefined,
    undefined,
    { role: "student" }
  );

  return {
    attemptId: started.attemptId,
    examId: started.examId,
    startedAt: started.startedAt,
    expiresAt: started.expiresAt,
    remainingSeconds: started.remainingSeconds,
    status: started.status,
  };
}

export async function getPlacementResultByAttemptId(
  attemptId: string,
  actor: { id: string; role: string; teacherMode?: TeacherMode }
): Promise<PlacementResultDto> {
  const result = await PlacementResultModel.findOne({
    attemptId: new mongoose.Types.ObjectId(attemptId),
  }).lean();

  if (!result) {
    throw new NotFoundError("Không tìm thấy kết quả bài kiểm tra đầu vào.");
  }

  const ownerId = result.userId.toString();
  if (actor.role === "student") {
    if (ownerId !== actor.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Bạn không có quyền xem kết quả bài kiểm tra đầu vào này."
      );
    }
    if (result.visibleToStudent === false) {
      throw new ForbiddenError(
        "SCORE_HIDDEN",
        "Kết quả bài kiểm tra đầu vào hiện đang được giáo viên ẩn."
      );
    }
  } else {
    const allowed = await canStaffViewStudent(actor, ownerId);
    if (!allowed) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Bạn không có quyền xem kết quả của học viên này."
      );
    }
  }

  return serializePlacementResult(result);
}

export async function listPlacementInvitations(
  actor: { id: string; role: string },
  query: ListPlacementInvitationsQuery
) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 20;
  const skip = (page - 1) * limit;

  const andClauses: Array<Record<string, unknown>> = [];

  if (actor.role !== "admin") {
    const ownedClasses = await ClassModel.find({
      teacherId: new mongoose.Types.ObjectId(actor.id),
    })
      .select("_id")
      .lean();
    const ownedClassIds = ownedClasses.map((c) => c._id);
    const actorObjId = new mongoose.Types.ObjectId(actor.id);
    andClauses.push({
      $or: [
        { assignedBy: actorObjId },
        ...(ownedClassIds.length > 0
          ? [{ targetClassId: { $in: ownedClassIds } }]
          : []),
      ],
    });
  }

  if (query.status) {
    andClauses.push({ status: query.status });
  }

  if (query.examId) {
    andClauses.push({ examId: new mongoose.Types.ObjectId(query.examId) });
  }

  if (query.classId) {
    const cls = await ClassModel.findById(query.classId)
      .select("teacherId students")
      .lean();
    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }
    if (actor.role !== "admin" && cls.teacherId.toString() !== actor.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Bạn không có quyền xem danh sách của lớp học này."
      );
    }
    const classStudentIds = cls.students ?? [];
    andClauses.push({
      $or: [
        { targetClassId: cls._id },
        ...(classStudentIds.length > 0
          ? [{ studentId: { $in: classStudentIds } }]
          : []),
      ],
    });
  }

  if (query.search && query.search.trim().length > 0) {
    const regex = new RegExp(escapeRegExp(query.search.trim()), "i");
    const matchedStudents = await UserModel.find({
      role: "student",
      $or: [
        { fullName: regex },
        { email: regex },
        { phone: regex },
        { parentPhone: regex },
      ],
    })
      .select("_id")
      .lean();

    const matchedIds = matchedStudents.map((s) => s._id);
    if (matchedIds.length === 0) {
      return {
        items: [],
        pagination: { page, limit, total: 0, totalPages: 1 },
      };
    }
    andClauses.push({ studentId: { $in: matchedIds } });
  }

  const filter =
    andClauses.length === 0
      ? {}
      : andClauses.length === 1
        ? andClauses[0]
        : { $and: andClauses };

  const [invitations, total] = await Promise.all([
    PlacementInvitationModel.find(filter)
      .populate(
        "studentId",
        "fullName email phone parentPhone classLevelLabel targetBand examDate milestoneTests"
      )
      .populate("examId", "title durationMinutes")
      .populate("targetClassId", "name code")
      .populate("assignedBy", "fullName")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    PlacementInvitationModel.countDocuments(filter),
  ]);

  const attemptIds = invitations
    .map((inv) => inv.attemptId)
    .filter((id): id is Types.ObjectId => Boolean(id));
  const results =
    attemptIds.length > 0
      ? await PlacementResultModel.find({ attemptId: { $in: attemptIds } }).lean()
      : [];
  const resultByAttemptId = new Map(
    results.map((r) => [r.attemptId.toString(), r])
  );

  const items = invitations.map((inv) => {
    const student = inv.studentId as unknown as {
      _id?: Types.ObjectId;
      fullName?: string;
      email?: string;
      phone?: string;
      parentPhone?: string;
      classLevelLabel?: string;
      targetBand?: number;
      examDate?: Date;
      milestoneTests?: IMilestoneTestEntry[];
    } | null;
    const exam = inv.examId as unknown as {
      _id?: Types.ObjectId;
      title?: string;
      durationMinutes?: number;
    } | null;
    const cls = inv.targetClassId as unknown as {
      _id?: Types.ObjectId;
      name?: string;
      code?: string;
    } | null;
    const assignedByUser = inv.assignedBy as unknown as {
      _id?: Types.ObjectId;
      fullName?: string;
    } | null;

    const entrance = (student?.milestoneTests ?? []).find(
      (m) => m.milestoneKey === "entrance"
    );
    const result = inv.attemptId
      ? resultByAttemptId.get(inv.attemptId.toString())
      : undefined;

    return {
      id: inv._id.toString(),
      status: inv.status,
      showScoreAfterSubmit: inv.showScoreAfterSubmit ?? true,
      note: inv.note ?? null,
      intakeCompletedAt: inv.intakeCompletedAt ?? null,
      attemptId: inv.attemptId ? inv.attemptId.toString() : null,
      createdAt: inv.createdAt,
      updatedAt: inv.updatedAt,
      student: student?._id
        ? {
            id: student._id.toString(),
            fullName: student.fullName ?? "",
            email: student.email ?? "",
            phone: student.phone ?? null,
            parentPhone: student.parentPhone ?? null,
            classLevelLabel: student.classLevelLabel ?? null,
            targetBand: student.targetBand ?? null,
            examDate: student.examDate ?? null,
            entranceScores: {
              testDate: entrance?.testDate ?? null,
              listening: entrance?.listening ?? null,
              reading: entrance?.reading ?? null,
              writing: entrance?.writing ?? null,
              speaking: entrance?.speaking ?? null,
            },
          }
        : null,
      exam: exam?._id
        ? {
            id: exam._id.toString(),
            title: exam.title ?? "",
            durationMinutes: exam.durationMinutes ?? 60,
          }
        : null,
      targetClass: cls?._id
        ? {
            id: cls._id.toString(),
            name: cls.name ?? "",
            code: cls.code ?? "",
          }
        : null,
      assignedBy: assignedByUser?._id
        ? {
            id: assignedByUser._id.toString(),
            fullName: assignedByUser.fullName ?? "",
          }
        : null,
      result: result ? serializePlacementResult(result) : null,
    };
  });

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
}

export async function createPlacementInvitations(
  actor: { id: string; role: string },
  body: CreatePlacementInvitationsBody
): Promise<{ created: number; skipped: number }> {
  const exam = await ExamModel.findById(body.examId)
    .select("_id purpose status")
    .lean();
  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }
  if (exam.purpose !== "placement") {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Chỉ có thể chỉ định đề thi có mục đích kiểm tra đầu vào (purpose: placement)."
    );
  }
  if (exam.status !== "published") {
    throw new BadRequestError("EXAM_NOT_PUBLISHED", "Chỉ có thể chỉ định đề kiểm tra đầu vào đã xuất bản.");
  }

  let targetClassObjId: Types.ObjectId | undefined;
  if (body.targetClassId) {
    const cls = await ClassModel.findById(body.targetClassId)
      .select("_id teacherId")
      .lean();
    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }
    if (actor.role !== "admin" && cls.teacherId.toString() !== actor.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Bạn không có quyền thêm học viên vào lớp học này."
      );
    }
    targetClassObjId = cls._id;
  }

  const uniqueStudentIds = Array.from(new Set(body.studentIds));
  const studentObjIds = uniqueStudentIds.map(
    (id) => new mongoose.Types.ObjectId(id)
  );
  const validStudents = await UserModel.find({
    _id: { $in: studentObjIds },
    role: "student",
  })
    .select("_id")
    .lean();
  const validIdSet = new Set(validStudents.map((s) => s._id.toString()));

  const candidates = studentObjIds.filter((id) => validIdSet.has(id.toString()));
  if (candidates.length === 0) return { created: 0, skipped: uniqueStudentIds.length };
  const assignedByObjId = new mongoose.Types.ObjectId(actor.id);
  const result = await PlacementInvitationModel.bulkWrite(
    candidates.map((studentId) => ({
      updateOne: {
        filter: { studentId, status: { $in: ["assigned", "in_progress"] } },
        update: { $setOnInsert: {
          studentId,
          examId: exam._id,
          ...(targetClassObjId ? { targetClassId: targetClassObjId } : {}),
          assignedBy: assignedByObjId,
          status: "assigned",
          showScoreAfterSubmit: body.showScoreAfterSubmit ?? true,
          ...(body.note ? { note: body.note } : {}),
          createdAt: new Date(),
          updatedAt: new Date(),
        } },
        timestamps: false,
        upsert: true,
      },
    })),
    { ordered: false }
  ).catch((error: unknown) => {
    if (error instanceof mongoose.mongo.MongoBulkWriteError) {
      const writeErrors = error.result.getWriteErrors();
      if (writeErrors.length && writeErrors.every((row) => row.code === 11000)) return error.result;
    }
    throw error;
  });
  const createdStudentIds = Object.keys(result.upsertedIds).map((index) => candidates[Number(index)]);

  if (targetClassObjId && createdStudentIds.length > 0) {
    await ClassModel.updateOne(
      { _id: targetClassObjId },
      { $addToSet: { students: { $each: createdStudentIds } } }
    );
    invalidateGraderScopeCache();
  }

  return { created: createdStudentIds.length, skipped: uniqueStudentIds.length - createdStudentIds.length };
}

export async function updatePlacementInvitation(
  invitationId: string,
  actor: { id: string; role: string },
  body: UpdatePlacementInvitationBody
): Promise<PlacementInvitationDto> {
  const invitation = (await PlacementInvitationModel.findById(
    invitationId
  )) as IPlacementInvitation | null;
  if (!invitation) {
    throw new NotFoundError("Không tìm thấy lượt chỉ định kiểm tra đầu vào.");
  }

  if (
    actor.role !== "admin" &&
    invitation.assignedBy.toString() !== actor.id
  ) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn không có quyền cập nhật lượt chỉ định này."
    );
  }

  if (body.action === "revoke") {
    if (invitation.status === "completed") {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        "Không thể thu hồi lượt kiểm tra đầu vào đã hoàn thành."
      );
    }
    if (invitation.status !== "revoked") {
      const revoked = await PlacementInvitationModel.updateOne(
        { _id: invitation._id, status: { $in: ["assigned", "in_progress"] } },
        { $set: { status: "revoked" } }
      );
      if (!revoked.matchedCount) {
        throw new ConflictError("CONFLICT", "Trạng thái lượt kiểm tra đầu vào vừa thay đổi. Vui lòng tải lại.");
      }
      invitation.status = "revoked";
    }
    await AttemptModel.updateMany(
      { studentId: invitation.studentId, examId: invitation.examId, status: "in_progress" },
      { $set: { status: "expired", submittedAt: new Date(), isSubmitting: false } }
    );
  } else if (body.action === "reopen") {
    const otherActive = await PlacementInvitationModel.exists({
      studentId: invitation.studentId,
      _id: { $ne: invitation._id },
      status: { $in: ["assigned", "in_progress"] },
    });
    if (otherActive) {
      throw new ConflictError(
        "CONFLICT",
        "Học viên đang có lượt kiểm tra đầu vào khác đang hoạt động."
      );
    }

    const now = new Date();
    const attemptFilter = invitation.attemptId
      ? {
          status: "in_progress" as const,
          $or: [
            { _id: invitation.attemptId },
            {
              studentId: invitation.studentId,
              examId: invitation.examId,
            },
          ],
        }
      : {
          studentId: invitation.studentId,
          examId: invitation.examId,
          status: "in_progress" as const,
        };
    await AttemptModel.updateMany(attemptFilter, {
      $set: { status: "expired" as const, submittedAt: now, isSubmitting: false },
    });

    if (invitation.status !== "assigned") {
      invitation.status = "assigned";
      invitation.attemptId = undefined;
      invitation.intakeCompletedAt = undefined;
      await invitation.save();
    }
  }

  return serializeInvitation(invitation);
}
