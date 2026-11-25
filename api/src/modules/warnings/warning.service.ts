import mongoose from "mongoose";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import {
  assertTeacherCanManageStudent,
  canStaffViewStudent,
} from "../../common/utils/student-access.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ClassModel } from "../classes/class.model.js";
import { UserModel } from "../users/user.model.js";
import type { ActorContext } from "../users/user.service.js";
import { StudentWarningModel, type IStudentWarning } from "./warning.model.js";
import type { IssueWarningBody } from "./warning.validation.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export interface SerializedWarning {
  id: string;
  studentId: string;
  issuedBy: string;
  issuedByName?: string | null;
  issuedByRole?: string | null;
  classId: string | null;
  assignmentId: string | null;
  reason: string;
  acknowledgedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function serializeWarning(doc: IStudentWarning): SerializedWarning {
  const issuer = doc.issuedBy as unknown as
    | mongoose.Types.ObjectId
    | { _id: mongoose.Types.ObjectId; fullName?: string; role?: string };
  const issuerId =
    issuer && typeof issuer === "object" && "_id" in issuer
      ? issuer._id.toString()
      : String(doc.issuedBy);
  const issuedByName =
    issuer && typeof issuer === "object" && "fullName" in issuer
      ? issuer.fullName ?? null
      : null;
  const issuedByRole =
    issuer && typeof issuer === "object" && "role" in issuer
      ? issuer.role ?? null
      : null;

  return {
    id: doc._id.toString(),
    studentId: doc.studentId.toString(),
    issuedBy: issuerId,
    issuedByName,
    issuedByRole,
    classId: doc.classId ? doc.classId.toString() : null,
    assignmentId: doc.assignmentId ? doc.assignmentId.toString() : null,
    reason: doc.reason,
    acknowledgedAt: doc.acknowledgedAt ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export async function getWarningCountsByStudent(
  studentIds: string[]
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const validIds = Array.from(
    new Set(studentIds.filter((id) => OBJECT_ID_REGEX.test(id)))
  );
  if (validIds.length === 0) return result;

  const rows = await StudentWarningModel.aggregate<{
    _id: mongoose.Types.ObjectId;
    count: number;
  }>([
    {
      $match: {
        studentId: { $in: validIds.map((id) => new mongoose.Types.ObjectId(id)) },
      },
    },
    { $group: { _id: "$studentId", count: { $sum: 1 } } },
  ]);

  for (const row of rows) {
    result.set(row._id.toString(), row.count);
  }
  return result;
}

export async function deleteWarningsByStudent(
  studentId: mongoose.Types.ObjectId | string
): Promise<void> {
  await StudentWarningModel.deleteMany({ studentId });
}

export async function issueStudentWarning(
  studentId: string,
  data: IssueWarningBody,
  actor: ActorContext
): Promise<SerializedWarning> {
  const student = await UserModel.findById(studentId);
  if (!student) {
    throw new NotFoundError("Học viên không tồn tại.");
  }
  if (student.role !== "student") {
    throw new BadRequestError("VALIDATION_ERROR", "Chỉ có thể gửi cảnh cáo cho học viên.");
  }

  await assertTeacherCanManageStudent(actor, student, { allowUnassigned: false });

  if (data.classId) {
    if (!OBJECT_ID_REGEX.test(data.classId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID lớp học không hợp lệ.");
    }
    const cls = await ClassModel.findById(data.classId);
    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }
    if (actor.role === "teacher" && cls.teacherId.toString() !== actor.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Không thể gắn lớp học của giáo viên khác vào cảnh cáo."
      );
    }
  }
  if (data.assignmentId) {
    if (!OBJECT_ID_REGEX.test(data.assignmentId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID bài tập không hợp lệ.");
    }
    const assignment = await AssignmentModel.findById(data.assignmentId);
    if (!assignment) {
      throw new NotFoundError("Bài tập không tồn tại.");
    }
    if (actor.role === "teacher" && assignment.teacherId.toString() !== actor.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Không thể gắn bài tập của giáo viên khác vào cảnh cáo."
      );
    }
  }

  const warning = await StudentWarningModel.create({
    studentId: student._id,
    issuedBy: new mongoose.Types.ObjectId(actor.id),
    classId: data.classId ? new mongoose.Types.ObjectId(data.classId) : undefined,
    assignmentId: data.assignmentId
      ? new mongoose.Types.ObjectId(data.assignmentId)
      : undefined,
    reason: data.reason.trim(),
  });

  logger.info("users.warning_issued", {
    warningId: warning._id.toString(),
    studentId,
    issuedBy: actor.id,
  });

  const populated = await StudentWarningModel.findById(warning._id).populate(
    "issuedBy",
    "fullName role"
  );
  return serializeWarning(populated ?? warning);
}

export async function listStudentWarnings(
  studentId: string,
  actor?: ActorContext
): Promise<SerializedWarning[]> {
  const exists = await UserModel.exists({ _id: studentId });
  if (!exists) {
    throw new NotFoundError("Học viên không tồn tại.");
  }

  if (actor) {
    const allowed = await canStaffViewStudent(actor, studentId);
    if (!allowed) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Giáo viên chỉ có quyền xem cảnh cáo của học viên mình phụ trách."
      );
    }
  }

  const warnings = await StudentWarningModel.find({ studentId })
    .populate("issuedBy", "fullName role")
    .sort({ createdAt: -1 });

  return warnings.map(serializeWarning);
}

export async function deleteStudentWarning(
  studentId: string,
  warningId: string,
  actor: ActorContext
): Promise<void> {
  const warning = await StudentWarningModel.findById(warningId);
  if (!warning || warning.studentId.toString() !== studentId) {
    throw new NotFoundError("Cảnh cáo không tồn tại.");
  }

  if (actor.role === "teacher") {
    if (warning.issuedBy.toString() !== actor.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Giáo viên chỉ có thể xoá cảnh cáo do mình phát hành."
      );
    }
    const allowed = await canStaffViewStudent(actor, studentId);
    if (!allowed) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Giáo viên chỉ có quyền xoá cảnh cáo của học viên mình phụ trách."
      );
    }
  }

  await StudentWarningModel.findByIdAndDelete(warning._id);
  logger.info("users.warning_deleted", { warningId, studentId, deletedBy: actor.id });
}

export async function getMyWarnings(
  studentId: string
): Promise<SerializedWarning[]> {
  const warnings = await StudentWarningModel.find({ studentId })
    .populate("issuedBy", "fullName role")
    .sort({ createdAt: -1 });

  return warnings.map(serializeWarning);
}

export async function acknowledgeWarning(
  warningId: string,
  studentId: string
): Promise<SerializedWarning> {
  const warning = await StudentWarningModel.findById(warningId);
  if (!warning) {
    throw new NotFoundError("Cảnh cáo không tồn tại.");
  }

  if (warning.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn không có quyền xác nhận cảnh cáo của người khác."
    );
  }

  if (!warning.acknowledgedAt) {
    warning.acknowledgedAt = new Date();
    await warning.save();
  }

  const populated = await StudentWarningModel.findById(warning._id).populate(
    "issuedBy",
    "fullName role"
  );
  return serializeWarning(populated ?? warning);
}
